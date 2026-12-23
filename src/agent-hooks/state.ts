import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { globalConfigDir } from "../config.js";

/** Which rule versions one agent session has read, keyed by rule id with the body hash it saw. */
export interface HookSessionState { version: 1; client: string; seen: Record<string, string>; updatedAt: string }

const STALE_MS = 14 * 24 * 60 * 60 * 1000;

export function hookStateDir(): string {
  return join(globalConfigDir(), "agent-hooks", "sessions");
}

function statePath(dir: string, client: string, sessionId: string): string {
  const key = createHash("sha256").update(`${client}\0${sessionId}`).digest("hex").slice(0, 32);
  return join(dir, `${key}.json`);
}

/** A session file holds one JSON record per line; what the session has read is all of them together. */
export function readHookSession(client: string, sessionId: string, dir = hookStateDir()): HookSessionState {
  const state: HookSessionState = { version: 1, client, seen: {}, updatedAt: "" };
  let text: string;
  try { text = readFileSync(statePath(dir, client, sessionId), "utf8"); } catch { return state; } // Nothing has been read yet.
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Partial<HookSessionState>;
      if (value.version !== 1 || !value.seen || typeof value.seen !== "object") continue;
      Object.assign(state.seen, value.seen);
      state.updatedAt = value.updatedAt ?? state.updatedAt;
    } catch { /* A damaged line only means those rules are asked for again. */ }
  }
  return state;
}

const record = (state: HookSessionState, now: Date) => JSON.stringify({ ...state, updatedAt: now.toISOString() });

/** Start a session's record over with exactly this state. */
export function writeHookSession(state: HookSessionState, sessionId: string, dir = hookStateDir(), now = new Date()): void {
  mkdirSync(dir, { recursive: true });
  const path = statePath(dir, state.client, sessionId), temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, record(state, now), { mode: 0o600 });
  renameSync(temporary, path);
}

/**
 * Add rules to what a session has read. Agents fetch rule pages in parallel, so several hooks run at once:
 * each appends its own line instead of rewriting the file, and none can undo another's.
 */
export function appendHookSession(client: string, sessionId: string, seen: Record<string, string>, dir = hookStateDir(), now = new Date()): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(statePath(dir, client, sessionId), `\n${record({ version: 1, client, seen, updatedAt: "" }, now)}`, { mode: 0o600 });
}

/** Session records are small, but one is left behind per session; drop the ones nobody touched for two weeks. */
export function pruneHookSessions(dir = hookStateDir(), now = Date.now()): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    try { if (now - statSync(path).mtimeMs > STALE_MS) rmSync(path, { force: true }); } catch { /* Another session may be pruning too. */ }
  }
}
