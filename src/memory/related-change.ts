import { execFileSync } from "node:child_process";
import { basename, dirname } from "node:path";

import { gitExecutable } from "../git-executable.js";
import { cachedRead } from "../retrieval/read-cache.js";
import type { MemoryStore } from "../storage/store.js";
import type { CommitRecord, MemoryStatement } from "../types.js";

/**
 * Decides whether a commit that touched a memory's related file changed anything the
 * memory talks about. A memory names concrete anchors (quoted text, identifiers, routes,
 * versions); a commit whose changed lines contain none of them leaves the memory as it
 * was, so it needs no review. The inputs are synced memory text and commit diffs, read
 * from the local repository when the stored diff is cut off; a device without the
 * commit treats the change as relevant, which only costs it a review.
 */

export interface Anchor {
  value: string;
  /** Quoted prose is matched ignoring case; identifiers are matched exactly. */
  caseless: boolean;
}

export interface AnchorSource {
  title: string;
  summary: string;
  reason?: string | undefined;
  statement?: MemoryStatement | undefined;
  relatedFiles: string[];
}

export interface FileDiffSection {
  status: "modified" | "added" | "deleted" | "renamed" | "binary";
  /** The section as stored, starting at its `diff --git` header line. */
  text: string;
  /** Added and removed lines only, without their +/- markers. */
  changedText: string;
  /** Changed line ranges on the new side, 1-based and inclusive. */
  newRanges: Array<[number, number]>;
  truncated: boolean;
}

const MAX_ANCHORS = 24;
const TRUNCATION_MARKER = /\n\[diff truncated at \d+ chars\]\s*$/;
const STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "when", "then", "than", "true", "false",
  "null", "undefined", "none", "todo", "e.g", "i.e", "etc"
]);

