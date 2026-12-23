// Tests runAgentHook(), projectIsSetUp() and projectIsServed() in src/agent-hooks/run.ts, the session records in src/agent-hooks/state.ts and the `code-butler hooks run` CLI entry: session brief injection, rule tracking and the pre-tool-use gate.
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { projectIsServed, projectIsSetUp, runAgentHook, servedRuleHashes } from "../../src/agent-hooks/run.js";
import { appendHookSession, readHookSession, writeHookSession } from "../../src/agent-hooks/state.js";
import { globalConfigDir } from "../../src/config.js";
import { globalRulesRoot, rulesDir } from "../../src/rules/identity.js";
import { getApplicableRules } from "../../src/rules/match.js";
import { createRule } from "../../src/rules/store.js";
import { runCli } from "../../src/cli.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const directories: string[] = [];
const temp = () => { const path = makeTempDir(); directories.push(path); return path; };
afterEach(() => { vi.unstubAllEnvs(); for (const path of directories.splice(0)) cleanupTempDir(path); });

/** A PID far above any real process, so the record it is in belongs to a server that is gone. */
const DEAD_PID = 2_147_483_646;

/** Registers an MCP server runtime record, as a running `code-butler serve` does, and returns its file. */
function registerMcpServer(project: string, pid = process.pid): string {
  const token = randomUUID(), directory = join(globalConfigDir(), "runtimes");
  mkdirSync(directory, { recursive: true });
  const recordPath = join(directory, `${token}.json`);
  writeFileSync(recordPath, JSON.stringify({ pid, token, startedAt: new Date().toISOString(), role: "mcp", project, executable: process.execPath, entrypoint: "test", build: { version: "test", buildId: "test", builtAt: "test" } }));
  return recordPath;
}

/** A Git repository with Code Butler's project files, as `code-butler init` or the MCP server leaves it. */
function setUpButlerProject(projectRoot: string): void {
  mkdirSync(join(projectRoot, ".git"), { recursive: true });
  mkdirSync(join(projectRoot, ".code-butler"), { recursive: true });
  writeFileSync(join(projectRoot, ".code-butler", "config.json"), "{}\n");
  writeFileSync(join(projectRoot, ".code-butler", "memory.sqlite"), "");
}

async function setupProjectWithRules() {
  vi.stubEnv("CODE_BUTLER_HOME", temp());
  const projectRoot = temp(), stateDir = temp();
  setUpButlerProject(projectRoot);
  const serverRecord = registerMcpServer(projectRoot);
  writeFileSync(join(projectRoot, ".code-butler", "project-summary.md"), "# Project summary\n\n## What this is\nA test project.\n");
  const coreRule = await createRule({ title: "Do not ask to commit", body: "Never offer to commit.", severity: "must", core: true });
  const testRule = await createRule({ title: "Tests live in tests/", body: "Put tests under tests/.", severity: "must", triggers: { actions: ["write_file"] } });
  const preferRule = await createRule({ title: "Short names", body: "Prefer short names.", severity: "prefer", triggers: { actions: ["write_file"] } });
  return { projectRoot, stateDir, serverRecord, coreRule, testRule, preferRule };
}

const decision = (output: { stdout?: string }) => output.stdout ? JSON.parse(output.stdout).hookSpecificOutput : undefined;

describe("session-start hook", () => {
  it("injects always-applicable rules and the project summary, and records those rules as read", async () => {
    const { projectRoot, stateDir, coreRule } = await setupProjectWithRules();
    const sessionOutput = decision(runAgentHook("session-start", "claude", { session_id: "s1", cwd: projectRoot, source: "startup" }, { stateDir }));
    expect(sessionOutput.hookEventName).toBe("SessionStart");
    expect(sessionOutput.additionalContext).toContain("Never offer to commit.");
    expect(sessionOutput.additionalContext).toContain("A test project.");
    expect(sessionOutput.additionalContext.length).toBeLessThan(10_000);

    // The core rule was injected, so writing a file only waits on the write_file rule.
    const gateOutput = decision(runAgentHook("pre-tool-use", "claude", { session_id: "s1", cwd: projectRoot, tool_name: "Write", tool_input: { file_path: join(projectRoot, "src", "a.ts") } }, { stateDir }));
    expect(gateOutput.permissionDecisionReason).toContain("Tests live in tests/");
    expect(gateOutput.permissionDecisionReason).not.toContain(coreRule.id);
  });

  it("stays silent outside projects with no rules and no summary", () => {
    vi.stubEnv("CODE_BUTLER_HOME", temp());
    expect(runAgentHook("session-start", "codex", { session_id: "s", cwd: temp(), source: "startup" }, { stateDir: temp() })).toEqual({});
  });
});

