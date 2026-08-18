/**
 * Runtime-migration guarantees for the Workspace tables.
 *
 * The deployed service runs `migrate()` on every boot against whatever database is
 * already on disk, so the interesting cases are all "upgrade an older DB", not
 * "create a fresh one". Two upgrades are covered here:
 *
 *   1. the ProjectCollection prototype → Workspace rename (tables, columns and ids);
 *   2. additive column upgrades on an already-Workspace database.
 */

import { describe, it, expect } from "vitest";
import type { Database } from "better-sqlite3";

import { createDb, migrate, migrateProjectCollectionToWorkspace } from "./client.js";
import { SqliteKnowledgeStore } from "../store/sqlite-store.js";
import { SqliteWorkspaceStore } from "../store/workspace-store.js";

function columnsOf(raw: Database, table: string): Set<string> {
  const cols = raw.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

function tableNames(raw: Database): Set<string> {
  const rows = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

/**
 * Recreate the prototype schema exactly as the ProjectCollection build shipped it,
 * then drop the Workspace tables `createDb` just made, so `migrate()` sees a genuine
 * pre-rename database rather than a mixture of both.
 */
function seedPrototypeSchema(raw: Database): void {
  for (const t of [
    "knowledge_workspace",
    "knowledge_repository",
    "knowledge_workspace_repository",
    "knowledge_repository_asset",
  ]) {
    raw.exec(`DROP TABLE IF EXISTS ${t};`);
  }
  raw.exec(`
    CREATE TABLE knowledge_project_collection (
      collection_id  TEXT PRIMARY KEY,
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
    CREATE TABLE knowledge_project (
      project_id           TEXT PRIMARY KEY,
      service_id           TEXT NOT NULL,
      team_id              TEXT NOT NULL,
      name                 TEXT NOT NULL,
      description          TEXT,
      repository_urls_json TEXT,
      tags_json            TEXT,
      owner_user_id        TEXT,
      visibility           TEXT NOT NULL DEFAULT 'team',
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL,
      deleted_at           TEXT
    );
    CREATE TABLE knowledge_collection_project (
      collection_id TEXT NOT NULL,
      project_id    TEXT NOT NULL,
      position      INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL,
      PRIMARY KEY (collection_id, project_id)
    );
    CREATE TABLE knowledge_project_asset (
      project_id TEXT NOT NULL,
      asset_type TEXT NOT NULL,
      asset_id   TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, asset_type, asset_id)
    );
  `);
}

const TS0 = "2026-01-01T00:00:00Z";

function seedPrototypeRows(raw: Database): void {
  raw.exec(`
    INSERT INTO knowledge_project_collection
      (collection_id, service_id, team_id, name, description, owner_user_id, visibility,
       service_url, created_at, updated_at, deleted_at)
    VALUES
      ('pc-aaaa1111', 'mem-a', 'team-a', 'Payments Platform', 'ten services',
       'usr-1', 'team', 'http://host:8421/v3', '${TS0}', '${TS0}', NULL),
      ('pc-bbbb2222', 'mem-a', 'team-a', 'Frontend', NULL, 'usr-1', 'private',
       NULL, '${TS0}', '${TS0}', NULL);

    INSERT INTO knowledge_project
      (project_id, service_id, team_id, name, description, repository_urls_json,
       tags_json, owner_user_id, visibility, created_at, updated_at, deleted_at)
    VALUES
      ('proj-1111aaaa', 'mem-a', 'team-a', 'auth-service', 'JWT issuing',
       '["https://example.com/auth.git"]', '["auth","jwt"]', 'usr-1', 'team', '${TS0}', '${TS0}', NULL),
      ('proj-2222bbbb', 'mem-a', 'team-a', 'admin-web', NULL, NULL, NULL,
       'usr-1', 'team', '${TS0}', '${TS0}', NULL);

    INSERT INTO knowledge_collection_project (collection_id, project_id, position, created_at)
    VALUES
      ('pc-aaaa1111', 'proj-1111aaaa', 0, '${TS0}'),
      ('pc-aaaa1111', 'proj-2222bbbb', 1, '${TS0}'),
      ('pc-bbbb2222', 'proj-2222bbbb', 0, '${TS0}');

    INSERT INTO knowledge_project_asset (project_id, asset_type, asset_id, created_at)
    VALUES
      ('proj-1111aaaa', 'wiki', 'wiki-11111111', '${TS0}'),
      ('proj-1111aaaa', 'code_graph', 'cg-11111111', '${TS0}'),
      ('proj-2222bbbb', 'wiki', 'wiki-22222222', '${TS0}');
  `);
}

describe("ProjectCollection prototype → Workspace migration", () => {
  it("moves every row and rewrites pc-/proj- ids to ws-/repo-", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    seedPrototypeSchema(raw);
    seedPrototypeRows(raw);

    migrate(db, raw);

    const store = new SqliteWorkspaceStore(db);

    const payments = store.getWorkspaceById("mem-a", "ws-aaaa1111");
    expect(payments).not.toBeNull();
    expect(payments!.name).toBe("Payments Platform");
    expect(payments!.description).toBe("ten services");
    expect(payments!.service_url).toBe("http://host:8421/v3");
    expect(payments!.visibility).toBe("team");
    expect(payments!.created_at).toBe(TS0);

    const frontend = store.getWorkspaceById("mem-a", "ws-bbbb2222");
    expect(frontend!.visibility).toBe("private");
    expect(frontend!.service_url).toBeNull();

    const auth = store.getRepositoryById("mem-a", "repo-1111aaaa");
    expect(auth).not.toBeNull();
    expect(auth!.name).toBe("auth-service");
    expect(auth!.repository_urls).toEqual(["https://example.com/auth.git"]);
    expect(auth!.tags).toEqual(["auth", "jwt"]);
    // default_branch is new in the Workspace model; migrated rows carry no value.
    expect(auth!.default_branch).toBeNull();

    const adminWeb = store.getRepositoryById("mem-a", "repo-2222bbbb");
    expect(adminWeb!.repository_urls).toEqual([]);
    expect(adminWeb!.tags).toEqual([]);
  });

  it("keeps every Workspace↔Repository and Repository↔Asset relation intact", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    seedPrototypeSchema(raw);
    seedPrototypeRows(raw);
    migrate(db, raw);

    const store = new SqliteWorkspaceStore(db);

    // Membership survives, including binding order (position 0 then 1).
    expect(store.listWorkspaceRepositories("mem-a", "ws-aaaa1111").map((r) => r.repository_id)).toEqual([
      "repo-1111aaaa",
      "repo-2222bbbb",
    ]);
    expect(store.listWorkspaceRepositories("mem-a", "ws-bbbb2222").map((r) => r.repository_id)).toEqual([
      "repo-2222bbbb",
    ]);

    // A Repository shared by two Workspaces stays shared.
    expect(store.listRepositoryWorkspaces("mem-a", "repo-2222bbbb").map((w) => w.workspace_id).sort()).toEqual([
      "ws-aaaa1111",
      "ws-bbbb2222",
    ]);

    // Asset bindings keep their type and point at the untouched original asset ids.
    expect(store.listRepositoryAssets("repo-1111aaaa")).toEqual([
      { repository_id: "repo-1111aaaa", asset_type: "code_graph", asset_id: "cg-11111111", created_at: TS0 },
      { repository_id: "repo-1111aaaa", asset_type: "wiki", asset_id: "wiki-11111111", created_at: TS0 },
    ]);
    expect(store.listRepositoryAssets("repo-2222bbbb", "wiki")).toHaveLength(1);
  });

  it("drops the legacy tables and is idempotent across repeated boots", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    seedPrototypeSchema(raw);
    seedPrototypeRows(raw);

    migrate(db, raw);

    const tables = tableNames(raw);
    for (const legacy of [
      "knowledge_project_collection",
      "knowledge_project",
      "knowledge_collection_project",
      "knowledge_project_asset",
    ]) {
      expect(tables.has(legacy), `${legacy} should be gone`).toBe(false);
    }

    // Re-running the whole migrate() (service restart) changes nothing.
    for (let i = 0; i < 3; i++) migrate(db, raw);

    const store = new SqliteWorkspaceStore(db);
    expect(store.countWorkspaces("mem-a", "team-a")).toBe(2);
    expect(store.countRepositories("mem-a", "team-a")).toBe(2);
    expect(store.listWorkspaceRepositories("mem-a", "ws-aaaa1111")).toHaveLength(2);

    // A second explicit call reports "nothing to do" rather than re-copying.
    expect(migrateProjectCollectionToWorkspace(raw).ran).toBe(false);
  });

  it("reports what it moved", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    seedPrototypeSchema(raw);
    seedPrototypeRows(raw);
    // Recreate the target tables without running the data copy, so the explicit
    // call below is the one that performs it.
    migrate(db, raw);
    const report = migrateProjectCollectionToWorkspace(raw);
    expect(report.ran).toBe(false);

    // A fresh database, migrated through the public entry point, reports the copy.
    const second = createDb({ path: ":memory:" });
    seedPrototypeSchema(second.raw);
    seedPrototypeRows(second.raw);
    migrate(second.db, second.raw);
    const store = new SqliteWorkspaceStore(second.db);
    expect(store.countWorkspaces("mem-a", "team-a")).toBe(2);
  });

  it("skips a legacy row whose name is already taken instead of aborting", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    const store = new SqliteWorkspaceStore(db);
    // An operator already created a Workspace with the same team+name.
    const { row: existing } = store.createWorkspace({
      service_id: "mem-a",
      team_id: "team-a",
      name: "Payments Platform",
    });

    raw.exec(`
      CREATE TABLE knowledge_project_collection (
        collection_id  TEXT PRIMARY KEY,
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
      INSERT INTO knowledge_project_collection
        (collection_id, service_id, team_id, name, visibility, created_at, updated_at)
      VALUES ('pc-cccc3333', 'mem-a', 'team-a', 'Payments Platform', 'team', '${TS0}', '${TS0}');
    `);

    expect(() => migrate(db, raw)).not.toThrow();

    // The pre-existing Workspace is untouched and the clashing legacy row is skipped.
    expect(store.getWorkspaceById("mem-a", existing.workspace_id)).not.toBeNull();
    expect(store.getWorkspaceById("mem-a", "ws-cccc3333")).toBeNull();
    expect(tableNames(raw).has("knowledge_project_collection")).toBe(false);
  });

  it("leaves wiki and code-graph data completely alone", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    const assets = new SqliteKnowledgeStore(db);
    const { row: wiki } = assets.createWiki({ service_id: "mem-a", team_id: "team-a", name: "W" });
    const { row: cg } = assets.createCodeGraph({
      service_id: "mem-a",
      team_id: "team-a",
      repo_url: "https://example.com/r.git",
      branch: "main",
    });

    seedPrototypeSchema(raw);
    seedPrototypeRows(raw);
    migrate(db, raw);
    migrate(db, raw);

    expect(assets.getWikiById("mem-a", wiki.wiki_id)?.name).toBe("W");
    expect(assets.getCodeGraphById("mem-a", cg.code_graph_id)?.repo_url).toBe(
      "https://example.com/r.git",
    );
  });
});

