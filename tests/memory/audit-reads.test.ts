// Tests that auditMemoryQuality() (src/memory/quality.ts) and auditMemoryConflicts() (src/memory/conflicts.ts), planAutomaticPromotions() (src/memory/automatic-promotion.ts), planLayerRetention() (src/memory/layer-retention.ts) and a store listing read each file's commits once, that preloadRepositorySections() (src/memory/related-change.ts) reads repository changes in a few git calls, and candidatesPromotedTo() (src/memory/review-state.ts).
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadProjectConfig } from "../../src/config.js";
import { planAutomaticPromotions } from "../../src/memory/automatic-promotion.js";
import { auditMemoryConflicts } from "../../src/memory/conflicts.js";
import { planLayerRetention } from "../../src/memory/layer-retention.js";
import { auditMemoryQuality } from "../../src/memory/quality.js";
import { isRelevantChange, memoryAnchors, preloadRepositorySections } from "../../src/memory/related-change.js";
import { rememberProjectMemory } from "../../src/memory/remember.js";
import { candidatesPromotedTo } from "../../src/memory/review-state.js";
import { withReadCache } from "../../src/retrieval/read-cache.js";
import { openConfiguredMemoryStore } from "../../src/storage/open-configured-store.js";
import type { MemoryStore } from "../../src/storage/store.js";
import type { CommitRecord } from "../../src/types.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, execFileSync: vi.fn(original.execFileSync) };
});

const FILE_COUNT = 6;
const MISSING_COMMIT = "1".repeat(40);
const CUT_OFF_DIFF = "diff --git a/other.ts b/other.ts\n--- a/other.ts\n+++ b/other.ts\n@@ -1 +1 @@\n-a\n+b\n[diff truncated at 12000 chars]";
const relatedFiles = Array.from({ length: FILE_COUNT }, (_, index) => `src/part${index}.ts`);
const temporaryFolders: string[] = [];
const temporaryFolder = () => { const folder = makeTempDir(); temporaryFolders.push(folder); return folder; };

beforeEach(() => { vi.stubEnv("CODE_BUTLER_HOME", temporaryFolder()); });
afterEach(() => { vi.unstubAllEnvs(); temporaryFolders.splice(0).forEach(cleanupTempDir); });

function withStore<T>(root: string, work: (store: MemoryStore) => T): T {
  const store = openConfiguredMemoryStore(root);
  try { store.init(); return work(store); } finally { store.close(); }
}

/** A repository whose commits each change `retryLimit` in every related file; returns their hashes. */
function repository(commitCount: number): { root: string; hashes: string[] } {
  const root = temporaryFolder();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: root, encoding: "utf8" }).trim();
  mkdirSync(join(root, "src"));
  git("init", "-q");
  const hashes = Array.from({ length: commitCount }, (_, revision) => {
    for (const file of relatedFiles) writeFileSync(join(root, file), `export const retryLimit = ${revision};\n`);
    git("add", "src"); git("commit", "-qm", `Revision ${revision}`);
    return git("rev-parse", "HEAD");
  });
  return { root, hashes };
}

function cutOffCommit(hash: string, day: number): CommitRecord {
  return { hash, authorName: "T", authorEmail: "t@example.com", authoredAt: `2026-10-${String(day).padStart(2, "0")}T00:00:00.000Z`,
    message: `Commit ${hash}`, changedFiles: relatedFiles, diffSummary: CUT_OFF_DIFF };
}

function addMemories(store: MemoryStore, count: number, evidenceHash: string): void {
  for (let index = 0; index < count; index += 1) {
    store.upsertMemoryCandidate({
      type: "decision", title: `Keep \`retryLimit\` rule ${index}`, summary: `The \`retryLimit\` value for case ${index} is fixed.`,
      reason: "Chosen during review.", confidence: 0.9, evidence: [{ sourceType: "commit", sourceId: evidenceHash }], relatedFiles, dedupeKey: `rule-${index}`
    });
  }
}

const gitReads = () => vi.mocked(execFileSync).mock.calls.filter(([, args]) => ["show", "cat-file"].includes((args as string[])[0]!)).length;

