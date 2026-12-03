import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { MemoryType } from "../types.js";
import { recordCompletedMigrationOperation } from "../operations/log.js";
import { removeDatabaseBackup } from "./sqlite-files.js";

export const DEFAULT_MIGRATION_BACKUPS = 1;

export interface SchemaMigration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

export interface MigrationStatus {
  currentVersion: number;
  latestVersion: number;
  pendingVersions: number[];
  latestBackup?: string;
}

interface AppliedMigrationRow {
  version: number;
  name: string;
}

const BASE_SCHEMA = `
  create table if not exists sources (
    id text primary key,
    type text not null check (type in ('conversation', 'commit', 'decision')),
    title text not null,
    origin text not null,
    raw_content text not null,
    metadata_json text not null default '{}',
    created_at text not null
  );
  create table if not exists chunks (
    id text primary key,
    source_id text not null references sources(id) on delete cascade,
    chunk_index integer not null,
    text text not null,
    metadata_json text not null default '{}'
  );
  create virtual table if not exists chunks_fts using fts5(
    chunk_id unindexed, source_id unindexed, source_type unindexed, title, text
  );
  create table if not exists commits (
    hash text primary key, author_name text not null, author_email text not null,
    authored_at text not null, message text not null, changed_files_json text not null,
    diff_summary text not null
  );
  create table if not exists decisions (
    id text primary key, topic text not null, decision text not null, reason text not null,
    status text not null, evidence_json text not null, created_at text not null
  );
  create table if not exists relations (
    id text primary key, from_type text not null, from_id text not null, relation text not null,
    to_type text not null, to_id text not null, locator text
  );
  create table if not exists sync_sources (
    source text primary key check (source in ('git', 'codex', 'claude')),
    enabled integer not null, last_sync_at text, last_success_at text, last_error text,
    metadata_json text not null default '{}'
  );
  create table if not exists sync_cursors (
    source text not null check (source in ('git', 'codex', 'claude')),
    cursor_key text not null, cursor_value text not null, updated_at text not null,
    primary key (source, cursor_key)
  );
  create table if not exists memory_candidates (
    id text primary key,
    type text not null check (type in ('decision', 'bug_fix', 'constraint', 'rejected_approach')),
    title text not null, summary text not null, reason text not null, confidence real not null,
    evidence_json text not null, related_files_json text not null, dedupe_key text not null unique,
    promotion_state text not null check (promotion_state in ('candidate', 'promoted')),
    promoted_memory_id text references memories(id),
    evidence_signature text not null,
    quality_status text not null default 'active' check (quality_status in ('active', 'needs_review', 'quarantined')),
    quality_reasons_json text not null default '[]', last_verified_at text,
    created_at text not null, updated_at text not null
  );
  create table if not exists memories (
    id text primary key,
    type text not null check (type in ('decision', 'bug_fix', 'constraint', 'rejected_approach')),
    title text not null, summary text not null, reason text not null, confidence real not null,
    evidence_json text not null, related_files_json text not null, dedupe_key text not null,
    evidence_signature text not null, source text not null check (source in ('auto', 'manual')),
    quality_status text not null default 'active' check (quality_status in ('active', 'needs_review', 'quarantined')),
    quality_reasons_json text not null default '[]', last_verified_at text,
    subject_key text not null,
    lifecycle_status text not null default 'current' check (lifecycle_status in ('current', 'superseded', 'retracted')),
    valid_from text not null, valid_until text, status_reason text, status_changed_at text not null,
    created_at text not null, promoted_at text not null,
    unique (dedupe_key, evidence_signature, source)
  );
  create table if not exists memory_links (
    id text primary key, owner_kind text not null check (owner_kind in ('candidate', 'memory')),
    owner_id text not null, target_type text not null, target_id text not null, locator text,
    metadata_json text not null default '{}'
  );
  create table if not exists temporary_memories (
    id text primary key, project_id text not null, thread_id text, session_id text, source_adapter text,
    kind text not null check (kind in ('task_state', 'open_question', 'working_hypothesis',
      'recent_test', 'file_context', 'user_instruction')),
    title text not null, summary text not null, details text not null,
    related_files_json text not null, evidence_json text not null, confidence real not null,
    created_at text not null, updated_at text not null, expires_at text not null
  );
  create table if not exists temporary_memory_links (
    id text primary key, memory_id text not null references temporary_memories(id) on delete cascade,
    target_type text not null, target_id text not null, locator text,
    metadata_json text not null default '{}'
  );
  create virtual table if not exists temporary_memories_fts using fts5(
    memory_id unindexed, project_id unindexed, thread_id unindexed, session_id unindexed,
    kind unindexed, title, summary, details
  );
  create table if not exists memory_relations (
    id text primary key,
    from_memory_id text not null references memories(id) on delete cascade,
    to_memory_id text not null references memories(id) on delete cascade,
    relation_type text not null check (relation_type in ('supersedes', 'potentially_contradicts')),
    created_at text not null, reason text,
    check (from_memory_id <> to_memory_id),
    unique (from_memory_id, to_memory_id, relation_type)
  );
  create index if not exists idx_memory_relations_from on memory_relations(from_memory_id, relation_type);
  create index if not exists idx_memory_relations_to on memory_relations(to_memory_id, relation_type);
  create index if not exists idx_memory_relations_type on memory_relations(relation_type, from_memory_id, to_memory_id);
`;

