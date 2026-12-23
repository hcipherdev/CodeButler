import type { StatementSync } from "node:sqlite";

import { claimText, memoryContentText } from "../memory/statement.js";
import type { MemoryStatement } from "../types.js";
import { parseQueryTerms } from "./query-terms.js";

/**
 * Word-level full-text ranking for memories. The store builds its in-memory index from
 * `memoryIndexColumns` (src/storage/memory-word-index.ts).
 */
export const MEMORY_WORDS_TOKENIZER = "porter unicode61 remove_diacritics 2";
/** Column order matters: bm25 weights below are positional. */
export const MEMORY_WORDS_FTS = `fts5(title, claim, reason, fields, files, tokenize='${MEMORY_WORDS_TOKENIZER}')`;
/** Title, claim, reason, statement fields, related files. */
const BM25_WEIGHTS = "5.0, 3.0, 1.0, 2.0, 3.0";
/** Ranked rows considered per query before filters; far above any page an agent reads. */
export const MEMORY_RANK_CAP = 1000;

export interface MemoryIndexSource {
  title: string;
  summary: string;
  reason: string;
  statement?: MemoryStatement | undefined;
  relatedFiles: string[];
}

export interface MemoryIndexColumns {
  title: string;
  claim: string;
  reason: string;
  fields: string;
  files: string;
  /** The lowercase text substring matching uses (memoryQueryHaystack in src/storage/store.ts). */
  haystack: string;
}

export function memoryIndexColumns(memory: MemoryIndexSource): MemoryIndexColumns {
  return {
    title: memory.title,
    claim: claimText(memory),
    reason: memory.reason,
    fields: Object.values(memory.statement?.fields ?? {}).filter((value): value is string => typeof value === "string" && value.length > 0).join(" "),
    files: memory.relatedFiles.join(" "),
    haystack: [memoryContentText(memory), memory.relatedFiles.join(" ")].join(" ").toLowerCase()
  };
}

export interface RankedMemoryMatch {
  rowid: number;
  /** How many query terms the row matched, by word (stemmed) or by the substring fallback. */
  matched: number;
  /**
   * Sort key, lower first: the bm25 score scaled by term coverage for word matches, then
   * substring-only rows after all of them, most matched terms first. Engines break ties by recency.
   */
  rank: number;
}

/** Above any bm25 score, so substring-only rows always follow word matches. */
const RESCUE_RANK = 1_000_000;

export interface RankMemoryOptions {
  cap?: number;
  /**
   * Rowids whose text contains `term` as a substring. Used only for terms the word index cannot
   * match at all, such as CJK runs, partial identifiers or path fragments.
   */
  rescue(term: string, cap: number): number[];
}

/** Query terms the word index can be asked about; punctuation-only terms are dropped. */
export function rankableQueryTerms(query: string | undefined): string[] {
  return parseQueryTerms(query).filter((term) => /[\p{L}\p{N}]/u.test(term));
}

/**
 * Ranks rows of a `MEMORY_WORDS_FTS` table for a free-text query: bm25 over an OR of the query
 * terms (each term a phrase of its own tokens) scaled by the share of terms each row covers, then
 * rows found only by the substring fallback, most matched terms first. Returns at most `cap` rows.
 */
export function rankMemoryWords(
  prepare: (sql: string) => StatementSync,
  table: string,
  query: string | undefined,
  options: RankMemoryOptions
): RankedMemoryMatch[] {
  const terms = rankableQueryTerms(query);
  if (terms.length === 0) return [];
  const cap = options.cap ?? MEMORY_RANK_CAP;
  const phrases = terms.map(ftsPhrase);
  const ranked = prepare(
    `select rowid, bm25(${table}, ${BM25_WEIGHTS}) as score from ${table} where ${table} match ? order by score, rowid desc limit ?`
  ).all(phrases.join(" OR "), cap) as Array<{ rowid: number; score: number }>;
  const order = ranked.map((row) => Number(row.rowid));
  const scores = new Map(ranked.map((row) => [Number(row.rowid), Number(row.score)]));
  const matched = new Map<number, number>(order.map((rowid) => [rowid, 0]));
  // A rowid range is a constraint FTS5 applies while reading its doclist, far cheaper than a lookup per ranked row.
  const lowest = Math.min(...order);
  const highest = Math.max(...order);
  const rescued: number[] = [];
  for (const [index, term] of terms.entries()) {
    const phrase = phrases[index]!;
    const anywhere = prepare(`select 1 from ${table} where ${table} match ? limit 1`).get(phrase) !== undefined;
    if (anywhere) {
      if (order.length === 0) continue;
      const covered = (prepare(`select rowid from ${table} where ${table} match ? and rowid between ? and ?`)
        .all(phrase, lowest, highest) as Array<{ rowid: number }>).map((hit) => Number(hit.rowid));
      for (const rowid of covered) {
        const count = matched.get(rowid);
        if (count !== undefined) matched.set(rowid, count + 1);
      }
      continue;
    }
    for (const rowid of options.rescue(term, cap)) {
      if (!matched.has(rowid)) rescued.push(rowid);
      matched.set(rowid, (matched.get(rowid) ?? 0) + 1);
    }
  }
  const ranks = new Set(order);
  const rescuedOnly = [...new Set(rescued)].filter((rowid) => !ranks.has(rowid))
    .sort((left, right) => (matched.get(right) ?? 0) - (matched.get(left) ?? 0) || right - left);
  return [...order, ...rescuedOnly].slice(0, cap).map((rowid) => {
    const covered = matched.get(rowid) ?? 0;
    const score = scores.get(rowid);
    // bm25 sums per-term weights, so a short memory sharing one rare word can outrank one that
    // answers most of the question; scaling by the share of terms covered favours the latter.
    return { rowid, matched: covered, rank: score === undefined ? RESCUE_RANK - covered : score * (covered / terms.length) };
  });
}

/** A term as an FTS5 string: the tokenizer splits it, so a path or hyphenated word becomes a phrase. */
function ftsPhrase(term: string): string {
  return `"${term.replaceAll("\"", "\"\"")}"`;
}
