// Tests word-ranked memory search: rankMemoryWords in src/search/memory-text-index.ts and the canonical in-memory index in src/storage/memory-word-index.ts, through store.searchMemoryLayer and store.listMemories.
import { afterEach, describe, expect, it } from "vitest";

import { openMemoryStore, type MemoryStore } from "../../src/storage/store.js";
import type { MemoryType } from "../../src/types.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const opened: Array<{ root: string; store: MemoryStore }> = [];
afterEach(() => {
  for (const { root, store } of opened.splice(0)) {
    store.close();
    cleanupTempDir(root);
  }
});

function openStore(): MemoryStore {
  const root = makeTempDir();
  const store = openMemoryStore(root);
  store.init();
  opened.push({ root, store });
  store.addSourceWithChunks({ source: { id: "talk", type: "conversation", title: "Talk", origin: "test", rawContent: "body" }, chunks: [{ text: "We discussed it." }] });
  return store;
}

function remember(store: MemoryStore, memory: { title: string; summary: string; reason?: string; files?: string[]; type?: MemoryType; candidate?: boolean }): string {
  const candidate = store.upsertMemoryCandidate({
    type: memory.type ?? "decision",
    title: memory.title,
    summary: memory.summary,
    reason: memory.reason ?? "Recorded for the test.",
    confidence: 0.99,
    evidence: [{ sourceType: "conversation", sourceId: "talk", locator: "talk:chunk:0" }],
    relatedFiles: memory.files ?? [],
    dedupeKey: memory.title
  });
  return memory.candidate ? candidate.id : store.promoteMemoryCandidate(candidate.id, "manual").id;
}

const titlesFor = (store: MemoryStore, query: string) =>
  store.searchMemoryLayer({ query, match: "terms", qualityStatus: "all", limit: 10 }).map((memory) => memory.title);

