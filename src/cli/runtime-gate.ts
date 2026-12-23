import { basename, join } from "node:path";

import { readJson } from "../cloud/state.js";
import { globalConfigDir } from "../config.js";
import { buildInfo } from "../runtime.js";

/**
 * The staged watcher can register behind its own gate. During verification
 * only a project-free MCP probe and the CLI build check may use this runtime.
 */
export function assertRuntimeVerified(command: string, args: string[]): void {
  if (!["cli.mjs", "watch.mjs"].includes(basename(process.argv[1] ?? ""))) return;
  const pending = readJson<{ buildId: string; token: string }>(join(globalConfigDir(), "watch", "runtime-activation.json"));
  if (pending?.buildId !== buildInfo.buildId) return;
  const watcher = command === "watch" && args[1] === "--global";
  const probe = command === "mcp" && args.length === 2 && args[1] === "--no-auto-init" &&
    pending.token && pending.token === process.env.CODE_BUTLER_UPGRADE_PROBE;
  if (!watcher && !probe && command !== "--version") throw new Error("The shared Code Butler runtime is being verified. Retry after the update finishes.");
}
