import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { globalConfigDir } from "../config.js";
import { backupClientConfig, readClientConfig, writeClientConfig } from "../desktop/client-config-write.js";
import { checkInstalledServer, installedLauncherCommand, type AutoConnectOutcome } from "../desktop/ai-clients.js";
import type { HookClient, HookEvent } from "./run.js";

export type HookScope = "user" | "project";
export interface HookInstallOptions {
  scope?: HookScope;
  /** The project for project-scoped settings. */
  root?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** The command that starts code-butler, as argv. Defaults to the installed launcher. */
  launcher?: string[];
  /** Use this checkout's build instead of the installed launcher, for testing a local build. */
  dev?: boolean;
  /**
   * Refuse to fall back to this build's cli.js. The desktop engine is bundled, so that path does not exist there;
   * it must register the installed launcher (including the Microsoft Store one) or nothing.
   */
  requireInstalled?: boolean;
  /** The platform the hook commands run on; defaults to this one. */
  platform?: NodeJS.Platform;
}
export interface HookTarget { client: HookClient; scope: HookScope; path: string }
export interface HookTargetStatus extends HookTarget { installed: HookEvent[]; command?: string; current: boolean; notes: string[] }

interface Handler { type?: string; command?: string; shell?: string; timeout?: number; [key: string]: unknown }
interface Group { matcher?: string; hooks?: Handler[]; [key: string]: unknown }
type HooksFile = Record<string, unknown> & { hooks?: Record<string, Group[]> };

const EVENTS: Array<{ event: HookEvent; name: string; timeout: number; matcher: Record<HookClient, string> }> = [
  { event: "session-start", name: "SessionStart", timeout: 20, matcher: { claude: "startup|resume|clear|compact", codex: "startup|resume|clear|compact" } },
  { event: "pre-tool-use", name: "PreToolUse", timeout: 15, matcher: { claude: "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell", codex: "^(Bash|apply_patch|Edit|Write)$" } },
  { event: "post-tool-use", name: "PostToolUse", timeout: 15, matcher: { claude: "^mcp__.*code-butler__(get_applicable_rules|summarize_project_brief)$", codex: "^mcp__.*code-butler__(get_applicable_rules|summarize_project_brief)$" } }
];
const OURS = /\bhooks run (session-start|pre-tool-use|post-tool-use)\b/;

export function hookTarget(client: HookClient, options: HookInstallOptions = {}): HookTarget {
  const env = options.env ?? process.env, home = options.home ?? homedir(), scope = options.scope ?? "user";
  if (scope === "project") {
    if (!options.root) throw new Error("Project hooks need a project folder.");
    return { client, scope, path: join(options.root, client === "claude" ? ".claude" : ".codex", client === "claude" ? "settings.json" : "hooks.json") };
  }
  if (client === "claude") return { client, scope, path: join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"), "settings.json") };
  return { client, scope, path: join(env.CODEX_HOME?.trim() || join(home, ".codex"), "hooks.json") };
}

/** POSIX sh quoting, for macOS and Linux, where both clients run hooks with sh. */
function quote(part: string): string {
  if (/^[\w@%+=:,./-]+$/.test(part)) return part;
  return `"${part.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** PowerShell literal quoting: nothing inside single quotes is expanded; a quote is doubled. */
const powershellLiteral = (part: string): string => `'${part.replace(/'/g, "''")}'`;

function onPath(directory: string, env: NodeJS.ProcessEnv): boolean {
  const pathValue = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const wanted = win32.resolve(directory).replace(/\\+$/, "").toLowerCase();
  return pathValue.split(";").some(entry => entry.trim() && win32.resolve(entry.trim()).replace(/\\+$/, "").toLowerCase() === wanted);
}

/** The installed launcher when present, so hooks keep working across updates; otherwise this build. */
export function hookLauncher(options: HookInstallOptions = {}): string[] {
  if (options.launcher) return options.launcher;
  const thisBuild = () => [process.execPath, join(dirname(fileURLToPath(import.meta.url)), "..", "cli.js")];
  if (options.dev && !options.requireInstalled) return thisBuild();
  const installed = installedLauncherCommand(options.env || options.home ? { ...(options.env ? { env: options.env } : {}), ...(options.home ? { home: options.home } : {}) } : {});
  if (installed) return installed;
  if (options.requireInstalled) throw new Error("The code-butler command is not installed on this computer. Reinstall Code Butler, then turn this on again.");
  return thisBuild();
}

