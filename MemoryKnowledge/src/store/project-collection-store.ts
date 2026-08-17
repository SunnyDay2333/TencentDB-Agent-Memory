/**
 * SqliteProjectCollectionStore — SQLite/Drizzle implementation of IProjectCollectionStore.
 *
 * Kept in its own file so `sqlite-store.ts` (wiki + code-graph assets) stays
 * untouched, but the conventions are identical:
 *   - `serviceId` is the FIRST parameter of every read/write, id-only lookups
 *     included, so a foreign tenant resolves null/false → 404 at the route layer.
 *   - Global id generation (`pc-` / `proj-`) + insert retry on PK collision.
 *   - Idempotent create: same (service_id, team_id, name) returns the existing row.
 *   - Hard delete, matching the existing wiki/code-graph delete policy. Deleting a
 *     Collection or a Project only removes binding rows — the bound `wiki-...`
 *     assets are never touched (design §7.4).
 *
 * The two binding tables carry no `service_id` of their own on purpose: tenancy is
 * always resolved by joining back to `knowledge_project` / `knowledge_project_collection`,
 * so there is no second source of truth that could drift.
 */

import { eq, and, isNull, asc, sql, inArray, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  knowledgeProjectCollection,
  knowledgeProject,
  knowledgeCollectionProject,
  knowledgeProjectAsset,
} from "../db/schema.js";
import { genProjectCollectionId, genKnowledgeProjectId } from "./ids.js";
import { DEFAULT_ASSET_VISIBILITY, isAssetVisibility } from "./types.js";
import type {
  AssetVisibility,
  IProjectCollectionStore,
  ProjectCollectionRow,
  CreateProjectCollectionInput,
  ProjectCollectionPatch,
  KnowledgeProjectRow,
  CreateKnowledgeProjectInput,
  KnowledgeProjectPatch,
  ProjectAssetType,
  ProjectAssetBindingRow,
  CollectionProjectBindingRow,
  CreateResult,
  PageOpts,
} from "./types.js";

const ID_RETRY = 5;
const DEFAULT_LIST_LIMIT = 100;

function nowIso(): string {
  return new Date().toISOString();
}

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(msg);
}

