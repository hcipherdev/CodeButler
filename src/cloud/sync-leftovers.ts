import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const UUID = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const CAPTURE = new RegExp(`^capture-(?:(\\d+)-)?${UUID}\\.sqlite(?:-wal|-shm|-journal)?$`, "i");
/** A merge or restore writes these only while it holds the project lock. */
const LOCKED_SCRATCH = new RegExp(`^(?:merge-remote|merge-ancestor|restore)-${UUID}\\.sqlite(?:-wal|-shm|-journal)?$`, "i");
const PARTIAL_WRITE = new RegExp(`\\.${UUID}\\.tmp$`, "i");
/** The folder holding the files a restore replaced, named by the restore's journal. */
export const REPLACED_FILES = new RegExp(`^replaced-${UUID}$`, "i");
/** The copy of the database a merge makes first, until the merge succeeds and renames it. */
const UNFINISHED_MERGE_COPY = new RegExp(`^(memory\\.sqlite\\.recovery-merging-.+-${UUID}\\.sqlite)(-wal|-shm|-journal)?$`, "i");
/** The watcher stops a sync after an hour, so nothing still being written is this old. */
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

/** Databases a sync writes for its own use and nothing else refers to, whether in use or left behind. */
export const isSyncScratch = (name: string): boolean => CAPTURE.test(name) || LOCKED_SCRATCH.test(name);

/**
 * Paths a stopped sync left in a checkout's state directory and, with `dataDir`, in the project's `.code-butler`.
 * Pass `locked` only while holding the project lock, or to learn whether taking it is worthwhile: it proves that no
 * merge or restore is running. Without it a file counts only once it is too old to be in use.
 */
export function syncLeftovers(directory: string, options: { dataDir?: string; locked?: boolean; now?: number } = {}): string[] {
  const now = options.now ?? Date.now();
  const names = entries(directory);
  const abandoned = (path: string) => {
    const stat = lstatSync(path);
    // A copied file keeps the modification time of its source, so the newest of the three is its real age.
    return now - Math.max(stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs) > ABANDONED_AFTER_MS;
  };
  const leftovers = files(directory, names).filter(({ name, path }) => {
    const capture = CAPTURE.exec(name);
    if (capture) return (capture[1] !== undefined && ownerIsGone(Number(capture[1]))) || abandoned(path);
    if (LOCKED_SCRATCH.test(name)) return options.locked === true || abandoned(path);
    return PARTIAL_WRITE.test(name) && abandoned(path);
  }).map(({ path }) => path);
  if (options.locked) leftovers.push(...unusedReplacedFiles(directory, names));
  if (options.dataDir) {
    const projectFiles = files(options.dataDir, entries(options.dataDir));
    leftovers.push(...projectFiles.filter(({ name, path }) => PARTIAL_WRITE.test(name) && abandoned(path)).map(({ path }) => path));
    if (options.locked) leftovers.push(...olderMergeCopies(projectFiles));
  }
  return leftovers;
}

/** Removes what it can: a file another program holds open must not keep the others. */
export function removeLeftovers(paths: string[]): void {
  for (const path of paths) try { rmSync(path, { recursive: true, force: true }); } catch { /* The next pass tries again. */ }
}

function ownerIsGone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Every replaced folder no journal names. A journal that cannot be read might name any of them, so all are kept. */
function unusedReplacedFiles(directory: string, names: string[]): string[] {
  const folders = names.filter(name => REPLACED_FILES.test(name) && lstatSync(join(directory, name)).isDirectory());
  if (folders.length === 0) return [];
  const used = new Set<unknown>();
  for (const journal of ["recovery.json", "apply-journal.json"]) {
    try { used.add((JSON.parse(readFileSync(join(directory, journal), "utf8")) as { saved?: unknown }).saved); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return []; }
  }
  return folders.filter(name => !used.has(name)).map(name => join(directory, name));
}

/**
 * All but the newest complete copy: a merge stopped after it was saved has no other way back. A copy that still has
 * a rollback journal was itself interrupted, before the merge changed anything.
 */
function olderMergeCopies(projectFiles: Array<{ name: string; path: string }>): string[] {
  const copies = projectFiles.flatMap(file => {
    const match = UNFINISHED_MERGE_COPY.exec(file.name);
    return match ? [{ path: file.path, copy: match[1]!, suffix: match[2] ?? "" }] : [];
  });
  const interrupted = new Set(copies.filter(file => file.suffix === "-journal").map(file => file.copy));
  // The name starts with the time the copy was made, so the last one in name order is the newest.
  const newest = copies.filter(file => file.suffix === "" && !interrupted.has(file.copy)).map(file => file.copy).sort().at(-1);
  return copies.filter(file => file.copy !== newest).map(file => file.path);
}

function entries(directory: string): string[] {
  try { return readdirSync(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}
function files(directory: string, names: string[]): Array<{ name: string; path: string }> {
  return names.map(name => ({ name, path: join(directory, name) })).filter(({ path }) => {
    try { return lstatSync(path).isFile(); } catch { return false; }
  });
}
