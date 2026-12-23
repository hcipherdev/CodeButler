import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { binding } from "../cloud/state.js";
import { afterCommit, withTransaction } from "../storage/transactions.js";
import { ruleSchema, validateRule, type Rule } from "./format.js";
import { assertOrdinaryProject } from "./identity.js";
import { contentHash } from "./merge.js";

const uuid = z.string().uuid();
export const projectRuleIdSchema = z.string().regex(/^project:[a-f0-9-]{36}$/).refine(id => uuid.safeParse(id.slice(8)).success);
export const ruleRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const projectRuleInputSchema = ruleSchema.omit({
  id: true, schemaVersion: true, updatedAt: true, verification: true, applies: true, core: true, body: true
}).extend({
  body: z.string().min(1).max(4096).refine(body => !!body.trim(), "Enter a rule"),
  core: z.boolean().default(true),
  applies: ruleSchema.shape.applies.removeDefault().omit({ markers: true }).default({})
}).strict().superRefine((input, context) => {
  if (!input.core && !Object.values(input.triggers).some(values => values.length)) {
    context.addIssue({ code: "custom", path: ["triggers"], message: "Choose at least one action, file pattern, or keyword" });
  }
});

export const projectRuleChangeSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("add"), rule: projectRuleInputSchema }).strict(),
  z.object({ operation: z.literal("edit"), ruleId: projectRuleIdSchema, expectedRevision: ruleRevisionSchema, rule: projectRuleInputSchema }).strict()
]);
export const projectRuleReviewSchema = z.discriminatedUnion("outcome", [
  z.object({ proposalId: uuid, outcome: z.literal("approve"), editedRule: projectRuleInputSchema.optional() }).strict(),
  z.object({ proposalId: uuid, outcome: z.literal("reject") }).strict()
]);
export const projectRuleConflictSchema = z.object({
  ruleId: projectRuleIdSchema, revision: ruleRevisionSchema, expectedHeads: z.array(ruleRevisionSchema).min(2)
}).strict();

const desktopProject = { version: z.literal(1), root: z.string().trim().min(1).max(32_767) };
export const projectRulesDesktopSchemas = [
  z.object({ ...desktopProject, action: z.literal("project.rules.list") }).strict(),
  z.object({ ...desktopProject, action: z.literal("project.rules.save"), input: projectRuleChangeSchema }).strict(),
  z.object({ ...desktopProject, action: z.literal("project.rules.review"), input: projectRuleReviewSchema }).strict(),
  z.object({ ...desktopProject, action: z.literal("project.rules.resolve"), input: projectRuleConflictSchema }).strict()
] as const;
export type ProjectRulesDesktopRequest = z.infer<(typeof projectRulesDesktopSchemas)[number]>;

type Change = z.input<typeof projectRuleChangeSchema>;
type Review = z.input<typeof projectRuleReviewSchema>;
export type ProjectRuleInput = z.input<typeof projectRuleInputSchema>;
type Resolution = z.infer<typeof projectRuleConflictSchema>;

export type ProjectRuleRevision = { rule: Rule; revision: string };
type Revision = ProjectRuleRevision & { kind: "revision"; parents: string[] };
type Proposal = {
  kind: "proposal"; proposalId: string; rule: Rule; baseRevision: string | null; createdAt: string;
};
type Decision = { kind: "decision"; proposalId: string; outcome: "reject" } |
  { kind: "decision"; proposalId: string; outcome: "approve"; revision: string };
type Event = Proposal | Revision | Decision;
export interface ProjectRuleProposal extends Omit<Proposal, "kind"> {
  status: "pending" | "stale" | "approved" | "rejected";
  current: ProjectRuleRevision | null;
  approvedRevision?: string;
  approvedRevisions?: string[];
}
export interface ProjectRuleConflict {
  ruleId: string;
  current: ProjectRuleRevision | null;
  variants: ProjectRuleRevision[];
}
export interface ProjectRuleState {
  rules: ProjectRuleRevision[];
  proposals: ProjectRuleProposal[];
  conflicts: ProjectRuleConflict[];
}

function ruleVersion(rule: Rule, parents: string[]): Revision {
  const sorted = [...parents].sort();
  return { kind: "revision", rule, parents: sorted, revision: contentHash(JSON.stringify([rule, sorted])) };
}

/** Keep the application on the last common approved rule until the competing versions are reviewed. */
function commonRevision(heads: Revision[], revisions: Map<string, Revision>): Revision | undefined {
  function ancestors(revision: Revision): Set<string> {
    const found = new Set<string>();
    const pending = [revision.revision];
    while (pending.length) {
      const id = pending.pop()!;
      if (found.has(id)) continue;
      const item = revisions.get(id);
      if (!item) continue;
      found.add(id);
      pending.push(...item.parents);
    }
    return found;
  }
  const lineages = heads.map(ancestors);
  const common = [...lineages[0]!].filter(id => lineages.every(lineage => lineage.has(id)));
  const parents = new Set(common.flatMap(id => revisions.get(id)!.parents));
  const candidates = common.filter(id => !parents.has(id));
  return candidates.length === 1 ? revisions.get(candidates[0]!) : undefined;
}

