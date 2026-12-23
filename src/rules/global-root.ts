import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { openConfiguredMemoryStore } from "../storage/open-configured-store.js";
import { globalRulesRoot, rulesDir } from "./identity.js";
import { assertSafe, prepareGlobalRulesDirectory } from "./store.js";

/** Create the global rules folder and its database. Kept apart from store.ts, which reads rules without loading storage. */
export function ensureGlobalRulesRoot(root = globalRulesRoot()): void {
  prepareGlobalRulesDirectory(root); mkdirSync(rulesDir(root), { recursive: true });
  for (const file of ["memory.sqlite", "memory.sqlite-wal", "memory.sqlite-shm", "config.json", "config.local.json"]) assertSafe(join(root, ".code-butler", file));
  const store = openConfiguredMemoryStore(root); try { store.init(); } finally { store.close(); }
}
