import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The real path: macOS hands out /var/folders/…, a symlink to /private/var/folders/…, and Butler stores and
 * compares canonical project roots, while rules paths reject symlinks outright. On Windows, TEMP can use an
 * 8.3 short name (the profile folder is RUNNER~1 on GitHub runners); only the native realpath expands it, as
 * canonicalCheckoutRoot() in src/cloud/checkout-path.ts does.
 */
export function canonicalTempPath(path: string): string {
  return process.platform === "win32" ? realpathSync.native(path) : realpathSync(path);
}

export function makeTempDir(prefix = "code-butler-test-"): string {
  return canonicalTempPath(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * Windows briefly keeps files in use after a process exits or while antivirus scans fresh files, so deletion
 * there can fail with EPERM or EBUSY; Node retries those errors with a linear backoff.
 */
export function cleanupTempDir(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