export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 1,
    name: "create base memory schema",
    up(db) {
      db.exec(BASE_SCHEMA);
    }
  },
  {
    version: 2,
    name: "add memory quality metadata",
    up(db) {
      ensureColumn(db, "memory_candidates", "quality_status", "text not null default 'active'");
      ensureColumn(db, "memory_candidates", "quality_reasons_json", "text not null default '[]'");
      ensureColumn(db, "memory_candidates", "last_verified_at", "text");
      ensureColumn(db, "memories", "quality_status", "text not null default 'active'");
      ensureColumn(db, "memories", "quality_reasons_json", "text not null default '[]'");
      ensureColumn(db, "memories", "last_verified_at", "text");
    }
  },
  {
    version: 3,
    name: "add durable memory lifecycle schema",
    up(db) {
      ensureColumn(db, "memory_candidates", "promoted_memory_id", "text references memories(id)");
      ensureColumn(db, "memories", "subject_key", "text not null default ''");
      ensureColumn(db, "memories", "lifecycle_status", "text not null default 'current'");
      ensureColumn(db, "memories", "valid_from", "text not null default ''");
      ensureColumn(db, "memories", "valid_until", "text");
      ensureColumn(db, "memories", "status_reason", "text");
      ensureColumn(db, "memories", "status_changed_at", "text not null default ''");
      const memories = db.prepare("select id, type, title from memories where subject_key = ''").all() as Array<{
        id: string;
        type: MemoryType;
        title: string;
      }>;
      const updateSubject = db.prepare("update memories set subject_key = ? where id = ?");
      for (const memory of memories) {
        updateSubject.run(createV3MemorySubjectKey(memory.type, memory.title), memory.id);
      }
      db.exec(`
        update memories
        set lifecycle_status = case
              when lifecycle_status is null or lifecycle_status = '' then 'current'
              else lifecycle_status
            end,
            valid_from = case when valid_from = '' then created_at else valid_from end,
            status_changed_at = case when status_changed_at = '' then promoted_at else status_changed_at end;
        update memory_candidates
        set promoted_memory_id = (
          select memory.id
          from memories memory
          where memory.dedupe_key = memory_candidates.dedupe_key
            and memory.evidence_signature = memory_candidates.evidence_signature
          limit 1
        )
        where promotion_state = 'promoted'
          and promoted_memory_id is null
          and (
            select count(*)
            from memories memory
            where memory.dedupe_key = memory_candidates.dedupe_key
              and memory.evidence_signature = memory_candidates.evidence_signature
          ) = 1;
        create table if not exists memory_relations (
          id text primary key,
          from_memory_id text not null references memories(id) on delete cascade,
          to_memory_id text not null references memories(id) on delete cascade,
          relation_type text not null check (relation_type in ('supersedes', 'potentially_contradicts')),
          created_at text not null, reason text,
          check (from_memory_id <> to_memory_id),
          unique (from_memory_id, to_memory_id, relation_type)
        );
        create index if not exists idx_memories_lifecycle_status on memories(lifecycle_status);
        create index if not exists idx_memories_subject_key on memories(subject_key);
        create index if not exists idx_memory_relations_from on memory_relations(from_memory_id, relation_type);
        create index if not exists idx_memory_relations_to on memory_relations(to_memory_id, relation_type);
        create index if not exists idx_memory_relations_type on memory_relations(relation_type, from_memory_id, to_memory_id);
        create trigger if not exists validate_memories_lifecycle_status_insert
        before insert on memories when new.lifecycle_status not in ('current', 'superseded', 'retracted')
        begin select raise(abort, 'invalid memory lifecycle status'); end;
        create trigger if not exists validate_memories_lifecycle_status_update
        before update of lifecycle_status on memories when new.lifecycle_status not in ('current', 'superseded', 'retracted')
        begin select raise(abort, 'invalid memory lifecycle status'); end;
      `);
    }
  },
  {
    version: 4,
    name: "add embedding storage schema",
    up(db) {
      db.exec(`
        create table if not exists embedding_jobs (
          owner_kind text not null check (owner_kind in ('chunk', 'memory')),
          owner_id text not null,
          content_hash text not null,
          provider_key text not null,
          endpoint_hash text not null,
          model text not null,
          provider_fingerprint text,
          state text not null check (state in ('pending', 'complete', 'failed')),
          attempts integer not null default 0 check (attempts >= 0),
          last_error text,
          created_at text not null,
          updated_at text not null,
          completed_at text,
          check (
            (state = 'complete' and provider_fingerprint is not null and completed_at is not null)
            or (state <> 'complete' and provider_fingerprint is null and completed_at is null)
          ),
          unique (owner_kind, owner_id, content_hash, provider_key)
        );
        create table if not exists embedding_vectors (
          owner_kind text not null check (owner_kind in ('chunk', 'memory')),
          owner_id text not null,
          content_hash text not null,
          provider_key text not null,
          endpoint_hash text not null,
          model text not null,
          provider_fingerprint text not null,
          dimension integer not null check (dimension > 0),
          vector_blob blob not null,
          created_at text not null,
          updated_at text not null,
          unique (owner_kind, owner_id, content_hash, provider_fingerprint)
        );
        create index if not exists idx_embedding_jobs_owner
          on embedding_jobs(owner_kind, owner_id);
        create index if not exists idx_embedding_jobs_provider_state
          on embedding_jobs(provider_key, state, updated_at);
        create index if not exists idx_embedding_vectors_owner
          on embedding_vectors(owner_kind, owner_id);
        create index if not exists idx_embedding_vectors_provider
          on embedding_vectors(provider_fingerprint, owner_kind, owner_id);
      `);
    }
  },
  {
    version: 5,
    name: "add embedding owner generations",
    up(db) {
      ensureColumn(db, "embedding_jobs", "owner_version", "text not null default ''");
      ensureColumn(db, "embedding_vectors", "owner_version", "text not null default ''");
    }
  },
  {
    version: 6,
    name: "add collision-proof memory lifecycle generations",
    up(db) {
      ensureColumn(db, "memories", "lifecycle_generation", "text not null default ''");
      const memories = db.prepare(
        "select id from memories where lifecycle_generation = ''"
      ).all() as Array<{ id: string }>;
      const updateGeneration = db.prepare(
        "update memories set lifecycle_generation = ? where id = ? and lifecycle_generation = ''"
      );
      for (const memory of memories) updateGeneration.run(randomUUID(), memory.id);
    }
  },
  {
    version: 7,
    name: "add embedding index rebuild generations",
    up(db) {
      ensureColumn(db, "embedding_jobs", "index_generation", "text not null default ''");
      ensureColumn(db, "embedding_jobs", "target_fingerprint", "text");
    }
  },
  {
    version: 8,
    name: "add persistent source failures",
    up(db) {
      db.exec(`
        create table if not exists source_failures (
          id text primary key,
          adapter text not null check (adapter in ('git', 'codex', 'claude')),
          path text not null,
          error_code text not null,
          message text not null,
          first_occurred_at text not null,
          last_occurred_at text not null,
          attempts integer not null default 1 check (attempts > 0),
          resolved_at text,
          unique (adapter, path, error_code)
        );
        create index if not exists idx_source_failures_unresolved
          on source_failures(resolved_at, last_occurred_at desc);
        create index if not exists idx_source_failures_adapter
          on source_failures(adapter, resolved_at, last_occurred_at desc);
      `);
    }
  },
  {
    version: 9,
    name: "add privacy-safe operation log",
    up(db) {
      db.exec(`
        create table if not exists operation_log (
          id text primary key,
          operation_type text not null check (operation_type in (
            'migration', 'lifecycle_change', 'redaction', 'deletion', 'export', 'import',
            'retention_prune', 'recovery'
          )),
          status text not null check (status in ('started', 'completed', 'failed')),
          started_at text not null,
          completed_at text,
          actor text not null check (actor in ('cli', 'mcp', 'system')),
          metadata_json text not null default '{}',
          check (
            (status = 'started' and completed_at is null)
            or (status in ('completed', 'failed') and completed_at is not null)
          )
        );
        create table if not exists source_tombstones (
          source_type text not null check (source_type in ('conversation', 'commit', 'decision')),
          source_id_hash text not null check (
            length(source_id_hash) = 64 and source_id_hash not glob '*[^0-9a-f]*'
          ),
          deleted_at text not null,
          operation_id text not null references operation_log(id),
          primary key (source_type, source_id_hash)
        );
        create index if not exists idx_operation_log_type_started
          on operation_log(operation_type, started_at desc);
        create index if not exists idx_operation_log_status_started
          on operation_log(status, started_at desc);
        create index if not exists idx_source_tombstones_operation
          on source_tombstones(operation_id);
      `);
    }
  },
  {
    version: 10,
    name: "add stable private identity mappings",
    up(db) {
      db.exec(`
        create table if not exists private_identity_mappings (
          raw_hash text primary key check (
            length(raw_hash) = 64 and raw_hash not glob '*[^0-9a-f]*'
          ),
          stored_identity text not null,
          created_at text not null
        );
        create unique index if not exists idx_private_identity_stored
          on private_identity_mappings(stored_identity);
      `);
    }
  },
  {
    version: 11,
    name: "add memory generation origin",
    up(db) {
      for (const table of ["memory_candidates", "memories", "temporary_memories"]) {
        ensureColumn(db, table, "origin_json", "text");
      }
    }
  },
  {
    version: 12,
    name: "add memory scope and applicability",
    up(db) {
      db.exec(BASE_SCHEMA);
      for (const table of ["memory_candidates", "memories", "temporary_memories"]) {
        ensureColumn(db, table, "origin_json", "text");
        ensureColumn(db, table, "scope_json", "text not null default '{\"kind\":\"unspecified\"}'");
        ensureColumn(db, table, "scope_key", "text not null default 'unspecified'");
      }
      rebuildScopedTable(db, "memory_candidates", sql => sql
        .replace(/dedupe_key text not null unique/i, "dedupe_key text not null")
        .replace(/\)\s*$/, ", unique(dedupe_key, scope_key))"));
      rebuildScopedTable(db, "memories", sql => {
        const pattern = /unique\s*\(\s*dedupe_key\s*,\s*evidence_signature\s*,\s*source\s*\)/i;
        return pattern.test(sql)
          ? sql.replace(pattern, "unique(dedupe_key, evidence_signature, source, scope_key)")
          : sql.replace(/\)\s*$/, ", unique(dedupe_key, evidence_signature, source, scope_key))");
      });
      ensureColumn(db, "temporary_memories", "base_id", "text not null default ''");
      db.exec("update temporary_memories set base_id = id where base_id = ''");
      db.exec("create unique index idx_temporary_scope_identity on temporary_memories(base_id, scope_key)");
      rebuildScopedTable(db, "operation_log", sql => sql.replace("'retention_prune', 'recovery'", "'retention_prune', 'recovery', 'scope_change'"));
    }
  },
  {
    version: 13,
    name: "add memory sync layer",
    up(db) {
      // Backfill to 'core' so durable memories keep syncing exactly as before. Never read
      // the installation identity here: a migration must stay pure and deterministic.
      for (const table of ["memory_candidates", "memories", "temporary_memories"]) {
        ensureColumn(db, table, "layer", "text not null default 'core'");
      }
      // The layer joins every uniqueness key so the same fact can exist once per layer;
      // without it a preserved device-layer row collides with an incoming core row on restore.
      rebuildScopedTable(db, "memory_candidates", sql =>
        sql.replace(/unique\s*\(\s*dedupe_key\s*,\s*scope_key\s*\)/i, "unique(dedupe_key, scope_key, layer)"));
      rebuildScopedTable(db, "memories", sql =>
        sql.replace(
          /unique\s*\(\s*dedupe_key\s*,\s*evidence_signature\s*,\s*source\s*,\s*scope_key\s*\)/i,
          "unique(dedupe_key, evidence_signature, source, scope_key, layer)"
        ));
      db.exec("drop index if exists idx_temporary_scope_identity");
      db.exec("create unique index idx_temporary_scope_identity on temporary_memories(base_id, scope_key, layer)");
      db.exec("create index if not exists idx_memories_layer on memories(layer)");
      db.exec("create index if not exists idx_memory_candidates_layer on memory_candidates(layer)");
      db.exec("create index if not exists idx_temporary_memories_layer on temporary_memories(layer)");
      rebuildScopedTable(db, "operation_log", sql => sql.replace("'scope_change'", "'scope_change', 'layer_change'"));
    }
  },
  {
    version: 14,
    name: "add branch memory triage reviews",
    up(db) {
      db.exec(`
        create table if not exists branch_triage_reviews (
          id text primary key,
          memory_id text not null,
          category text not null check (category in ('candidate', 'promoted')),
          branch text not null,
          layer text not null,
          memory_version text not null,
          action text not null check (action in ('promote_to_core', 'discard', 'retain_branch')),
          reason text not null,
          reviewed_at text not null,
          actor text not null check (actor in ('cli', 'mcp', 'system')),
          promoted_memory_id text,
          supersedes_memory_id text,
          unique (memory_id, category, memory_version)
        );
        create index if not exists idx_branch_triage_reviews_memory
          on branch_triage_reviews(memory_id, category, memory_version);
        create index if not exists idx_branch_triage_reviews_branch
          on branch_triage_reviews(branch, reviewed_at desc);
      `);
      const operationLog = db.prepare("select sql from sqlite_master where type = 'table' and name = 'operation_log'").get() as { sql: string } | undefined;
      if (operationLog && !operationLog.sql.includes("'branch_triage'")) {
        rebuildScopedTable(db, "operation_log", sql => sql.replace("'layer_change'", "'layer_change', 'branch_triage'"));
      }
    }
  },
  {
    version: 15,
    name: "add automatic promotion decisions",
    up(db) {
      // Keyed by memory version and policy version so an unchanged deferral is a
      // no-op, while new evidence or a policy change re-opens the decision.
      db.exec(`
        create table if not exists promotion_decisions (
          id text primary key,
          memory_id text not null,
          category text not null check (category in ('candidate', 'promoted')),
          memory_version text not null,
          policy_version integer not null,
          decision text not null check (decision in ('promote', 'converge', 'defer', 'skip')),
          reason_codes_json text not null,
          target_layer text,
          core_memory_id text,
          decided_at text not null,
          actor text not null check (actor in ('cli', 'mcp', 'system')),
          unique (memory_id, category, memory_version, policy_version)
        );
        create index if not exists idx_promotion_decisions_memory
          on promotion_decisions(memory_id, category, memory_version, policy_version);
        create index if not exists idx_promotion_decisions_decided
          on promotion_decisions(decided_at desc);
      `);
      const operationLog = db.prepare("select sql from sqlite_master where type = 'table' and name = 'operation_log'").get() as { sql: string } | undefined;
      if (operationLog && !operationLog.sql.includes("'automatic_promotion'")) {
        rebuildScopedTable(db, "operation_log", sql => sql.replace("'branch_triage'", "'branch_triage', 'automatic_promotion'"));
      }
    }
  },
  {
    version: 16,
    name: "add layer retention decisions",
    up(db) {
      // Keyed like promotion_decisions so a repeated pass is a no-op and a policy
      // change re-opens the decision. Device-local: retention is per-machine.
      db.exec(`
        create table if not exists layer_retention_decisions (
          id text primary key,
          memory_id text not null,
          category text not null check (category in ('candidate', 'promoted')),
          memory_version text not null,
          policy_version integer not null,
          decision text not null check (decision in ('archive', 'skip')),
          reason_codes_json text not null,
          layer text not null,
          decided_at text not null,
          actor text not null check (actor in ('cli', 'mcp', 'system')),
          unique (memory_id, category, memory_version, policy_version)
        );
        create index if not exists idx_layer_retention_decisions_memory
          on layer_retention_decisions(memory_id, category, memory_version, policy_version);
        create index if not exists idx_layer_retention_decisions_decided
          on layer_retention_decisions(decided_at desc);
      `);
      const operationLog = db.prepare("select sql from sqlite_master where type = 'table' and name = 'operation_log'").get() as { sql: string } | undefined;
      if (operationLog && !operationLog.sql.includes("'layer_retention'")) {
        rebuildScopedTable(db, "operation_log", sql => sql.replace("'automatic_promotion'", "'automatic_promotion', 'layer_retention'"));
      }
    }
  },
  {
    version: 17,
    name: "track imported peer layer partitions",
    up(db) {
      // Records which non-core layers arrived from another device. Without it a restore
      // cannot tell a peer's imported rows from this device's own local rows, so it
      // would either resurrect a partition the peer stopped publishing or delete a
      // local layer whose name happens to carry someone else's device id.
      // Keyed by segment, not by layer: a layer name identifies a writer's installation,
      // but two checkouts of one installation publish separate partitions that can both
      // carry the same layer name. Keying on the layer would make the imported set and
      // the published set permanently disagree, and every sync would pull again.
      db.exec(`
        create table if not exists peer_partitions (
          segment_id text primary key,
          layer text not null,
          writer_installation_id text not null,
          fingerprint text not null,
          imported_at text not null
        );
        create index if not exists idx_peer_partitions_layer
          on peer_partitions(layer);
      `);
    }
  },
  {
    version: 18,
    name: "register cloud merge operations",
    up(db) {
      const operationLog = db.prepare("select sql from sqlite_master where type = 'table' and name = 'operation_log'").get() as { sql: string } | undefined;
      if (operationLog && !operationLog.sql.includes("'cloud_merge'")) {
        rebuildScopedTable(db, "operation_log", sql => sql.replace("'layer_retention'", "'layer_retention', 'cloud_merge'"));
      }
    }
  },
  {
    version: 19,
    name: "add durable memory review resolutions",
    up(db) {
      db.exec(`
        create table if not exists memory_review_resolutions (
          id text primary key,
          memory_id text not null,
          category text not null check (category in ('candidate', 'promoted')),
          layer text not null,
          memory_version text not null,
          context_fingerprint text not null,
          action text not null check (action in ('verify', 'correct', 'discard')),
          resolved_reasons_json text not null default '[]',
          reason text not null,
          reviewed_at text not null,
          actor text not null check (actor in ('cli', 'mcp', 'desktop', 'system')),
          replacement_memory_id text,
          replacement_category text check (replacement_category is null or replacement_category in ('candidate', 'promoted')),
          unique (memory_id, category, memory_version, context_fingerprint, action)
        );
        create index if not exists idx_memory_review_resolution_memory
          on memory_review_resolutions(memory_id, category, reviewed_at desc);
        create index if not exists idx_memory_review_resolution_context
          on memory_review_resolutions(memory_id, category, memory_version, context_fingerprint, reviewed_at desc);
        create index if not exists idx_memory_review_resolution_layer
          on memory_review_resolutions(layer, reviewed_at desc);
      `);

      const operationLog = db.prepare("select sql from sqlite_master where type = 'table' and name = 'operation_log'").get() as { sql: string } | undefined;
      if (operationLog && (!operationLog.sql.includes("'memory_review'") || !operationLog.sql.includes("'desktop'"))) {
        rebuildScopedTable(db, "operation_log", sql => sql
          .replace("'cloud_merge'", "'cloud_merge', 'memory_review'")
          .replace("'cli', 'mcp', 'system'", "'cli', 'mcp', 'desktop', 'system'"));
      }
      for (const table of ["branch_triage_reviews", "promotion_decisions", "layer_retention_decisions"]) {
        const row = db.prepare("select sql from sqlite_master where type = 'table' and name = ?").get(table) as { sql: string } | undefined;
        if (row && !row.sql.includes("'desktop'")) {
          rebuildScopedTable(db, table, sql =>
            sql.replace("'cli', 'mcp', 'system'", "'cli', 'mcp', 'desktop', 'system'"));
        }
      }

      for (const table of ["memory_candidates", "memories"]) {
        const rows = db.prepare(
          `select id, quality_reasons_json from ${table}
           where dedupe_key like 'deterministic:config:%'
              or dedupe_key like 'deterministic:docs:%'`
        ).all() as Array<{ id: string; quality_reasons_json: string }>;
        const update = db.prepare(
          `update ${table}
           set quality_status = 'quarantined', quality_reasons_json = ?
           where id = ?`
        );
        for (const row of rows) {
          let reasons: string[] = [];
          try {
            const parsed: unknown = JSON.parse(row.quality_reasons_json);
            if (Array.isArray(parsed)) reasons = parsed.filter((reason): reason is string => typeof reason === "string");
          } catch {
            reasons = [];
          }
          update.run(JSON.stringify([...new Set([...reasons, "legacy_low_signal_heuristic"])].sort()), row.id);
        }
      }
    }
  },
  {
    version: 20,
    name: "move memory quality local and add reconciliation audit",
    up(db) {
      rebuildDurableMemoryTableWithoutQuality(db, "memories");
      rebuildDurableMemoryTableWithoutQuality(db, "memory_candidates");

      const review = db.prepare(
        "select sql from sqlite_master where type = 'table' and name = 'memory_review_resolutions'"
      ).get() as { sql: string } | undefined;
      if (review) {
        rebuildScopedTable(db, "memory_review_resolutions", sql => sql
          .replace("'cli', 'mcp', 'desktop', 'system'", "'cli', 'mcp', 'desktop', 'system', 'ai'")
          .replace(/,\s*unique\s*\(\s*memory_id\s*,\s*category\s*,\s*memory_version\s*,\s*context_fingerprint\s*,\s*action\s*\)\s*/i, "\n"));
      }
      ensureColumn(db, "memory_review_resolutions", "verdict", "text check (verdict is null or verdict in ('current', 'changed', 'obsolete', 'low_value', 'uncertain'))");
      ensureColumn(db, "memory_review_resolutions", "policy_version", "text");
      ensureColumn(db, "memory_review_resolutions", "provider", "text");
      ensureColumn(db, "memory_review_resolutions", "model", "text");
      ensureColumn(db, "memory_review_resolutions", "confidence", "real check (confidence is null or (confidence >= 0 and confidence <= 1))");
      ensureColumn(db, "memory_review_resolutions", "citation_ids_json", "text not null default '[]'");
      ensureColumn(db, "memory_review_resolutions", "reconciliation_run_id", "text");
      ensureColumn(db, "memory_review_resolutions", "reconciliation_item_id", "text");
      db.exec(`
        create index if not exists idx_memory_review_resolution_identity
          on memory_review_resolutions(memory_id, category, memory_version, context_fingerprint, action, reviewed_at desc);
        create index if not exists idx_memory_review_resolution_reconciliation
          on memory_review_resolutions(reconciliation_run_id, reconciliation_item_id);
        create table if not exists memory_review_resolution_compensations (
          id text primary key,
          resolution_id text not null references memory_review_resolutions(id),
          memory_id text not null,
          category text not null check (category in ('candidate', 'promoted')),
          layer text not null,
          reason text not null,
          reverted_at text not null,
          actor text not null check (actor in ('cli', 'mcp', 'desktop', 'system', 'ai')),
          reconciliation_run_id text,
          reconciliation_item_id text,
          unique (resolution_id)
        );
        create index if not exists idx_memory_review_compensation_memory
          on memory_review_resolution_compensations(memory_id, category, reverted_at desc);
        create index if not exists idx_memory_review_compensation_layer
          on memory_review_resolution_compensations(layer, reverted_at desc);
      `);

      const operationLog = db.prepare(
        "select sql from sqlite_master where type = 'table' and name = 'operation_log'"
      ).get() as { sql: string } | undefined;
      if (operationLog && !operationLog.sql.includes("'ai'")) {
        rebuildScopedTable(db, "operation_log", sql => sql.replace(
          "'cli', 'mcp', 'desktop', 'system'",
          "'cli', 'mcp', 'desktop', 'system', 'ai'"
        ));
      }
    }
  }
  ,{
    version: 21,
    name: "index quotation windows and journal retrieval changes",
    up(db: DatabaseSync) {
      db.exec(`
        create index if not exists idx_chunks_source_position on chunks(source_id, chunk_index);
        create table retrieval_identity (id text not null);
        insert into retrieval_identity values (lower(hex(randomblob(16))));
        create table retrieval_changes (
          sequence integer primary key autoincrement,
          entity text not null, entity_id text not null, operation text not null,
          before_json text, after_json text
        );
      `);
      // Triggers journal direct SQL, imports and cascades in the writer transaction too.
      for (const table of ["memories", "memory_candidates", "sources", "chunks", "commits", "memory_relations",
        "memory_review_resolutions", "memory_review_resolution_compensations", "branch_triage_reviews",
        "promotion_decisions", "layer_retention_decisions", "peer_partitions", "source_tombstones", "temporary_memories", "embedding_vectors", "sync_sources"]) {
        const columns = db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
        const key = columns.some(c => c.name === "id") ? "id" : table === "commits" ? "hash" : columns[0]!.name;
        const dependencies=columns.filter(c=>["memory_id","category","from_memory_id","to_memory_id","source_id","layer","changed_files_json"].includes(c.name));
        const context=(row:string)=>`json_object(${dependencies.map(c=>`'${c.name}',${row}.${c.name}`).join(",")})`;
        for (const operation of ["insert", "update", "delete"]) {
          const row = operation === "delete" ? "old" : "new";
          db.exec(`create trigger retrieval_${table}_${operation} after ${operation} on ${table} begin
            insert into retrieval_changes(entity,entity_id,operation,before_json,after_json) values ('${table}',${row}.${key},'${operation}',${operation==="insert" ? "null" : context("old")},${operation==="delete" ? "null" : context("new")}); end;`);
        }
      }
    }
  },
  {
    version: 22,
    name: "retain pending memory extraction evidence",
    up(db: DatabaseSync) {
      db.exec(`
        create table extraction_jobs (
          adapter text not null check (adapter in ('git', 'codex', 'claude')),
          source_type text not null check (source_type in ('conversation', 'commit')),
          source_id text not null,
          enqueued_at text not null,
          attempts integer not null default 0,
          last_attempt_at text,
          last_error text,
          primary key (source_type, source_id)
        );
        create index idx_extraction_jobs_order on extraction_jobs(enqueued_at, source_type, source_id);
        create trigger extraction_jobs_source_deleted after delete on sources begin
          delete from extraction_jobs where source_type = 'conversation' and source_id = old.id;
        end;
        create trigger extraction_jobs_commit_deleted after delete on commits begin
          delete from extraction_jobs where source_type = 'commit' and source_id = old.hash;
        end;
        create table extraction_status (
          id integer primary key check (id = 1),
          last_success_at text
        );
        insert into extraction_status (id) values (1);
      `);
    }
  },
  {
    version: 23,
    name: "add human-readable memory statements",
    up(db: DatabaseSync) {
      ensureColumn(db, "memory_candidates", "statement_json", "text");
      ensureColumn(db, "memories", "statement_json", "text");
    }
  },
  {
    version: 24,
    name: "add memory history and topic handbooks",
    up(db: DatabaseSync) {
      db.exec(`
        create table memory_events (
          id text primary key, event_key text not null unique, kind text not null check(kind in ('coverage','made_durable','sharing_changed','replaced','withdrawn','restored','corrected','wording_accepted','wording_undone')),
          memory_id text not null, category text not null check(category in ('candidate','promoted','temporary')), layer text not null,
          related_memory_id text, related_category text, related_layer text,
          from_value text, to_value text, reason text not null default '',
          actor text not null, occurred_at text not null, recorded integer not null default 0
        );
        create index memory_events_time on memory_events(occurred_at,kind,layer);
        create index memory_events_memory on memory_events(memory_id,category,occurred_at);
        create table memory_topics (
          id text primary key, topic_id text not null, layer text not null,
          name text not null, introduction text not null default '', prefixes_json text not null check(json_valid(prefixes_json) and json_type(prefixes_json)='array'),
          parents_json text not null check(json_valid(parents_json) and json_type(parents_json)='array'), deleted integer not null default 0 check(deleted in (0,1)), created_at text not null
        );
        create index memory_topics_identity on memory_topics(topic_id,layer);
        create table memory_topic_links (
          id text primary key, topic_id text not null, memory_id text not null,
          category text not null check(category='promoted'), layer text not null, mode text not null check(mode in ('include','exclude','default')),
          created_at text not null
        );
        create index memory_topic_links_identity on memory_topic_links(topic_id,memory_id,layer);
        insert into memory_events(id,event_key,kind,memory_id,category,layer,actor,occurred_at)
          values ('coverage-'||lower(hex(randomblob(16))), 'coverage-'||lower(hex(randomblob(16))),
            'coverage','','promoted','core','system',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
        insert into memory_events(id,event_key,kind,memory_id,category,layer,actor,occurred_at,recorded)
          select 'recorded-durable-'||id,'recorded-durable-'||id,'made_durable',id,'promoted',layer,
            'system',promoted_at,1 from memories;
        insert or ignore into memory_events(id,event_key,kind,memory_id,category,layer,
            related_memory_id,related_category,related_layer,reason,actor,occurred_at,recorded)
            select 'recorded-replaced-'||r.id,'recorded-replaced-'||r.id,
            'replaced',r.to_memory_id,'promoted',m.layer,r.from_memory_id,'promoted',n.layer,
            coalesce(r.reason,''),'system',r.created_at,1
          from memory_relations r join memories m on m.id=r.to_memory_id
            left join memories n on n.id=r.from_memory_id where r.relation_type='supersedes';
        insert or ignore into memory_events(id,event_key,kind,memory_id,category,layer,reason,actor,occurred_at,recorded)
          select 'recorded-withdrawn-'||id,'recorded-withdrawn-'||id||'-'||status_changed_at,
            'withdrawn',id,'promoted',layer,coalesce(status_reason,''),'system',status_changed_at,1
          from memories where lifecycle_status='retracted';
        insert or ignore into memory_events(id,event_key,kind,memory_id,category,layer,
            related_memory_id,related_category,related_layer,reason,actor,occurred_at,recorded)
          select 'recorded-review-'||r.id,'recorded-review-'||r.id,
            case when r.action='discard' then 'withdrawn'
              when r.category='candidate' then 'corrected' else 'replaced' end,
            r.memory_id,r.category,r.layer,r.replacement_memory_id,r.replacement_category,
            case r.replacement_category when 'promoted' then (select layer from memories where id=r.replacement_memory_id)
              else (select layer from memory_candidates where id=r.replacement_memory_id) end,
            r.reason,r.actor,r.reviewed_at,1
          from memory_review_resolutions r where r.action in ('correct','discard')
            and not exists(select 1 from memory_events e where e.memory_id=r.memory_id
              and e.category=r.category and e.occurred_at=r.reviewed_at
              and e.kind=case when r.action='discard' then 'withdrawn'
                when r.category='candidate' then 'corrected' else 'replaced' end
              and e.related_memory_id is r.replacement_memory_id);
        insert or ignore into memory_events(id,event_key,kind,memory_id,category,layer,reason,actor,occurred_at,recorded)
          select 'recorded-restore-'||c.id,'recorded-restore-'||c.id,'restored',
            c.memory_id,c.category,c.layer,c.reason,c.actor,c.reverted_at,1
          from memory_review_resolution_compensations c join memory_review_resolutions r on r.id=c.resolution_id
          where r.action in ('correct','discard');
        insert or ignore into memory_events(id,event_key,kind,memory_id,category,layer,reason,actor,occurred_at,recorded)
          select 'recorded-replacement-withdraw-'||c.id,'recorded-replacement-withdraw-'||c.id,'withdrawn',
            r.replacement_memory_id,r.replacement_category,
            coalesce(case r.replacement_category when 'promoted' then (select layer from memories where id=r.replacement_memory_id)
              else (select layer from memory_candidates where id=r.replacement_memory_id) end,r.layer),
            'Replacement withdrawn because review '||r.id||' was reverted.',c.actor,c.reverted_at,1
          from memory_review_resolution_compensations c join memory_review_resolutions r on r.id=c.resolution_id
          where r.action='correct' and r.replacement_memory_id is not null
            and not exists(select 1 from memory_events e where e.kind='withdrawn'
              and e.memory_id=r.replacement_memory_id and e.category=r.replacement_category and e.occurred_at=c.reverted_at);
        insert or ignore into memory_events(id,event_key,kind,memory_id,category,layer,reason,actor,occurred_at,recorded)
          select 'recorded-triage-'||r.id,'recorded-triage-'||r.id,'withdrawn',
            r.memory_id,r.category,r.layer,r.reason,r.actor,r.reviewed_at,1
          from branch_triage_reviews r where r.action='discard'
            and not exists(select 1 from memory_events e where e.kind='withdrawn'
              and e.memory_id=r.memory_id and e.category=r.category and e.occurred_at=r.reviewed_at);
        insert or ignore into memory_events(id,event_key,kind,memory_id,category,layer,from_value,to_value,reason,actor,occurred_at,recorded)
          select 'recorded-share-'||r.id,'recorded-share-'||r.id,'sharing_changed',
            r.promoted_memory_id,'promoted','core',r.layer,'core',r.reason,r.actor,r.reviewed_at,1
          from branch_triage_reviews r where r.action='promote_to_core' and r.promoted_memory_id is not null and r.layer<>'core';
        insert or ignore into memory_events(id,event_key,kind,memory_id,category,layer,reason,actor,occurred_at,recorded)
          select 'recorded-retention-'||r.id,'recorded-retention-'||r.id,'withdrawn',
            r.memory_id,r.category,r.layer,'Layer retention archive (policy v'||r.policy_version||').',r.actor,r.decided_at,1
          from layer_retention_decisions r where r.decision='archive'
            and not exists(select 1 from memory_events e where e.kind='withdrawn'
              and e.memory_id=r.memory_id and e.category=r.category and e.occurred_at=r.decided_at);
      `);
      rebuildScopedTable(db, "memory_review_resolutions", sql => sql.replace("'verify', 'correct', 'discard'", "'verify', 'correct', 'discard', 'accept_wording'"));
      for (const table of ["memory_events", "memory_topics", "memory_topic_links"]) {
        for (const operation of ["insert", "update", "delete"]) {
          const row = operation === "delete" ? "old" : "new";
          db.exec(`create trigger retrieval_${table}_${operation} after ${operation} on ${table} begin
            insert into retrieval_changes(entity,entity_id,operation) values ('${table}',${row}.id,'${operation}'); end;`);
        }
      }
    }
  },
  {
    version: 25,
    name: "add memory usage",
    up(db: DatabaseSync) {
      // One row per memory, kind, day and device (the id hashes all four), so it stays small.
      // No retrieval triggers: usage changes nothing a search returns.
      db.exec(`
        create table if not exists memory_usage (
          id text primary key,
          memory_id text not null,
          category text not null check (category in ('candidate', 'promoted')),
          layer text not null,
          kind text not null check (kind in ('used', 'correction_proposed')),
          day text not null,
          device_id text not null
        );
        create index if not exists memory_usage_memory on memory_usage(memory_id, category, day);
      `);
    }
  },
  {
    version: 26,
    name: "count shared writes for cloud change detection",
    up(db: DatabaseSync) {
      // Local-only: snapshots strip it. Triggers on every shared table are kept current by
      // ensureSharedChangeTriggers at each store init, so tables added later are covered too.
      db.exec(`
        create table if not exists cloud_change_counter (
          id integer primary key check (id = 1),
          shared_writes integer not null default 0
        );
        insert or ignore into cloud_change_counter (id, shared_writes) values (1, 0);
      `);
    }
  },
  {
    version: 27,
    name: "store project rule proposals and approvals",
    up(db: DatabaseSync) {
      db.exec(`
        create table project_rule_events (
          id text primary key,
          kind text not null check (kind in ('proposal', 'revision', 'decision')),
          payload text not null
        );
      `);
    }
  }
] as const;

