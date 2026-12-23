// Tests syncLeftovers(), removeLeftovers() and isSyncScratch() in src/cloud/sync-leftovers.ts, and that applyCoreMerge() in src/cloud/client.ts and applySnapshot() in src/cloud/snapshot.ts remove their temporary files when they fail early.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyCoreMerge } from "../../src/cloud/client.js";
import { applySnapshot, bundleResolver, captureSnapshot, materializeSnapshot } from "../../src/cloud/snapshot.js";
import { stateDirectory } from "../../src/cloud/state.js";
import { isSyncScratch, removeLeftovers, syncLeftovers } from "../../src/cloud/sync-leftovers.js";
import { openConfiguredMemoryStore } from "../../src/storage/open-configured-store.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const temporaryFolders: string[] = [];
const temporaryFolder = () => { const folder = makeTempDir(); temporaryFolders.push(folder); return folder; };
beforeEach(() => { vi.stubEnv("CODE_BUTLER_HOME", temporaryFolder()); });
afterEach(() => { vi.unstubAllEnvs(); temporaryFolders.splice(0).forEach(cleanupTempDir); });

const DEAD_PROCESS = 2 ** 30;
const twoDaysLater = () => Date.now() + 2 * 24 * 60 * 60 * 1000;
const namesOf = (paths: string[]) => paths.map(path => basename(path)).sort();
function folderWith(names: string[]): string {
  const folder = temporaryFolder();
  for (const name of names) writeFileSync(join(folder, name), "scratch");
  return folder;
}

describe("sync leftovers", () => {
  it("finds merge and restore files at once under the project lock, and only when old without it", () => {
    const scratch = [`merge-remote-${randomUUID()}.sqlite`, `merge-ancestor-${randomUUID()}.sqlite-wal`, `restore-${randomUUID()}.sqlite-journal`];
    const folder = folderWith(scratch);
    expect(syncLeftovers(folder)).toEqual([]);
    expect(namesOf(syncLeftovers(folder, { locked: true }))).toEqual([...scratch].sort());
    expect(namesOf(syncLeftovers(folder, { now: twoDaysLater() }))).toEqual([...scratch].sort());
  });

  it("finds captures of a process that is gone at once, and all others only when they are too old to be in use", () => {
    const fromDeadProcess = `capture-${DEAD_PROCESS}-${randomUUID()}.sqlite-journal`;
    const recent = [`capture-${process.pid}-${randomUUID()}.sqlite`, `capture-${process.ppid}-${randomUUID()}.sqlite`,
      `capture-${randomUUID()}.sqlite`, `binding.json.${randomUUID()}.tmp`];
    const folder = folderWith([fromDeadProcess, ...recent]);
    expect(namesOf(syncLeftovers(folder, { locked: true }))).toEqual([fromDeadProcess]);
    expect(namesOf(syncLeftovers(folder, { locked: true, now: twoDaysLater() }))).toEqual([fromDeadProcess, ...recent].sort());
  });

  it("never lists saved state, near-miss names, folders or links", () => {
    const keptNames = ["binding.json", "recovery.json", "memory-local.sqlite", "capture-notes.sqlite", `merge-remote-${randomUUID()}.sqlite.bak`,
      `old-restore-${randomUUID()}.sqlite`, "notes.tmp"];
    const folder = folderWith(keptNames);
    mkdirSync(join(folder, `restore-${randomUUID()}.sqlite`));
    if (process.platform !== "win32") symlinkSync(join(folder, "binding.json"), join(folder, `merge-remote-${randomUUID()}.sqlite`));
    expect(syncLeftovers(folder, { dataDir: folder, locked: true, now: twoDaysLater() })).toEqual([]);
    expect(syncLeftovers(join(folder, "absent"), { locked: true })).toEqual([]);
  });

  it("keeps the replaced files a journal names, and every one when a journal cannot be read", () => {
    const folder = folderWith([]), used = [`replaced-${randomUUID()}`, `replaced-${randomUUID()}`], unused = `replaced-${randomUUID()}`;
    for (const name of [...used, unused]) mkdirSync(join(folder, name));
    writeFileSync(join(folder, "recovery.json"), JSON.stringify({ saved: used[0] }));
    writeFileSync(join(folder, "apply-journal.json"), JSON.stringify({ saved: used[1] }));
    expect(syncLeftovers(folder, { now: twoDaysLater() })).toEqual([]);
    expect(namesOf(syncLeftovers(folder, { locked: true }))).toEqual([unused]);
    writeFileSync(join(folder, "recovery.json"), "{ unfinished");
    expect(syncLeftovers(folder, { locked: true })).toEqual([]);
  });

  it("keeps the newest complete database copy of a stopped merge and every copy made for another reason", () => {
    const copyMadeOn = (day: string) => `memory.sqlite.recovery-merging-2026-12-${day}T10-00-00-000Z-${randomUUID()}.sqlite`;
    const [older, newestComplete, interrupted] = [copyMadeOn("20"), copyMadeOn("21"), copyMadeOn("22")];
    const otherCopies = [`memory.sqlite.recovery-2026-12-01T10-00-00-000Z-${randomUUID()}.sqlite`,
      `memory.sqlite.recovery-merge-2026-12-01T10-00-00-000Z-${randomUUID()}.sqlite`, `memory.sqlite.backup-2026-12-01T10-00-00-000Z-${randomUUID()}.sqlite`];
    const dataDir = folderWith(["memory.sqlite", "memory.sqlite-wal", older, `${older}-wal`, newestComplete, `${newestComplete}-shm`, interrupted, `${interrupted}-journal`, ...otherCopies]);
    const expectedLeftovers = [older, `${older}-wal`, interrupted, `${interrupted}-journal`].sort();
    expect(syncLeftovers(folderWith([]), { dataDir })).toEqual([]);
    const found = syncLeftovers(folderWith([]), { dataDir, locked: true });
    expect(namesOf(found)).toEqual(expectedLeftovers);
    removeLeftovers([join(dataDir, "already-gone"), ...found]);
    expect(readdirSync(dataDir).sort()).toEqual(["memory.sqlite", "memory.sqlite-wal", newestComplete, `${newestComplete}-shm`, ...otherCopies].sort());
  });
});