export function hookCommand(launcher: string[], event: HookEvent, client: HookClient): string {
  return [...launcher, "hooks", "run", event, "--client", client].map(quote).join(" ");
}

/**
 * The handler for one event. On Windows the same text must survive whichever shell the client picks:
 * Claude Code runs hooks in Git Bash (or PowerShell without it), and Codex in the session shell, usually
 * PowerShell, or cmd /C. Bash treats backslashes as escapes, so a plain Windows path breaks there.
 * - A launcher found on PATH (the Microsoft Store alias in WindowsApps) is called by its bare name, which every
 *   one of those shells resolves the same way, with no path to quote.
 * - Otherwise Claude Code is told to use PowerShell and gets a literal call; Codex gets the plain path when it
 *   has no spaces (cmd and PowerShell both run it), and the PowerShell call when it does.
 */
export function hookHandler(launcher: string[], event: HookEvent, client: HookClient, options: Pick<HookInstallOptions, "platform" | "env"> = {}): { command: string; shell?: "powershell" } {
  const platform = options.platform ?? process.platform, env = options.env ?? process.env;
  const args = ["hooks", "run", event, "--client", client];
  if (platform !== "win32") return { command: hookCommand(launcher, event, client) };
  if (launcher.length === 1 && onPath(win32.dirname(launcher[0]!), env)) return { command: [win32.basename(launcher[0]!), ...args].join(" ") };
  const powershell = `& ${launcher.map(powershellLiteral).join(" ")} ${args.join(" ")}`;
  if (client === "claude") return { command: powershell, shell: "powershell" };
  return { command: launcher.some(part => /\s/.test(part)) ? powershell : [...launcher, ...args].join(" ") };
}

function parse(text: string | undefined, path: string): HooksFile {
  if (text === undefined || !text.trim()) return {};
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const hooks = (value as HooksFile).hooks;
    if (hooks !== undefined && (!hooks || typeof hooks !== "object" || Array.isArray(hooks))) throw new Error();
    return value as HooksFile;
  } catch {
    throw new Error(`${path} is not valid JSON with a "hooks" object. Fix it by hand, then run this again.`);
  }
}

/** Remove Butler's handlers, keeping every other hook the person set up. */
function withoutOurs(file: HooksFile): HooksFile {
  const hooks: Record<string, Group[]> = {};
  for (const [event, groups] of Object.entries(file.hooks ?? {})) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const kept = groups.map(group => ({ ...group, hooks: (group.hooks ?? []).filter(handler => !(typeof handler.command === "string" && OURS.test(handler.command))) }))
      .filter((group, index) => group.hooks.length > 0 || !(groups[index]!.hooks ?? []).length);
    if (kept.length) hooks[event] = kept;
  }
  const next: HooksFile = { ...file };
  if (Object.keys(hooks).length) next.hooks = hooks; else delete next.hooks;
  return next;
}

function write(target: HookTarget, previous: string | undefined, next: HooksFile): void {
  writeClientConfig(target.path, previous, `${JSON.stringify(next, null, 2)}\n`, backupClientConfig);
}

export function installAgentHooks(client: HookClient, options: HookInstallOptions = {}): HookTargetStatus {
  const target = hookTarget(client, options), launcher = hookLauncher(options);
  const previous = readClientConfig(target.path);
  const next = withoutOurs(parse(previous, target.path));
  const hooks = { ...(next.hooks ?? {}) };
  for (const spec of EVENTS) {
    hooks[spec.name] = [...(hooks[spec.name] ?? []), {
      matcher: spec.matcher[client],
      hooks: [{ type: "command", ...hookHandler(launcher, spec.event, client, options), timeout: spec.timeout, statusMessage: "Code Butler" }]
    }];
  }
  write(target, previous, { ...next, hooks });
  return agentHookStatus(client, options);
}

export function uninstallAgentHooks(client: HookClient, options: HookInstallOptions = {}): HookTargetStatus {
  const target = hookTarget(client, options), previous = readClientConfig(target.path);
  if (previous !== undefined) {
    const parsed = parse(previous, target.path), next = withoutOurs(parsed);
    if (JSON.stringify(next) !== JSON.stringify(parsed)) write(target, previous, next);
  }
  return agentHookStatus(client, options);
}