describe("pre-tool-use gate", () => {
  it("denies a write until the agent reads the applicable rules, then allows it", async () => {
    const { projectRoot, stateDir, testRule, preferRule } = await setupProjectWithRules();
    const writeCall = { session_id: "s2", cwd: projectRoot, tool_name: "Edit", tool_input: { file_path: join(projectRoot, "src", "a.ts") } };
    const blocked = decision(runAgentHook("pre-tool-use", "claude", writeCall, { stateDir }));
    expect(blocked.permissionDecision).toBe("deny");
    expect(blocked.permissionDecisionReason).toContain(testRule.id);
    expect(blocked.permissionDecisionReason).not.toContain(preferRule.id);
    expect(blocked.permissionDecisionReason).toContain('get_applicable_rules with {"actions":["write_file"],"paths":["src/a.ts"]}');

    // The agent calls get_applicable_rules; the client hands the MCP result to post-tool-use as text content.
    const servedPage = getApplicableRules(projectRoot, { actions: ["write_file"], paths: ["src/a.ts"] });
    const toolResponse = [{ type: "text", text: JSON.stringify(servedPage) }];
    runAgentHook("post-tool-use", "claude", { session_id: "s2", cwd: projectRoot, tool_name: "mcp__code-butler__get_applicable_rules", tool_response: toolResponse }, { stateDir });
    expect(runAgentHook("pre-tool-use", "claude", writeCall, { stateDir })).toEqual({});

    // Another session has read nothing yet.
    expect(decision(runAgentHook("pre-tool-use", "claude", { ...writeCall, session_id: "other" }, { stateDir })).permissionDecision).toBe("deny");
  });

  it("asks again after compaction, because the agent lost what it read", async () => {
    const { projectRoot, stateDir } = await setupProjectWithRules();
    const servedPage = getApplicableRules(projectRoot, { actions: ["write_file"] });
    runAgentHook("post-tool-use", "codex", { session_id: "s3", cwd: projectRoot, tool_name: "mcp__code-butler__get_applicable_rules", tool_response: servedPage }, { stateDir });
    const patchCall = { session_id: "s3", cwd: projectRoot, tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch" } };
    expect(runAgentHook("pre-tool-use", "codex", patchCall, { stateDir })).toEqual({});
    runAgentHook("session-start", "codex", { session_id: "s3", cwd: projectRoot, source: "compact" }, { stateDir });
    expect(decision(runAgentHook("pre-tool-use", "codex", patchCall, { stateDir })).permissionDecision).toBe("deny");
  });

  it("keeps every rule page when several are recorded at the same moment", async () => {
    const stateDir = temp(), pageCount = 8, statePath = fileURLToPath(new URL("../../src/agent-hooks/state.ts", import.meta.url));
    writeHookSession({ version: 1, client: "claude", seen: { core: "h" }, updatedAt: "" }, "parallel", stateDir);
    const recordPage = (page: number) => promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `import { appendHookSession } from ${JSON.stringify(pathToFileURL(statePath).href)}; for (let i = 0; i < 20; i++) appendHookSession("claude", "parallel", { ["p${page}-" + i]: "h" }, ${JSON.stringify(stateDir)});`]);
    await Promise.all(Array.from({ length: pageCount }, (_unused, page) => recordPage(page)));
    expect(Object.keys(readHookSession("claude", "parallel", stateDir).seen)).toHaveLength(pageCount * 20 + 1);
  }, 60_000);

  it("ignores a damaged line in the session record", () => {
    const stateDir = temp();
    writeHookSession({ version: 1, client: "claude", seen: { first: "h1" }, updatedAt: "" }, "damaged", stateDir);
    const recordFile = join(stateDir, readdirSync(stateDir)[0]!);
    appendFileSync(recordFile, "\n{\"version\":1,\"se");
    appendHookSession("claude", "damaged", { second: "h2" }, stateDir);
    expect(readHookSession("claude", "damaged", stateDir).seen).toEqual({ first: "h1", second: "h2" });
  });

  it("lets read-only commands through and can be switched off", async () => {
    const { projectRoot, stateDir } = await setupProjectWithRules();
    expect(runAgentHook("pre-tool-use", "claude", { session_id: "s4", cwd: projectRoot, tool_name: "Bash", tool_input: { command: "git log --oneline | head" } }, { stateDir })).toEqual({});
    const writeCall = { session_id: "s4", cwd: projectRoot, tool_name: "Write", tool_input: { file_path: join(projectRoot, "a.ts") } };
    expect(runAgentHook("pre-tool-use", "claude", writeCall, { stateDir, env: { CODE_BUTLER_HOOKS: "off" } })).toEqual({});
  });

  it("always blocks direct edits to Butler's data", async () => {
    const { projectRoot, stateDir } = await setupProjectWithRules();
    const blocked = decision(runAgentHook("pre-tool-use", "claude", { session_id: "s5", cwd: projectRoot, tool_name: "Edit", tool_input: { file_path: join(projectRoot, ".code-butler", "project-summary.md") } }, { stateDir }));
    expect(blocked.permissionDecision).toBe("deny");
  });
});

