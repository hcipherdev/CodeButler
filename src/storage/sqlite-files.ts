import { rmSync } from "node:fs";

export const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

export function removeDatabaseBackup(path: string): void {
  rmSync(path, { force: true });
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) rmSync(`${path}${suffix}`, { force: true });
}