function versionDetails(version: Revision): ProjectRuleRevision {
  return { rule: version.rule, revision: version.revision };
}

function projectState(db: DatabaseSync, includeProposals = true): ProjectRuleState {
  const state: ProjectRuleState = { rules: [], proposals: [], conflicts: [] };
  if (!db.prepare("select 1 from sqlite_master where type = 'table' and name = 'project_rule_events'").get()) return state;
  const rows = db.prepare(includeProposals
    ? "select payload from project_rule_events order by id"
    : "select payload from project_rule_events where kind = 'revision' order by id").all() as Array<{ payload: string }>;
  const revisions = new Map<string, Revision>();
  const revisionsByRule = new Map<string, Revision[]>();
  const proposals: Proposal[] = [];
  const approvals = new Map<string, Set<string>>();
  const rejections = new Set<string>();
  for (const row of rows) {
    const event = JSON.parse(row.payload) as Event;
    if (event.kind === "revision") {
      revisions.set(event.revision, event);
      const versions = revisionsByRule.get(event.rule.id) ?? [];
      versions.push(event);
      revisionsByRule.set(event.rule.id, versions);
    } else if (event.kind === "proposal") proposals.push(event);
    else if (event.outcome === "approve") {
      const versions = approvals.get(event.proposalId) ?? new Set<string>();
      versions.add(event.revision);
      approvals.set(event.proposalId, versions);
    }
    else rejections.add(event.proposalId);
  }
  const saved = new Map<string, ProjectRuleRevision>();
  const conflicted = new Set<string>();
  for (const [id, versions] of revisionsByRule) {
    const parents = new Set(versions.flatMap(version => version.parents));
    const heads = versions.filter(version => !parents.has(version.revision));
    if (!heads.length) continue;
    const current = heads.length === 1 ? heads[0] : commonRevision(heads, revisions);
    if (current) saved.set(id, versionDetails(current));
    if (heads.length > 1) {
      conflicted.add(id);
      state.conflicts.push({ ruleId: id, current: current ? versionDetails(current) : null, variants: heads.map(versionDetails) });
    }
  }
  state.rules = [...saved.values()].sort((a, b) => a.rule.title.localeCompare(b.rule.title) || a.rule.id.localeCompare(b.rule.id));
  state.proposals = proposals.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.proposalId.localeCompare(b.proposalId)).map(({ kind: _, ...proposal }) => {
    const current = saved.get(proposal.rule.id) ?? null;
    const approved = [...(approvals.get(proposal.proposalId) ?? [])].sort();
    const stale = conflicted.has(proposal.rule.id) || proposal.baseRevision !== (current?.revision ?? null);
    return {
      ...proposal, current,
      status: approved.length ? "approved" : rejections.has(proposal.proposalId) ? "rejected" : stale ? "stale" : "pending",
      ...(approved.length === 1 ? { approvedRevision: approved[0]! } : {}),
      ...(approved.length > 1 ? { approvedRevisions: approved } : {})
    };
  });
  return state;
}

export function readProjectRules(root: string, includeProposals = true): ProjectRuleState {
  assertOrdinaryProject(root);
  const path = join(root, ".code-butler", "memory.sqlite");
  if (!existsSync(path)) return { rules: [], proposals: [], conflicts: [] };
  const db = new DatabaseSync(path, { readOnly: true });
  try { return projectState(db, includeProposals); }
  finally { db.close(); }
}

async function changeProjectRules<T>(root: string, change: (db: DatabaseSync) => T): Promise<T> {
  assertOrdinaryProject(root);
  const [{ projectOperation }, { requestLocalChangeSync }, { openConfiguredMemoryStore }] = await Promise.all([
    import("../cloud/client.js"), import("../cloud/sync-owner.js"), import("../storage/open-configured-store.js")
  ]);
  return projectOperation(root, () => {
    const store = openConfiguredMemoryStore(root);
    try {
      store.init();
      return withTransaction(store.db, () => {
        const result = change(store.db);
        afterCommit(store.db, () => { if (binding(root)?.enabled) requestLocalChangeSync(root); });
        return result;
      });
    } finally { store.close(); }
  }, { name: "Project rules" });
}

function insert(db: DatabaseSync, id: string, event: Event): void {
  db.prepare("insert into project_rule_events (id, kind, payload) values (?, ?, ?) on conflict(id) do nothing")
    .run(id, event.kind, JSON.stringify(event));
}

function candidate(change: Change, state: ProjectRuleState): { rule: Rule; parents: string[] } {
  const input = projectRuleChangeSchema.parse(change);
  const id = input.operation === "edit" ? input.ruleId : "project:" + randomUUID();
  let parents: string[] = [];
  if (input.operation === "edit") {
    const current = state.rules.find(item => item.rule.id === id);
    if (current?.revision !== input.expectedRevision || state.conflicts.some(conflict => conflict.ruleId === id)) {
      throw new Error("The saved rule changed. Review the latest version.");
    }
    parents = [current.revision];
  }
  return { rule: normalizeProjectRule(id, input.rule), parents };
}