/** Parse a persisted JSON string array; malformed/legacy values degrade to []. */
function parseStringArray(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function serializeStringArray(values: string[] | undefined): string | null {
  if (values === undefined) return null;
  return JSON.stringify(values);
}

export class SqliteProjectCollectionStore implements IProjectCollectionStore {
  constructor(private readonly db: Db) {}

  // ═══════════════════════ Collection ═══════════════════════

  createCollection(input: CreateProjectCollectionInput): CreateResult<ProjectCollectionRow> {
    const existing = this.findCollectionByName(input.service_id, input.team_id, input.name);
    if (existing) return { row: existing, existed: true };

    const ts = nowIso();
    for (let attempt = 0; attempt < ID_RETRY; attempt++) {
      const id = genProjectCollectionId();
      try {
        this.db
          .insert(knowledgeProjectCollection)
          .values({
            collectionId: id,
            serviceId: input.service_id,
            teamId: input.team_id,
            name: input.name,
            description: input.description ?? null,
            ownerUserId: input.owner_user_id ?? null,
            visibility: input.visibility ?? DEFAULT_ASSET_VISIBILITY,
            serviceUrl: input.service_url ?? null,
            createdAt: ts,
            updatedAt: ts,
          })
          .run();
        const row = this.getCollectionById(input.service_id, id);
        return { row: row!, existed: false };
      } catch (err) {
        // Name conflict → concurrent create won the race, return theirs.
        const raced = this.findCollectionByName(input.service_id, input.team_id, input.name);
        if (raced) return { row: raced, existed: true };
        // Otherwise a pc- id collision → retry with a fresh id.
        if (!isUniqueViolation(err) || attempt === ID_RETRY - 1) throw err;
      }
    }
    throw new Error("createCollection: failed to allocate unique id");
  }

  private findCollectionByName(
    serviceId: string,
    teamId: string,
    name: string,
  ): ProjectCollectionRow | null {
    const row = this.db
      .select()
      .from(knowledgeProjectCollection)
      .where(
        and(
          eq(knowledgeProjectCollection.serviceId, serviceId),
          eq(knowledgeProjectCollection.teamId, teamId),
          eq(knowledgeProjectCollection.name, name),
          isNull(knowledgeProjectCollection.deletedAt),
        ),
      )
      .get();
    return row ? mapCollection(row) : null;
  }

  /** id-only accessor — STILL scoped by service_id (cross-tenant leak guard). */
  getCollectionById(serviceId: string, collectionId: string): ProjectCollectionRow | null {
    const row = this.db
      .select()
      .from(knowledgeProjectCollection)
      .where(
        and(
          eq(knowledgeProjectCollection.collectionId, collectionId),
          eq(knowledgeProjectCollection.serviceId, serviceId),
          isNull(knowledgeProjectCollection.deletedAt),
        ),
      )
      .get();
    return row ? mapCollection(row) : null;
  }

  listCollections(serviceId: string, teamId: string, opts?: PageOpts): ProjectCollectionRow[] {
    return this.db
      .select()
      .from(knowledgeProjectCollection)
      .where(
        and(
          eq(knowledgeProjectCollection.serviceId, serviceId),
          eq(knowledgeProjectCollection.teamId, teamId),
          isNull(knowledgeProjectCollection.deletedAt),
        ),
      )
      // created_at then id → stable across equal timestamps (bulk-created fixtures).
      .orderBy(asc(knowledgeProjectCollection.createdAt), asc(knowledgeProjectCollection.collectionId))
      .limit(opts?.limit ?? DEFAULT_LIST_LIMIT)
      .offset(opts?.offset ?? 0)
      .all()
      .map(mapCollection);
  }

  countCollections(serviceId: string, teamId: string): number {
    const result = this.db
      .select({ total: sql<number>`count(*)` })
      .from(knowledgeProjectCollection)
      .where(
        and(
          eq(knowledgeProjectCollection.serviceId, serviceId),
          eq(knowledgeProjectCollection.teamId, teamId),
          isNull(knowledgeProjectCollection.deletedAt),
        ),
      )
      .get();
    return result?.total ?? 0;
  }

  updateCollection(
    serviceId: string,
    collectionId: string,
    patch: ProjectCollectionPatch,
  ): ProjectCollectionRow | null {
    if (!this.getCollectionById(serviceId, collectionId)) return null;
    const set: Record<string, unknown> = { updatedAt: nowIso() };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.visibility !== undefined) set.visibility = patch.visibility;
    if (patch.service_url !== undefined) set.serviceUrl = patch.service_url;

    this.db
      .update(knowledgeProjectCollection)
      .set(set)
      .where(
        and(
          eq(knowledgeProjectCollection.collectionId, collectionId),
          eq(knowledgeProjectCollection.serviceId, serviceId),
        ),
      )
      .run();
    return this.getCollectionById(serviceId, collectionId);
  }

  /**
   * Hard-delete a collection. Removes its Collection↔Project bindings so no orphan
   * rows survive, but never touches the Projects themselves nor their wiki assets.
   */
  deleteCollection(serviceId: string, collectionId: string): boolean {
    if (!this.getCollectionById(serviceId, collectionId)) return false;
    this.db
      .delete(knowledgeCollectionProject)
      .where(eq(knowledgeCollectionProject.collectionId, collectionId))
      .run();
    const result = this.db
      .delete(knowledgeProjectCollection)
      .where(
        and(
          eq(knowledgeProjectCollection.collectionId, collectionId),
          eq(knowledgeProjectCollection.serviceId, serviceId),
        ),
      )
      .run();
    return result.changes > 0;
  }

  // ═══════════════════════ Project ═══════════════════════

  createProject(input: CreateKnowledgeProjectInput): CreateResult<KnowledgeProjectRow> {
    const existing = this.findProjectByName(input.service_id, input.team_id, input.name);
    if (existing) return { row: existing, existed: true };

    const ts = nowIso();
    for (let attempt = 0; attempt < ID_RETRY; attempt++) {
      const id = genKnowledgeProjectId();
      try {
        this.db
          .insert(knowledgeProject)
          .values({
            projectId: id,
            serviceId: input.service_id,
            teamId: input.team_id,
            name: input.name,
            description: input.description ?? null,
            repositoryUrlsJson: serializeStringArray(input.repository_urls),
            tagsJson: serializeStringArray(input.tags),
            ownerUserId: input.owner_user_id ?? null,
            visibility: input.visibility ?? DEFAULT_ASSET_VISIBILITY,
            createdAt: ts,
            updatedAt: ts,
          })
          .run();
        const row = this.getProjectById(input.service_id, id);
        return { row: row!, existed: false };
      } catch (err) {
        const raced = this.findProjectByName(input.service_id, input.team_id, input.name);
        if (raced) return { row: raced, existed: true };
        if (!isUniqueViolation(err) || attempt === ID_RETRY - 1) throw err;
      }
    }
    throw new Error("createProject: failed to allocate unique id");
  }

  private findProjectByName(
    serviceId: string,
    teamId: string,
    name: string,
  ): KnowledgeProjectRow | null {
    const row = this.db
      .select()
      .from(knowledgeProject)
      .where(
        and(
          eq(knowledgeProject.serviceId, serviceId),
          eq(knowledgeProject.teamId, teamId),
          eq(knowledgeProject.name, name),
          isNull(knowledgeProject.deletedAt),
        ),
      )
      .get();
    return row ? mapProject(row) : null;
  }

  /** id-only accessor — STILL scoped by service_id. */
  getProjectById(serviceId: string, projectId: string): KnowledgeProjectRow | null {
    const row = this.db
      .select()
      .from(knowledgeProject)
      .where(
        and(
          eq(knowledgeProject.projectId, projectId),
          eq(knowledgeProject.serviceId, serviceId),
          isNull(knowledgeProject.deletedAt),
        ),
      )
      .get();
    return row ? mapProject(row) : null;
  }

  listProjects(serviceId: string, teamId: string, opts?: PageOpts): KnowledgeProjectRow[] {
    return this.db
      .select()
      .from(knowledgeProject)
      .where(
        and(
          eq(knowledgeProject.serviceId, serviceId),
          eq(knowledgeProject.teamId, teamId),
          isNull(knowledgeProject.deletedAt),
        ),
      )
      .orderBy(asc(knowledgeProject.createdAt), asc(knowledgeProject.projectId))
      .limit(opts?.limit ?? DEFAULT_LIST_LIMIT)
      .offset(opts?.offset ?? 0)
      .all()
      .map(mapProject);
  }

  countProjects(serviceId: string, teamId: string): number {
    const result = this.db
      .select({ total: sql<number>`count(*)` })
      .from(knowledgeProject)
      .where(
        and(
          eq(knowledgeProject.serviceId, serviceId),
          eq(knowledgeProject.teamId, teamId),
          isNull(knowledgeProject.deletedAt),
        ),
      )
      .get();
    return result?.total ?? 0;
  }

  updateProject(
    serviceId: string,
    projectId: string,
    patch: KnowledgeProjectPatch,
  ): KnowledgeProjectRow | null {
    if (!this.getProjectById(serviceId, projectId)) return null;
    const set: Record<string, unknown> = { updatedAt: nowIso() };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.repository_urls !== undefined) {
      set.repositoryUrlsJson = JSON.stringify(patch.repository_urls);
    }
    if (patch.tags !== undefined) set.tagsJson = JSON.stringify(patch.tags);
    if (patch.visibility !== undefined) set.visibility = patch.visibility;

    this.db
      .update(knowledgeProject)
      .set(set)
      .where(
        and(eq(knowledgeProject.projectId, projectId), eq(knowledgeProject.serviceId, serviceId)),
      )
      .run();
    return this.getProjectById(serviceId, projectId);
  }

  /**
   * Hard-delete a project. Cleans both binding tables so no dangling rows survive.
   * The bound `wiki-...` rows in `knowledge_wiki` are deliberately left alone —
   * a Project is an organisational overlay, not the owner of the wiki (design §7.4).
   */
  deleteProject(serviceId: string, projectId: string): boolean {
    if (!this.getProjectById(serviceId, projectId)) return false;
    this.db
      .delete(knowledgeCollectionProject)
      .where(eq(knowledgeCollectionProject.projectId, projectId))
      .run();
    this.db
      .delete(knowledgeProjectAsset)
      .where(eq(knowledgeProjectAsset.projectId, projectId))
      .run();
    const result = this.db
      .delete(knowledgeProject)
      .where(
        and(eq(knowledgeProject.projectId, projectId), eq(knowledgeProject.serviceId, serviceId)),
      )
      .run();
    return result.changes > 0;
  }

  // ═══════════════════════ Collection ↔ Project ═══════════════════════

  /**
   * Bind a project into a collection. Idempotent: an existing pair is returned as-is
   * (`existed: true`) instead of inserting a duplicate. Tenancy/team equality is
   * enforced one layer up in the service — the store only owns persistence.
   */
  bindProject(
    collectionId: string,
    projectId: string,
    position?: number,
  ): CreateResult<CollectionProjectBindingRow> {
    const existing = this.getCollectionProjectBinding(collectionId, projectId);
    if (existing) return { row: existing, existed: true };

    const ts = nowIso();
    const resolvedPosition = position ?? this.nextPosition(collectionId);
    try {
      this.db
        .insert(knowledgeCollectionProject)
        .values({ collectionId, projectId, position: resolvedPosition, createdAt: ts })
        .run();
    } catch (err) {
      const raced = this.getCollectionProjectBinding(collectionId, projectId);
      if (raced) return { row: raced, existed: true };
      throw err;
    }
    return {
      row: { collection_id: collectionId, project_id: projectId, position: resolvedPosition, created_at: ts },
      existed: false,
    };
  }

  private nextPosition(collectionId: string): number {
    const result = this.db
      .select({ maxPos: sql<number | null>`max(position)` })
      .from(knowledgeCollectionProject)
      .where(eq(knowledgeCollectionProject.collectionId, collectionId))
      .get();
    return (result?.maxPos ?? -1) + 1;
  }

  private getCollectionProjectBinding(
    collectionId: string,
    projectId: string,
  ): CollectionProjectBindingRow | null {
    const row = this.db
      .select()
      .from(knowledgeCollectionProject)
      .where(
        and(
          eq(knowledgeCollectionProject.collectionId, collectionId),
          eq(knowledgeCollectionProject.projectId, projectId),
        ),
      )
      .get();
    return row
      ? {
          collection_id: row.collectionId,
          project_id: row.projectId,
          position: row.position,
          created_at: row.createdAt,
        }
      : null;
  }

  unbindProject(collectionId: string, projectId: string): boolean {
    const result = this.db
      .delete(knowledgeCollectionProject)
      .where(
        and(
          eq(knowledgeCollectionProject.collectionId, collectionId),
          eq(knowledgeCollectionProject.projectId, projectId),
        ),
      )
      .run();
    return result.changes > 0;
  }

  isProjectInCollection(collectionId: string, projectId: string): boolean {
    return this.getCollectionProjectBinding(collectionId, projectId) !== null;
  }

  /**
   * Projects of a collection, ordered by binding `position` then `project_id` so the
   * expansion order (and therefore the RRF tie-break order in phase 2) is deterministic.
   * The join to `knowledge_project` re-applies the service filter.
   */
  listCollectionProjects(serviceId: string, collectionId: string): KnowledgeProjectRow[] {
    const rows = this.db
      .select({ project: knowledgeProject, position: knowledgeCollectionProject.position })
      .from(knowledgeCollectionProject)
      .innerJoin(
        knowledgeProject,
        eq(knowledgeCollectionProject.projectId, knowledgeProject.projectId),
      )
      .where(
        and(
          eq(knowledgeCollectionProject.collectionId, collectionId),
          eq(knowledgeProject.serviceId, serviceId),
          isNull(knowledgeProject.deletedAt),
        ),
      )
      .orderBy(asc(knowledgeCollectionProject.position), asc(knowledgeProject.projectId))
      .all();
    return rows.map((r) => mapProject(r.project));
  }

  listProjectCollections(serviceId: string, projectId: string): ProjectCollectionRow[] {
    const rows = this.db
      .select({ collection: knowledgeProjectCollection })
      .from(knowledgeCollectionProject)
      .innerJoin(
        knowledgeProjectCollection,
        eq(knowledgeCollectionProject.collectionId, knowledgeProjectCollection.collectionId),
      )
      .where(
        and(
          eq(knowledgeCollectionProject.projectId, projectId),
          eq(knowledgeProjectCollection.serviceId, serviceId),
          isNull(knowledgeProjectCollection.deletedAt),
        ),
      )
      .orderBy(
        asc(knowledgeProjectCollection.createdAt),
        asc(knowledgeProjectCollection.collectionId),
      )
      .all();
    return rows.map((r) => mapCollection(r.collection));
  }

  // ═══════════════════════ Project ↔ Asset ═══════════════════════

  bindAsset(
    projectId: string,
    assetType: ProjectAssetType,
    assetId: string,
  ): CreateResult<ProjectAssetBindingRow> {
    const existing = this.getAssetBinding(projectId, assetType, assetId);
    if (existing) return { row: existing, existed: true };

    const ts = nowIso();
    try {
      this.db
        .insert(knowledgeProjectAsset)
        .values({ projectId, assetType, assetId, createdAt: ts })
        .run();
    } catch (err) {
      const raced = this.getAssetBinding(projectId, assetType, assetId);
      if (raced) return { row: raced, existed: true };
      throw err;
    }
    return {
      row: { project_id: projectId, asset_type: assetType, asset_id: assetId, created_at: ts },
      existed: false,
    };
  }

  private getAssetBinding(
    projectId: string,
    assetType: ProjectAssetType,
    assetId: string,
  ): ProjectAssetBindingRow | null {
    const row = this.db
      .select()
      .from(knowledgeProjectAsset)
      .where(
        and(
          eq(knowledgeProjectAsset.projectId, projectId),
          eq(knowledgeProjectAsset.assetType, assetType),
          eq(knowledgeProjectAsset.assetId, assetId),
        ),
      )
      .get();
    return row ? mapAssetBinding(row) : null;
  }

  unbindAsset(projectId: string, assetType: ProjectAssetType, assetId: string): boolean {
    const result = this.db
      .delete(knowledgeProjectAsset)
      .where(
        and(
          eq(knowledgeProjectAsset.projectId, projectId),
          eq(knowledgeProjectAsset.assetType, assetType),
          eq(knowledgeProjectAsset.assetId, assetId),
        ),
      )
      .run();
    return result.changes > 0;
  }

  /** Asset bindings of one project, ordered deterministically (created_at, asset_id). */
  listProjectAssets(projectId: string, assetType?: ProjectAssetType): ProjectAssetBindingRow[] {
    const conditions: SQL[] = [eq(knowledgeProjectAsset.projectId, projectId)];
    if (assetType) conditions.push(eq(knowledgeProjectAsset.assetType, assetType));
    return this.db
      .select()
      .from(knowledgeProjectAsset)
      .where(and(...conditions))
      .orderBy(asc(knowledgeProjectAsset.createdAt), asc(knowledgeProjectAsset.assetId))
      .all()
      .map(mapAssetBinding);
  }

  /**
   * Asset bindings for several projects in one query — phase 2 expands a whole
   * collection at once and must not fire N queries per search.
   */
  listAssetsForProjects(
    projectIds: string[],
    assetType?: ProjectAssetType,
  ): ProjectAssetBindingRow[] {
    if (projectIds.length === 0) return [];
    const conditions: SQL[] = [inArray(knowledgeProjectAsset.projectId, projectIds)];
    if (assetType) conditions.push(eq(knowledgeProjectAsset.assetType, assetType));
    return this.db
      .select()
      .from(knowledgeProjectAsset)
      .where(and(...conditions))
      .orderBy(
        asc(knowledgeProjectAsset.projectId),
        asc(knowledgeProjectAsset.createdAt),
        asc(knowledgeProjectAsset.assetId),
      )
      .all()
      .map(mapAssetBinding);
  }
}

