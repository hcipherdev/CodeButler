// Tests compact MCP results: compactMemoryHit and compactTemporaryItem in src/mcp/memory-projection.ts as find_memories, search_project_memory, summarize_active_context and search_temporary_memory return them, detail "full", and the temporary-memory summary cap in src/deterministic/temporary.ts.
import { afterEach, describe, expect, it } from "vitest";

import { extractTemporaryMemories } from "../../src/deterministic/temporary.js";
import { registerProjectMemoryTools } from "../../src/mcp/tools.js";
import { compactMemory } from "../../src/mcp/search-response.js";
import { openMemoryStore, type MemoryStore } from "../../src/storage/store.js";
import type { TemporaryMemoryUpsertInput } from "../../src/types.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

type ToolCallback = (input: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;

const opened: Array<{ root: string; store: MemoryStore }> = [];
afterEach(() => {
  for (const { root, store } of opened.splice(0)) {
    store.close();
    cleanupTempDir(root);
  }
});

const NOW = new Date("2026-06-18T12:00:00.000Z");

function fixture() {
  const root = makeTempDir();
  const store = openMemoryStore(root);
  store.init();
  opened.push({ root, store });
  for (let index = 0; index < 5; index++) {
    store.addSourceWithChunks({
      source: { id: `talk-${index}`, type: "conversation", title: `Storage talk ${index}`, origin: "test", rawContent: "body" },
      chunks: [{ text: `We picked the bundled SQLite driver in session ${index}. `.repeat(30) }]
    });
  }
  const tools = new Map<string, ToolCallback>();
  const server = { registerTool: (name: string, _definition: unknown, callback: ToolCallback) => { tools.set(name, callback); } };
  registerProjectMemoryTools(server as never, store, { rootDir: root, now: () => NOW });
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const text = (await tools.get(name)!(input)).content[0]!.text;
    return { text, value: JSON.parse(text) };
  };
  return { root, store, call };
}

function rememberStorageDecision(store: MemoryStore) {
  const candidate = store.upsertMemoryCandidate({
    type: "decision",
    title: "Built-in SQLite storage",
    summary: "Use the bundled node:sqlite driver for local storage.",
    reason: `It ships with Node, so there is no native addon to build. ${"Packaging stays simple on every platform. ".repeat(30)}`,
    confidence: 0.95,
    evidence: Array.from({ length: 5 }, (_, index) => ({ sourceType: "conversation" as const, sourceId: `talk-${index}`, locator: `talk-${index}:chunk:0` })),
    relatedFiles: Array.from({ length: 10 }, (_, index) => `src/storage/file-${index}.ts`),
    dedupeKey: "sqlite-storage"
  });
  return store.promoteMemoryCandidate(candidate.id, "manual");
}

