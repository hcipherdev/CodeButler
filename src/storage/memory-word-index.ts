import { DatabaseSync, type StatementSync } from "node:sqlite";

import { parseStatement } from "../memory/statement.js";
import { MEMORY_RANK_CAP, MEMORY_WORDS_FTS, memoryIndexColumns, rankMemoryWords } from "../search/memory-text-index.js";
import type { MemoryType } from "../types.js";

/**
 * Device-local word index over the canonical memory tables, kept in memory and never persisted,
 * so it needs no migration and never reaches snapshots or exports. It is built lazily per open
 * connection and kept current from `retrieval_changes`, which triggers journal for every write
 * path: store methods, cloud merges, privacy rewrites, restores and raw SQL.
 */
type Category = "promoted" | "candidate";

interface IndexEntry {
  db: DatabaseSync;
  identity: string;
  sequence: number;
  /** Keys re-read inside an open transaction; a rollback may undo them, so they are re-read again later. */
  dirty: Set<string>;
  statements: Map<string, StatementSync>;
}

interface IndexRow {
  id: string;
  type: MemoryType;
  title: string;
  summary: string;
  reason: string;
  statement_json: string | null;
  related_files_json: string;
}

const indexes = new WeakMap<DatabaseSync, IndexEntry>();
/** Past this many journaled changes a rebuild is cheaper than replaying them. */
const REBUILD_THRESHOLD = 2000;
const TABLES: Record<Category, { source: string; words: string; filter: string; order: string }> = {
  promoted: { source: "memories", words: "memory_words_promoted", filter: "", order: "promoted_at, created_at" },
  candidate: { source: "memory_candidates", words: "memory_words_candidate", filter: "promotion_state = 'candidate'", order: "updated_at, created_at, rowid" }
};

/** Ranked ids of one category's rows for a free-text query, best first; see RankedMemoryMatch.rank. */
export function rankStoredMemories(db: DatabaseSync, category: Category, query: string, cap = MEMORY_RANK_CAP): Array<{ id: string; matched: number; rank: number }> {
  const entry = currentIndex(db);
  const prepare = (sql: string) => statement(entry, sql);
  const ranked = rankMemoryWords(prepare, TABLES[category].words, query, {
    cap,
    rescue: (term, limit) => (prepare("select rowid from memory_rows where category = ? and instr(haystack, ?) > 0 order by rowid desc limit ?")
      .all(category, term, limit) as Array<{ rowid: number }>).map((row) => Number(row.rowid))
  });
  if (ranked.length === 0) return [];
  const ids = new Map((prepare("select rowid, id from memory_rows where rowid in (select value from json_each(?))")
    .all(JSON.stringify(ranked.map((match) => match.rowid))) as Array<{ rowid: number; id: string }>).map((row) => [Number(row.rowid), row.id]));
  return ranked.flatMap((match) => {
    const id = ids.get(match.rowid);
    return id === undefined ? [] : [{ id, matched: match.matched, rank: match.rank }];
  });
}

/** Releases the index of a connection that is closing. */
export function dropStoredMemoryIndex(db: DatabaseSync): void {
  const entry = indexes.get(db);
  if (!entry) return;
  indexes.delete(db);
  entry.db.close();
}

function currentIndex(db: DatabaseSync): IndexEntry {
  const position = journalPosition(db);
  let entry = indexes.get(db);
  if (!position || !entry || entry.identity !== position.identity || position.sequence < entry.sequence || position.oldest > entry.sequence + 1) {
    if (entry) entry.db.close();
    entry = buildIndex(db, position);
    indexes.set(db, entry);
    return entry;
  }
  const changed = position.sequence > entry.sequence
    ? db.prepare(
      "select entity, entity_id from retrieval_changes where sequence > ? and entity in ('memories', 'memory_candidates') order by sequence"
    ).all(entry.sequence) as Array<{ entity: string; entity_id: string }>
    : [];
  if (changed.length > REBUILD_THRESHOLD) {
    entry.db.close();
    entry = buildIndex(db, position);
    indexes.set(db, entry);
    return entry;
  }
  const keys = new Set(entry.dirty);
  for (const change of changed) keys.add(`${change.entity === "memories" ? "promoted" : "candidate"}\0${change.entity_id}`);
  for (const key of keys) {
    const [category, id] = key.split("\0") as [Category, string];
    resync(db, entry, category, id);
  }
  if (db.isTransaction) {
    // A rollback can undo these rows and reuse their sequence numbers, so the cursor stays put.
    for (const key of keys) entry.dirty.add(key);
  } else {
    entry.dirty.clear();
    entry.sequence = position.sequence;
  }
  return entry;
}