describe("word-ranked memory search", () => {
  it("ranks the memory holding the rare query word first and ignores substrings inside other words", () => {
    const store = openStore();
    remember(store, { title: "Project rules stay out of Git", summary: "Rules are stored locally because the user chose cloud sync for project memory." });
    remember(store, { title: "Built-in SQLite storage", summary: "Use the bundled SQLite driver for local storage of project memory." });
    remember(store, { title: "Memory layers", summary: "Project memory lives in core, device and branch layers." });

    expect(titlesFor(store, "why do we use SQLite for local storage")[0]).toBe("Built-in SQLite storage");
    // "use" is a word of its own, not the start of "user" or "because".
    expect(titlesFor(store, "use")).toEqual(["Built-in SQLite storage"]);
  });

  it("matches word forms through stemming and reports how many query terms each memory matched", () => {
    const store = openStore();
    remember(store, { title: "Schema upgrades lock first", summary: "Every migration takes an immediate write lock." });
    remember(store, { title: "Unrelated", summary: "The watcher polls every thirty seconds." });

    const results = store.searchMemoryLayer({ query: "migrating locks", match: "terms", qualityStatus: "all", limit: 10 });
    expect(results.map((memory) => memory.title)).toEqual(["Schema upgrades lock first"]);
    expect(results[0]!.match).toEqual({ terms: 2, matched: 2 });
  });

  it("weights titles and related files above reasons", () => {
    const store = openStore();
    remember(store, { title: "Watcher interval", summary: "The watcher syncs regularly.", reason: "Battery drain from cursor polling." });
    remember(store, { title: "Extraction cursor", summary: "A cursor records processed messages.", files: ["src/extract/cursor.ts"] });

    expect(titlesFor(store, "cursor")).toEqual(["Extraction cursor", "Watcher interval"]);
    expect(titlesFor(store, "src/extract/cursor.ts")[0]).toBe("Extraction cursor");
  });

  it("falls back to substring matching for terms the word index cannot split, such as CJK runs and path fragments", () => {
    const store = openStore();
    remember(store, { title: "中文搜索支持", summary: "Commit messages may be written in Chinese and must be searchable." });
    remember(store, { title: "Credential files are skipped", summary: "Secrets are never indexed.", files: ["src/sources/sensitive-path.ts"] });
    remember(store, { title: "Other", summary: "Nothing relevant here." });

    expect(titlesFor(store, "中文搜索")).toEqual(["中文搜索支持"]);
    expect(titlesFor(store, "sensitive-pa")).toEqual(["Credential files are skipped"]);
  });

  it("keeps promoted memories ahead of candidates", () => {
    const store = openStore();
    remember(store, { title: "Candidate about tokens", summary: "Tokens tokens tokens rotate.", candidate: true });
    remember(store, { title: "Promoted note", summary: "Refresh tokens rotate after use." });

    const results = store.searchMemoryLayer({ query: "tokens rotate", match: "terms", qualityStatus: "all", limit: 10 });
    expect(results.map((memory) => [memory.kind, memory.title])).toEqual([["promoted", "Promoted note"], ["candidate", "Candidate about tokens"]]);
  });

  it("follows writes that bypass the store, including deletes", () => {
    const store = openStore();
    const id = remember(store, { title: "Original title", summary: "Plain words." });
    expect(titlesFor(store, "original")).toEqual(["Original title"]);

    store.db.prepare("update memories set title = ? where id = ?").run("Renamed gadget", id);
    expect(titlesFor(store, "gadget")).toEqual(["Renamed gadget"]);
    expect(titlesFor(store, "original")).toEqual([]);

    remember(store, { title: "Second gadget", summary: "Also plain." });
    expect(titlesFor(store, "gadget").sort()).toEqual(["Renamed gadget", "Second gadget"]);

    // A raw delete like a cloud merge's; the linked candidate row would otherwise block it.
    store.db.exec("pragma foreign_keys = off");
    store.db.prepare("delete from memories where id = ?").run(id);
    store.db.exec("pragma foreign_keys = on");
    expect(titlesFor(store, "gadget")).toEqual(["Second gadget"]);
  });

  it("rebuilds after the change journal is reset, as privacy maintenance does", () => {
    const store = openStore();
    const id = remember(store, { title: "Before reset", summary: "Plain words." });
    expect(titlesFor(store, "reset")).toEqual(["Before reset"]);

    store.db.prepare("update memories set title = ? where id = ?").run("Scrubbed widget", id);
    store.db.exec("delete from retrieval_changes; update retrieval_identity set id = 'after-reset'");
    remember(store, { title: "Later memory", summary: "Written after the reset." });

    expect(titlesFor(store, "widget")).toEqual(["Scrubbed widget"]);
    expect(titlesFor(store, "reset")).toEqual(["Later memory"]);
  });

  it("forgets rows a rolled-back transaction changed", () => {
    const store = openStore();
    const id = remember(store, { title: "Stable title", summary: "Plain words." });
    expect(titlesFor(store, "stable")).toEqual(["Stable title"]);

    store.db.exec("begin");
    store.db.prepare("update memories set title = ? where id = ?").run("Transient gizmo", id);
    expect(titlesFor(store, "gizmo")).toEqual(["Transient gizmo"]);
    store.db.exec("rollback");

    expect(titlesFor(store, "gizmo")).toEqual([]);
    expect(titlesFor(store, "stable")).toEqual(["Stable title"]);
    remember(store, { title: "Another stable entry", summary: "Written after the rollback." });
    expect(titlesFor(store, "stable").sort()).toEqual(["Another stable entry", "Stable title"]);
  });

  it("leaves phrase mode as an exact substring match", () => {
    const store = openStore();
    remember(store, { title: "Search as you type", summary: "The desktop filter matches partial words." });
    expect(store.listMemories({ query: "partial wor", qualityStatus: "all" }).map((memory) => memory.title)).toEqual(["Search as you type"]);
    expect(store.listMemories({ query: "words partial", qualityStatus: "all" })).toEqual([]);
  });
});
