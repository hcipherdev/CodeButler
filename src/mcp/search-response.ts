import { parseQueryTerms } from "../search/query-terms.js";
import { excerptText } from "./excerpt.js";
import type { MemorySearchResult, SearchResult, TemporaryMemory } from "../types.js";
import { compactMemoryHit, compactTemporaryItem, type CompactMemoryHit, type CompactTemporaryItem, type ResponseDetail } from "./memory-projection.js";
import type { ActiveContextSummary, RecentActivitySummary } from "./tools.js";

// Agent clients reject or spill tool output past roughly 25k tokens; stay well under it.
export const DEFAULT_SEARCH_MAX_CHARS = 40_000;
export { excerptText };
/** Working context and the brief are read at the start of a turn, so they stay small by default. */
export const DEFAULT_CONTEXT_MAX_CHARS = 12_000;
const OMISSION_RESERVE = 400;

/** Drops presentation copies that repeat the summary or title verbatim. */
export function compactMemory(memory: MemorySearchResult): MemorySearchResult {
  const compact = { ...memory };
  if (compact.statement && compact.statement.text === compact.summary) {
    const { text: _text, ...statement } = compact.statement;
    compact.statement = statement as typeof compact.statement;
  }
  if (compact.presentation) {
    const { text, headline, ...presentation } = compact.presentation;
    compact.presentation = {
      ...presentation,
      ...(text === compact.summary ? {} : { text }),
      ...(headline === compact.title ? {} : { headline })
    } as typeof compact.presentation;
  }
  return compact;
}

/**
 * A raw hit with its text excerpted around the query. Compact hits also leave out `evidence` and
 * `citations`, which only restate the hit's own source and chunk.
 */
export function compactRawResult(
  result: SearchResult,
  terms: string[],
  detail: ResponseDetail | undefined = "full"
): Omit<SearchResult, "trust" | "evidence"> & { evidence?: SearchResult["evidence"]; textLength?: number; excerpted?: true } {
  const { trust: _trust, evidence, citations, ...rest } = result;
  const kept = detail === "full" ? { ...rest, evidence, ...(citations === undefined ? {} : { citations }) } : rest;
  const excerpt = excerptText(result.text, terms);
  return excerpt.excerpted ? { ...kept, text: excerpt.text, textLength: result.text.length, excerpted: true } : kept;
}

const BUDGET_NOTE = "Some hits were left out to stay within maxChars. Use a smaller limit, raise maxChars, or read one hit in full with read_memory_source { sourceId, chunkId }.";
const PARTIAL_NOTE = "Memories matching fewer than half of the query terms were left out; find_memories lists them ranked.";

/**
 * Removes trailing items, taking turns across the listed keys so no list is emptied
 * just because it comes first, until the serialized response fits. Callers serialize
 * compactly, so these lengths are the final sizes.
 */
export function fitToBudget<T extends Record<string, unknown>>(
  value: T,
  dropOrder: Array<keyof T & string>,
  maxChars: number,
  omitted: Record<string, number> = {},
  budgetNote = BUDGET_NOTE
): T {
  const notes = omitted.partialMemories ? [PARTIAL_NOTE] : [];
  let size = JSON.stringify(value).length;
  if (size > maxChars) {
    const lists = new Map(dropOrder.map((key) => [key, [...(value[key] as unknown[])]]));
    let dropped = true;
    while (dropped && size > maxChars - OMISSION_RESERVE) {
      dropped = false;
      for (const [key, items] of lists) {
        if (items.length === 0 || size <= maxChars - OMISSION_RESERVE) continue;
        size -= JSON.stringify(items.pop()).length + 1;
        omitted[key] = (omitted[key] ?? 0) + 1;
        dropped = true;
      }
    }
    value = { ...value, ...Object.fromEntries(lists) };
    notes.push(budgetNote);
  }
  return notes.length === 0 ? value : { ...value, omitted, note: notes.join(" ") };
}

/** In a mixed response, a memory sharing one word of a long query is noise next to raw hits. */
function coversEnoughTerms(memory: MemorySearchResult): boolean {
  return !memory.match || memory.match.matched >= Math.ceil(memory.match.terms / 2);
}

type ShapedHit = MemorySearchResult | CompactMemoryHit;
type Omission = { omitted?: Record<string, number>; note?: string };

function shapeMemoryHits(memories: MemorySearchResult[], terms: string[], detail: ResponseDetail | undefined): ShapedHit[] {
  return detail === "full" ? memories.map(compactMemory) : memories.map((memory) => compactMemoryHit(memory, terms));
}

