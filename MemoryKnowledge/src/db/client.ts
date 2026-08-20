/**
 * Drizzle client initialization — creates better-sqlite3 Database + drizzle wrapper.
 *
 * Synchronous driver, matches existing store call patterns.
 */

import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import * as schema from "./schema.js";

export type Db = BetterSQLite3Database<typeof schema>;

export interface CreateDbOptions {
  /** Path to SQLite file. Use ":memory:" for in-memory DB. */
  path: string;
  /** Whether to run migrations (CREATE TABLE IF NOT EXISTS) on init. Default true. */
  autoMigrate?: boolean;
}

/**
 * Create a Drizzle-wrapped better-sqlite3 database.
 * Sets WAL mode + busy_timeout for production safety.
 */
export function createDb(opts: CreateDbOptions): { db: Db; raw: Database.Database } {
  if (opts.path !== ":memory:") {
    mkdirSync(dirname(opts.path), { recursive: true });
  }

  const raw = new Database(opts.path);
  raw.pragma("journal_mode = WAL");
  raw.pragma("busy_timeout = 5000");

  const db = drizzle(raw, { schema });

  if (opts.autoMigrate !== false) {
    migrate(db, raw);
  }

  return { db, raw };
}

/**
 * Run idempotent CREATE TABLE IF NOT EXISTS for every table + index.
 * Uses raw SQL for partial unique indexes (Drizzle schema definition generates them
 * via drizzle-kit, but for runtime we ensure tables exist).
 *
 * Safe to run repeatedly and safe on databases created before the composite-asset
 * tables existed: everything is IF NOT EXISTS and no existing table is rewritten.
 */
