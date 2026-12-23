// Tests applySnapshot() and recoverApply() in src/cloud/snapshot.ts: the files a restore replaces are kept as copies the journal only names, and an interrupted restore puts them back. Covers atomicCopy() in src/cloud/state.ts.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applySnapshot, bundleResolver, captureSnapshot, materializeSnapshot, recoverApply } from "../../src/cloud/snapshot.js";
import { atomicCopy, atomicJson, stateDirectory } from "../../src/cloud/state.js";
import { rememberProjectMemory } from "../../src/memory/remember.js";
import { openConfiguredMemoryStore } from "../../src/storage/open-configured-store.js";
import type { MemoryStore } from "../../src/storage/store.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const temporaryFolders: string[] = [];
const temporaryFolder = () => { const folder = makeTempDir(); temporaryFolders.push(folder); return folder; };
beforeEach(() => { vi.stubEnv("CODE_BUTLER_HOME", temporaryFolder()); });
afterEach(() => { vi.unstubAllEnvs(); temporaryFolders.splice(0).forEach(cleanupTempDir); });

function withStore<T>(root: string, work: (store: MemoryStore) => T): T {
  const store = openConfiguredMemoryStore(root);
  try { store.init(); return work(store); } finally { store.close(); }
}
function projectRemembering(text: string): string {
  const root = temporaryFolder();
  withStore(root, (store) => rememberProjectMemory(store, { type: "decision", text }));
  mkdirSync(stateDirectory(root), { recursive: true });
  return root;
}
const summaries = (root: string) => withStore(root, (store) => store.listMemories({ qualityStatus: "all", limit: null }).map((memory) => memory.summary));
const databasePath = (root: string) => join(root, ".code-butler", "memory.sqlite");
const recoveryPath = (root: string) => join(stateDirectory(root), "recovery.json");
const journalPath = (root: string) => join(stateDirectory(root), "apply-journal.json");
const savedFolders = (root: string) => readdirSync(stateDirectory(root)).filter((name) => name.startsWith("replaced-"));

async function restore(from: string, onto: string): Promise<void> {
  const captured = await captureSnapshot(from, randomUUID(), 0);
  applySnapshot(onto, materializeSnapshot(captured.snapshot, bundleResolver(captured.blocks)));
}

/** A project restored from another one, then left as a crash between removing and writing files would leave it. */
async function interruptedRestore(): Promise<string> {
  const cloud = projectRemembering("The cloud keeps its own retry policy."), local = projectRemembering("The local queue runs offline.");
  await restore(cloud, local);
  atomicJson(journalPath(local), JSON.parse(readFileSync(recoveryPath(local), "utf8")));
  writeFileSync(databasePath(local), "partial");
  return local;
}

describe("restore journal", () => {
  it("names the replaced files instead of holding their contents, so a database of any size can be restored", async () => {
    const cloud = projectRemembering("The cloud keeps its own retry policy."), local = projectRemembering("The local queue runs offline.");
    await restore(cloud, local);
    expect(summaries(local)).toEqual(summaries(cloud));
    expect(existsSync(journalPath(local))).toBe(false);
    const recovery = JSON.parse(readFileSync(recoveryPath(local), "utf8"));
    expect(recovery.files.map((file: { path: string }) => file.path)).toContain("memory.sqlite");
    expect(recovery.files.every((file: object) => !("data" in file))).toBe(true);
    expect(statSync(recoveryPath(local)).size).toBeLessThan(statSync(databasePath(local)).size / 10);
    expect(savedFolders(local)).toEqual([recovery.saved]);
    expect(existsSync(join(stateDirectory(local), recovery.saved, "memory.sqlite"))).toBe(true);
  });

  it("keeps only the files the last restore replaced", async () => {
    const cloud = projectRemembering("The cloud keeps its own retry policy."), local = projectRemembering("The local queue runs offline.");
    await restore(cloud, local);
    const [first] = savedFolders(local);
    await restore(cloud, local);
    expect(savedFolders(local)).toHaveLength(1);
    expect(savedFolders(local)).not.toContain(first);
  });

  it("puts the replaced files back after an interruption", async () => {
    const local = await interruptedRestore();
    recoverApply(local);
    expect(summaries(local).join()).toContain("local queue");
    expect(existsSync(journalPath(local))).toBe(false);
  });

  it("still recovers a journal from an older version, which holds the contents as text", async () => {
    const local = projectRemembering("The local queue runs offline.");
    const original = readFileSync(databasePath(local)).toString("base64");
    atomicJson(journalPath(local), { files: [{ path: "memory.sqlite", data: original }], incoming: ["memory.sqlite"] });
    writeFileSync(databasePath(local), "partial");
    recoverApply(local);
    expect(summaries(local).join()).toContain("local queue");
  });

  it("changes nothing when a saved copy is missing or the journal names another folder", async () => {
    const local = await interruptedRestore();
    rmSync(join(stateDirectory(local), savedFolders(local)[0]!, "memory.sqlite"));
    expect(() => recoverApply(local)).toThrow("missing its copy of memory.sqlite");
    expect(readFileSync(databasePath(local), "utf8")).toBe("partial");
    atomicJson(journalPath(local), { saved: "../elsewhere", files: [{ path: "memory.sqlite" }], incoming: ["memory.sqlite"] });
    expect(() => recoverApply(local)).toThrow("Invalid restore journal");
    expect(existsSync(journalPath(local))).toBe(true);
  });
});

describe("atomicCopy", () => {
  it("replaces the target, and leaves it and the folder alone when the source is missing", () => {
    const folder = temporaryFolder(), source = join(folder, "source"), target = join(folder, "nested", "target");
    writeFileSync(source, "first"); atomicCopy(source, target);
    writeFileSync(source, "second"); atomicCopy(source, target);
    expect(readFileSync(target, "utf8")).toBe("second");
    expect(() => atomicCopy(join(folder, "absent"), target)).toThrow();
    expect(readFileSync(target, "utf8")).toBe("second");
    expect(readdirSync(join(folder, "nested"))).toEqual(["target"]);
  });
});
