import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { getApplicableRules, type ServedRule } from "../rules/match.js";
import { globalRulesRoot, rulesDir } from "../rules/identity.js";
import { findGitRoot, tryResolveProjectRoot } from "../project-root.js";
import { readRuntimeRecords } from "../runtime.js";
import { classifyToolCall, rulePaths } from "./classify.js";
import { appendHookSession, hookStateDir, pruneHookSessions, readHookSession, writeHookSession } from "./state.js";

export const HOOK_EVENTS = ["session-start", "pre-tool-use", "post-tool-use"] as const;
export type HookEvent = typeof HOOK_EVENTS[number];
export const HOOK_CLIENTS = ["claude", "codex"] as const;
export type HookClient = typeof HOOK_CLIENTS[number];

export interface HookPayload {
  session_id?: string; cwd?: string; hook_event_name?: string; source?: string;
  tool_name?: string; tool_input?: unknown; tool_response?: unknown;
}
export interface HookRunOptions {
  rulesRoot?: string; stateDir?: string; env?: NodeJS.ProcessEnv; now?: Date;
  /** Whether a running Code Butler MCP server serves this project root; defaults to projectIsServed. */
  isServed?: (root: string) => boolean;
}
export interface HookOutput { stdout?: string; stderr?: string }

/** Both clients cap injected context near 10,000 characters; stay under it so nothing is cut or moved to a file. */
export const SESSION_CONTEXT_BUDGET = 9_000;
const RULES_BUDGET = 6_000;
const ALL = Number.MAX_SAFE_INTEGER;
/** Responses that carry full rule bodies, so reading them counts as reading the rules. */
export const RULE_READING_TOOL = /(^|__)code-butler__(get_applicable_rules|summarize_project_brief)$/;

function projectRoot(cwd: string): string {
  try { return tryResolveProjectRoot({ cwd })?.rootDir ?? cwd; } catch { return cwd; }
}

/**
 * Whether the project is set up with Code Butler: the same files the MCP server needs before it serves a project.
 * Elsewhere the agent has no rules to read, so the hooks stay out of the way.
 */
export function projectIsSetUp(root: string): boolean {
  return existsSync(join(root, ".code-butler", "config.json")) && existsSync(join(root, ".code-butler", "memory.sqlite"));
}

const sameRoot = (left: string, right: string) => process.platform === "win32"
  ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
  : resolve(left) === resolve(right);

function processRuns(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * Whether a running Code Butler MCP server serves this project, so an agent here can call get_applicable_rules.
 * MCP servers register themselves under the global config's runtimes folder. A set-up project always binds, so a
 * live server registered for it is serving it. Without one (it failed to start, the client has Code Butler turned
 * off, a headless run has no MCP), blocking would leave the agent with no way to read the rules.
 */
export function projectIsServed(root: string): boolean {
  // A server started in a subfolder records that folder; its project is the enclosing repository.
  return readRuntimeRecords().some(record => record.role === "mcp" && !!record.project &&
    (sameRoot(record.project, root) || sameRoot(findGitRoot(record.project) ?? record.project, root)) && processRuns(record.pid));
}

function fullRules(page: ReturnType<typeof getApplicableRules>): ServedRule[] {
  return page.rules.filter((rule): rule is ServedRule => "body" in rule && typeof rule.body === "string");
}

/** Every served rule body in a tool response, however the client wrapped it (text blocks, JSON strings, objects). */
export function servedRuleHashes(value: unknown, found = new Map<string, string>(), depth = 0): Map<string, string> {
  if (depth > 12) return found;
  if (typeof value === "string") {
    const text = value.trim();
    if (text.startsWith("{") || text.startsWith("[")) { try { servedRuleHashes(JSON.parse(text), found, depth + 1); } catch { /* Plain text. */ } }
    return found;
  }
  if (Array.isArray(value)) { for (const item of value) servedRuleHashes(item, found, depth + 1); return found; }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.id === "string" && typeof record.bodyHash === "string" && typeof record.body === "string") found.set(record.id, record.bodyHash);
    for (const item of Object.values(record)) servedRuleHashes(item, found, depth + 1);
  }
  return found;
}

function renderRule(rule: ServedRule): string {
  return `### ${rule.title}\n(${rule.severity}${rule.core ? ", always applies" : ""}; id ${rule.id})\n${rule.body.trim()}\n`;
}

function cutAtLine(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const cut = text.lastIndexOf("\n", budget);
  return text.slice(0, cut > budget / 2 ? cut : budget).trimEnd() + "\n…";
}

