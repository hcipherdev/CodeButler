#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { FullCliOptions } from "./cli/main.js";

export type CliOptions = Partial<FullCliOptions>;

/**
 * The CLI entry. Keep its static imports to Node built-ins: agents wait for `hooks run` around every tool call,
 * so that command loads only the hook code, and every other command loads the full CLI.
 */
export async function runCli(args = process.argv.slice(2), options: CliOptions = {}): Promise<number> {
  if (args[0] === "hooks" && args[1] === "run") return await (await import("./cli/run-hook.js")).runHook(args, options);
  return await (await import("./cli/main.js")).runFullCli(args, { ...options, cliPath: options.cliPath ?? fileURLToPath(import.meta.url) });
}

export function isCliEntrypoint(importMetaUrl: string, argvPath: string | undefined): boolean {
  if (!argvPath) return false;
  try {
    return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(argvPath);
  } catch {
    return importMetaUrl === pathToFileURL(argvPath).href;
  }
}

if (isCliEntrypoint(import.meta.url, process.argv[1])) {
  // An app from before published retrieval was retired may still start its index worker through this entry; there is nothing to do.
  (process.argv.includes("--retrieval-worker") ? Promise.resolve(0) : runCli()).then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}
