// Tests project rule proposals, approval, matching, migration, and concurrent changes in src/rules/project-rules.ts.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mergeCore } from "../../src/cloud/merge.js";
import { runRulesCommand } from "../../src/cli/commands/rules.js";
import { buildRuleGuidance, getApplicableRules } from "../../src/rules/match.js";
import { inspectProjectRules, proposeProjectRule, readProjectRules, resolveProjectRuleConflict, reviewProjectRule, saveProjectRule } from "../../src/rules/project-rules.js";
import { initializeSchema, SCHEMA_MIGRATIONS } from "../../src/storage/migrations.js";
import { withTransaction } from "../../src/storage/transactions.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const directories: string[] = [];
const temp = () => { const directory = makeTempDir(); directories.push(directory); return directory; };
const path = (root: string) => join(root, ".code-butler", "memory.sqlite");
const rule = { title: "Project convention", body: "Run the project formatter." };

beforeEach(() => vi.stubEnv("CODE_BUTLER_HOME", temp()));
afterEach(() => { vi.unstubAllEnvs(); directories.splice(0).forEach(cleanupTempDir); });

function copyProject(from: string, to: string) {
  mkdirSync(join(to, ".code-butler"), { recursive: true });
  copyFileSync(path(from), path(to));
}

function merge(local: string, remote: string, common: string) {
  const localDb = new DatabaseSync(path(local));
  const remoteDb = new DatabaseSync(path(remote), { readOnly: true });
  const commonDb = new DatabaseSync(path(common), { readOnly: true });
  try { withTransaction(localDb, () => mergeCore(localDb, remoteDb, commonDb)); }
  finally { commonDb.close(); remoteDb.close(); localDb.close(); }
}