function normalizeProjectRule(id: string, rule: z.output<typeof projectRuleInputSchema>): Rule {
  const normalized = validateRule({
    ...rule, id: id.slice(8), schemaVersion: 1,
    triggers: rule.core ? {} : rule.triggers
  });
  return { ...normalized, id };
}

export function saveProjectRule(root: string, input: Change): Promise<ProjectRuleRevision> {
  return changeProjectRules(root, db => {
    const { rule, parents } = candidate(input, projectState(db));
    const revision = ruleVersion(rule, parents);
    insert(db, revision.revision, revision);
    return versionDetails(revision);
  });
}

export function proposeProjectRule(root: string, input: Change) {
  return changeProjectRules(root, db => {
    const { rule, parents } = candidate(input, projectState(db));
    const proposalId = randomUUID();
    insert(db, proposalId, { kind: "proposal", proposalId, rule, baseRevision: parents[0] ?? null, createdAt: new Date().toISOString() });
    return { proposalId, ruleId: rule.id, status: "pending" as const, review: "Review in Desktop → Project Rules, or run code-butler rules project review " + proposalId };
  });
}

export function reviewProjectRule(root: string, raw: Review): Promise<ProjectRuleProposal> {
  const input = projectRuleReviewSchema.parse(raw);
  return changeProjectRules(root, db => {
    const proposal = projectState(db).proposals.find(item => item.proposalId === input.proposalId);
    if (!proposal) throw new Error("Project rule proposal not found");
    if (input.outcome === "approve") {
      if (proposal.status === "stale") throw new Error("The saved rule changed. Request a fresh proposal before approving.");
      const rule = input.editedRule ? normalizeProjectRule(proposal.rule.id, input.editedRule) : proposal.rule;
      const version = ruleVersion(rule, proposal.baseRevision ? [proposal.baseRevision] : []);
      if (proposal.status === "approved" && (!input.editedRule || proposal.approvedRevision === version.revision || proposal.approvedRevisions?.includes(version.revision))) {
        return proposal;
      }
      if (proposal.status !== "pending") throw new Error("This proposal has already been reviewed.");
      insert(db, version.revision, version);
      insert(db, `approve:${proposal.proposalId}:${version.revision}`, { kind: "decision", proposalId: proposal.proposalId, outcome: "approve", revision: version.revision });
      return { ...proposal, status: "approved", current: versionDetails(version), approvedRevision: version.revision };
    }
    if (proposal.status === "rejected") return proposal;
    if (proposal.status === "approved") throw new Error("This proposal has already been reviewed.");
    insert(db, "reject:" + proposal.proposalId, { kind: "decision", proposalId: proposal.proposalId, outcome: "reject" });
    return { ...proposal, status: "rejected" };
  });
}

export function resolveProjectRuleConflict(root: string, raw: Resolution): Promise<ProjectRuleRevision> {
  const input = projectRuleConflictSchema.parse(raw);
  return changeProjectRules(root, db => {
    const conflict = projectState(db).conflicts.find(item => item.ruleId === input.ruleId);
    const heads = conflict?.variants.map(item => item.revision).sort();
    const chosen = conflict?.variants.find(item => item.revision === input.revision);
    if (!heads || !chosen || JSON.stringify(heads) !== JSON.stringify([...input.expectedHeads].sort())) {
      throw new Error("The conflicting versions changed. Review them again.");
    }
    const result = ruleVersion(chosen.rule, heads);
    insert(db, result.revision, result);
    return versionDetails(result);
  });
}

export const projectRuleInspectionSchema = z.object({
  proposalId: uuid.optional(),
  ruleId: projectRuleIdSchema.optional(),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0)
}).strict();

export function inspectProjectRules(root: string, raw: z.input<typeof projectRuleInspectionSchema>) {
  const { proposalId, ruleId, offset } = projectRuleInspectionSchema.parse(raw);
  const state = readProjectRules(root);
  if (proposalId) {
    const proposal = state.proposals.find(item => item.proposalId === proposalId);
    if (!proposal) throw new Error("Project rule proposal not found");
    return { proposal };
  }
  const pending = state.proposals.filter(item => (item.status === "pending" || item.status === "stale") && (!ruleId || item.rule.id === ruleId));
  const page = pending.slice(offset, offset + 25).map(({ proposalId: id, rule, status, createdAt }) => ({
    proposalId: id, ruleId: rule.id, title: rule.title, status, createdAt
  }));
  return {
    ...(ruleId ? { savedRule: state.rules.find(item => item.rule.id === ruleId) ?? null } : {}),
    proposals: page, ...(offset + page.length < pending.length ? { nextOffset: offset + page.length } : {})
  };
}