function journalPosition(db: DatabaseSync): { identity: string; sequence: number; oldest: number } | undefined {
  try {
    const identity = (db.prepare("select id from retrieval_identity").get() as { id: string } | undefined)?.id ?? "";
    const row = db.prepare("select coalesce(max(sequence), 0) as newest, coalesce(min(sequence), 0) as oldest from retrieval_changes").get() as { newest: number; oldest: number };
    return { identity, sequence: Number(row.newest), oldest: Number(row.oldest) };
  } catch {
    // A store without the journal (never initialized) is rebuilt on every read.
    return undefined;
  }
}

function buildIndex(db: DatabaseSync, position: ReturnType<typeof journalPosition>): IndexEntry {
  const index = new DatabaseSync(":memory:");
  index.exec(`
    create table memory_rows(rowid integer primary key, category text not null, id text not null, haystack text not null, unique(category, id));
    create virtual table memory_words_promoted using ${MEMORY_WORDS_FTS};
    create virtual table memory_words_candidate using ${MEMORY_WORDS_FTS};
  `);
  const entry: IndexEntry = {
    db: index,
    identity: position?.identity ?? "",
    // Without a journal the entry never advances, so each read rebuilds.
    sequence: position && !db.isTransaction ? position.sequence : -1,
    dirty: new Set(),
    statements: new Map()
  };
  index.exec("begin");
  try {
    for (const category of ["promoted", "candidate"] as const) {
      const table = TABLES[category];
      const rows = db.prepare(
        `select id, type, title, summary, reason, statement_json, related_files_json from ${table.source}
         ${table.filter ? `where ${table.filter}` : ""} order by ${table.order}`
      ).iterate() as Iterable<IndexRow>;
      for (const row of rows) insertRow(entry, category, row);
    }
    index.exec("commit");
  } catch (error) {
    index.exec("rollback");
    index.close();
    throw error;
  }
  if (position && db.isTransaction) entry.sequence = -1;
  return entry;
}

/** Re-reads one row from the canonical table, so the index always reflects committed or visible state. */
function resync(db: DatabaseSync, entry: IndexEntry, category: Category, id: string): void {
  const existing = statement(entry, "select rowid from memory_rows where category = ? and id = ?").get(category, id) as { rowid: number } | undefined;
  if (existing) {
    statement(entry, `delete from ${TABLES[category].words} where rowid = ?`).run(existing.rowid);
    statement(entry, "delete from memory_rows where rowid = ?").run(existing.rowid);
  }
  const table = TABLES[category];
  const row = db.prepare(
    `select id, type, title, summary, reason, statement_json, related_files_json from ${table.source}
     where id = ? ${table.filter ? `and ${table.filter}` : ""}`
  ).get(id) as IndexRow | undefined;
  if (row) insertRow(entry, category, row);
}

function insertRow(entry: IndexEntry, category: Category, row: IndexRow): void {
  const statementValue = parseStatement(row.statement_json, row.type);
  let relatedFiles: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.related_files_json);
    if (Array.isArray(parsed)) relatedFiles = parsed.filter((file): file is string => typeof file === "string");
  } catch { /* Malformed file lists index nothing. */ }
  // Matches the canonical mapper: a parsed statement's text is the summary shown to readers.
  const columns = memoryIndexColumns({ title: row.title, summary: statementValue?.text ?? row.summary, reason: row.reason, statement: statementValue, relatedFiles });
  const inserted = statement(entry, "insert into memory_rows(category, id, haystack) values (?, ?, ?)").run(category, row.id, columns.haystack);
  statement(entry, `insert into ${TABLES[category].words}(rowid, title, claim, reason, fields, files) values (?, ?, ?, ?, ?, ?)`)
    .run(Number(inserted.lastInsertRowid), columns.title, columns.claim, columns.reason, columns.fields, columns.files);
}

function statement(entry: IndexEntry, sql: string): StatementSync {
  let prepared = entry.statements.get(sql);
  if (!prepared) {
    prepared = entry.db.prepare(sql);
    entry.statements.set(sql, prepared);
  }
  return prepared;
}