export function shapeSearchProjectMemory<T extends { memories: MemorySearchResult[]; results: SearchResult[] }>(
  value: T,
  input: { query: string; maxChars?: number | undefined; detail?: ResponseDetail | undefined }
): Omit<T, "memories"> & { memories: ShapedHit[] } & Omission {
  const terms = parseQueryTerms(input.query);
  const memories = value.memories.filter(coversEnoughTerms);
  const partialMemories = value.memories.length - memories.length;
  const shaped = { ...value, memories: shapeMemoryHits(memories, terms, input.detail), results: value.results.map((result) => compactRawResult(result, terms, input.detail ?? "compact")) };
  return fitToBudget(shaped, ["results", "memories"], input.maxChars ?? DEFAULT_SEARCH_MAX_CHARS, partialMemories ? { partialMemories } : {});
}

export function shapeFindMemories<T extends { results: MemorySearchResult[] }>(
  value: T,
  input: { query?: string | undefined; maxChars?: number | undefined; detail?: ResponseDetail | undefined } = {}
): Omit<T, "results"> & { results: ShapedHit[] } & Omission {
  const results = shapeMemoryHits(value.results, parseQueryTerms(input.query), input.detail);
  return fitToBudget({ ...value, results }, ["results"], input.maxChars ?? DEFAULT_SEARCH_MAX_CHARS);
}

const CONTEXT_GROUPS = ["userInstructions", "taskState", "openQuestions", "workingHypotheses", "recentTests", "fileContext"] as const;
const CONTEXT_FILES = 30;
const CONTEXT_BUDGET_NOTE = "Older working-context items were left out to stay within maxChars. Raise maxChars, narrow with threadId or sessionId, or search with search_temporary_memory.";

/**
 * Working context for an agent resuming a task: compact items newest first in each group, and
 * when over budget the oldest items leave first, taking turns across groups.
 */
export function shapeActiveContext(
  summary: ActiveContextSummary,
  input: { maxChars?: number | undefined; detail?: ResponseDetail | undefined } = {}
): Omit<ActiveContextSummary, "groups" | "relatedFiles"> & {
  groups: Record<keyof ActiveContextSummary["groups"], Array<TemporaryMemory | CompactTemporaryItem>>;
  relatedFiles: string[];
  relatedFilesTotal?: number;
} & Omission {
  const full = input.detail === "full";
  const groups = Object.fromEntries(Object.entries(summary.groups).map(([key, items]) =>
    [key, full ? items : items.map(compactTemporaryItem)])) as Record<keyof ActiveContextSummary["groups"], Array<TemporaryMemory | CompactTemporaryItem>>;
  const relatedFiles = full ? summary.relatedFiles : summary.relatedFiles.slice(0, CONTEXT_FILES);
  const head = {
    ...summary,
    groups: {} as typeof groups,
    relatedFiles,
    ...(relatedFiles.length < summary.relatedFiles.length ? { relatedFilesTotal: summary.relatedFiles.length } : {})
  };
  const budget = (input.maxChars ?? DEFAULT_CONTEXT_MAX_CHARS) - JSON.stringify(head).length;
  const { omitted, note, ...kept } = fitToBudget(groups, [...CONTEXT_GROUPS], budget, {}, CONTEXT_BUDGET_NOTE) as typeof groups & Omission;
  return { ...head, groups: kept as typeof groups, ...(omitted ? { omitted } : {}), ...(note ? { note } : {}) };
}

export function shapeTemporarySearch<T extends { results: TemporaryMemory[] }>(
  value: T,
  input: { maxChars?: number | undefined; detail?: ResponseDetail | undefined } = {}
): Omit<T, "results"> & { results: Array<TemporaryMemory | CompactTemporaryItem> } & Omission {
  const results = input.detail === "full" ? value.results : value.results.map(compactTemporaryItem);
  return fitToBudget({ ...value, results }, ["results"], input.maxChars ?? DEFAULT_CONTEXT_MAX_CHARS, {}, CONTEXT_BUDGET_NOTE);
}

/** Bullets kept per memory section of the brief, largest first, until the response fits. */
const BRIEF_SECTION_STEPS = [15, 8, 4, 0];
const BRIEF_MEMORY_SECTIONS = [
  { heading: "## Key decisions", key: "decisions", type: "decision" },
  { heading: "## Project constraints", key: "constraints", type: "constraint" }
] as const;
/** Change-tracking hashes that only the summary service reads; agents need the freshness fields. */
const BRIEF_INTERNAL_META = new Set(["inputDigest", "repositoryInputs"]);
/** Without an explicit maxChars the brief always keeps the head of each section, however large the rule catalogs are. */
const BRIEF_DEFAULT_MIN_KEEP = 4;
const BRIEF_OVER_BUDGET_NOTE = "The brief is still over maxChars at its fewest decision and constraint bullets; rules and guidance are never trimmed. Raise maxChars to read more.";