function rebuildDurableMemoryTableWithoutQuality(
  db: DatabaseSync,
  table: "memory_candidates" | "memories"
): void {
  const objects = db.prepare(
    "select sql from sqlite_master where tbl_name = ? and type in ('index', 'trigger') and sql is not null"
  ).all(table) as Array<{ sql: string }>;
  const next = `${table}_v20_next`;
  if (table === "memory_candidates") {
    db.exec(`
      create table ${next} (
        id text primary key,
        type text not null check (type in ('decision', 'bug_fix', 'constraint', 'rejected_approach')),
        title text not null,
        summary text not null,
        reason text not null,
        confidence real not null,
        evidence_json text not null,
        related_files_json text not null,
        dedupe_key text not null,
        promotion_state text not null check (promotion_state in ('candidate', 'promoted')),
        promoted_memory_id text references memories(id),
        evidence_signature text not null,
        created_at text not null,
        updated_at text not null,
        origin_json text,
        scope_json text not null default '{"kind":"unspecified"}',
        scope_key text not null default 'unspecified',
        layer text not null default 'core',
        unique (dedupe_key, scope_key, layer)
      );
      insert into ${next}
        (id, type, title, summary, reason, confidence, evidence_json, related_files_json,
         dedupe_key, promotion_state, promoted_memory_id, evidence_signature, created_at, updated_at,
         origin_json, scope_json, scope_key, layer)
      select id, type, title, summary, reason, confidence, evidence_json, related_files_json,
             dedupe_key, promotion_state, promoted_memory_id, evidence_signature, created_at, updated_at,
             origin_json, scope_json, scope_key, layer
        from memory_candidates;
    `);
  } else {
    db.exec(`
      create table ${next} (
        id text primary key,
        type text not null check (type in ('decision', 'bug_fix', 'constraint', 'rejected_approach')),
        title text not null,
        summary text not null,
        reason text not null,
        confidence real not null,
        evidence_json text not null,
        related_files_json text not null,
        dedupe_key text not null,
        evidence_signature text not null,
        source text not null check (source in ('auto', 'manual')),
        subject_key text not null,
        lifecycle_status text not null default 'current' check (lifecycle_status in ('current', 'superseded', 'retracted')),
        valid_from text not null,
        valid_until text,
        status_reason text,
        status_changed_at text not null,
        created_at text not null,
        promoted_at text not null,
        lifecycle_generation text not null default '',
        origin_json text,
        scope_json text not null default '{"kind":"unspecified"}',
        scope_key text not null default 'unspecified',
        layer text not null default 'core',
        unique (dedupe_key, evidence_signature, source, scope_key, layer)
      );
      insert into ${next}
        (id, type, title, summary, reason, confidence, evidence_json, related_files_json,
         dedupe_key, evidence_signature, source, subject_key, lifecycle_status, valid_from,
         valid_until, status_reason, status_changed_at, created_at, promoted_at, lifecycle_generation,
         origin_json, scope_json, scope_key, layer)
      select id, type, title, summary, reason, confidence, evidence_json, related_files_json,
             dedupe_key, evidence_signature, source, subject_key, lifecycle_status, valid_from,
             valid_until, status_reason, status_changed_at, created_at, promoted_at, lifecycle_generation,
             origin_json, scope_json, scope_key, layer
        from memories;
    `);
  }
  db.exec(`drop table ${table}`);
  db.exec(`alter table ${next} rename to ${table}`);
  for (const object of objects) {
    if (/quality_status|quality_reasons_json|last_verified_at/i.test(object.sql)) continue;
    db.exec(object.sql);
  }
}

