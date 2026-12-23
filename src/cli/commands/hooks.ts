import { HOOK_CLIENTS, HOOK_EVENTS, runAgentHook, type HookClient, type HookEvent, type HookPayload } from "../../agent-hooks/run.js";

export const HOOKS_USAGE = [
  "Usage: code-butler hooks install [git]                                  # Git post-commit memory sync",
  "       code-butler hooks install <claude|codex|all> [--project] [--dev] # Session brief + rule checks for agents",
  "       code-butler hooks uninstall <claude|codex|all> [--project]",
  "       code-butler hooks status [--project] [--json]",
  "       code-butler hooks run <session-start|pre-tool-use|post-tool-use> --client <claude|codex>  # called by the agent"
].join("\n");

export async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString("utf8");
}

function clients(value: string | undefined): HookClient[] {
  if (value === "all") return [...HOOK_CLIENTS];
  if (HOOK_CLIENTS.includes(value as HookClient)) return [value as HookClient];
  throw new Error(HOOKS_USAGE);
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

/**
 * Agent hooks: Claude Code and Codex run `hooks run` at session start and around tool calls.
 * Returns undefined for the Git hook install, which the caller handles.
 */
export async function runHooksCommand(args: string[], cwd: string, stdout: (line: string) => void, stderr: (line: string) => void,
  readStdin: () => Promise<string> = readAllStdin): Promise<number | undefined> {
  const [subcommand, target] = args;
  if (subcommand === "run") {
    const event = target as HookEvent, client = (flag(args, "--client") ?? "claude") as HookClient;
    if (!HOOK_EVENTS.includes(event) || !HOOK_CLIENTS.includes(client)) throw new Error(HOOKS_USAGE);
    let payload: HookPayload = {};
    try { payload = JSON.parse((await readStdin()) || "{}") as HookPayload; } catch { /* An unreadable payload is handled as empty. */ }
    const output = runAgentHook(event, client, payload);
    if (output.stdout) stdout(output.stdout);
    if (output.stderr) stderr(output.stderr);
    return 0; // Fail open: an exit code here would be read as a block or an error by the agent.
  }
  if (subcommand === "install" && (target === undefined || target === "git")) return undefined;

  const { agentHookStatus, installAgentHooks, recordHookChoice, uninstallAgentHooks } = await import("../../agent-hooks/install.js");
  const json = args.includes("--json"), scope = args.includes("--project") ? "project" as const : "user" as const;
  const options = { scope, root: cwd, dev: args.includes("--dev") };
  let results;
  if (subcommand === "install") results = clients(target).map(client => installAgentHooks(client, options));
  else if (subcommand === "uninstall") results = clients(target).map(client => uninstallAgentHooks(client, options));
  else if (subcommand === "status") results = HOOK_CLIENTS.map(client => agentHookStatus(client, options));
  else throw new Error(HOOKS_USAGE);
  // A hand-made choice for the user settings is final: the app's automatic setup will not turn these back on.
  if (subcommand !== "status" && scope === "user") for (const client of clients(target)) recordHookChoice(client);

  if (json) { stdout(JSON.stringify(results, null, 2)); return 0; }
  for (const result of results) {
    const label = result.client === "claude" ? "Claude Code" : "Codex";
    if (!result.installed.length) stdout(`${label}: no Code Butler hooks in ${result.path}`);
    else stdout(`${label}: ${result.installed.join(", ")} in ${result.path}${result.current ? "" : " (uses a different code-butler command than this one; install again to update it)"}`);
    for (const note of result.notes) stdout(`  ${note}`);
  }
  return 0;
}