describe("project rules", () => {
  it("initializes an existing schema and includes only approved rules within their project", async () => {
    const root = temp(), other = temp();
    mkdirSync(join(root, ".code-butler"));
    const old = new DatabaseSync(path(root));
    try { initializeSchema(old, path(root), { migrations: SCHEMA_MIGRATIONS.slice(0, -1) }); }
    finally { old.close(); }
    expect(readProjectRules(root)).toEqual({ rules: [], proposals: [], conflicts: [] });
    const proposal = await proposeProjectRule(root, { operation: "add", rule });
    expect(inspectProjectRules(root, {})).toMatchObject({ proposals: [{ proposalId: proposal.proposalId, status: "pending" }] });
    expect(getApplicableRules(root).rules).toEqual([]);
    const approved = await reviewProjectRule(root, { proposalId: proposal.proposalId, outcome: "approve" });
    expect(await reviewProjectRule(root, { proposalId: proposal.proposalId, outcome: "approve" })).toMatchObject({ approvedRevision: approved.approvedRevision });
    expect(buildRuleGuidance(root).projectRules.core.rules).toMatchObject([{ ...rule, scope: "project" }]);
    expect(getApplicableRules(other).rules).toEqual([]);
    expect(existsSync(path(other))).toBe(false);
  });

  it("keeps the saved version active until a pending edit is approved and detects stale reviews", async () => {
    const root = temp();
    const first = await saveProjectRule(root, { operation: "add", rule });
    const update = { operation: "edit", ruleId: first.rule.id, expectedRevision: first.revision } as const;
    const pathRule = { ...rule, body: "Run desktop type checks.", core: false, triggers: { paths: ["desktop/**"] } };
    const proposal = await proposeProjectRule(root, { ...update, rule: pathRule });
    const stale = await proposeProjectRule(root, { ...update, rule: { ...rule, body: "Run another formatter." } });
    expect(getApplicableRules(root).rules).toMatchObject([rule]);
    await reviewProjectRule(root, { proposalId: proposal.proposalId, outcome: "approve" });
    expect(getApplicableRules(root).rules).toEqual([]);
    expect(getApplicableRules(root, { paths: ["desktop/settings.ts"] }).rules).toMatchObject([{ body: pathRule.body, matchedBy: ["path:desktop/**"] }]);
    await expect(reviewProjectRule(root, { proposalId: stale.proposalId, outcome: "approve", editedRule: rule })).rejects.toThrow("fresh proposal");
    await reviewProjectRule(root, { proposalId: stale.proposalId, outcome: "reject" });
    expect(inspectProjectRules(root, { proposalId: stale.proposalId })).toMatchObject({ proposal: { status: "rejected" } });
  });

  it("retains the common version until a person resolves competing approvals", async () => {
    const a = temp(), b = temp(), common = temp();
    const first = await saveProjectRule(a, { operation: "add", rule });
    copyProject(a, b);
    copyProject(a, common);
    const update = { operation: "edit", ruleId: first.rule.id, expectedRevision: first.revision } as const;
    const pA = await proposeProjectRule(a, { ...update, rule: { ...rule, body: "Use primary settings." } });
    const pB = await proposeProjectRule(b, { ...update, rule: { ...rule, body: "Use secondary settings." } });
    await reviewProjectRule(a, { proposalId: pA.proposalId, outcome: "approve" });
    const chosen = await reviewProjectRule(b, { proposalId: pB.proposalId, outcome: "approve" });
    merge(a, b, common);
    const conflict = readProjectRules(a).conflicts[0]!;
    expect(conflict.current).toEqual(first);
    expect(getApplicableRules(a).rules).toMatchObject([rule]);
    const result = await resolveProjectRuleConflict(a, { ruleId: first.rule.id, revision: chosen.approvedRevision!, expectedHeads: conflict.variants.map(item => item.revision) });
    merge(b, a, common);
    expect(readProjectRules(b)).toMatchObject({ rules: [result], conflicts: [] });
  });

  it("displays CLI review details without recording a decision in a noninteractive session", async () => {
    const root = temp(), outside = temp(), output: string[] = [];
    const proposal = await proposeProjectRule(root, { operation: "add", rule });
    const args = ["project", "review", proposal.proposalId, "--project-root", root];
    expect(await runRulesCommand(args, outside, line => output.push(line))).toBe(0);
    expect(JSON.parse(output[0]!)).toMatchObject({ rule, status: "pending" });
    expect(readProjectRules(root).rules).toHaveLength(0);
    await expect(runRulesCommand([...args, "--approve"], outside, () => {})).rejects.toThrow("Unknown option");
  });

  it("preserves concurrent approval and rejection of the same proposal", async () => {
    const a = temp(), b = temp(), common = temp();
    const proposal = await proposeProjectRule(a, { operation: "add", rule });
    copyProject(a, b);
    copyProject(a, common);
    const approved = await reviewProjectRule(a, { proposalId: proposal.proposalId, outcome: "approve" });
    await reviewProjectRule(b, { proposalId: proposal.proposalId, outcome: "reject" });
    merge(b, a, common);
    expect(readProjectRules(b)).toMatchObject({
      conflicts: [],
      proposals: [{ status: "approved" }],
      rules: [{ revision: approved.approvedRevision }]
    });
    const db = new DatabaseSync(path(b), { readOnly: true });
    try {
      expect(db.prepare("select count(*) as total from project_rule_events where kind = 'decision'").get()).toEqual({ total: 2 });
    } finally { db.close(); }
  });

  it("keeps both versions when two devices edit and approve the same proposal", async () => {
    const a = temp(), b = temp(), common = temp();
    const baseline = await saveProjectRule(a, { operation: "add", rule });
    const proposal = await proposeProjectRule(a, { operation: "edit", ruleId: baseline.rule.id, expectedRevision: baseline.revision, rule });
    copyProject(a, b);
    copyProject(a, common);
    const primary = { ...rule, body: "Run the primary formatter." };
    const secondary = { ...rule, body: "Run the secondary formatter." };
    const request = { proposalId: proposal.proposalId, outcome: "approve" } as const;
    const first = await reviewProjectRule(a, { ...request, editedRule: primary });
    const second = await reviewProjectRule(b, { ...request, editedRule: secondary });
    merge(a, b, common);
    merge(b, a, common);
    const expected = [first.approvedRevision, second.approvedRevision].sort();
    for (const root of [a, b]) {
      const state = readProjectRules(root);
      expect(state.rules).toEqual([baseline]);
      expect(state.conflicts[0]?.variants.map(item => item.revision).sort()).toEqual(expected);
      expect(state.proposals[0]).toMatchObject({ rule, status: "approved", approvedRevisions: expected });
    }
  });
});
