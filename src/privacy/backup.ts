import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { removeDatabaseBackup, SQLITE_SIDECAR_SUFFIXES } from "../storage/sqlite-files.js";

export interface BackupPurgeResult {
  removed: string[];
  failed: Array<{ path: string; error: string }>;
}

const MERGING = "merging-";
/** `merging` marks the copy an unfinished merge makes, so that copies stopped merges leave can be told from the ones kept on purpose. */
export function createRecoveryBackup(databasePath: string, now: Date = new Date(), purpose?: "merging"): string {
  const timestamp = now.toISOString().replace(/[:.]/g, "-");
  const backupPath = `${databasePath}.recovery-${purpose ? MERGING : ""}${timestamp}-${randomUUID()}.sqlite`;
  const script = `
    const { backup, DatabaseSync } = require('node:sqlite');
    const source = new DatabaseSync(process.argv[1], { readOnly: true });
    backup(source, process.argv[2])
      .then(() => source.close())
      .catch((error) => { try { source.close(); } catch {} console.error(error); process.exitCode = 1; });
  `;
  try {
    execFileSync(process.execPath, ["-e", script, databasePath, backupPath], { stdio: "ignore", windowsHide: true });
    verifyDatabaseFile(backupPath);
  } catch (error) { removeDatabaseBackup(backupPath); throw error; }
  return backupPath;
}

export function verifyDatabaseFile(path: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const quick = db.prepare("pragma quick_check").get() as { quick_check: string };
    if (quick.quick_check !== "ok") throw new Error(`Database backup failed quick_check: ${quick.quick_check}`);
    const foreignKeys = db.prepare("pragma foreign_key_check").all();
    if (foreignKeys.length > 0) throw new Error("Database backup failed foreign_key_check");
  } finally {
    db.close();
  }
}

export { removeDatabaseBackup as removeRecoveryBackup };

export function restoreRecoveryBackup(databasePath: string, backupPath: string): void {
  copyFileSync(backupPath, databasePath);
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecar = `${databasePath}${suffix}`;
    if (existsSync(sidecar)) unlinkSync(sidecar);
  }
  verifyDatabaseFile(databasePath);
}

/**
 * Cap pre-merge copies immediately because active devices can merge repeatedly before
 * age-based maintenance runs. A retried merge reserves a slot for its original rollback copy.
 */
export function retainMergeBackup(databasePath: string, backupPath: string, maxFiles: number, previousBackup?: string): string | undefined {
  const prefix = `${basename(databasePath)}.recovery-merge-`;
  const previous = listDatabaseBackups(databasePath).filter(path => basename(path).startsWith(prefix));
  const original = maxFiles > 0 ? previous.find(path => path === previousBackup) : undefined;
  const slotsForOlderCopies = Math.max(0, maxFiles - (original ? 2 : 1));
  for (const old of previous.filter(path => path !== original).slice(slotsForOlderCopies)) removeDatabaseBackup(old);
  if (maxFiles === 0 || (original && maxFiles === 1)) {
    removeDatabaseBackup(backupPath);
    return original;
  }

  const name = basename(backupPath).slice(`${basename(databasePath)}.recovery-`.length);
  const kept = join(dirname(databasePath), prefix + (name.startsWith(MERGING) ? name.slice(MERGING.length) : name));
  // Sidecars move with the file: a WAL holding pages must stay next to the database it belongs to.
  for (const suffix of ["", ...SQLITE_SIDECAR_SUFFIXES]) if (existsSync(`${backupPath}${suffix}`)) renameSync(`${backupPath}${suffix}`, `${kept}${suffix}`);
  return original ?? kept;
}

export function listDatabaseBackups(databasePath: string): string[] {
  const directory = dirname(databasePath);
  const databaseName = basename(databasePath);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) =>
      name.endsWith(".sqlite") &&
      (name.startsWith(`${databaseName}.backup-`) || name.startsWith(`${databaseName}.recovery-`))
    )
    .map((name) => join(directory, name))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs || right.localeCompare(left));
}

export function purgeDatabaseBackups(databasePath: string, exclude: readonly string[] = []): BackupPurgeResult {
  const excluded = new Set(exclude);
  const result: BackupPurgeResult = { removed: [], failed: [] };
  for (const path of listDatabaseBackups(databasePath)) {
    if (excluded.has(path)) continue;
    try {
      removeDatabaseBackup(path);
      result.removed.push(path);
    } catch (error) {
      result.failed.push({
        path,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return result;
}
