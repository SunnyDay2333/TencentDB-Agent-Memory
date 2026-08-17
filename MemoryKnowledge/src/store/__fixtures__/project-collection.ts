/**
 * Shared test fixtures for composite knowledge assets.
 *
 * Everything runs against SQLite `:memory:` with the real runtime migration, so the
 * tests exercise the same DDL a deployed instance gets — no hand-written test schema.
 */

import { createDb, migrate, type Db } from "../../db/client.js";
import { SqliteKnowledgeStore } from "../sqlite-store.js";
import { SqliteProjectCollectionStore } from "../project-collection-store.js";
import { ProjectCollectionService } from "../project-collection-service.js";
import type { WikiRow } from "../types.js";

export const SERVICE_A = "mem-a";
export const SERVICE_B = "mem-b";
export const TEAM_A = "team-a";
export const TEAM_B = "team-b";

export interface TestHarness {
  db: Db;
  raw: import("better-sqlite3").Database;
  assetStore: SqliteKnowledgeStore;
  collectionStore: SqliteProjectCollectionStore;
  service: ProjectCollectionService;
  /** Re-run the runtime migration — used to prove idempotency. */
  remigrate(): void;
}

export function createHarness(): TestHarness {
  const { db, raw } = createDb({ path: ":memory:" });
  const assetStore = new SqliteKnowledgeStore(db);
  const collectionStore = new SqliteProjectCollectionStore(db);
  const service = new ProjectCollectionService({ store: collectionStore, assetStore });
  return {
    db,
    raw,
    assetStore,
    collectionStore,
    service,
    remigrate: () => migrate(db, raw),
  };
}

/** Create a wiki asset row and flip it to `ready` (search paths require ready). */
export function makeWiki(
  assetStore: SqliteKnowledgeStore,
  serviceId: string,
  teamId: string,
  name: string,
  opts: { ready?: boolean } = {},
): WikiRow {
  const { row } = assetStore.createWiki({ service_id: serviceId, team_id: teamId, name });
  if (opts.ready !== false) {
    assetStore.updateWikiStatus(serviceId, row.wiki_id, { status: "ready", page_count: 3 });
  }
  return assetStore.getWikiById(serviceId, row.wiki_id)!;
}

/**
 * The canonical acceptance fixture: one collection, ten projects, one ready wiki each.
 * Deterministic names (`Project 01`..`Project 10`) so ordering assertions are stable.
 */
export interface TenProjectFixture {
  collectionId: string;
  projectIds: string[];
  wikiIdByProject: Map<string, string[]>;
}

export function seedTenProjects(
  h: TestHarness,
  serviceId = SERVICE_A,
  teamId = TEAM_A,
  collectionName = "RAG Related Work",
): TenProjectFixture {
  const { row: collection } = h.service.createCollection({
    service_id: serviceId,
    team_id: teamId,
    name: collectionName,
  });

  const projectIds: string[] = [];
  const wikiIdByProject = new Map<string, string[]>();

  for (let i = 1; i <= 10; i++) {
    const label = String(i).padStart(2, "0");
    const { row: project } = h.service.createProject({
      service_id: serviceId,
      team_id: teamId,
      name: `Project ${label}`,
    });
    projectIds.push(project.project_id);

    const bind = h.service.bindProject(serviceId, collection.collection_id, project.project_id, teamId, i);
    if (bind.kind !== "ok") throw new Error(`fixture bindProject failed: ${bind.kind}`);

    const wiki = makeWiki(h.assetStore, serviceId, teamId, `Wiki ${label}`);
    const assetBind = h.service.bindAsset(serviceId, project.project_id, "wiki", wiki.wiki_id, teamId);
    if (assetBind.kind !== "ok") throw new Error(`fixture bindAsset failed: ${assetBind.kind}`);
    wikiIdByProject.set(project.project_id, [wiki.wiki_id]);
  }

  return { collectionId: collection.collection_id, projectIds, wikiIdByProject };
}