function sessionStart(client: HookClient, payload: HookPayload, options: HookRunOptions): HookOutput {
  const sessionId = payload.session_id, cwd = payload.cwd ?? process.cwd(), root = projectRoot(cwd);
  const stateDir = options.stateDir ?? hookStateDir();
  pruneHookSessions(stateDir, (options.now ?? new Date()).getTime());
  // Outside a set-up project the agent cannot read rules or memory, so say nothing rather than ask for steps it cannot take.
  if (!projectIsSetUp(root)) return {};
  // Compaction and /clear drop what the agent read, so its rule record starts over; a resumed session keeps it.
  const seen: Record<string, string> = {};

  const core = fullRules(getApplicableRules(root, { targetEnvironment: { location: "local", platform: process.platform } }, options.rulesRoot ?? globalRulesRoot(), ALL));
  let rulesText = "", omitted: ServedRule[] = [];
  for (const rule of core) {
    const block = renderRule(rule);
    if (rulesText.length + block.length > RULES_BUDGET) { omitted.push(rule); continue; }
    rulesText += block + "\n"; seen[rule.id] = rule.bodyHash;
  }
  if (sessionId && payload.source === "resume") appendHookSession(client, sessionId, seen, stateDir, options.now);
  else if (sessionId) writeHookSession({ version: 1, client, seen, updatedAt: "" }, sessionId, stateDir, options.now);

  const parts = ["# Code Butler (loaded automatically by a session-start hook)", ""];
  if (rulesText) {
    parts.push("## Rules that always apply", "These are the user's approved rules. Follow them for the whole session.", "", rulesText.trimEnd(), "");
    if (omitted.length) parts.push(`Not shown here for space: ${omitted.map(rule => `"${rule.title}" (${rule.id})`).join(", ")}. Read them with get_applicable_rules { "ids": [...] }.`, "");
  }
  parts.push("## Enforced checks",
    "- Before you edit or create files, commit, run tests, add dependencies or touch secrets, call the code-butler tool get_applicable_rules with those actions and paths, fetch every page, and follow what it returns. A hook blocks those tool calls until every rule that applies has been read in this session.",
    "- Never edit `.code-butler/` or global rule files, and never open Butler's SQLite database directly: use the code-butler tools or CLI.",
    "- If the code-butler MCP tools are not available, stop and tell the user before doing any work.", "");
  if (payload.source === "resume" || payload.source === "compact") parts.push("To see where the work stood, call summarize_active_context before continuing.", "");

  const summaryPath = join(root, ".code-butler", "project-summary.md");
  const header = parts.join("\n");
  if (existsSync(summaryPath)) {
    const room = SESSION_CONTEXT_BUDGET - header.length - 200;
    if (room > 600) {
      const summary = readFileSync(summaryPath, "utf8").replace(/^#\s+Project summary\s*\n/i, "").trim();
      parts.push("## Project summary", cutAtLine(summary, room), "", "Full text: `.code-butler/project-summary.md`. Use find_memories and search_project_memory for decisions, constraints and past fixes on the task at hand.");
    }
  } else if (!rulesText) {
    return {};
  }
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: cutAtLine(parts.join("\n"), SESSION_CONTEXT_BUDGET) } }) };
}

function postToolUse(client: HookClient, payload: HookPayload, options: HookRunOptions): HookOutput {
  if (!payload.session_id || !RULE_READING_TOOL.test(payload.tool_name ?? "")) return {};
  const hashes = servedRuleHashes(payload.tool_response);
  if (!hashes.size) return {};
  appendHookSession(client, payload.session_id, Object.fromEntries(hashes), options.stateDir ?? hookStateDir(), options.now);
  return {};
}

function deny(reason: string): HookOutput {
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) };
}

function preToolUse(client: HookClient, payload: HookPayload, options: HookRunOptions): HookOutput {
  const cwd = payload.cwd ?? process.cwd(), root = projectRoot(cwd), rulesRoot = options.rulesRoot ?? globalRulesRoot();
  const effect = classifyToolCall(payload.tool_name ?? "", payload.tool_input, cwd, {
    projectRoot: root, rulesDir: rulesDir(rulesRoot), ...(client === "codex" && process.platform === "win32" ? { shell: "powershell" as const } : {})
  });
  if (effect.protected) return deny(`Code Butler blocked this call. ${effect.protected}`);
  // Only gate where the agent can comply: a project set up with Code Butler (checked below: and served by it).
  if (!effect.actions.length || !projectIsSetUp(root)) return {};

  const paths = rulePaths(effect.paths, root);
  const page = getApplicableRules(root, { actions: effect.actions, paths, targetEnvironment: { location: "local", platform: process.platform } }, rulesRoot, ALL);
  const required = fullRules(page).filter(rule => rule.core || rule.severity !== "prefer");
  if (!required.length) return {};
  const seen = payload.session_id ? readHookSession(client, payload.session_id, options.stateDir ?? hookStateDir()).seen : {};
  const unread = required.filter(rule => seen[rule.id] !== rule.bodyHash);
  if (!unread.length) return {};
  // With no Code Butler server for this project, get_applicable_rules cannot answer: a block would be a dead end.
  if (!(options.isServed ?? projectIsServed)(root)) {
    return { stderr: `Code Butler hook: no running Code Butler server serves ${root}, so this call was allowed without the rule check.` };
  }

  const query = JSON.stringify({ actions: effect.actions, ...(paths.length ? { paths } : {}) });
  const off = client === "claude" ? "code-butler hooks uninstall claude" : "code-butler hooks uninstall codex";
  return deny([
    `Code Butler blocked this call: ${unread.length === 1 ? "a rule applies" : `${unread.length} rules apply`} that you have not read in this session.`,
    ...unread.map(rule => `- [${rule.severity}] ${rule.title} (${rule.id})`),
    "",
    `Call the code-butler MCP tool get_applicable_rules with ${query}, fetch every page (pass nextCursor until it is absent), follow the rules it returns, then retry this call.`,
    `If the code-butler MCP tools are not available, stop and tell the user. They can turn this check off with CODE_BUTLER_HOOKS=off or \`${off}\`.`
  ].join("\n"));
}

/**
 * Handle one agent hook event. Errors fail open: a broken Butler must never stop the agent,
 * so callers report them on stderr and exit 0.
 */
export function runAgentHook(event: HookEvent, client: HookClient, payload: HookPayload, options: HookRunOptions = {}): HookOutput {
  const env = options.env ?? process.env;
  if (["off", "0", "false"].includes((env.CODE_BUTLER_HOOKS ?? "").trim().toLowerCase())) return {};
  try {
    if (event === "session-start") return sessionStart(client, payload, options);
    if (event === "post-tool-use") return postToolUse(client, payload, options);
    return preToolUse(client, payload, options);
  } catch (error) {
    return { stderr: `Code Butler ${event} hook skipped: ${error instanceof Error ? error.message : String(error)}` };
  }
}