export function memoryAnchors(memory: AnchorSource): Anchor[] {
  const text = [
    memory.title,
    memory.summary,
    memory.reason ?? "",
    memory.statement?.text ?? "",
    ...Object.values(memory.statement?.fields ?? {}).filter((value): value is string => typeof value === "string")
  ].join("\n");
  const excluded = new Set(memory.relatedFiles.flatMap((filePath) => {
    const base = filePath.split("/").pop() ?? filePath;
    return [filePath, base, base.replace(/\.[^.]+$/, "")];
  }));
  const anchors = new Map<string, Anchor>();
  const add = (raw: string, caseless: boolean) => {
    const value = raw.trim().replace(/\s+/g, " ");
    if (value.length < (caseless ? 3 : 4) || excluded.has(value) || STOPWORDS.has(value.toLowerCase())) return;
    const key = value.toLowerCase();
    if (!anchors.has(key)) anchors.set(key, { value: caseless ? key : value, caseless });
  };
  for (const match of text.matchAll(/`([^`\n]{2,80}?)`/g)) add(match[1]!, false);
  for (const match of text.matchAll(/["“]([^"“”\n]{2,80}?)["”]/g)) add(match[1]!, true);
  for (const match of text.matchAll(/(?<![\w])'([^'\n]{2,80}?)'(?![\w])/g)) add(match[1]!, true);
  for (const match of text.matchAll(/(?<![\w.\/])\/[a-z0-9][\w\-./]*\w/gi)) add(match[0], false);
  for (const match of text.matchAll(/\bv?\d+\.\d+(?:\.\d+)*\b/g)) add(match[0], false);
  for (const match of text.matchAll(/[A-Za-z_$][\w$]*(?:[.\-][A-Za-z_$][\w$]*)*/g)) {
    if (isCodeLike(match[0])) add(match[0], false);
  }
  return [...anchors.values()].slice(0, MAX_ANCHORS);
}

function isCodeLike(token: string): boolean {
  if (token.includes("_")) return true;
  if (/[a-z][A-Z]/.test(token)) return true;
  if (/^[\w$]+(\.[\w$]+)+$/.test(token)) return true;
  return (token.match(/-/g)?.length ?? 0) >= 2;
}

export function anchorsIn(text: string, anchors: Anchor[]): Anchor[] {
  const lower = anchors.some((anchor) => anchor.caseless) ? text.toLowerCase().replace(/\s+/g, " ") : "";
  return anchors.filter((anchor) => anchor.caseless ? lower.includes(anchor.value) : text.includes(anchor.value));
}

/** The part of a stored commit diff that belongs to one file, or undefined when it is absent. */
export function fileDiffSection(diffSummary: string, filePath: string): FileDiffSection | undefined {
  return sectionFor(splitDiff(diffSummary), filePath);
}

interface SplitDiff { sections: string[]; truncated: boolean }

function splitDiff(diffSummary: string): SplitDiff {
  return { sections: diffSummary.split(/^diff --git /m).slice(1), truncated: TRUNCATION_MARKER.test(diffSummary) };
}

function sectionFor({ sections, truncated: truncatedDiff }: SplitDiff, filePath: string): FileDiffSection | undefined {
  const index = sections.findIndex((section) => {
    const header = section.slice(0, section.indexOf("\n") >>> 0);
    return header === `a/${filePath} b/${filePath}` || header.startsWith(`a/${filePath} b/`) || header.endsWith(` b/${filePath}`);
  });
  if (index < 0) return undefined;
  const raw = sections[index]!;
  const lines = raw.split(/\r?\n/);
  const meta = lines.slice(0, lines.findIndex((line) => line.startsWith("@@")) >>> 0).join("\n");
  const status: FileDiffSection["status"] = /^deleted file mode/m.test(meta) ? "deleted"
    : /^rename from /m.test(meta) ? "renamed"
    : /^Binary files /m.test(raw) ? "binary"
    : /^new file mode/m.test(meta) ? "added"
    : "modified";
  const changed: string[] = [];
  const newRanges: Array<[number, number]> = [];
  for (const line of lines) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      const start = Number(hunk[1]);
      newRanges.push([start, start + Math.max(Number(hunk[2] ?? "1"), 1) - 1]);
    } else if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
      changed.push(line.slice(1));
    }
  }
  return {
    status,
    text: `diff --git ${raw.replace(TRUNCATION_MARKER, "")}`,
    changedText: changed.join("\n"),
    newRanges,
    truncated: truncatedDiff && index === sections.length - 1
  };
}

/** Hunks with their stored wide context narrowed to a few lines around each change. */
export function compactHunks(sectionText: string, context = 5): string {
  const lines = sectionText.split(/\r?\n/);
  const keep = new Array<boolean>(lines.length).fill(false);
  let inHunk = false;
  lines.forEach((line, index) => {
    if (line.startsWith("@@")) { inHunk = true; keep[index] = true; return; }
    if (!inHunk) { keep[index] = true; return; }
    if (/^[+-]/.test(line)) {
      for (let at = Math.max(0, index - context); at <= Math.min(lines.length - 1, index + context); at += 1) {
        if (!lines[at]!.startsWith("@@")) keep[at] = true;
      }
      keep[index] = true;
    }
  });
  const out: string[] = [];
  let gap = false;
  lines.forEach((line, index) => {
    if (keep[index]) { out.push(line); gap = false; }
    else if (!gap) { out.push(" …"); gap = true; }
  });
  return out.join("\n");
}

/** Whether a commit's change to one file can affect a memory with these anchors. */
export function isRelevantChange(store: MemoryStore, commit: CommitRecord, filePath: string, anchors: Anchor[]): boolean {
  const section = cachedFileDiffSection(store, commit, filePath);
  // An unreadable, deleted, renamed or binary change, or a memory with nothing concrete
  // to look for, is left to a reviewer.
  if (!section || section.truncated || (section.status !== "modified" && section.status !== "added")) return true;
  if (anchors.length === 0) return true;
  return anchorsIn(section.changedText, anchors).length > 0;
}

/**
 * The stored section when it is complete; otherwise the same change read from the local
 * repository. Stored diffs are bounded across all of a commit's files, so a file late in a
 * large commit is often cut off or absent.
 */
export function cachedFileDiffSection(store: MemoryStore, commit: CommitRecord, filePath: string): FileDiffSection | undefined {
  return cachedRead(store, `diff-section:${commit.hash}\0${filePath}`, () => {
    const stored = fileDiffSection(commit.diffSummary, filePath);
    if (stored && !stored.truncated) return stored;
    return repositorySection(store, commit.hash, filePath) ?? stored;
  });
}

const MAX_REPOSITORY_SECTIONS = 20_000;
/** Commits never change, so a section read once serves the whole process. */
const repositorySections = new Map<string, FileDiffSection | null>();

const sectionKey = (repo: string, hash: string, filePath: string) => `${repo}\0${hash}\0${filePath}`;
function repositoryRoot(store: MemoryStore): string {
  const root = store.paths.rootDir;
  return basename(root) === ".code-butler" ? dirname(root) : root;
}

function repositorySection(store: MemoryStore, hash: string, filePath: string): FileDiffSection | undefined {
  const repo = repositoryRoot(store);
  if (!repositorySections.has(sectionKey(repo, hash, filePath))) {
    // One git call reads this file's change in every indexed commit that may need it.
    const hashes = [...new Set([hash, ...fileCommits(store, filePath).map((commit) => commit.hash)])]
      .filter((commitHash) => !repositorySections.has(sectionKey(repo, commitHash, filePath)));
    if (repositorySections.size + hashes.length > MAX_REPOSITORY_SECTIONS) repositorySections.clear();
    readRepositorySections(repo, new Map(hashes.map((commitHash) => [commitHash, [filePath]])));
  }
  return repositorySections.get(sectionKey(repo, hash, filePath)) ?? undefined;
}

/** Keeps a git command line well below the 32,767 characters Windows allows. */
const MAX_PATHS_LENGTH = 12_000;

/**
 * Reads ahead, in a few git calls, the changes that checking every memory would otherwise read
 * with one call per related file; starting git is slow on Windows. Needs an open read cache.
 * Whatever this leaves out is still read on demand.
 */
export function preloadRepositorySections(store: MemoryStore): void {
  cachedRead(store, "repository-sections-preloaded", () => {
    const repo = repositoryRoot(store);
    const files = store.db.prepare(`
      select distinct file.value as path
        from (select related_files_json as files from memories union all select related_files_json from memory_candidates),
             json_each(case when json_valid(files) then files else '[]' end) as file
       where file.type = 'text' order by path`).all() as Array<{ path: string }>;
    const wanted = new Map<string, { commit: CommitRecord; files: string[] }>();
    for (const { path } of files) {
      for (const commit of fileCommits(store, path)) {
        const entry = wanted.get(commit.hash) ?? { commit, files: [] };
        entry.files.push(path); wanted.set(commit.hash, entry);
      }
    }
    const byFile = new Map<string, string[]>();
    let room = MAX_REPOSITORY_SECTIONS - repositorySections.size;
    for (const { commit, files: paths } of wanted.values()) {
      const stored = splitDiff(commit.diffSummary);
      for (const path of paths) {
        if (room <= 0) break;
        const section = sectionFor(stored, path);
        if (section && !section.truncated || repositorySections.has(sectionKey(repo, commit.hash, path))) continue;
        byFile.set(path, [...(byFile.get(path) ?? []), commit.hash]); room -= 1;
      }
    }
    let batch = new Map<string, string[]>(), length = 0;
    const flush = () => { if (batch.size) readRepositorySections(repo, batch); batch = new Map(); length = 0; };
    for (const [path, hashes] of byFile) {
      if (length + path.length > MAX_PATHS_LENGTH) flush();
      length += path.length + 20;
      for (const hash of hashes) batch.set(hash, [...(batch.get(hash) ?? []), path]);
    }
    flush();
    return true;
  });
}

/** Saves the change to each wanted file in each commit; null when this repository has no such change. */
function readRepositorySections(repo: string, wanted: ReadonlyMap<string, readonly string[]>): void {
  const save = (hash: string, diff: SplitDiff | undefined) => {
    for (const filePath of wanted.get(hash) ?? []) repositorySections.set(sectionKey(repo, hash, filePath), diff && sectionFor(diff, filePath) || null);
  };
  const git = (args: string[], input: string) => execFileSync(gitExecutable(), args, {
    cwd: repo, encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"], windowsHide: true
  });
  const read = (hashes: string[]): void => {
    if (!hashes.length) return;
    const filePaths = [...new Set(hashes.flatMap((hash) => wanted.get(hash) ?? []))];
    let output: string;
    try {
      // Reading one file at a time never pairs renames, so a batch must not either.
      output = git(["show", "--stdin", "--format=%x01%H", "--no-ext-diff", "--no-color", "--no-renames", "--unified=5", "--",
        ...filePaths.map((filePath) => `:(literal)${filePath}`)], `${hashes.join("\n")}\n`);
    } catch {
      // Too much output for one call: halve it. One commit that still fails has nothing to read.
      if (hashes.length === 1) return save(hashes[0]!, undefined);
      const middle = Math.ceil(hashes.length / 2);
      read(hashes.slice(0, middle)); read(hashes.slice(middle));
      return;
    }
    const seen = new Set<string>();
    for (const chunk of output.split(/^\u0001(?=[0-9a-f]{40,64}$)/m).slice(1)) {
      const newline = chunk.indexOf("\n");
      const hash = (newline < 0 ? chunk : chunk.slice(0, newline)).trim();
      seen.add(hash);
      save(hash, newline < 0 ? undefined : splitDiff(chunk.slice(newline + 1)));
    }
    for (const hash of hashes) if (!seen.has(hash)) save(hash, undefined);
  };
  // Memory synced from another device can name commits this repository lacks, and one of them
  // makes git reject the whole list.
  const hashes = [...wanted.keys()];
  let known = new Set<string>();
  try {
    known = new Set(git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${hashes.join("\n")}\n`)
      .split("\n").filter((line) => line.trimEnd().endsWith(" commit")).map((line) => line.split(" ")[0]!));
  } catch { /* Not a repository, or no git: nothing can be read. */ }
  for (const hash of hashes) if (!known.has(hash)) save(hash, undefined);
  read(hashes.filter((hash) => known.has(hash)));
}