export function migrate(_db: Db, raw: Database.Database): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_code_graph (
      code_graph_id   TEXT PRIMARY KEY,
      service_id      TEXT NOT NULL,
      team_id         TEXT NOT NULL,
      repo_name       TEXT NOT NULL DEFAULT '',
      repo_url        TEXT NOT NULL,
      branch          TEXT NOT NULL,
      commit_hash     TEXT,
      owner_user_id   TEXT,
      user_id         TEXT,
      agent_id        TEXT,
      task_id         TEXT,
      visibility      TEXT NOT NULL DEFAULT 'team',
      status          TEXT NOT NULL DEFAULT 'pending',
      internal_status TEXT,
      sync_error      TEXT,
      stats_json      TEXT,
      version         INTEGER NOT NULL DEFAULT 0,
      last_sync_at    TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL,
      deleted_at      TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_kcg_team_repo_branch
      ON knowledge_code_graph(service_id, team_id, repo_url, branch)
      WHERE deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_kcg_team_status
      ON knowledge_code_graph(service_id, team_id, status);

    CREATE TABLE IF NOT EXISTS knowledge_wiki (
      wiki_id         TEXT PRIMARY KEY,
      service_id      TEXT NOT NULL,
      team_id         TEXT NOT NULL,
      name            TEXT NOT NULL,
      source_type     TEXT,
      source_url      TEXT,
      owner_user_id   TEXT,
      user_id         TEXT,
      agent_id        TEXT,
      task_id         TEXT,
      visibility      TEXT NOT NULL DEFAULT 'team',
      status          TEXT NOT NULL DEFAULT 'draft',
      internal_status TEXT,
      sync_error      TEXT,
      page_count      INTEGER,
      version         INTEGER NOT NULL DEFAULT 0,
      last_sync_at    TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL,
      deleted_at      TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_kwiki_team_name
      ON knowledge_wiki(service_id, team_id, name)
      WHERE deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_kwiki_team_status
      ON knowledge_wiki(service_id, team_id, status);

    CREATE TABLE IF NOT EXISTS knowledge_wiki_audit (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      wiki_id    TEXT NOT NULL,
      service_id TEXT,
      version    INTEGER NOT NULL DEFAULT 0,
      action     TEXT NOT NULL,
      user_id    TEXT,
      agent_id   TEXT,
      detail     TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_kwa_wiki_version
      ON knowledge_wiki_audit(wiki_id, version DESC);

    CREATE TABLE IF NOT EXISTS knowledge_code_graph_audit (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      code_graph_id TEXT NOT NULL,
      service_id    TEXT,
      version       INTEGER NOT NULL DEFAULT 0,
      action        TEXT NOT NULL,
      user_id       TEXT,
      agent_id      TEXT,
      detail        TEXT,
      created_at    TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_kcga_cg_version
      ON knowledge_code_graph_audit(code_graph_id, version DESC);

    CREATE TABLE IF NOT EXISTS llm_binding (
      service_id     TEXT PRIMARY KEY,
      mode           TEXT NOT NULL DEFAULT 'proxy',
      proxy_base_url TEXT,
      api_key        TEXT,
      model          TEXT,
      base_url       TEXT,
      enabled        INTEGER NOT NULL DEFAULT 1,
      updated_at     TEXT NOT NULL
    );

    -- ── Composite knowledge assets: Team → Workspace → Repository → Wiki/CodeGraph ──
    -- Added after the asset tables above; on an existing DB these four just get
    -- created, nothing else is touched (idempotent for old databases).

    CREATE TABLE IF NOT EXISTS knowledge_workspace (
      workspace_id   TEXT PRIMARY KEY,
      service_id     TEXT NOT NULL,
      team_id        TEXT NOT NULL,
      name           TEXT NOT NULL,
      description    TEXT,
      owner_user_id  TEXT,
      visibility     TEXT NOT NULL DEFAULT 'team',
      service_url    TEXT,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      deleted_at     TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_kws_team_name
      ON knowledge_workspace(service_id, team_id, name)
      WHERE deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_kws_team
      ON knowledge_workspace(service_id, team_id);

    CREATE TABLE IF NOT EXISTS knowledge_repository (
      repository_id        TEXT PRIMARY KEY,
      service_id           TEXT NOT NULL,
      team_id              TEXT NOT NULL,
      name                 TEXT NOT NULL,
      description          TEXT,
      repository_urls_json TEXT,
      tags_json            TEXT,
      default_branch       TEXT,
      owner_user_id        TEXT,
      visibility           TEXT NOT NULL DEFAULT 'team',
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL,
      deleted_at           TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_krepo_team_name
      ON knowledge_repository(service_id, team_id, name)
      WHERE deleted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_krepo_team
      ON knowledge_repository(service_id, team_id);

    CREATE TABLE IF NOT EXISTS knowledge_workspace_repository (
      workspace_id  TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      position      INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL,
      PRIMARY KEY (workspace_id, repository_id)
    );

    CREATE INDEX IF NOT EXISTS idx_kwsr_repository
      ON knowledge_workspace_repository(repository_id);

    CREATE TABLE IF NOT EXISTS knowledge_repository_asset (
      repository_id TEXT NOT NULL,
      asset_type    TEXT NOT NULL,
      asset_id      TEXT NOT NULL,
      created_at    TEXT NOT NULL,
      PRIMARY KEY (repository_id, asset_type, asset_id)
    );

    CREATE INDEX IF NOT EXISTS idx_kra_asset
      ON knowledge_repository_asset(asset_type, asset_id);

    -- ── Repository routing profile ──
    -- Deterministic, regenerated content: name + description + tags + bound wiki
    -- names + wiki page titles. It answers "which repositories should this query go
    -- to?" and nothing else, so it is safe to drop and rebuild at any time.

    CREATE TABLE IF NOT EXISTS knowledge_repository_profile (
      repository_id        TEXT PRIMARY KEY,
      service_id           TEXT NOT NULL,
      team_id              TEXT NOT NULL,
      name                 TEXT NOT NULL,
      description          TEXT,
      tags_json            TEXT,
      repository_url       TEXT,
      default_branch       TEXT,
      wiki_titles_json     TEXT,
      wiki_page_hints_json TEXT,
      search_text          TEXT NOT NULL,
      updated_at           INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_krp_team
      ON knowledge_repository_profile(service_id, team_id);

    -- ── Verified cross-repository relations (Phase 2B) ──
    -- Workspace-scoped by design: the same two Repositories can sit in two Workspaces
    -- and a relation found in one is not a fact about the other. relation_id is a
    -- deterministic hash of (workspace, type, both endpoints), so a rebuild upserts.
    -- Nothing here duplicates a per-repository CodeGraph: only crossing edges live here.

    CREATE TABLE IF NOT EXISTS knowledge_workspace_relation (
      relation_id            TEXT PRIMARY KEY,
      workspace_id           TEXT NOT NULL,
      service_id             TEXT NOT NULL,
      team_id                TEXT NOT NULL,
      relation_type          TEXT NOT NULL,
      source_repository_id   TEXT NOT NULL,
      source_code_graph_id   TEXT NOT NULL,
      source_symbol          TEXT,
      source_qualified_name  TEXT,
      source_file            TEXT,
      source_line            INTEGER,
      source_end_line        INTEGER,
      target_repository_id   TEXT NOT NULL,
      target_code_graph_id   TEXT NOT NULL,
      target_symbol          TEXT,
      target_qualified_name  TEXT,
      target_file            TEXT,
      target_line            INTEGER,
      target_end_line        INTEGER,
      confidence             REAL NOT NULL,
      resolver               TEXT NOT NULL,
      status                 TEXT NOT NULL DEFAULT 'verified',
      signals_json           TEXT NOT NULL,
      evidence_json          TEXT NOT NULL,
      created_at             INTEGER NOT NULL,
      updated_at             INTEGER NOT NULL,
      last_verified_at       INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_kwrel_workspace
      ON knowledge_workspace_relation(service_id, workspace_id);

    CREATE INDEX IF NOT EXISTS idx_kwrel_source
      ON knowledge_workspace_relation(workspace_id, source_repository_id);

    CREATE INDEX IF NOT EXISTS idx_kwrel_target
      ON knowledge_workspace_relation(workspace_id, target_repository_id);

    CREATE INDEX IF NOT EXISTS idx_kwrel_type
      ON knowledge_workspace_relation(workspace_id, relation_type);

    -- FTS5 lexical index over the profile, split into weightable columns so the
    -- router can score a name match above a page-title match. Token text is
    -- pre-tokenised by the SAME tokenizer the wiki engine uses, so CJK bigrams and
    -- English word handling stay identical between routing and wiki search — there
    -- is exactly one tokenizer in this service.
    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_repository_profile_fts USING fts5(
      repository_id UNINDEXED,
      name_tok,
      description_tok,
      tags_tok,
      wiki_tok,
      tokenize = 'unicode61 remove_diacritics 0'
    );
  `);

  // Column migrations — SQLite ALTER TABLE ADD COLUMN is not idempotent,
  // so we check PRAGMA table_info first.
  addColumnIfMissing(raw, "knowledge_code_graph", "service_url", "TEXT");
  addColumnIfMissing(raw, "knowledge_code_graph", "summary", "TEXT");
  addColumnIfMissing(raw, "knowledge_wiki", "service_url", "TEXT");
  addColumnIfMissing(raw, "knowledge_wiki", "summary", "TEXT");
  // service_id on audit tables is nullable → safe to add to existing dev DBs.
  addColumnIfMissing(raw, "knowledge_wiki_audit", "service_id", "TEXT");
  addColumnIfMissing(raw, "knowledge_code_graph_audit", "service_id", "TEXT");
  // Databases created by an earlier build predate these columns; a nullable
  // ADD COLUMN upgrades them without touching existing rows.
  addColumnIfMissing(raw, "knowledge_workspace", "service_url", "TEXT");
  addColumnIfMissing(raw, "knowledge_repository", "default_branch", "TEXT");

  migrateProjectCollectionToWorkspace(raw);
}

/**
 * One-way data migration: the ProjectCollection prototype becomes the Workspace model.
 *
 * LEGACY NAMES BELOW ARE DELIBERATE. `knowledge_project_collection`,
 * `knowledge_project`, `pc-` and `proj-` are the retired prototype's spellings and
 * appear here (and only here, plus this migration's tests) because reading a database
 * written by that build is the entire job. They are not part of the domain model —
 * see `store/types.ts` for that — and must not be reintroduced anywhere else.
 *
 *   knowledge_project_collection (`pc-…`)   → knowledge_workspace  (`ws-…`)
 *   knowledge_project            (`proj-…`) → knowledge_repository (`repo-…`)
 *   knowledge_collection_project           → knowledge_workspace_repository
 *   knowledge_project_asset                → knowledge_repository_asset
 *
 * Ids keep their 8-char random suffix (`pc-4a7b2c31` → `ws-4a7b2c31`), so every
 * Workspace↔Repository and Repository↔Asset relation survives the rewrite without a
 * side lookup table. An id that does not carry the legacy prefix is copied verbatim.
 *
 * Idempotent by construction: each legacy table is dropped once its rows have been
 * copied, so a second run finds nothing left to do. The whole thing runs in ONE
 * transaction — a failure anywhere leaves every legacy table intact and untouched
 * rather than half-migrated.
 *
 * `INSERT OR IGNORE` covers a database that was already partly migrated, and the
 * partial unique index on (service_id, team_id, name): a legacy row whose name is
 * already taken by a hand-created Workspace is skipped rather than aborting the
 * migration. Per-table copied-row counts are returned so the caller can log them.
 *
 * Fields that do not map one-to-one: `knowledge_repository.default_branch` is new and
 * is left NULL for migrated rows (the prototype never captured a branch), and the
 * repository profile index is NOT built here — profiles are (re)generated lazily by
 * `RepositoryProfileService`, which is the only writer of that table.
 */
export interface WorkspaceRenameMigrationReport {
  ran: boolean;
  workspaces: number;
  repositories: number;
  workspaceRepositories: number;
  repositoryAssets: number;
}

export function migrateProjectCollectionToWorkspace(
  raw: Database.Database,
): WorkspaceRenameMigrationReport {
  const report: WorkspaceRenameMigrationReport = {
    ran: false,
    workspaces: 0,
    repositories: 0,
    workspaceRepositories: 0,
    repositoryAssets: 0,
  };

  const legacy = LEGACY_WORKSPACE_TABLES.filter((t) => tableExists(raw, t));
  if (legacy.length === 0) return report;

  // The very first prototype build had no service_url; add it before the SELECT so
  // the column list below is valid on every vintage of the legacy schema.
  if (tableExists(raw, "knowledge_project_collection")) {
    addColumnIfMissing(raw, "knowledge_project_collection", "service_url", "TEXT");
  }

  // Legacy `pc-` is 3 chars → substr from 4; legacy `proj-` is 5 chars → substr from 6.
  const wsId = (col: string) =>
    `CASE WHEN ${col} LIKE 'pc-%' THEN 'ws-' || substr(${col}, 4) ELSE ${col} END`;
  const repoId = (col: string) =>
    `CASE WHEN ${col} LIKE 'proj-%' THEN 'repo-' || substr(${col}, 6) ELSE ${col} END`;

  raw.transaction(() => {
    if (tableExists(raw, "knowledge_project_collection")) {
      report.workspaces = raw
        .prepare(
          `INSERT OR IGNORE INTO knowledge_workspace
             (workspace_id, service_id, team_id, name, description, owner_user_id,
              visibility, service_url, created_at, updated_at, deleted_at)
           SELECT ${wsId("collection_id")}, service_id, team_id, name, description,
                  owner_user_id, visibility, service_url, created_at, updated_at, deleted_at
           FROM knowledge_project_collection`,
        )
        .run().changes;
    }
    if (tableExists(raw, "knowledge_project")) {
      report.repositories = raw
        .prepare(
          `INSERT OR IGNORE INTO knowledge_repository
             (repository_id, service_id, team_id, name, description, repository_urls_json,
              tags_json, default_branch, owner_user_id, visibility, created_at, updated_at, deleted_at)
           SELECT ${repoId("project_id")}, service_id, team_id, name, description,
                  repository_urls_json, tags_json, NULL, owner_user_id, visibility,
                  created_at, updated_at, deleted_at
           FROM knowledge_project`,
        )
        .run().changes;
    }
    if (tableExists(raw, "knowledge_collection_project")) {
      report.workspaceRepositories = raw
        .prepare(
          `INSERT OR IGNORE INTO knowledge_workspace_repository
             (workspace_id, repository_id, position, created_at)
           SELECT ${wsId("collection_id")}, ${repoId("project_id")}, position, created_at
           FROM knowledge_collection_project`,
        )
        .run().changes;
    }
    if (tableExists(raw, "knowledge_project_asset")) {
      report.repositoryAssets = raw
        .prepare(
          `INSERT OR IGNORE INTO knowledge_repository_asset
             (repository_id, asset_type, asset_id, created_at)
           SELECT ${repoId("project_id")}, asset_type, asset_id, created_at
           FROM knowledge_project_asset`,
        )
        .run().changes;
    }
    // Dropping is what makes the migration idempotent. Order does not matter: the
    // legacy tables carry no foreign keys.
    for (const table of legacy) raw.exec(`DROP TABLE ${table};`);
  })();

  report.ran = true;
  return report;
}

/** Legacy prototype tables, listed in the order they are read above. */
const LEGACY_WORKSPACE_TABLES = [
  "knowledge_project_collection",
  "knowledge_project",
  "knowledge_collection_project",
  "knowledge_project_asset",
] as const;

/** True when `name` is a table in this database. */
function tableExists(raw: Database.Database, name: string): boolean {
  const row = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row !== undefined;
}

/** Add a column to a table if it doesn't already exist. SQLite-safe. */
function addColumnIfMissing(
  raw: Database.Database,
  table: string,
  column: string,
  type: string,
): void {
  const cols = raw.pragma(`table_info(${table})`) as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type};`);
  }
}