function codexHooksDisabled(options: HookInstallOptions): boolean {
  const env = options.env ?? process.env, home = options.home ?? homedir();
  try {
    const text = readFileSync(join(env.CODEX_HOME?.trim() || join(home, ".codex"), "config.toml"), "utf8");
    const features = /^\[features\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? "";
    return /^\s*(codex_)?hooks\s*=\s*false\b/m.test(features);
  } catch { return false; }
}

export function agentHookStatus(client: HookClient, options: HookInstallOptions = {}): HookTargetStatus {
  const target = hookTarget(client, options);
  const file = parse(readClientConfig(target.path), target.path);
  const installed: HookEvent[] = [];
  let command: string | undefined, launcher: string[] | undefined;
  try { launcher = hookLauncher(options); } catch { /* No installed command to compare with. */ }
  // Current means every installed handler is exactly what this build would write now, shell and matched tools included.
  let current = true;
  for (const spec of EVENTS) {
    const ours = (item: Handler) => typeof item.command === "string" && item.command.includes(`hooks run ${spec.event}`);
    const group = (file.hooks?.[spec.name] ?? []).find(item => (item.hooks ?? []).some(ours)), handler = group?.hooks?.find(ours);
    if (!handler) continue;
    installed.push(spec.event); command ??= handler.command;
    const expected = launcher ? hookHandler(launcher, spec.event, client, options) : undefined;
    if (!expected || handler.command !== expected.command || (handler.shell ?? undefined) !== expected.shell || group?.matcher !== spec.matcher[client]) current = false;
  }
  const notes: string[] = [];
  if (installed.length && installed.length < EVENTS.length) notes.push("Only some Code Butler hooks are installed. Install again to repair them.");
  if (client === "codex" && installed.length) {
    notes.push("Codex runs new or changed hooks only after you trust them: open /hooks in Codex (or Settings > Hooks in the app) and trust the Code Butler hooks.");
    if (codexHooksDisabled(options)) notes.push("Hooks are turned off in ~/.codex/config.toml ([features] hooks = false). Turn them on for these checks to run.");
  }
  if (client === "claude" && installed.length) notes.push("Restart Claude Code, or start a new session, to load the hooks.");
  return { ...target, installed, ...(command ? { command } : {}), current: installed.length > 0 && current, notes };
}

export interface AgentHookSummary {
  client: HookClient; label: string; path: string;
  /** All three hooks are in place. */
  enabled: boolean;
  /** Some, but not all, hooks are in place. */
  partial: boolean;
  /** The hooks call the installed code-butler command. */
  current: boolean;
  notes: string[];
  error?: string;
}

/** User-level hook state for both clients, as the desktop shows it. An unreadable settings file is reported, not thrown. */
export function agentHookSummaries(options: HookInstallOptions = {}): AgentHookSummary[] {
  return (["claude", "codex"] as const).map(client => {
    const label = client === "claude" ? "Claude Code" : "Codex";
    try {
      const status = agentHookStatus(client, { ...options, scope: "user" });
      return { client, label, path: status.path, enabled: status.installed.length === EVENTS.length, partial: status.installed.length > 0 && status.installed.length < EVENTS.length, current: status.current, notes: status.notes };
    } catch (error) {
      return { client, label, path: hookTarget(client, options).path, enabled: false, partial: false, current: false, notes: [], error: error instanceof Error ? error.message : String(error) };
    }
  });
}

export interface HookAutoOutcome { client: HookClient; label: string; outcome: "enabled" | "repaired" | "already" | "skipped" | "failed"; detail: string }

/**
 * Hooks are on by default: turn them on once for each client whose Code Butler connection works.
 * A client without a working connection is left alone, because its agent could never call get_applicable_rules
 * and the gate would block every edit. Each client is turned on at most once, so a person who turns the hooks
 * off keeps them off.
 */
export function autoEnableAgentHooks(connected: HookClient[], options: HookInstallOptions & { markerPath?: string } = {}): HookAutoOutcome[] {
  const markerPath = options.markerPath ?? defaultMarkerPath();
  const marker = readMarker(markerPath);
  const before = JSON.stringify(marker), now = new Date().toISOString();
  const outcomes = (["claude", "codex"] as const).map((client): HookAutoOutcome => {
    const label = client === "claude" ? "Claude Code" : "Codex";
    // Hooks that are on but were written by an older build (such as the unquoted Windows paths that Git Bash
    // could not run) are rewritten whatever the marker says: that keeps the person's choice and makes it work.
    try {
      const status = agentHookStatus(client, { ...options, scope: "user" });
      if (status.installed.length && !status.current) {
        installAgentHooks(client, { ...options, scope: "user" });
        marker[client] ??= now;
        return { client, label, outcome: "repaired", detail: client === "codex" ? "Updated the Code Butler hooks. Trust them again in Codex (/hooks): changed hooks need a new review." : "Updated the Code Butler hooks. They apply from the next session." };
      }
    } catch (error) {
      if (marker[client] || !connected.includes(client)) return { client, label, outcome: "failed", detail: error instanceof Error ? error.message : "The hooks could not be checked." };
    }
    if (marker[client]) return { client, label, outcome: "skipped", detail: "Already turned on once; change it in Settings › Coding tools." };
    if (!connected.includes(client)) return { client, label, outcome: "skipped", detail: `${label} is not connected to Code Butler yet.` };
    try {
      const status = agentHookStatus(client, { ...options, scope: "user" });
      if (status.installed.length === EVENTS.length) { marker[client] = now; return { client, label, outcome: "already", detail: "Rule checks are on." }; }
      installAgentHooks(client, { ...options, scope: "user" });
      marker[client] = now;
      return { client, label, outcome: "enabled", detail: client === "codex" ? "Trust the Code Butler hooks in Codex (/hooks) to activate them." : "They apply from the next session." };
    } catch (error) {
      return { client, label, outcome: "failed", detail: error instanceof Error ? error.message : "The hooks could not be turned on." };
    }
  });
  if (JSON.stringify(marker) !== before) writeMarker(markerPath, marker);
  return outcomes;
}

const defaultMarkerPath = () => join(globalConfigDir(), "agent-hooks", "auto-enabled.json");
function readMarker(path: string): Record<string, string> {
  try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>; } catch { return {}; } // First run, or unreadable: start fresh.
}
function writeMarker(path: string, marker: Record<string, string>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
}

