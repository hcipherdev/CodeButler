import { assertOrdinaryProject } from "../rules/identity.js";
import { runHooksCommand } from "./commands/hooks.js";
import { assertRuntimeVerified } from "./runtime-gate.js";

interface HookIo {
  cwd?: string | undefined;
  stdout?: ((line: string) => void) | undefined;
  stderr?: ((line: string) => void) | undefined;
  stdin?: (() => Promise<string>) | undefined;
}

/** `code-butler hooks run`, without the rest of the CLI. Import only what a hook needs here: each module delays every tool call. */
export async function runHook(args: string[], io: HookIo): Promise<number> {
  const cwd = io.cwd ?? process.cwd(), stdout = io.stdout ?? console.log, stderr = io.stderr ?? console.error;
  try {
    assertRuntimeVerified("hooks", args);
    assertOrdinaryProject(cwd);
    return await runHooksCommand(args.slice(1), cwd, stdout, stderr, io.stdin) ?? 0;
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
