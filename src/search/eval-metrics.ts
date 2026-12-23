export interface EvaluationCase {
  expected: string[];
  returned: string[];
  /** Ids that must not appear near the top, such as superseded memories or contradicting candidates. */
  forbidden?: string[] | undefined;
  category?: string | undefined;
}

export interface RetrievalMetrics {
  recallAt: Record<string, number>;
  mrr: number;
}

export interface CategoryMetrics extends RetrievalMetrics {
  count: number;
}

export interface SizeSummary {
  median: number;
  p95: number;
  max: number;
}

export function computeRetrievalMetrics(cases: EvaluationCase[], kValues: number[]): RetrievalMetrics {
  if (cases.length === 0) return { recallAt: Object.fromEntries(kValues.map((k) => [String(k), 0])), mrr: 0 };
  const recallAt: Record<string, number> = {};
  for (const k of kValues) {
    recallAt[String(k)] = cases.reduce((sum, item) => {
      const expected = new Set(item.expected);
      const hits = new Set(item.returned.slice(0, k).filter((id) => expected.has(id))).size;
      return sum + (expected.size === 0 ? 1 : hits / expected.size);
    }, 0) / cases.length;
  }
  const mrr = cases.reduce((sum, item) => {
    const expected = new Set(item.expected);
    const index = item.returned.findIndex((id) => expected.has(id));
    return sum + (index < 0 ? 0 : 1 / (index + 1));
  }, 0) / cases.length;
  return { recallAt, mrr };
}

/** Recall and MRR for each category, keyed by category name; uncategorized cases fall under "other". */
export function metricsByCategory(cases: EvaluationCase[], kValues: number[]): Record<string, CategoryMetrics> {
  const groups = new Map<string, EvaluationCase[]>();
  for (const item of cases) {
    const key = item.category ?? "other";
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return Object.fromEntries([...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([category, group]) => [category, { ...computeRetrievalMetrics(group, kValues), count: group.length }]));
}

/** Share of the cases that name forbidden ids whose top k returns at least one of them. */
export function forbiddenRate(cases: EvaluationCase[], k: number): number {
  const relevant = cases.filter((item) => (item.forbidden?.length ?? 0) > 0);
  if (relevant.length === 0) return 0;
  const hits = relevant.filter((item) => {
    const forbidden = new Set(item.forbidden);
    return item.returned.slice(0, k).some((id) => forbidden.has(id));
  });
  return hits.length / relevant.length;
}

/** Share of cases whose top k returns two or more members of one duplicate group. */
export function duplicateRate(cases: EvaluationCase[], groupOf: (id: string) => string | undefined, k: number): number {
  if (cases.length === 0) return 0;
  const withDuplicates = cases.filter((item) => {
    const seen = new Set<string>();
    for (const id of item.returned.slice(0, k)) {
      const group = groupOf(id);
      if (group === undefined) continue;
      if (seen.has(group)) return true;
      seen.add(group);
    }
    return false;
  });
  return withDuplicates.length / cases.length;
}

/** Nearest-rank median, 95th percentile and maximum; zeros for an empty list. */
export function sizeSummary(values: number[]): SizeSummary {
  if (values.length === 0) return { median: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((left, right) => left - right);
  const rank = (percentile: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(percentile * sorted.length) - 1))]!;
  return { median: rank(0.5), p95: rank(0.95), max: sorted[sorted.length - 1]! };
}

export function hybridRecallGate(hybridRecallAt10: number, ftsRecallAt10: number, checkedBaseline: number): boolean {
  return hybridRecallAt10 >= ftsRecallAt10 && hybridRecallAt10 >= checkedBaseline;
}
