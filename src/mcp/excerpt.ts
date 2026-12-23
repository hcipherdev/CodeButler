/**
 * Query-centered excerpts for MCP replies: the window of a long text that holds the most
 * distinct query terms, so agents see why a hit matched without receiving the whole text.
 */
const EXCERPT_CHARS = 600;
const EXCERPT_LEAD = 200;

const MAX_OCCURRENCES_PER_TERM = 100;

/**
 * The window of the chunk holding the most distinct query terms, then the most
 * occurrences, preferring the earliest such window; the chunk's start when no term occurs.
 */
export function excerptText(text: string, terms: string[]): { text: string; excerpted: boolean } {
  if (text.length <= EXCERPT_CHARS) return { text, excerpted: false };
  const start = bestExcerptStart(text.toLowerCase(), terms, text.length);
  const end = Math.min(text.length, start + EXCERPT_CHARS);
  return { text: `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`, excerpted: true };
}

function bestExcerptStart(lower: string, terms: string[], length: number): number {
  const occurrences: Array<{ position: number; end: number; term: number }> = [];
  terms.forEach((term, index) => {
    if (!term) return;
    for (let position = lower.indexOf(term), found = 0; position >= 0 && found < MAX_OCCURRENCES_PER_TERM; position = lower.indexOf(term, position + 1), found++)
      occurrences.push({ position, end: position + term.length, term: index });
  });
  if (occurrences.length === 0) return 0;
  occurrences.sort((left, right) => left.position - right.position);
  let best = { start: 0, distinct: -1, count: -1 };
  for (const anchor of occurrences) {
    // Leading context before the anchor, but never a window that runs past the end.
    const start = Math.max(0, Math.min(anchor.position - EXCERPT_LEAD, length - EXCERPT_CHARS));
    const inside = occurrences.filter((item) => item.position >= start && item.end <= start + EXCERPT_CHARS);
    const distinct = new Set(inside.map((item) => item.term)).size;
    if (distinct > best.distinct || (distinct === best.distinct && inside.length > best.count))
      best = { start, distinct, count: inside.length };
  }
  return best.start;
}