/** Rebuild with FKs disabled by initializeSchema; retain indexes, triggers and IDs. */
function rebuildScopedTable(db: DatabaseSync, table: string, transform: (sql: string) => string): void {
  const schema = db.prepare("select sql from sqlite_master where type = 'table' and name = ?").get(table) as { sql: string };
  const objects = db.prepare("select sql from sqlite_master where tbl_name = ? and type in ('index', 'trigger') and sql is not null").all(table) as Array<{ sql: string }>;
  const sql = transform(schema.sql);
  if (sql === schema.sql) throw new Error(`Cannot migrate scoped table ${table}`);
  db.exec(sql.replace(new RegExp(`CREATE TABLE(?: IF NOT EXISTS)? ["\x60]?${table}["\x60]?`, "i"), `CREATE TABLE ${table}_scope_next`));
  db.exec(`insert into ${table}_scope_next select * from ${table}`);
  db.exec(`drop table ${table}`);
  db.exec(`alter table ${table}_scope_next rename to ${table}`);
  for (const object of objects) db.exec(object.sql);
}

export const CURRENT_SCHEMA_VERSION = SCHEMA_MIGRATIONS.at(-1)?.version ?? 0;

export function createV3MemorySubjectKey(type: MemoryType, title: string): string {
  const normalizedTitle = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return `${type}:${normalizedTitle || "untitled"}`;
}