describe("a merge or restore that fails early", () => {
  const initialize = (root: string) => { const store = openConfiguredMemoryStore(root); try { store.init(); } finally { store.close(); } };
  const scratchIn = (root: string) => readdirSync(stateDirectory(root)).filter(isSyncScratch);
  async function projectWithUnreadableCloudDatabase() {
    const root = temporaryFolder();
    initialize(root);
    const captured = await captureSnapshot(root, randomUUID(), 0);
    const bundle = { manifest: captured.snapshot, blocks: captured.blocks };
    return { root, bundle, damaged: { ...bundle, manifest: { ...captured.snapshot, segments: captured.snapshot.segments.map(segment =>
      segment.kind === "core" ? { ...segment, fingerprint: "0".repeat(64) } : segment) } } };
  }

  it("leaves no temporary files and no database copy after a merge", async () => {
    const { root, bundle, damaged } = await projectWithUnreadableCloudDatabase();
    expect(() => applyCoreMerge(root, damaged, bundle)).toThrow();
    expect(() => applyCoreMerge(root, bundle, damaged)).toThrow();
    expect(scratchIn(root)).toEqual([]);
    expect(readdirSync(join(root, ".code-butler")).filter(name => name.includes(".recovery-"))).toEqual([]);
  });

  it("leaves no temporary files after a restore and does not touch the database", async () => {
    const { root, damaged } = await projectWithUnreadableCloudDatabase();
    expect(() => applySnapshot(root, materializeSnapshot(damaged.manifest, bundleResolver(damaged.blocks)))).toThrow();
    expect(scratchIn(root)).toEqual([]);
    expect(existsSync(join(root, ".code-butler", "memory.sqlite"))).toBe(true);
    initialize(root);
  });
});