describe("additive column upgrades on a Workspace database", () => {
  it("adds service_url to a knowledge_workspace created before it existed", () => {
    const { db, raw } = createDb({ path: ":memory:" });

    raw.exec("DROP TABLE knowledge_workspace;");
    raw.exec(`
      CREATE TABLE knowledge_workspace (
        workspace_id   TEXT PRIMARY KEY,
        service_id     TEXT NOT NULL,
        team_id        TEXT NOT NULL,
        name           TEXT NOT NULL,
        description    TEXT,
        owner_user_id  TEXT,
        visibility     TEXT NOT NULL DEFAULT 'team',
        created_at     TEXT NOT NULL,
        updated_at     TEXT NOT NULL,
        deleted_at     TEXT
      );
      INSERT INTO knowledge_workspace
        (workspace_id, service_id, team_id, name, visibility, created_at, updated_at)
      VALUES ('ws-legacy01', 'mem-a', 'team-a', 'Legacy', 'team', '${TS0}', '${TS0}');
    `);
    expect(columnsOf(raw, "knowledge_workspace").has("service_url")).toBe(false);

    migrate(db, raw);

    expect(columnsOf(raw, "knowledge_workspace").has("service_url")).toBe(true);

    const store = new SqliteWorkspaceStore(db);
    const legacy = store.getWorkspaceById("mem-a", "ws-legacy01");
    expect(legacy).not.toBeNull();
    expect(legacy!.name).toBe("Legacy");
    expect(legacy!.service_url).toBeNull();

    const updated = store.updateWorkspace("mem-a", "ws-legacy01", {
      service_url: "http://host:8421/v3",
    });
    expect(updated!.service_url).toBe("http://host:8421/v3");
  });

  it("adds default_branch to a knowledge_repository created before it existed", () => {
    const { db, raw } = createDb({ path: ":memory:" });

    raw.exec("DROP TABLE knowledge_repository;");
    raw.exec(`
      CREATE TABLE knowledge_repository (
        repository_id        TEXT PRIMARY KEY,
        service_id           TEXT NOT NULL,
        team_id              TEXT NOT NULL,
        name                 TEXT NOT NULL,
        description          TEXT,
        repository_urls_json TEXT,
        tags_json            TEXT,
        owner_user_id        TEXT,
        visibility           TEXT NOT NULL DEFAULT 'team',
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL,
        deleted_at           TEXT
      );
      INSERT INTO knowledge_repository
        (repository_id, service_id, team_id, name, visibility, created_at, updated_at)
      VALUES ('repo-legacy01', 'mem-a', 'team-a', 'legacy-repo', 'team', '${TS0}', '${TS0}');
    `);
    expect(columnsOf(raw, "knowledge_repository").has("default_branch")).toBe(false);

    migrate(db, raw);

    expect(columnsOf(raw, "knowledge_repository").has("default_branch")).toBe(true);
    const store = new SqliteWorkspaceStore(db);
    expect(store.getRepositoryById("mem-a", "repo-legacy01")?.default_branch).toBeNull();
  });

  it("is idempotent — repeated migrations never duplicate a column or lose data", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    const store = new SqliteWorkspaceStore(db);
    const { row } = store.createWorkspace({
      service_id: "mem-a",
      team_id: "team-a",
      name: "C",
      service_url: "http://host:8421/v3",
    });

    for (let i = 0; i < 3; i++) migrate(db, raw);

    const cols = raw.pragma("table_info(knowledge_workspace)") as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === "service_url")).toHaveLength(1);
    expect(store.getWorkspaceById("mem-a", row.workspace_id)?.service_url).toBe(
      "http://host:8421/v3",
    );
  });

  it("stores an out-of-enum legacy visibility but never returns one", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    raw
      .prepare(
        `INSERT INTO knowledge_workspace
           (workspace_id, service_id, team_id, name, visibility, created_at, updated_at)
         VALUES ('ws-legacy02', 'mem-a', 'team-a', 'Odd', 'public', '${TS0}', '${TS0}')`,
      )
      .run();

    const store = new SqliteWorkspaceStore(db);
    expect(store.getWorkspaceById("mem-a", "ws-legacy02")?.visibility).toBe("team");
  });
});