export function initializeSchema(
  db: DatabaseSync,
  databasePath: string,
  options: { migrations?: readonly SchemaMigration[]; backupRetention?: number; createBackup?: boolean } = {}
): void {
  const migrations = validateMigrations(options.migrations ?? SCHEMA_MIGRATIONS);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(`
    create table if not exists schema_migrations (
      version integer primary key,
      name text not null,
      applied_at text not null
    )
  `);

  const foreignKeys = Number((db.prepare("pragma foreign_keys").get() as { foreign_keys: number }).foreign_keys);
  db.exec("PRAGMA foreign_keys = OFF");
  let backupPath: string | undefined;
  try {
    db.exec("BEGIN IMMEDIATE");
    const applied = validateAppliedMigrations(readAppliedMigrations(db), migrations);
    const pending = migrations.filter((migration) => !applied.has(migration.version));
    if (pending.length === 0) {
      db.exec("COMMIT");
      return;
    }

    if (options.createBackup !== false && hasDataToProtect(db)) backupPath = createDatabaseBackup(databasePath);
    for (const migration of pending) {
      migration.up(db);
      const appliedAt = new Date().toISOString();
      db.prepare("insert into schema_migrations (version, name, applied_at) values (?, ?, ?)").run(
        migration.version,
        migration.name,
        appliedAt
      );
      if (migration.version >= 9 && tableExists(db, "operation_log")) {
        recordCompletedMigrationOperation(db, migration.version, appliedAt);
      }
    }
    if (db.prepare("pragma foreign_key_check").all().length) throw new Error("Migration failed foreign-key verification");
    db.exec("COMMIT");
    if (backupPath) pruneMigrationBackups(databasePath, options.backupRetention ?? DEFAULT_MIGRATION_BACKUPS);
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
  }
}

