// Tests the maxChars budgets of the summarize_project_brief and summarize_recent_activity MCP tools (shapeProjectBrief and shapeRecentActivity in src/mcp/search-response.ts), and the brief's importance order (selectSummaryMemories in src/project-summary/memory-sections.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureProjectConfig, loadProjectConfig } from "../../src/config.js";
import { registerProjectMemoryTools } from "../../src/mcp/tools.js";
import { rememberProjectMemory } from "../../src/memory/remember.js";
import { resolveMemoryReview } from "../../src/memory/review.js";
import { recordMemoryAttention } from "../../src/memory/usage.js";
import { shapeProjectBrief } from "../../src/mcp/search-response.js";
import { refreshProjectSummary } from "../../src/project-summary/service.js";
import { openMemoryStore, type MemoryStore } from "../../src/storage/store.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

type ToolCallback = (input: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;

const stores: MemoryStore[] = [];
const roots: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) cleanupTempDir(root);
});

function fixture() {
  const rootDir = makeTempDir();
  roots.push(rootDir);
  writeFileSync(join(rootDir, "README.md"), "# Budget project\n");
  ensureProjectConfig(rootDir);
  const store = openMemoryStore(rootDir);
  store.init();
  stores.push(store);
  return { rootDir, store };
}

/** Calls tools through their real MCP registration, which is where the budgets apply. */
function registeredTools(store: MemoryStore, rootDir: string, now?: () => Date) {
  const tools = new Map<string, ToolCallback>();
  const server = { registerTool: (name: string, _definition: unknown, callback: ToolCallback) => { tools.set(name, callback); } };
  registerProjectMemoryTools(server as never, store, { rootDir, ...(now ? { now } : {}) });
  return async (name: string, input: Record<string, unknown> = {}) => {
    const text = (await tools.get(name)!(input)).content[0]!.text;
    return { text, value: JSON.parse(text) };
  };
}