type BriefOmitted = { decisions: number; constraints: number };

/** Keeps the first `keep` bullets of each memory section, which the summary file lists most important first. */
function condenseBriefSummary(summary: string, keep: number): { summary: string; omitted: BriefOmitted } {
  const omitted: BriefOmitted = { decisions: 0, constraints: 0 };
  const sections = summary.split(/\n(?=## )/).map((section) => {
    const target = BRIEF_MEMORY_SECTIONS.find(({ heading }) => section.startsWith(`${heading}\n`) || section === heading);
    if (!target) return section;
    const lines = section.split("\n");
    const kept: string[] = [];
    const trailing: string[] = [];
    let bullets = 0;
    let dropping = false;
    for (const line of lines) {
      if (line.startsWith("- ")) {
        bullets++;
        dropping = bullets > keep;
        if (dropping) omitted[target.key]++;
        else kept.push(...trailing.splice(0), line);
      } else if (line.trim() === "") trailing.push(line);
      else if (!dropping) kept.push(...trailing.splice(0), line);
    }
    if (omitted[target.key] > 0) {
      kept.push(`- …${omitted[target.key]} more in .code-butler/project-summary.md (most important are listed first); use find_memories { type: "${target.type}", query } for task-specific ones.`);
    }
    return [...kept, ...trailing].join("\n");
  });
  return { summary: sections.join("\n"), omitted };
}

/**
 * The agent-facing project brief. `project-summary.md` keeps every eligible decision and constraint
 * for people; agents get the narrative, the most important bullets of each memory section, and freshness metadata
 * without the summary service's change-tracking hashes. Rule catalogs and guidance are never trimmed.
 */
export function shapeProjectBrief<T extends { summary: string; meta?: object | undefined }>(
  brief: T,
  maxChars: number | undefined
): T & { summaryOmitted?: BriefOmitted; note?: string } {
  const budget = maxChars ?? DEFAULT_CONTEXT_MAX_CHARS;
  const meta = brief.meta === undefined
    ? undefined
    : Object.fromEntries(Object.entries(brief.meta).filter(([key]) => !BRIEF_INTERNAL_META.has(key)));
  let shaped: T & { summaryOmitted?: BriefOmitted; note?: string } = brief;
  const steps = maxChars === undefined ? BRIEF_SECTION_STEPS.filter((keep) => keep >= BRIEF_DEFAULT_MIN_KEEP) : BRIEF_SECTION_STEPS;
  for (const keep of steps) {
    const condensed = condenseBriefSummary(brief.summary, keep);
    shaped = {
      ...brief,
      ...(meta === undefined ? {} : { meta }),
      summary: condensed.summary,
      ...(condensed.omitted.decisions + condensed.omitted.constraints > 0 ? { summaryOmitted: condensed.omitted } : {})
    };
    if (JSON.stringify(shaped).length <= budget) return shaped;
  }
  return { ...shaped, note: BRIEF_OVER_BUDGET_NOTE };
}

const DIFF_SUMMARY_CHARS = 1_500;
const CHUNK_METADATA_KEYS = ["role", "timestamp"];
const RECENT_READ_MORE = "Conversation chunks are excerpts and long diffs are cut; read a chunk in full with read_memory_source { sourceId, chunkId }, or a file's history with explain_code_change.";

/** Recent activity within a response budget: chunk excerpts, short diffs, then the oldest items dropped. */
export function shapeRecentActivity(value: RecentActivitySummary, maxChars: number | undefined) {
  let shortened = false;
  const conversations = value.conversations.map((conversation) => ({
    ...conversation,
    chunks: conversation.chunks.map((chunk) => {
      const excerpt = excerptText(chunk.text, []);
      if (excerpt.excerpted) shortened = true;
      return {
        chunkId: chunk.chunkId,
        text: excerpt.text,
        ...(excerpt.excerpted ? { textLength: chunk.text.length, excerpted: true as const } : {}),
        metadata: Object.fromEntries(Object.entries(chunk.metadata).filter(([key]) => CHUNK_METADATA_KEYS.includes(key)))
      };
    })
  }));
  const commits = value.commits.map((commit) => {
    if (commit.diffSummary.length <= DIFF_SUMMARY_CHARS) return commit;
    shortened = true;
    return { ...commit, diffSummary: `${commit.diffSummary.slice(0, DIFF_SUMMARY_CHARS)}…`, diffTruncated: true as const };
  });
  // Both lists are newest first, so the budget drops the oldest conversations and commits.
  return fitToBudget(
    { ...value, conversations, commits, ...(shortened ? { readMore: RECENT_READ_MORE } : {}) },
    ["conversations", "commits"],
    maxChars ?? DEFAULT_SEARCH_MAX_CHARS
  );
}