describe("only where the agent can comply", () => {
  it("stays silent in a repository not set up with Code Butler, even with global rules, but still guards rule files", async () => {
    await setupProjectWithRules();
    const plainRepo = temp(), stateDir = temp();
    mkdirSync(join(plainRepo, ".git"));
    expect(projectIsSetUp(plainRepo)).toBe(false);
    expect(runAgentHook("session-start", "claude", { session_id: "plain", cwd: plainRepo, source: "startup" }, { stateDir })).toEqual({});
    const editInPlainRepo = { session_id: "plain", cwd: plainRepo, tool_name: "Edit", tool_input: { file_path: join(plainRepo, "src", "app.ts") } };
    expect(runAgentHook("pre-tool-use", "claude", editInPlainRepo, { stateDir })).toEqual({});
    expect(runAgentHook("pre-tool-use", "claude", { ...editInPlainRepo, tool_name: "Bash", tool_input: { command: "npm test" } }, { stateDir })).toEqual({});

    const ruleFileEdit = { ...editInPlainRepo, tool_input: { file_path: join(rulesDir(globalRulesRoot()), "some-rule.md") } };
    expect(decision(runAgentHook("pre-tool-use", "claude", ruleFileEdit, { stateDir })).permissionDecision).toBe("deny");
  });

  it("allows the call, with a note, when no running Code Butler server serves the project", async () => {
    const { projectRoot, stateDir, serverRecord } = await setupProjectWithRules();
    const writeCall = { session_id: "unserved", cwd: projectRoot, tool_name: "Edit", tool_input: { file_path: join(projectRoot, "src", "a.ts") } };
    expect(decision(runAgentHook("pre-tool-use", "claude", writeCall, { stateDir })).permissionDecision).toBe("deny");

    rmSync(serverRecord);
    const allowedWithoutServer = runAgentHook("pre-tool-use", "claude", writeCall, { stateDir });
    expect(allowedWithoutServer.stdout).toBeUndefined();
    expect(allowedWithoutServer.stderr).toContain("no running Code Butler server");

    registerMcpServer(projectRoot, DEAD_PID);
    registerMcpServer(temp());
    expect(runAgentHook("pre-tool-use", "claude", writeCall, { stateDir }).stdout).toBeUndefined();
    expect(runAgentHook("pre-tool-use", "claude", writeCall, { stateDir, isServed: () => true }).stdout).toContain('"deny"');
  });

  it("counts a server started in a subfolder as serving its repository", async () => {
    vi.stubEnv("CODE_BUTLER_HOME", temp());
    const projectRoot = temp();
    setUpButlerProject(projectRoot);
    const subfolder = join(projectRoot, "packages", "app");
    mkdirSync(subfolder, { recursive: true });
    expect(projectIsServed(projectRoot)).toBe(false);
    registerMcpServer(subfolder);
    expect(projectIsServed(projectRoot)).toBe(true);
  });
});

describe("hook plumbing", () => {
  it("finds served rules in nested and stringified responses", () => {
    const servedRule = { id: "r1", body: "text", bodyHash: "h1" };
    expect([...servedRuleHashes({ content: [{ text: JSON.stringify({ globalRules: { core: { rules: [servedRule] } } }) }] })]).toEqual([["r1", "h1"]]);
  });

  it("runs through the CLI, reads the payload from stdin and exits 0 even on bad input", async () => {
    const { projectRoot } = await setupProjectWithRules();
    const lines: string[] = [];
    const payload = JSON.stringify({ session_id: "cli", cwd: projectRoot, tool_name: "Write", tool_input: { file_path: join(projectRoot, "b.ts") } });
    const exitCode = await runCli(["hooks", "run", "pre-tool-use", "--client", "claude"], { cwd: projectRoot, stdout: line => lines.push(line), stderr: () => undefined, stdin: async () => payload });
    expect(exitCode).toBe(0);
    expect(JSON.parse(lines[0]!).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(await runCli(["hooks", "run", "pre-tool-use"], { cwd: projectRoot, stdout: () => undefined, stderr: () => undefined, stdin: async () => "not json" })).toBe(0);
  });
});