describe("MCP response budgets", () => {
  it("keeps the brief within budget with the most important decisions and constraints, freshness metadata and whole rule catalogs", async () => {
    const { rootDir, store } = fixture();
    const decisionIds: string[] = [];
    for (let index = 0; index < 300; index++) {
      const decision = rememberProjectMemory(store, { type: "decision", text: `Use recorded project choice ${index} for the release pipeline and keep its rationale beside the memory.`, scope: { kind: "project" } }).memory!;
      const constraint = rememberProjectMemory(store, { type: "constraint", text: `Never skip recorded safeguard ${index} for the release pipeline when packaging installers.`, scope: { kind: "project" } }).memory!;
      const validFrom = new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
      store.db.prepare("update memories set valid_from=? where id in (?, ?)").run(validFrom, decision.id, constraint.id);
      decisionIds.push(decision.id);
    }
    // An old decision an AI review validated leads; an old one agents keep using comes next; then the newest.
    const verifiedId = decisionIds[3]!;
    const verified = store.readMemorySearchResultsByIds([verifiedId], { lifecycleStatus: "current" })[0]!;
    resolveMemoryReview(store, { memoryId: verifiedId, category: "promoted", action: "verify", reason: "Confirmed by an AI review",
      reviewToken: verified.reviewToken! }, "ai");
    recordMemoryAttention(store, { category: "promoted", id: decisionIds[5]!, layer: "core" }, "used", "2026-12-01");
    await refreshProjectSummary(store, loadProjectConfig(rootDir), { generator: { generate: async () => "## What this is\nA project with a long memory." } });

    const fullFile = readFileSync(join(rootDir, ".code-butler", "project-summary.md"), "utf8");
    expect(fullFile.length).toBeGreaterThan(40_000);
    expect(fullFile).toContain("choice 0 for");
    expect(fullFile).not.toContain("Applicability not established");
    const order = ["choice 3 for", "choice 5 for", "choice 299 for", "choice 298 for", "choice 0 for"].map((text) => fullFile.indexOf(text));
    expect(order).toEqual([...order].sort((left, right) => left - right));

    const call = registeredTools(store, rootDir);
    const brief = await call("summarize_project_brief");
    expect(brief.text.length).toBeLessThanOrEqual(12_000);
    expect(brief.value.summary).toContain("A project with a long memory.");
    expect(brief.value.summary).toContain("choice 3 for");
    expect(brief.value.summary).toContain("choice 5 for");
    expect(brief.value.summary).toContain("choice 299 for");
    expect(brief.value.summary).toContain("safeguard 299 for");
    expect(brief.value.summary).not.toContain("choice 0 for");
    expect(brief.value.summary).toContain("most important are listed first");
    const kept = 300 - brief.value.summaryOmitted.decisions;
    expect([15, 8, 4]).toContain(kept);
    expect(brief.value.summaryOmitted).toEqual({ decisions: 300 - kept, constraints: 300 - kept });
    expect(brief.value.summary).toContain('use find_memories { type: "decision", query }');
    expect(brief.value.summary).toContain('use find_memories { type: "constraint", query }');
    expect(brief.value.meta).toMatchObject({ lastGeneratedAt: expect.any(String), fingerprint: expect.any(String) });
    expect(brief.value.meta).not.toHaveProperty("inputDigest");
    expect(brief.value.meta).not.toHaveProperty("repositoryInputs");

    // A larger budget keeps more; a tighter one keeps fewer bullets but never trims rules or guidance.
    const wide = await call("summarize_project_brief", { maxChars: 40_000 });
    expect(wide.value.summaryOmitted).toEqual({ decisions: 285, constraints: 285 });
    const tight = await call("summarize_project_brief", { maxChars: 6_000 });
    expect(tight.text.length).toBeLessThanOrEqual(6_000);
    expect(tight.value.summaryOmitted.decisions).toBeGreaterThan(300 - kept);
    expect(tight.value.globalRules).toEqual(brief.value.globalRules);
    expect(tight.value.projectRules).toEqual(brief.value.projectRules);
    expect(tight.value.agentGuidance).toEqual(brief.value.agentGuidance);
  }, 120_000);

  it("keeps the head of each section by default when rule catalogs alone exceed the budget", () => {
    const bullets = (label: string) => Array.from({ length: 30 }, (_, index) => `- ${label} ${index}`).join("\n");
    const brief = {
      summary: `# Project summary\n\n## Key decisions\n${bullets("decision")}\n\n## Project constraints\n${bullets("constraint")}\n`,
      globalRules: { catalog: "rule text ".repeat(1_500) }
    };
    const byDefault = shapeProjectBrief(brief, undefined);
    expect(byDefault.summaryOmitted).toEqual({ decisions: 26, constraints: 26 });
    expect(byDefault.summary).toContain("- decision 3");
    expect(byDefault.note).toContain("maxChars");
    const explicit = shapeProjectBrief(brief, 12_000);
    expect(explicit.summaryOmitted).toEqual({ decisions: 30, constraints: 30 });
  });

  it("leaves a small brief whole apart from internal change-tracking metadata", async () => {
    const { rootDir, store } = fixture();
    rememberProjectMemory(store, { type: "decision", text: "Use local project storage.", scope: { kind: "project" } });
    await refreshProjectSummary(store, loadProjectConfig(rootDir), { generator: { generate: async () => "## What this is\nA small project." } });
    const brief = await registeredTools(store, rootDir)("summarize_project_brief");
    expect(brief.value.summary).toBe(readFileSync(join(rootDir, ".code-butler", "project-summary.md"), "utf8"));
    expect(brief.value).not.toHaveProperty("summaryOmitted");
    expect(brief.value.meta).not.toHaveProperty("inputDigest");
  });

  it("keeps recent activity within budget with chunk excerpts, short diffs and the newest items", async () => {
    const { rootDir, store } = fixture();
    const longChunk = "We chose to rebuild the sync index because stale entries survived restarts. ".repeat(200);
    for (let index = 0; index < 20; index++) {
      const sourceId = store.addSourceWithChunks({
        source: { id: `conversation-${index}`, type: "conversation", title: `session-${index}.jsonl`, origin: "codex", rawContent: longChunk,
          metadata: { timestamp: `2026-06-18T${String(index).padStart(2, "0")}:00:00.000Z` } },
        chunks: Array.from({ length: 5 }, () => ({ text: longChunk, metadata: { role: "assistant", cwd: "/private/project", filePath: "/private/session.jsonl" } }))
      });
      store.db.prepare("update sources set created_at = ? where id = ?").run(`2026-06-18T${String(index).padStart(2, "0")}:00:00.000Z`, sourceId);
      store.addCommit({ hash: `commit${index}`, authorName: "Test User", authorEmail: "test@example.com", authoredAt: `2026-06-18T${String(index).padStart(2, "0")}:30:00.000Z`,
        message: `Rebuild sync index step ${index}`, changedFiles: ["src/sync.ts"], diffSummary: "+ rebuild the index\n".repeat(500) });
    }

    const call = registeredTools(store, rootDir, () => new Date("2026-06-18T23:00:00.000Z"));
    const recent = await call("summarize_recent_activity", { since: "2026-06-18T00:00:00.000Z", until: "2026-06-18T23:59:59.000Z", includeWorkingTree: false });
    expect(recent.text.length).toBeLessThanOrEqual(40_000);
    expect(recent.value.conversations[0].sourceId).toBe("conversation-19");
    expect(recent.value.commits[0].hash).toBe("commit19");
    const firstChunk = recent.value.conversations[0].chunks[0];
    expect(firstChunk).toMatchObject({ excerpted: true, textLength: longChunk.length });
    expect(firstChunk.text.length).toBeLessThan(700);
    expect(firstChunk.metadata).toEqual({ role: "assistant" });
    expect(recent.value.commits[0]).toMatchObject({ diffTruncated: true });
    expect(recent.value.readMore).toContain("read_memory_source");
    expect(recent.value.summary.length).toBeGreaterThan(0);

    const tight = await call("summarize_recent_activity", { since: "2026-06-18T00:00:00.000Z", until: "2026-06-18T23:59:59.000Z", includeWorkingTree: false, maxChars: 10_000 });
    expect(tight.text.length).toBeLessThanOrEqual(10_000);
    expect(tight.value.omitted.conversations + tight.value.omitted.commits).toBeGreaterThan(0);
    expect(tight.value.conversations[0].sourceId).toBe("conversation-19");
  });
});