export function getMigrationStatus(
  db: DatabaseSync,
  databasePath: string,
  migrations: readonly SchemaMigration[] = SCHEMA_MIGRATIONS
): MigrationStatus {
  const applied = tableExists(db, "schema_migrations")
    ? validateAppliedMigrations(readAppliedMigrations(db), migrations)
    : new Set<number>();
  const latestVersion = migrations.at(-1)?.version ?? 0;
  const status: MigrationStatus = {
    currentVersion: applied.size === 0 ? 0 : Math.max(...applied),
    latestVersion,
    pendingVersions: migrations.filter(({ version }) => !applied.has(version)).map(({ version }) => version)
  };
  const latestBackup = listMigrationBackups(databasePath).at(0);
  if (latestBackup) status.latestBackup = latestBackup;
  return status;
}

export function listMigrationBackups(databasePath: string): string[] {
  const directory = dirname(databasePath);
  const prefix = `${basename(databasePath)}.backup-`;
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".sqlite"))
    .map((name) => join(directory, name))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs || right.localeCompare(left));
}

function createDatabaseBackup(databasePath: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${databasePath}.backup-${timestamp}-${randomUUID()}.sqlite`;
  const script = `
    const { backup, DatabaseSync } = require('node:sqlite');
    const source = new DatabaseSync(process.argv[1], { readOnly: true });
    backup(source, process.argv[2]).then(() => source.close());
  `;
  execFileSync(process.execPath, ["-e", script, databasePath, backupPath], { stdio: "ignore", windowsHide: true });
  return backupPath;
}

function pruneMigrationBackups(databasePath: string, retention: number): void {
  for (const backupPath of listMigrationBackups(databasePath).slice(Math.max(0, retention))) {
    removeDatabaseBackup(backupPath);
  }
}

function hasDataToProtect(db: DatabaseSync): boolean {
  const row = db.prepare(
    `select count(*) as count from sqlite_master
     where type in ('table', 'view') and name not like 'sqlite_%' and name <> 'schema_migrations'`
  ).get() as { count: number };
  return row.count > 0;
}

function validateMigrations(migrations: readonly SchemaMigration[]): readonly SchemaMigration[] {
  for (let index = 0; index < migrations.length; index += 1) {
    const migration = migrations[index];
    if (!migration || migration.version !== index + 1) {
      throw new Error("Schema migrations must have contiguous ordered versions starting at 1");
    }
  }
  return migrations;
}

function readAppliedMigrations(db: DatabaseSync): AppliedMigrationRow[] {
  return db.prepare("select version, name from schema_migrations order by version").all() as unknown as AppliedMigrationRow[];
}

function validateAppliedMigrations(
  applied: AppliedMigrationRow[],
  migrations: readonly SchemaMigration[]
): Set<number> {
  const latestVersion = migrations.at(-1)?.version ?? 0;
  const future = applied.find(({ version }) => version > latestVersion);
  if (future) {
    throw new Error(
      `Database uses newer schema version ${future.version}; this Code Butler supports up to ${latestVersion}`
    );
  }
  for (const [index, row] of applied.entries()) {
    const expected = migrations[index];
    if (!expected || row.version !== expected.version) {
      throw new Error("Applied schema migrations must be a contiguous prefix of known versions");
    }
    if (row.name !== expected.name) {
      throw new Error(`Schema migration ${row.version} has incompatible name ${JSON.stringify(row.name)}`);
    }
  }
  return new Set(applied.map(({ version }) => version));
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return db.prepare("select name from sqlite_master where type = 'table' and name = ?").get(table) !== undefined;
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  if (!tableExists(db, table)) return;
  const columns = db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((row) => row.name === column)) return;
  db.exec(`alter table ${table} add column ${column} ${definition}`);
}
