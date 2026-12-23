// Tests inspectArtifactMaintenance(), runArtifactMaintenance() and runLogDirectoryMaintenance() in src/maintenance/artifacts.ts: log rotation, backup pruning, cloud handle reaping and removal of files stopped syncs left.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { stateDirectory } from "../src/cloud/state.js";
import { inspectArtifactMaintenance, runArtifactMaintenance, runLogDirectoryMaintenance } from "../src/maintenance/artifacts.js";
import type { ArtifactRetentionConfig } from "../src/types.js";
import { cleanupTempDir, makeTempDir } from "./helpers/temp.js";

const config: ArtifactRetentionConfig = {
  logs: { maxBytes: 1024, maxFiles: 3 },
  projectSummaryBackups: { maxFiles: 5 },
  recoveryBackups: { maxFiles: 5, minAgeDays: 7 },
  cloudHandles: { reapStale: true }
};

describe("artifact maintenance", () => {
  let tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) cleanupTempDir(dir);
    tempDirs = [];
  });

  function createProject(): { rootDir: string; dataDir: string } {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const dataDir = join(rootDir, ".code-butler");
    mkdirSync(dataDir, { recursive: true });
    return { rootDir, dataDir };
  }

  function touch(path: string, contents: string, at: string): void {
    writeFileSync(path, contents);
    utimesSync(path, new Date(at), new Date(at));
  }

  it("lists files stopped syncs left once they are a day old, and removes them only when applied", () => {
    const { rootDir, dataDir } = createProject(), syncState = stateDirectory(rootDir);
    mkdirSync(syncState, { recursive: true });
    const leftovers = [join(syncState, `merge-ancestor-${randomUUID()}.sqlite`), join(dataDir, `memory.sqlite.${randomUUID()}.tmp`)];
    const binding = join(syncState, "binding.json");
    for (const path of [...leftovers, binding]) writeFileSync(path, "content");
    const listed = (now: Date) => inspectArtifactMaintenance(rootDir, config, { now }).items.filter((item) => item.category === "syncLeftovers").map((item) => item.path);
    const twoDaysLater = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    expect(listed(new Date())).toEqual([]);
    expect(listed(twoDaysLater)).toEqual(leftovers);
    expect(leftovers.every((path) => existsSync(path))).toBe(true);
    expect(runArtifactMaintenance(rootDir, config, { apply: true, now: twoDaysLater }).warnings).toEqual([]);
    expect([...leftovers, binding].map((path) => existsSync(path))).toEqual([false, false, true]);
  });

  it("rotates an oversized watcher log and keeps only the configured rotated copies", () => {
    const { rootDir, dataDir } = createProject();
    const logsDir = join(dataDir, "logs");
    mkdirSync(logsDir, { recursive: true });
    const active = join(logsDir, "watch.out.log");
    touch(active, "x".repeat(2048), "2026-06-20T00:00:00.000Z");
    for (let index = 1; index <= 4; index += 1) {
      touch(`${active}.${index}`, `rotated ${index}`, `2026-06-1${index}T00:00:00.000Z`);
    }

    const result = runArtifactMaintenance(rootDir, config, { apply: true });

    expect(result.rotated).toBe(1);
    expect(readFileSync(active, "utf8")).toBe("");
    const rotated = readdirSync(logsDir).filter((name) => name.startsWith("watch.out.log."));
    expect(rotated).toHaveLength(3);
    expect(rotated).toContain("watch.out.log.5");
    expect(readFileSync(join(logsDir, "watch.out.log.5"), "utf8")).toHaveLength(2048);
    expect(rotated).not.toContain("watch.out.log.1");
    expect(result.warnings).toEqual([]);
  });

  it("keeps a writer that holds the log open appending to the live file after rotation", () => {
    const { rootDir, dataDir } = createProject();
    const logsDir = join(dataDir, "logs");
    mkdirSync(logsDir, { recursive: true });
    const active = join(logsDir, "watch.out.log");
    // Opened like launchd's StandardOutPath: append mode, held across the rotation.
    const fd = openSync(active, "a");
    try {
      writeSync(fd, "x".repeat(2048));
      runArtifactMaintenance(rootDir, config, { apply: true });
      writeSync(fd, "after rotation\n");
    } finally { closeSync(fd); }

    expect(readFileSync(active, "utf8")).toBe("after rotation\n");
    expect(readFileSync(`${active}.1`, "utf8")).toBe("x".repeat(2048));
  });

  it("rotates the global watcher's logs in a folder outside any project", () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    for (const name of ["watch.out.log", "watch.err.log", "runtime-install.log"]) writeFileSync(join(dir, name), "y".repeat(2048));
    appendFileSync(join(dir, "other.log"), "z".repeat(2048));

    const planned = runLogDirectoryMaintenance(dir, ["watch.out.log", "watch.err.log", "runtime-install.log"], config.logs, { apply: false });
    expect(planned.items.map(item => item.action)).toEqual(["rotate", "rotate", "rotate"]);
    expect(readdirSync(dir)).toHaveLength(4);

    const applied = runLogDirectoryMaintenance(dir, ["watch.out.log", "watch.err.log", "runtime-install.log"], config.logs, { apply: true });
    expect(applied).toMatchObject({ rotated: 3, warnings: [] });
    for (const name of ["watch.out.log", "watch.err.log", "runtime-install.log"]) {
      expect(readFileSync(join(dir, name), "utf8")).toBe("");
      expect(readFileSync(join(dir, `${name}.1`), "utf8")).toHaveLength(2048);
    }
    expect(readFileSync(join(dir, "other.log"), "utf8")).toHaveLength(2048);
  });

  it("warns instead of throwing when a log cannot be rotated, and leaves no partial copy", () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    // A directory with the log's name cannot be copied or truncated.
    mkdirSync(join(dir, "watch.out.log"));
    writeFileSync(join(dir, "watch.out.log", "inner"), "q".repeat(2048));

    // Windows reports a directory's size as 0, so a negative limit makes it oversized on every platform.
    const result = runLogDirectoryMaintenance(dir, ["watch.out.log"], { maxBytes: -1, maxFiles: 3 }, { apply: true });

    expect(result.rotated).toBe(0);
    expect(result.warnings).toEqual([expect.stringContaining("Could not rotate")]);
    expect(readdirSync(dir)).toEqual(["watch.out.log"]);
  });

  it("leaves an in-limit watcher log and its rotated copies untouched", () => {
    const { rootDir, dataDir } = createProject();
    const logsDir = join(dataDir, "logs");
    mkdirSync(logsDir, { recursive: true });
    const active = join(logsDir, "watch.err.log");
    touch(active, "small", "2026-06-20T00:00:00.000Z");
    touch(`${active}.1`, "rotated", "2026-06-19T00:00:00.000Z");

    const result = runArtifactMaintenance(rootDir, config, { apply: true });

    expect(result.items).toEqual([]);
    expect(existsSync(active)).toBe(true);
    expect(existsSync(`${active}.1`)).toBe(true);
  });

  it("never prunes recovery backups newer than the minimum age", () => {
    const { rootDir, dataDir } = createProject();
    const now = new Date("2026-06-20T00:00:00.000Z");
    for (let index = 0; index < 8; index += 1) {
      touch(
        join(dataDir, `memory.sqlite.recovery-2026-06-1${index}T00-00-00-000Z-test.sqlite`),
        `recovery ${index}`,
        `2026-06-1${index}T00:00:00.000Z`
      );
    }

    const result = runArtifactMaintenance(rootDir, config, { apply: true, now });

    // 2026-06-10 through 2026-06-13 are older than 7 days; the rest are protected.
    expect(result.removed).toBe(0);
    expect(result.items).toEqual([]);
    expect(readdirSync(dataDir).filter((name) => name.startsWith("memory.sqlite.recovery-"))).toHaveLength(8);
  });

  it("prunes only eligible aged recovery backups beyond the retained count", () => {
    const { rootDir, dataDir } = createProject();
    const now = new Date("2026-06-20T00:00:00.000Z");
    for (let index = 1; index <= 7; index += 1) {
      touch(
        join(dataDir, `memory.sqlite.recovery-2026-06-0${index}T00-00-00-000Z-test.sqlite`),
        `aged ${index}`,
        `2026-06-0${index}T00:00:00.000Z`
      );
    }
    touch(
      join(dataDir, "memory.sqlite.recovery-2026-06-19T00-00-00-000Z-test.sqlite"),
      "fresh",
      "2026-06-19T00:00:00.000Z"
    );
    const prunedBackup = join(dataDir, "memory.sqlite.recovery-2026-06-01T00-00-00-000Z-test.sqlite");
    const keptBackup = join(dataDir, "memory.sqlite.recovery-2026-06-07T00-00-00-000Z-test.sqlite");
    for (const suffix of ["-wal", "-shm"]) {
      writeFileSync(`${prunedBackup}${suffix}`, "old sidecar");
      writeFileSync(`${keptBackup}${suffix}`, "kept sidecar");
    }

    expect(inspectArtifactMaintenance(rootDir, config, { now }).items).toContainEqual(expect.objectContaining({ path: prunedBackup }));
    expect(existsSync(`${prunedBackup}-wal`)).toBe(true);

    const result = runArtifactMaintenance(rootDir, config, { apply: true, now });

    expect(result.removed).toBe(2);
    expect(existsSync(`${prunedBackup}-wal`)).toBe(false);
    expect(existsSync(`${prunedBackup}-shm`)).toBe(false);
    expect(existsSync(`${keptBackup}-wal`)).toBe(true);
    expect(existsSync(`${keptBackup}-shm`)).toBe(true);
    const remaining = readdirSync(dataDir).filter((name) => name.startsWith("memory.sqlite.recovery-") && name.endsWith(".sqlite"));
    expect(remaining).toHaveLength(6);
    expect(remaining).toContain("memory.sqlite.recovery-2026-06-19T00-00-00-000Z-test.sqlite");
    expect(remaining).not.toContain("memory.sqlite.recovery-2026-06-01T00-00-00-000Z-test.sqlite");
    expect(remaining).not.toContain("memory.sqlite.recovery-2026-06-02T00-00-00-000Z-test.sqlite");
  });

  it("cleans aged orphan sidecars from timestamped backups while leaving other SQLite files alone", () => {
    const { rootDir, dataDir } = createProject();
    const now = new Date("2026-06-20T00:00:00.000Z");
    const old = "2026-06-10T00:00:00.000Z";
    const migration = join(dataDir, "memory.sqlite.backup-2026-06-10T00-00-00-000Z-aabb.sqlite");
    const recovery = join(dataDir, "memory.sqlite.recovery-merge-2026-06-10T00-00-00-000Z-ccdd.sqlite");
    for (const path of [`${migration}-wal`, `${recovery}-shm`]) touch(path, "orphan", old);
    touch(`${migration}-shm`, "fresh", "2026-06-19T00:00:00.000Z");
    touch(join(dataDir, "memory.sqlite-wal"), "live", old);
    touch(join(dataDir, "another.sqlite-shm"), "unrelated", old);

    const result = runArtifactMaintenance(rootDir, config, { apply: true, now });

    expect(result.removed).toBe(2);
    expect(readdirSync(dataDir).sort()).toEqual(["another.sqlite-shm", "memory.sqlite-wal", `memory.sqlite.backup-2026-06-10T00-00-00-000Z-aabb.sqlite-shm`].sort());
  });

  it("reaps cloud handles only when the recorded PID is not alive", () => {
    const { rootDir, dataDir } = createProject();
    const handleDir = join(dataDir, ".cloud-handles");
    mkdirSync(handleDir, { recursive: true });
    const live = join(handleDir, `${process.pid}-live.json`);
    const dead = join(handleDir, "1-dead.json");
    writeFileSync(live, JSON.stringify({ pid: process.pid }));
    writeFileSync(dead, JSON.stringify({ pid: 99999999 }));
    writeFileSync(join(dataDir, ".cloud-owner-live"), JSON.stringify({ pid: process.pid, token: "live" }));
    writeFileSync(join(dataDir, ".cloud-owner-dead"), JSON.stringify({ pid: 99999999, token: "dead" }));

    const result = runArtifactMaintenance(rootDir, config, { apply: true });

    expect(result.removed).toBe(2);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(join(dataDir, ".cloud-owner-live"))).toBe(true);
    expect(existsSync(join(dataDir, ".cloud-owner-dead"))).toBe(false);
  });

  it("reaps a crash-damaged cloud handle by the PID in its name", () => {
    const { rootDir, dataDir } = createProject();
    const handleDir = join(dataDir, ".cloud-handles");
    mkdirSync(handleDir, { recursive: true });
    const dead = join(handleDir, "99999999-dbd7dbca-9a02-48ba-a92e-751508bd8c00.json");
    const live = join(handleDir, `${process.pid}-dbd7dbca-9a02-48ba-a92e-751508bd8c01.json`);
    writeFileSync(dead, Buffer.alloc(13));
    writeFileSync(live, Buffer.alloc(13));

    const result = runArtifactMaintenance(rootDir, config, { apply: true });

    expect(result.warnings).toEqual([]);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

  it("keeps cloud handles when reaping is disabled", () => {
    const { rootDir, dataDir } = createProject();
    const handleDir = join(dataDir, ".cloud-handles");
    mkdirSync(handleDir, { recursive: true });
    const dead = join(handleDir, "1-dead.json");
    writeFileSync(dead, JSON.stringify({ pid: 99999999 }));

    const result = runArtifactMaintenance(
      rootDir,
      { ...config, cloudHandles: { reapStale: false } },
      { apply: true }
    );

    expect(result.items).toEqual([]);
    expect(existsSync(dead)).toBe(true);
  });

  it("reports planned deletions without mutating files during inspection", () => {
    const { rootDir, dataDir } = createProject();
    const backupDir = join(dataDir, "backups", "project-summary");
    mkdirSync(backupDir, { recursive: true });
    for (let index = 0; index < 7; index += 1) {
      touch(
        join(backupDir, `project-summary-2026-06-1${index}T00-00-00-000Z.md`),
        `backup ${index}`,
        `2026-06-1${index}T00:00:00.000Z`
      );
    }

    const planned = inspectArtifactMaintenance(rootDir, config);

    expect(planned.dryRun).toBe(true);
    expect(planned.removed).toBe(0);
    expect(planned.items).toHaveLength(2);
    expect(planned.items.every((item) => item.category === "projectSummaryBackups")).toBe(true);
    expect(readdirSync(backupDir)).toHaveLength(7);

    const applied = runArtifactMaintenance(rootDir, config, { apply: true });

    expect(applied.removed).toBe(2);
    expect(readdirSync(backupDir)).toHaveLength(5);
    expect(readdirSync(backupDir)).not.toContain("project-summary-2026-06-10T00-00-00-000Z.md");
  });

  it("skips missing artifact directories without warnings", () => {
    const { rootDir } = createProject();

    const result = inspectArtifactMaintenance(rootDir, config);

    expect(result).toMatchObject({ scanned: 0, removed: 0, rotated: 0, items: [], warnings: [] });
  });
});