/** A person turned a client's hooks on or off by hand; automatic setup must not change that choice later. */
export function recordHookChoice(client: HookClient, markerPath = defaultMarkerPath()): void {
  const marker = readMarker(markerPath);
  if (marker[client]) return;
  marker[client] = new Date().toISOString();
  writeMarker(markerPath, marker);
}

/** Clients that automatic setup would still turn on: not yet decided, by hand or by an earlier run. */
export function hooksAwaitingDefault(clients: HookClient[], markerPath = defaultMarkerPath()): HookClient[] {
  const marker = readMarker(markerPath);
  return clients.filter(client => !marker[client]);
}

/**
 * The default-on step of automatic client setup, shared by the desktop app and `clients connect --auto`.
 * Hooks are turned on only for clients that are installed and registered with Code Butler, and only when the
 * installed code-butler command really starts as an MCP server; otherwise the gate could block every edit with
 * no get_applicable_rules for the agent to call. Outdated hooks are repaired either way.
 */
export async function ensureDefaultAgentHooks(outcomes: AutoConnectOutcome[], options: HookInstallOptions & { markerPath?: string; serverStarts?: () => Promise<boolean> } = {}): Promise<AutoConnectOutcome[]> {
  let ready = outcomes.filter(item => item.installed && (item.outcome === "connected" || item.outcome === "already")).map(item => item.client);
  if (ready.length && hooksAwaitingDefault(ready, options.markerPath).length) {
    const starts = await (options.serverStarts ?? (async () => (await checkInstalledServer()).ok))().catch(() => false);
    if (!starts) ready = [];
  }
  const hooks = autoEnableAgentHooks(ready, { ...options, requireInstalled: options.requireInstalled ?? true });
  return outcomes.map(item => { const hook = hooks.find(entry => entry.client === item.client); return hook ? { ...item, hooks: hook } : item; });
}