/** Indexed commits that touched a file, newest first. */
export function fileCommits(store: MemoryStore, filePath: string): CommitRecord[] {
  // One shared record per commit: a commit carries its whole diff and appears under every file it touched.
  return cachedRead(store, `file-commits-desc:${filePath}`, () => store.findCommits({ filePath, limit: 100 })
    .map((commit) => cachedRead(store, `commit:${commit.hash}`, () => commit) ?? commit)
    .sort((left, right) => right.authoredAt.localeCompare(left.authoredAt) || right.hash.localeCompare(left.hash)));
}

/** The newest commit to a file that could have changed what the memory says. */
export function latestRelevantCommit(store: MemoryStore, memory: AnchorSource, filePath: string): CommitRecord | undefined {
  const anchors = memoryAnchors(memory);
  return cachedRead(store, `latest-relevant:${filePath}\0${JSON.stringify(anchors)}`, () =>
    fileCommits(store, filePath).find((commit) => isRelevantChange(store, commit, filePath, anchors)));
}

/** Relevant commits to a file authored after a time, newest first. */
export function relevantCommitsAfter(store: MemoryStore, memory: AnchorSource, filePath: string, after: number): CommitRecord[] {
  const anchors = memoryAnchors(memory);
  return fileCommits(store, filePath).filter((commit) => {
    const authoredAt = Date.parse(commit.authoredAt);
    return Number.isFinite(authoredAt) && authoredAt > after && isRelevantChange(store, commit, filePath, anchors);
  });
}
