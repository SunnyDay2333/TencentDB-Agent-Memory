/**
 * Runtime-migration guarantees for the composite-asset tables.
 *
 * The deployed service runs `migrate()` on every boot against whatever database is
 * already on disk, so the interesting cases are all "upgrade an older DB", not
 * "create a fresh one".
 */

import { describe, it, expect } from "vitest";

import { createDb, migrate } from "./client.js";
import { SqliteKnowledgeStore } from "../store/sqlite-store.js";
import { SqliteProjectCollectionStore } from "../store/project-collection-store.js";

function columnsOf(raw: import("better-sqlite3").Database, table: string): Set<string> {
  const cols = raw.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

describe("knowledge_project_collection.service_url migration", () => {
  it("adds the column to a database created before it existed", () => {
    const { db, raw } = createDb({ path: ":memory:" });

    // Simulate the first cross-project release: same table, no service_url.
    raw.exec("DROP TABLE knowledge_project_collection;");
    raw.exec(`
      CREATE TABLE knowledge_project_collection (
        collection_id  TEXT PRIMARY KEY,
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
    `);
    raw
      .prepare(
        `INSERT INTO knowledge_project_collection
           (collection_id, service_id, team_id, name, visibility, created_at, updated_at)
         VALUES ('pc-legacy01', 'mem-a', 'team-a', 'Legacy', 'team', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      )
      .run();
    expect(columnsOf(raw, "knowledge_project_collection").has("service_url")).toBe(false);

    migrate(db, raw);

    expect(columnsOf(raw, "knowledge_project_collection").has("service_url")).toBe(true);

    // The pre-existing row survives and reads back with a null service_url.
    const store = new SqliteProjectCollectionStore(db);
    const legacy = store.getCollectionById("mem-a", "pc-legacy01");
    expect(legacy).not.toBeNull();
    expect(legacy!.name).toBe("Legacy");
    expect(legacy!.service_url).toBeNull();

    // And it can be filled in afterwards without recreating the row.
    const updated = store.updateCollection("mem-a", "pc-legacy01", {
      service_url: "http://host:8421/v3",
    });
    expect(updated!.service_url).toBe("http://host:8421/v3");
  });

  it("is idempotent — repeated migrations never duplicate the column or lose data", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    const store = new SqliteProjectCollectionStore(db);
    const { row } = store.createCollection({
      service_id: "mem-a",
      team_id: "team-a",
      name: "C",
      service_url: "http://host:8421/v3",
    });

    for (let i = 0; i < 3; i++) migrate(db, raw);

    const cols = raw.pragma("table_info(knowledge_project_collection)") as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === "service_url")).toHaveLength(1);
    expect(store.getCollectionById("mem-a", row.collection_id)?.service_url).toBe("http://host:8421/v3");
  });

  it("does not disturb wiki or code-graph data during the upgrade", () => {
    const { db, raw } = createDb({ path: ":memory:" });
    const assets = new SqliteKnowledgeStore(db);
    const { row: wiki } = assets.createWiki({ service_id: "mem-a", team_id: "team-a", name: "W" });
    const { row: cg } = assets.createCodeGraph({
      service_id: "mem-a",
      team_id: "team-a",
      repo_url: "https://example.com/r.git",
      branch: "main",
    });

    raw.exec("DROP TABLE knowledge_project_collection;");
    migrate(db, raw);
    migrate(db, raw);

    expect(assets.getWikiById("mem-a", wiki.wiki_id)?.name).toBe("W");
    expect(assets.getCodeGraphById("mem-a", cg.code_graph_id)?.repo_url).toBe("https://example.com/r.git");
  });

  it("stores an out-of-enum legacy visibility but never returns one", () => {
    // A row written before the enum was enforced must not break reads; the mapper
    // degrades it to the default rather than leaking an unknown value.
    const { db, raw } = createDb({ path: ":memory:" });
    raw
      .prepare(
        `INSERT INTO knowledge_project_collection
           (collection_id, service_id, team_id, name, visibility, created_at, updated_at)
         VALUES ('pc-legacy02', 'mem-a', 'team-a', 'Odd', 'public', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      )
      .run();

    const store = new SqliteProjectCollectionStore(db);
    expect(store.getCollectionById("mem-a", "pc-legacy02")?.visibility).toBe("team");
  });
});
