// Tests purgeRetrieval() and removeRetiredRetrieval() in src/retrieval/privacy.ts, and that the CLI's retired --retrieval-worker entry (src/cli.ts) exits cleanly.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { purgeRetrieval, removeRetiredRetrieval } from "../../src/retrieval/privacy.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) cleanupTempDir(root); });

function projectWithLeftoverIndex(): { root: string; leftoverDirectory: string } {
  const root = makeTempDir(); roots.push(root);
  const leftoverDirectory = join(root, ".code-butler", "retrieval");
  mkdirSync(join(leftoverDirectory, "capture-1"), { recursive: true });
  for (const name of ["index-0b5c.sqlite", "index-0b5c.sqlite-wal", "active", "epoch", "status.json"])
    writeFileSync(join(leftoverDirectory, name), "derived memory text");
  return { root, leftoverDirectory };
}

describe("retired published retrieval cleanup", () => {
  it("deletes the whole leftover index directory, including captures", () => {
    const { root, leftoverDirectory } = projectWithLeftoverIndex();
    removeRetiredRetrieval(root);
    expect(existsSync(leftoverDirectory)).toBe(false);
    expect(existsSync(join(root, ".code-butler"))).toBe(true);
  });

  it("does nothing, and does not throw, when no index was ever written", () => {
    const root = makeTempDir(); roots.push(root);
    expect(() => purgeRetrieval(root)).not.toThrow();
    expect(() => removeRetiredRetrieval(root)).not.toThrow();
    expect(existsSync(join(root, ".code-butler", "retrieval"))).toBe(false);
  });

  it("exits successfully when an older app starts the index worker through the CLI", () => {
    const home = makeTempDir(); roots.push(home);
    const workerRun = spawnSync(process.execPath, ["--import", "tsx", join(process.cwd(), "src", "cli.ts"), "--retrieval-worker"], {
      encoding: "utf8", timeout: 60_000, env: { ...process.env, CODE_BUTLER_HOME: home }
    });
    expect(workerRun.stderr).toBe("");
    expect(workerRun.status).toBe(0);
  }, 60_000);
});
