import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stateDirectory } from "../cloud/state.js";

/**
 * Where the retired opt-in published retrieval engine kept its derived index. Those files copy
 * memory text outside the canonical store, so privacy operations and project removal still delete
 * them, and the watcher deletes any an earlier version left behind.
 */
function retiredRetrievalDirectory(root: string): string {
    return process.env.VITEST ? join(root, ".code-butler", "retrieval") : join(stateDirectory(root), "retrieval");
}

/** Deletes the retired derived index; throws if it cannot, so a privacy operation never reports done while copies remain. */
export function purgeRetrieval(root: string): void {
    let directory: string;
    try { directory = retiredRetrievalDirectory(root); }
    catch { return; } // No device-local state directory, so nothing was ever written there.
    if (existsSync(directory))
        rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
}

/** Best-effort cleanup after an update: a file an older process still has open is retried on a later pass. */
export function removeRetiredRetrieval(root: string): void {
    try { purgeRetrieval(root); }
    catch { /* Retried on the next watcher pass. */ }
}
