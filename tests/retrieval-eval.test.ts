// Tests the retrieval evaluation metrics in src/search/eval-metrics.ts: recall, MRR, per-category metrics, forbidden and duplicate rates, and size summaries.
import { describe, expect, it } from "vitest";

import { computeRetrievalMetrics, duplicateRate, forbiddenRate, hybridRecallGate, metricsByCategory, sizeSummary } from "../src/search/eval-metrics.js";

describe("retrieval evaluation metrics", () => {
  it("computes mean recall at K and reciprocal rank", () => {
    const metrics = computeRetrievalMetrics([
      { expected: ["a", "b"], returned: ["x", "a", "b"] },
      { expected: ["c"], returned: ["c", "x"] }
    ], [1, 3]);
    expect(metrics.recallAt).toEqual({ "1": 0.5, "3": 1 });
    expect(metrics.mrr).toBe(0.75);
  });

  it("counts duplicate returned evidence at most once", () => {
    const metrics = computeRetrievalMetrics([{ expected: ["a"], returned: ["a", "a"] }], [2]);
    expect(metrics.recallAt).toEqual({ "2": 1 });
    expect(metrics.mrr).toBe(1);
  });

  it("fails hybrid recall below either live FTS or checked baseline", () => {
    expect(hybridRecallGate(0.9, 0.8, 0.7)).toBe(true);
    expect(hybridRecallGate(0.7, 0.8, 0.7)).toBe(false);
    expect(hybridRecallGate(0.75, 0.7, 0.8)).toBe(false);
  });

  it("reports recall and MRR separately for each category", () => {
    const byCategory = metricsByCategory([
      { expected: ["a"], returned: ["a"], category: "keyword" },
      { expected: ["b"], returned: ["x", "b"], category: "paraphrase" },
      { expected: ["c"], returned: ["x"], category: "paraphrase" }
    ], [1]);
    expect(byCategory.keyword).toEqual({ recallAt: { "1": 1 }, mrr: 1, count: 1 });
    expect(byCategory.paraphrase).toEqual({ recallAt: { "1": 0 }, mrr: 0.25, count: 2 });
  });

  it("counts only cases that name forbidden ids, and only forbidden hits inside the top K", () => {
    const cases = [
      { expected: ["current"], returned: ["current", "stale"], forbidden: ["stale"] },
      { expected: ["current"], returned: ["current", "x", "stale"], forbidden: ["stale"] },
      { expected: ["other"], returned: ["stale"] }
    ];
    expect(forbiddenRate(cases, 2)).toBe(0.5);
    expect(forbiddenRate(cases, 3)).toBe(1);
    expect(forbiddenRate([{ expected: ["a"], returned: ["a"] }], 5)).toBe(0);
  });

  it("flags a case when two members of one duplicate group share the top K", () => {
    const groupOfMemory = (id: string) => ({ first: "same-fact", second: "same-fact" } as Record<string, string>)[id];
    const cases = [
      { expected: ["first"], returned: ["first", "second"] },
      { expected: ["first"], returned: ["first", "unrelated", "second"] },
      { expected: ["first"], returned: ["first", "unrelated"] }
    ];
    expect(duplicateRate(cases, groupOfMemory, 2)).toBeCloseTo(1 / 3);
    expect(duplicateRate(cases, groupOfMemory, 3)).toBeCloseTo(2 / 3);
  });

  it("summarizes sizes with nearest-rank median and 95th percentile", () => {
    expect(sizeSummary([])).toEqual({ median: 0, p95: 0, max: 0 });
    const replySizes = Array.from({ length: 20 }, (_, index) => (index + 1) * 100);
    expect(sizeSummary(replySizes)).toEqual({ median: 1000, p95: 1900, max: 2000 });
  });
});