// ═══════════════════════ Mappers ═══════════════════════

/**
 * Coerce a persisted visibility string into the closed union. Rows written before
 * the enum was enforced (or by a future/downgraded build) fall back to the default
 * rather than leaking an unknown value into the API contract.
 */
function normalizeVisibility(value: string): AssetVisibility {
  return isAssetVisibility(value) ? value : DEFAULT_ASSET_VISIBILITY;
}

function mapCollection(r: typeof knowledgeProjectCollection.$inferSelect): ProjectCollectionRow {
  return {
    collection_id: r.collectionId,
    service_id: r.serviceId,
    team_id: r.teamId,
    name: r.name,
    description: r.description ?? null,
    owner_user_id: r.ownerUserId ?? null,
    visibility: normalizeVisibility(r.visibility),
    service_url: r.serviceUrl ?? null,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
    deleted_at: r.deletedAt ?? null,
  };
}

function mapProject(r: typeof knowledgeProject.$inferSelect): KnowledgeProjectRow {
  return {
    project_id: r.projectId,
    service_id: r.serviceId,
    team_id: r.teamId,
    name: r.name,
    description: r.description ?? null,
    repository_urls: parseStringArray(r.repositoryUrlsJson ?? null),
    tags: parseStringArray(r.tagsJson ?? null),
    owner_user_id: r.ownerUserId ?? null,
    visibility: normalizeVisibility(r.visibility),
    created_at: r.createdAt,
    updated_at: r.updatedAt,
    deleted_at: r.deletedAt ?? null,
  };
}

function mapAssetBinding(r: typeof knowledgeProjectAsset.$inferSelect): ProjectAssetBindingRow {
  return {
    project_id: r.projectId,
    asset_type: r.assetType as ProjectAssetType,
    asset_id: r.assetId,
    created_at: r.createdAt,
  };
}