describe("audit reads", () => {
  const passes: Array<[string, (store: MemoryStore, root: string) => unknown]> = [
    ["quality audit", (store) => auditMemoryQuality(store, { fix: true })],
    ["conflict audit", (store) => auditMemoryConflicts(store, { fix: true })],
    ["promotion plan", (store, root) => planAutomaticPromotions(store, loadProjectConfig(root), { automatic: { enabled: true } })],
    ["retention plan", (store, root) => planLayerRetention(store, loadProjectConfig(root), { layers: { enabled: true } })],
    ["candidate listing", (store) => store.listMemoryCandidates({ qualityStatus: "all", limit: null })],
    ["memory listing", (store) => store.listMemories({ qualityStatus: "all", limit: null })]
  ];
  it.each(passes)("searches commits once per file in the %s, however many memories name it", (_, pass) => {
    const root = temporaryFolder();
    withStore(root, (store) => {
      store.addCommit(cutOffCommit("evidence", 1));
      addMemories(store, 12, "evidence");
      for (let index = 0; index < 12; index += 1) rememberProjectMemory(store, { type: "decision", text: `Subsystem ${index} owns its own retry policy.` });
      store.db.prepare("update memories set related_files_json = ?").run(JSON.stringify(relatedFiles));
      const findCommits = vi.spyOn(store, "findCommits");
      pass(store, root);
      expect(findCommits.mock.calls.length).toBeGreaterThan(0);
      expect(findCommits.mock.calls.length).toBeLessThanOrEqual(FILE_COUNT);
    });
  });
});

describe("preloadRepositorySections", () => {
  it("gives the same answers as reading on demand, and treats a missing commit as relevant", () => {
    const { root, hashes } = repository(3);
    const namesTheChange = memoryAnchors({ title: "Keep `retryLimit`", summary: "It is fixed.", relatedFiles });
    const namesSomethingElse = memoryAnchors({ title: "Pricing uses `monthlyPlan`", summary: "Plans are monthly.", relatedFiles });
    withStore(root, (store) => {
      hashes.forEach((hash, index) => store.addCommit(cutOffCommit(hash, index + 1)));
      store.addCommit(cutOffCommit(MISSING_COMMIT, 9));
      store.db.prepare(`insert into memory_candidates (id, type, title, summary, reason, confidence, evidence_json, related_files_json, dedupe_key, evidence_signature, promotion_state, created_at, updated_at)
        values ('raw', 'decision', 't', 's', 'r', 0.5, '[]', ?, 'raw', 'raw', 'candidate', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`).run(JSON.stringify(relatedFiles));
      withReadCache(() => {
        vi.mocked(execFileSync).mockClear();
        preloadRepositorySections(store);
        // One call finds the commits this repository has, one reads all of their changes.
        expect(gitReads()).toBe(2);
        for (const file of relatedFiles) {
          for (const hash of hashes) {
            expect(isRelevantChange(store, store.readCommit(hash)!, file, namesTheChange)).toBe(true);
            expect(isRelevantChange(store, store.readCommit(hash)!, file, namesSomethingElse)).toBe(false);
          }
          expect(isRelevantChange(store, store.readCommit(MISSING_COMMIT)!, file, namesSomethingElse)).toBe(true);
        }
        expect(gitReads()).toBe(2);
      });
    });
  });
});

describe("candidatesPromotedTo", () => {
  it("returns the same candidates, newest first, with and without a read cache", () => {
    withStore(temporaryFolder(), (store) => {
      const memoryId = rememberProjectMemory(store, { type: "decision", text: "The queue keeps its own retry policy." }).memory!.id;
      const otherId = rememberProjectMemory(store, { type: "decision", text: "The importer runs in a separate process." }).memory!.id;
      addMemories(store, 2, "evidence");
      const added = store.db.prepare("select id from memory_candidates where promoted_memory_id is null order by id").all() as Array<{ id: string }>;
      added.forEach(({ id }, index) => store.db.prepare("update memory_candidates set promoted_memory_id = ?, updated_at = ? where id = ?")
        .run(memoryId, `2099-01-0${index + 1}T00:00:00.000Z`, id));
      const uncached = candidatesPromotedTo(store, memoryId);
      expect(uncached).toHaveLength(3);
      expect(uncached.slice(0, 2)).toEqual(added.map(({ id }) => id).reverse());
      withReadCache(() => {
        expect(candidatesPromotedTo(store, memoryId)).toEqual(uncached);
        expect(candidatesPromotedTo(store, otherId)).toHaveLength(1);
        expect(candidatesPromotedTo(store, "unknown")).toEqual([]);
      });
    });
  });
});
