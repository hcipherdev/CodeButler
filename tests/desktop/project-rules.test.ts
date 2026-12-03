// Tests the Desktop project rule list, manual save, approval, and rejection requests in src/desktop/service.ts.
import { afterEach, expect, it, vi } from "vitest";
import { ensureProjectConfig } from "../../src/config.js";
import { handleDesktopRequest } from "../../src/desktop/service.js";
import { registerWatchedProject } from "../../src/global-watch.js";
import { getApplicableRules } from "../../src/rules/match.js";
import { proposeProjectRule, readProjectRules } from "../../src/rules/project-rules.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const roots: string[] = [];
const temp = () => { const root = makeTempDir(); roots.push(root); return root; };
afterEach(() => { vi.unstubAllEnvs(); roots.splice(0).forEach(cleanupTempDir); });

it("shares the review queue with MCP and applies Desktop changes to the selected project", async () => {
  vi.stubEnv("CODE_BUTLER_HOME", temp());
  const root = temp(), other = temp();
  ensureProjectConfig(root);
  ensureProjectConfig(other);
  registerWatchedProject(root);
  registerWatchedProject(other);
  const read = (project: string) => handleDesktopRequest({ version: 1, action: "project.rules.list", root: project });
  const guide = (project: string) => getApplicableRules(project, { scope: "project" }).rules;
  const rule = { title: "Project tests", body: "Run the unit tests." };
  const approve = await proposeProjectRule(root, { operation: "add", rule });
  const reject = await proposeProjectRule(root, { operation: "add", rule: { ...rule, title: "Outdated tests" } });
  expect(await read(other)).toEqual({ rules: [], proposals: [], conflicts: [] });
  expect(await read(root)).toMatchObject({ proposals: expect.arrayContaining([
    expect.objectContaining({ proposalId: approve.proposalId, status: "pending", current: null, rule: expect.objectContaining(rule) })
  ]) });
  for (const [proposalId, outcome] of [[approve.proposalId, "approve"], [reject.proposalId, "reject"]] as const) {
    await expect(handleDesktopRequest({ version: 1, action: "project.rules.review", root, input: { proposalId, outcome } }))
      .resolves.toMatchObject({ status: outcome === "approve" ? "approved" : "rejected" });
  }
  expect(guide(root)).toMatchObject([rule]);
  const current = readProjectRules(root).rules[0]!;
  await handleDesktopRequest({ version: 1, action: "project.rules.save", root, input: {
    operation: "edit", ruleId: current.rule.id, expectedRevision: current.revision, rule: { ...rule, enabled: false }
  } });
  expect(await read(root)).toMatchObject({ rules: [{ rule: { ...rule, enabled: false } }] });
  expect(guide(root)).toEqual([]);
  expect(guide(other)).toEqual([]);
});

it("approves the rule edited in Desktop and keeps the original proposal for review", async () => {
  vi.stubEnv("CODE_BUTLER_HOME", temp());
  const root = temp();
  ensureProjectConfig(root);
  registerWatchedProject(root);
  const original = { title: "Test instructions", body: "Run all tests." };
  const proposal = await proposeProjectRule(root, { operation: "add", rule: original });
  const editedRule = { ...original, body: "Run tests covering the changed code." };
  const request = { version: 1, action: "project.rules.review", root, input: { proposalId: proposal.proposalId, outcome: "approve", editedRule } };
  expect(getApplicableRules(root, { scope: "project" }).rules).toEqual([]);
  await expect(handleDesktopRequest(request)).resolves.toMatchObject({
    status: "approved", rule: original, current: { rule: editedRule }
  });
  expect(getApplicableRules(root, { scope: "project" }).rules).toMatchObject([editedRule]);
  await expect(handleDesktopRequest(request)).resolves.toMatchObject({ status: "approved" });
  await expect(handleDesktopRequest({ ...request, input: { ...request.input, editedRule: original } })).rejects.toThrow("already been reviewed");
});