describe("compact memory hits", () => {
  it("returns the claim, an excerpted reason, capped files and evidence, and status, without citations or presentation", async () => {
    const { store, call } = fixture();
    const memory = rememberStorageDecision(store);

    const { value } = await call("find_memories", { query: "sqlite storage driver" });
    const hit = value.results[0];
    expect(hit).toMatchObject({
      id: memory.id,
      kind: "promoted",
      type: "decision",
      title: "Built-in SQLite storage",
      summary: "Use the bundled node:sqlite driver for local storage.",
      relatedFilesTotal: 10,
      evidenceTotal: 5,
      status: { lifecycle: "current", quality: "active", trust: "evidence_backed", since: expect.any(String) },
      match: { terms: 3, matched: 3 },
      reviewToken: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(hit.reason.length).toBeLessThan(700);
    expect(hit.reasonLength).toBe(memory.reason.length);
    expect(hit.relatedFiles).toHaveLength(8);
    expect(hit.evidence).toHaveLength(3);
    expect(hit.evidence[0]).toMatchObject({ sourceType: "conversation", sourceId: expect.stringMatching(/^talk-/), locator: expect.stringContaining(":chunk:0") });
    for (const key of ["citations", "presentation", "trust", "origin", "applicability", "scope", "dedupeKey", "subjectKey", "review", "applies", "layer"])
      expect(hit).not.toHaveProperty(key);
    expect(JSON.stringify(hit).length).toBeLessThan(2_000);
  });

  it("returns today's full shape with detail full, on both search tools", async () => {
    const { root, store, call } = fixture();
    rememberStorageDecision(store);
    const { createProjectMemoryToolHandlers } = await import("../../src/mcp/tools.js");
    const handlers = createProjectMemoryToolHandlers(store, { rootDir: root, now: () => NOW });

    const full = await call("find_memories", { query: "sqlite storage driver", detail: "full" });
    const raw = await handlers.find_memories({ query: "sqlite storage driver" });
    expect(full.value.results).toEqual(JSON.parse(JSON.stringify(raw.results.map(compactMemory))));
    expect(full.value.results[0]).toHaveProperty("citations");

    const compactSearch = await call("search_project_memory", { query: "sqlite storage driver" });
    const fullSearch = await call("search_project_memory", { query: "sqlite storage driver", detail: "full" });
    expect(compactSearch.value.memories[0]).not.toHaveProperty("citations");
    expect(fullSearch.value.memories[0]).toHaveProperty("citations");
    expect(compactSearch.value.results[0]).toMatchObject({ sourceId: expect.stringMatching(/^talk-/), chunkId: expect.any(String) });
    expect(compactSearch.value.results[0]).not.toHaveProperty("evidence");
    expect(compactSearch.value.results[0]).not.toHaveProperty("citations");
    expect(fullSearch.value.results[0]).toHaveProperty("evidence");
    expect(compactSearch.text.length).toBeLessThan(fullSearch.text.length);
  });

  it("shows applicability only when a scope limits where the memory holds", async () => {
    const { store, call } = fixture();
    const candidate = store.upsertMemoryCandidate({
      type: "constraint", title: "Signing on macOS", summary: "Notarize the desktop build before release.", reason: "Gatekeeper blocks unsigned apps.",
      confidence: 0.95, evidence: [{ sourceType: "conversation", sourceId: "talk-0", locator: "talk-0:chunk:0" }], relatedFiles: [], dedupeKey: "notarize",
      scope: { kind: "conditional", platforms: ["darwin"] }
    });
    store.promoteMemoryCandidate(candidate.id, "manual");

    const { value } = await call("find_memories", { query: "notarize desktop build", targetEnvironment: { platform: "win32" } });
    expect(value.results[0].applies).toMatchObject({ status: "mismatch", label: "macOS", reasons: expect.any(Array) });
  });

  it("hands agents a review token that resolve_memory_review accepts", async () => {
    const { store, call } = fixture();
    const memory = rememberStorageDecision(store);
    const { value } = await call("find_memories", { query: "sqlite storage driver" });
    const resolved = await call("resolve_memory_review", {
      memoryId: memory.id, category: "promoted", action: "discard", reason: "No longer accurate.", reviewToken: value.results[0].reviewToken
    });
    expect(resolved.value).toMatchObject({ memory: { id: memory.id } });
    expect(store.readMemory(memory.id)?.lifecycleStatus).not.toBe("current");
  });
});

describe("compact working context", () => {
  function temporary(index: number, input: Partial<TemporaryMemoryUpsertInput> = {}): TemporaryMemoryUpsertInput {
    const at = new Date(NOW.getTime() - (60 - index) * 60_000).toISOString();
    return {
      id: `temporary-${index}`,
      kind: index % 2 === 0 ? "task_state" : "recent_test",
      title: `Working note ${index}`,
      summary: `Step ${index}: continue wiring the cache for src/cache-${index}.ts. ${"More detail about the step. ".repeat(40)}`,
      details: "Full chunk text. ".repeat(200),
      relatedFiles: Array.from({ length: 7 }, (_, file) => `src/cache-${index}-${file}.ts`),
      evidence: [{ sourceType: "conversation", sourceId: "talk-0", locator: "talk-0:chunk:0" }],
      confidence: 0.85,
      createdAt: at,
      updatedAt: at,
      expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(),
      ...input
    };
  }

  it("keeps active context within its default budget, newest first, with compact items", async () => {
    const { store, call } = fixture();
    for (let index = 0; index < 40; index++) store.upsertTemporaryMemory(temporary(index));

    const { text, value } = await call("summarize_active_context", { limit: 100 });
    expect(text.length).toBeLessThanOrEqual(12_000);
    const items = [...value.groups.taskState, ...value.groups.recentTests];
    expect(items.length).toBeGreaterThan(0);
    expect(value.omitted.taskState + value.omitted.recentTests + items.length).toBe(40);
    expect(value.note).toContain("maxChars");
    expect(value.groups.taskState[0].id).toBe("temporary-38");
    expect(value.groups.recentTests[0].id).toBe("temporary-39");
    const item = value.groups.taskState[0];
    expect(item.summary.length).toBeLessThanOrEqual(301);
    expect(item.summaryLength).toBeGreaterThan(300);
    expect(item.relatedFiles).toHaveLength(5);
    expect(item.relatedFilesTotal).toBe(7);
    expect(item.evidence).toEqual({ sourceType: "conversation", sourceId: "talk-0", locator: "talk-0:chunk:0" });
    expect(item).not.toHaveProperty("details");
    expect(item).not.toHaveProperty("citations");

    const roomy = await call("summarize_active_context", { limit: 100, maxChars: 200_000 });
    expect(roomy.value).not.toHaveProperty("omitted");
    const full = await call("summarize_active_context", { limit: 100, detail: "full", maxChars: 200_000 });
    expect(full.value.groups.taskState[0].details).toContain("Full chunk text.");
  });

  it("returns compact search hits within budget", async () => {
    const { store, call } = fixture();
    for (let index = 0; index < 40; index++) store.upsertTemporaryMemory(temporary(index));
    const { text, value } = await call("search_temporary_memory", { query: "cache wiring", limit: 40 });
    expect(text.length).toBeLessThanOrEqual(12_000);
    expect(value.results.length).toBeGreaterThan(0);
    expect(value.results[0]).not.toHaveProperty("details");
    expect(value.omitted.results).toBeGreaterThan(0);
  });

  it("caps extracted summaries and keeps the chunk text only when the summary is cut", () => {
    const at = new Date(NOW.getTime() - 60_000).toISOString();
    const long = `Continue wiring the cache in src/cache.ts. ${"The watcher must not drop events while the index rebuilds. ".repeat(30)}`;
    const short = "Continue wiring the retry loop in src/retry.ts.";
    const extracted = extractTemporaryMemories([{
      sourceId: "talk-0",
      chunks: [{ text: long, chunkIndex: 0, metadata: { timestamp: at } }, { text: short, chunkIndex: 1, metadata: { timestamp: at } }]
    }] as never, { projectId: "project", now: NOW }).memories;

    const [cut, whole] = extracted;
    expect(cut!.summary.length).toBeLessThanOrEqual(601);
    expect(cut!.summary.endsWith("…")).toBe(true);
    expect(cut!.details).toBe(long.trim());
    expect(whole!.summary).toBe(short);
    expect(whole!.details).toBe("");
  });
});
