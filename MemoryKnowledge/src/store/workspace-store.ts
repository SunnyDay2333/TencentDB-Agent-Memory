/**
 * SqliteWorkspaceStore — SQLite/Drizzle implementation of IWorkspaceStore.
 *
 * Kept in its own file so `sqlite-store.ts` (wiki + code-graph assets) stays
 * untouched, but the conventions are identical:
 *   - `serviceId` is the FIRST parameter of every read/write, id-only lookups
 *     included, so a foreign tenant resolves null/false → 404 at the route layer.
 *   - Global id generation (`ws-` / `repo-`) + insert retry on PK collision.
 *   - Idempotent create: same (service_id, team_id, name) returns the existing row.
 *   - Hard delete, matching the existing wiki/code-graph delete policy. Deleting a
 *     Workspace or a Repository only removes binding rows — the bound `wiki-...`
 *     assets are never touched (design §7.4).
 *
 * The two binding tables carry no `service_id` of their own on purpose: tenancy is
 * always resolved by joining back to `knowledge_repository` / `knowledge_workspace`,
 * so there is no second source of truth that could drift.
 */

import { eq, and, isNull, asc, sql, inArray, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  knowledgeWorkspace,
  knowledgeRepository,
  knowledgeWorkspaceRepository,
  knowledgeRepositoryAsset,
} from "../db/schema.js";
import { genWorkspaceId, genWorkspaceRepositoryId } from "./ids.js";
import { DEFAULT_ASSET_VISIBILITY, isAssetVisibility } from "./types.js";
import type {
  AssetVisibility,
  IWorkspaceStore,
  WorkspaceRow,
  CreateWorkspaceInput,
  WorkspacePatch,
  WorkspaceRepositoryRow,
  CreateWorkspaceRepositoryInput,
  WorkspaceRepositoryPatch,
  RepositoryAssetType,
  RepositoryAssetBindingRow,
  WorkspaceRepositoryBindingRow,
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

export class SqliteWorkspaceStore implements IWorkspaceStore {
  constructor(private readonly db: Db) {}

  // ═══════════════════════ Workspace ═══════════════════════

  createWorkspace(input: CreateWorkspaceInput): CreateResult<WorkspaceRow> {
    const existing = this.findWorkspaceByName(input.service_id, input.team_id, input.name);
    if (existing) return { row: existing, existed: true };

    const ts = nowIso();
    for (let attempt = 0; attempt < ID_RETRY; attempt++) {
      const id = genWorkspaceId();
      try {
        this.db
          .insert(knowledgeWorkspace)
          .values({
            workspaceId: id,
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
        const row = this.getWorkspaceById(input.service_id, id);
        return { row: row!, existed: false };
      } catch (err) {
        // Name conflict → concurrent create won the race, return theirs.
        const raced = this.findWorkspaceByName(input.service_id, input.team_id, input.name);
        if (raced) return { row: raced, existed: true };
        // Otherwise a ws- id collision → retry with a fresh id.
        if (!isUniqueViolation(err) || attempt === ID_RETRY - 1) throw err;
      }
    }
    throw new Error("createWorkspace: failed to allocate unique id");
  }

  private findWorkspaceByName(
    serviceId: string,
    teamId: string,
    name: string,
  ): WorkspaceRow | null {
    const row = this.db
      .select()
      .from(knowledgeWorkspace)
      .where(
        and(
          eq(knowledgeWorkspace.serviceId, serviceId),
          eq(knowledgeWorkspace.teamId, teamId),
          eq(knowledgeWorkspace.name, name),
          isNull(knowledgeWorkspace.deletedAt),
        ),
      )
      .get();
    return row ? mapWorkspace(row) : null;
  }

  /** id-only accessor — STILL scoped by service_id (cross-tenant leak guard). */
  getWorkspaceById(serviceId: string, workspaceId: string): WorkspaceRow | null {
    const row = this.db
      .select()
      .from(knowledgeWorkspace)
      .where(
        and(
          eq(knowledgeWorkspace.workspaceId, workspaceId),
          eq(knowledgeWorkspace.serviceId, serviceId),
          isNull(knowledgeWorkspace.deletedAt),
        ),
      )
      .get();
    return row ? mapWorkspace(row) : null;
  }

  listWorkspaces(serviceId: string, teamId: string, opts?: PageOpts): WorkspaceRow[] {
    return this.db
      .select()
      .from(knowledgeWorkspace)
      .where(
        and(
          eq(knowledgeWorkspace.serviceId, serviceId),
          eq(knowledgeWorkspace.teamId, teamId),
          isNull(knowledgeWorkspace.deletedAt),
        ),
      )
      // created_at then id → stable across equal timestamps (bulk-created fixtures).
      .orderBy(asc(knowledgeWorkspace.createdAt), asc(knowledgeWorkspace.workspaceId))
      .limit(opts?.limit ?? DEFAULT_LIST_LIMIT)
      .offset(opts?.offset ?? 0)
      .all()
      .map(mapWorkspace);
  }

  countWorkspaces(serviceId: string, teamId: string): number {
    const result = this.db
      .select({ total: sql<number>`count(*)` })
      .from(knowledgeWorkspace)
      .where(
        and(
          eq(knowledgeWorkspace.serviceId, serviceId),
          eq(knowledgeWorkspace.teamId, teamId),
          isNull(knowledgeWorkspace.deletedAt),
        ),
      )
      .get();
    return result?.total ?? 0;
  }

  updateWorkspace(
    serviceId: string,
    workspaceId: string,
    patch: WorkspacePatch,
  ): WorkspaceRow | null {
    if (!this.getWorkspaceById(serviceId, workspaceId)) return null;
    const set: Record<string, unknown> = { updatedAt: nowIso() };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.visibility !== undefined) set.visibility = patch.visibility;
    if (patch.service_url !== undefined) set.serviceUrl = patch.service_url;

    this.db
      .update(knowledgeWorkspace)
      .set(set)
      .where(
        and(
          eq(knowledgeWorkspace.workspaceId, workspaceId),
          eq(knowledgeWorkspace.serviceId, serviceId),
        ),
      )
      .run();
    return this.getWorkspaceById(serviceId, workspaceId);
  }

  /**
   * Hard-delete a workspace. Removes its Workspace↔Repository bindings so no orphan
   * rows survive, but never touches the Repositories themselves nor their wiki assets.
   */
  deleteWorkspace(serviceId: string, workspaceId: string): boolean {
    if (!this.getWorkspaceById(serviceId, workspaceId)) return false;
    this.db
      .delete(knowledgeWorkspaceRepository)
      .where(eq(knowledgeWorkspaceRepository.workspaceId, workspaceId))
      .run();
    const result = this.db
      .delete(knowledgeWorkspace)
      .where(
        and(
          eq(knowledgeWorkspace.workspaceId, workspaceId),
          eq(knowledgeWorkspace.serviceId, serviceId),
        ),
      )
      .run();
    return result.changes > 0;
  }

  // ═══════════════════════ Repository ═══════════════════════

  createRepository(input: CreateWorkspaceRepositoryInput): CreateResult<WorkspaceRepositoryRow> {
    const existing = this.findRepositoryByName(input.service_id, input.team_id, input.name);
    if (existing) return { row: existing, existed: true };

    const ts = nowIso();
    for (let attempt = 0; attempt < ID_RETRY; attempt++) {
      const id = genWorkspaceRepositoryId();
      try {
        this.db
          .insert(knowledgeRepository)
          .values({
            repositoryId: id,
            serviceId: input.service_id,
            teamId: input.team_id,
            name: input.name,
            description: input.description ?? null,
            repositoryUrlsJson: serializeStringArray(input.repository_urls),
            tagsJson: serializeStringArray(input.tags),
            defaultBranch: input.default_branch ?? null,
            ownerUserId: input.owner_user_id ?? null,
            visibility: input.visibility ?? DEFAULT_ASSET_VISIBILITY,
            createdAt: ts,
            updatedAt: ts,
          })
          .run();
        const row = this.getRepositoryById(input.service_id, id);
        return { row: row!, existed: false };
      } catch (err) {
        const raced = this.findRepositoryByName(input.service_id, input.team_id, input.name);
        if (raced) return { row: raced, existed: true };
        if (!isUniqueViolation(err) || attempt === ID_RETRY - 1) throw err;
      }
    }
    throw new Error("createRepository: failed to allocate unique id");
  }

  private findRepositoryByName(
    serviceId: string,
    teamId: string,
    name: string,
  ): WorkspaceRepositoryRow | null {
    const row = this.db
      .select()
      .from(knowledgeRepository)
      .where(
        and(
          eq(knowledgeRepository.serviceId, serviceId),
          eq(knowledgeRepository.teamId, teamId),
          eq(knowledgeRepository.name, name),
          isNull(knowledgeRepository.deletedAt),
        ),
      )
      .get();
    return row ? mapRepository(row) : null;
  }

  /** id-only accessor — STILL scoped by service_id. */
  getRepositoryById(serviceId: string, repositoryId: string): WorkspaceRepositoryRow | null {
    const row = this.db
      .select()
      .from(knowledgeRepository)
      .where(
        and(
          eq(knowledgeRepository.repositoryId, repositoryId),
          eq(knowledgeRepository.serviceId, serviceId),
          isNull(knowledgeRepository.deletedAt),
        ),
      )
      .get();
    return row ? mapRepository(row) : null;
  }

  listRepositories(serviceId: string, teamId: string, opts?: PageOpts): WorkspaceRepositoryRow[] {
    return this.db
      .select()
      .from(knowledgeRepository)
      .where(
        and(
          eq(knowledgeRepository.serviceId, serviceId),
          eq(knowledgeRepository.teamId, teamId),
          isNull(knowledgeRepository.deletedAt),
        ),
      )
      .orderBy(asc(knowledgeRepository.createdAt), asc(knowledgeRepository.repositoryId))
      .limit(opts?.limit ?? DEFAULT_LIST_LIMIT)
      .offset(opts?.offset ?? 0)
      .all()
      .map(mapRepository);
  }

  countRepositories(serviceId: string, teamId: string): number {
    const result = this.db
      .select({ total: sql<number>`count(*)` })
      .from(knowledgeRepository)
      .where(
        and(
          eq(knowledgeRepository.serviceId, serviceId),
          eq(knowledgeRepository.teamId, teamId),
          isNull(knowledgeRepository.deletedAt),
        ),
      )
      .get();
    return result?.total ?? 0;
  }

  updateRepository(
    serviceId: string,
    repositoryId: string,
    patch: WorkspaceRepositoryPatch,
  ): WorkspaceRepositoryRow | null {
    if (!this.getRepositoryById(serviceId, repositoryId)) return null;
    const set: Record<string, unknown> = { updatedAt: nowIso() };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.repository_urls !== undefined) {
      set.repositoryUrlsJson = JSON.stringify(patch.repository_urls);
    }
    if (patch.tags !== undefined) set.tagsJson = JSON.stringify(patch.tags);
    if (patch.default_branch !== undefined) set.defaultBranch = patch.default_branch;
    if (patch.visibility !== undefined) set.visibility = patch.visibility;

    this.db
      .update(knowledgeRepository)
      .set(set)
      .where(
        and(eq(knowledgeRepository.repositoryId, repositoryId), eq(knowledgeRepository.serviceId, serviceId)),
      )
      .run();
    return this.getRepositoryById(serviceId, repositoryId);
  }

  /**
   * Hard-delete a repository. Cleans both binding tables so no dangling rows survive.
   * The bound `wiki-...` rows in `knowledge_wiki` are deliberately left alone —
   * a Repository is an organisational overlay, not the owner of the wiki.
   */
  deleteRepository(serviceId: string, repositoryId: string): boolean {
    if (!this.getRepositoryById(serviceId, repositoryId)) return false;
    this.db
      .delete(knowledgeWorkspaceRepository)
      .where(eq(knowledgeWorkspaceRepository.repositoryId, repositoryId))
      .run();
    this.db
      .delete(knowledgeRepositoryAsset)
      .where(eq(knowledgeRepositoryAsset.repositoryId, repositoryId))
      .run();
    const result = this.db
      .delete(knowledgeRepository)
      .where(
        and(eq(knowledgeRepository.repositoryId, repositoryId), eq(knowledgeRepository.serviceId, serviceId)),
      )
      .run();
    return result.changes > 0;
  }

  // ═══════════════════════ Workspace ↔ Repository ═══════════════════════

  /**
   * Bind a repository into a workspace. Idempotent: an existing pair is returned as-is
   * (`existed: true`) instead of inserting a duplicate. Tenancy/team equality is
   * enforced one layer up in the service — the store only owns persistence.
   */
  bindRepository(
    workspaceId: string,
    repositoryId: string,
    position?: number,
  ): CreateResult<WorkspaceRepositoryBindingRow> {
    const existing = this.getWorkspaceRepositoryBinding(workspaceId, repositoryId);
    if (existing) return { row: existing, existed: true };

    const ts = nowIso();
    const resolvedPosition = position ?? this.nextPosition(workspaceId);
    try {
      this.db
        .insert(knowledgeWorkspaceRepository)
        .values({ workspaceId, repositoryId, position: resolvedPosition, createdAt: ts })
        .run();
    } catch (err) {
      const raced = this.getWorkspaceRepositoryBinding(workspaceId, repositoryId);
      if (raced) return { row: raced, existed: true };
      throw err;
    }
    return {
      row: { workspace_id: workspaceId, repository_id: repositoryId, position: resolvedPosition, created_at: ts },
      existed: false,
    };
  }

  private nextPosition(workspaceId: string): number {
    const result = this.db
      .select({ maxPos: sql<number | null>`max(position)` })
      .from(knowledgeWorkspaceRepository)
      .where(eq(knowledgeWorkspaceRepository.workspaceId, workspaceId))
      .get();
    return (result?.maxPos ?? -1) + 1;
  }

  private getWorkspaceRepositoryBinding(
    workspaceId: string,
    repositoryId: string,
  ): WorkspaceRepositoryBindingRow | null {
    const row = this.db
      .select()
      .from(knowledgeWorkspaceRepository)
      .where(
        and(
          eq(knowledgeWorkspaceRepository.workspaceId, workspaceId),
          eq(knowledgeWorkspaceRepository.repositoryId, repositoryId),
        ),
      )
      .get();
    return row
      ? {
          workspace_id: row.workspaceId,
          repository_id: row.repositoryId,
          position: row.position,
          created_at: row.createdAt,
        }
      : null;
  }

  unbindRepository(workspaceId: string, repositoryId: string): boolean {
    const result = this.db
      .delete(knowledgeWorkspaceRepository)
      .where(
        and(
          eq(knowledgeWorkspaceRepository.workspaceId, workspaceId),
          eq(knowledgeWorkspaceRepository.repositoryId, repositoryId),
        ),
      )
      .run();
    return result.changes > 0;
  }

  isRepositoryInWorkspace(workspaceId: string, repositoryId: string): boolean {
    return this.getWorkspaceRepositoryBinding(workspaceId, repositoryId) !== null;
  }

  /**
   * Repositories of a workspace, ordered by binding `position` then `repository_id`.
   *
   * The order is deterministic because retrieval leans on it twice: it is the tie-break
   * for equally-scored routing candidates, and it is the deterministic fallback order
   * when a query matches no repository profile at all.
   * The join to `knowledge_repository` re-applies the service filter.
   */
  listWorkspaceRepositories(serviceId: string, workspaceId: string): WorkspaceRepositoryRow[] {
    const rows = this.db
      .select({ repository: knowledgeRepository, position: knowledgeWorkspaceRepository.position })
      .from(knowledgeWorkspaceRepository)
      .innerJoin(
        knowledgeRepository,
        eq(knowledgeWorkspaceRepository.repositoryId, knowledgeRepository.repositoryId),
      )
      .where(
        and(
          eq(knowledgeWorkspaceRepository.workspaceId, workspaceId),
          eq(knowledgeRepository.serviceId, serviceId),
          isNull(knowledgeRepository.deletedAt),
        ),
      )
      .orderBy(asc(knowledgeWorkspaceRepository.position), asc(knowledgeRepository.repositoryId))
      .all();
    return rows.map((r) => mapRepository(r.repository));
  }

  listRepositoryWorkspaces(serviceId: string, repositoryId: string): WorkspaceRow[] {
    const rows = this.db
      .select({ workspace: knowledgeWorkspace })
      .from(knowledgeWorkspaceRepository)
      .innerJoin(
        knowledgeWorkspace,
        eq(knowledgeWorkspaceRepository.workspaceId, knowledgeWorkspace.workspaceId),
      )
      .where(
        and(
          eq(knowledgeWorkspaceRepository.repositoryId, repositoryId),
          eq(knowledgeWorkspace.serviceId, serviceId),
          isNull(knowledgeWorkspace.deletedAt),
        ),
      )
      .orderBy(
        asc(knowledgeWorkspace.createdAt),
        asc(knowledgeWorkspace.workspaceId),
      )
      .all();
    return rows.map((r) => mapWorkspace(r.workspace));
  }

  // ═══════════════════════ Repository ↔ Asset ═══════════════════════

  bindAsset(
    repositoryId: string,
    assetType: RepositoryAssetType,
    assetId: string,
  ): CreateResult<RepositoryAssetBindingRow> {
    const existing = this.getAssetBinding(repositoryId, assetType, assetId);
    if (existing) return { row: existing, existed: true };

    const ts = nowIso();
    try {
      this.db
        .insert(knowledgeRepositoryAsset)
        .values({ repositoryId, assetType, assetId, createdAt: ts })
        .run();
    } catch (err) {
      const raced = this.getAssetBinding(repositoryId, assetType, assetId);
      if (raced) return { row: raced, existed: true };
      throw err;
    }
    return {
      row: { repository_id: repositoryId, asset_type: assetType, asset_id: assetId, created_at: ts },
      existed: false,
    };
  }

  private getAssetBinding(
    repositoryId: string,
    assetType: RepositoryAssetType,
    assetId: string,
  ): RepositoryAssetBindingRow | null {
    const row = this.db
      .select()
      .from(knowledgeRepositoryAsset)
      .where(
        and(
          eq(knowledgeRepositoryAsset.repositoryId, repositoryId),
          eq(knowledgeRepositoryAsset.assetType, assetType),
          eq(knowledgeRepositoryAsset.assetId, assetId),
        ),
      )
      .get();
    return row ? mapAssetBinding(row) : null;
  }

  unbindAsset(repositoryId: string, assetType: RepositoryAssetType, assetId: string): boolean {
    const result = this.db
      .delete(knowledgeRepositoryAsset)
      .where(
        and(
          eq(knowledgeRepositoryAsset.repositoryId, repositoryId),
          eq(knowledgeRepositoryAsset.assetType, assetType),
          eq(knowledgeRepositoryAsset.assetId, assetId),
        ),
      )
      .run();
    return result.changes > 0;
  }

  /** Asset bindings of one repository, ordered deterministically (created_at, asset_id). */
  listRepositoryAssets(repositoryId: string, assetType?: RepositoryAssetType): RepositoryAssetBindingRow[] {
    const conditions: SQL[] = [eq(knowledgeRepositoryAsset.repositoryId, repositoryId)];
    if (assetType) conditions.push(eq(knowledgeRepositoryAsset.assetType, assetType));
    return this.db
      .select()
      .from(knowledgeRepositoryAsset)
      .where(and(...conditions))
      .orderBy(asc(knowledgeRepositoryAsset.createdAt), asc(knowledgeRepositoryAsset.assetId))
      .all()
      .map(mapAssetBinding);
  }

  /** Every live repository across all tenants. Restart-time maintenance only. */
  listAllRepositoryRefs(): Array<{ service_id: string; repository_id: string }> {
    return this.db
      .select({
        serviceId: knowledgeRepository.serviceId,
        repositoryId: knowledgeRepository.repositoryId,
      })
      .from(knowledgeRepository)
      .where(isNull(knowledgeRepository.deletedAt))
      .orderBy(asc(knowledgeRepository.serviceId), asc(knowledgeRepository.repositoryId))
      .all()
      .map((r) => ({ service_id: r.serviceId, repository_id: r.repositoryId }));
  }

  /**
   * Reverse lookup: repositories binding one asset. The join to `knowledge_repository`
   * re-applies the service filter and drops deleted repositories, so a caller can never
   * fan out into another tenant through a shared asset id.
   */
  listRepositoriesByAsset(
    serviceId: string,
    assetType: RepositoryAssetType,
    assetId: string,
  ): string[] {
    return this.db
      .select({ repositoryId: knowledgeRepository.repositoryId })
      .from(knowledgeRepositoryAsset)
      .innerJoin(
        knowledgeRepository,
        eq(knowledgeRepositoryAsset.repositoryId, knowledgeRepository.repositoryId),
      )
      .where(
        and(
          eq(knowledgeRepositoryAsset.assetType, assetType),
          eq(knowledgeRepositoryAsset.assetId, assetId),
          eq(knowledgeRepository.serviceId, serviceId),
          isNull(knowledgeRepository.deletedAt),
        ),
      )
      .orderBy(asc(knowledgeRepository.repositoryId))
      .all()
      .map((r) => r.repositoryId);
  }

  /**
   * Asset bindings for several repositories in one query — a workspace search expands
   * its whole repository set at once and must not fire N queries per search.
   */
  listAssetsForRepositories(
    repositoryIds: string[],
    assetType?: RepositoryAssetType,
  ): RepositoryAssetBindingRow[] {
    if (repositoryIds.length === 0) return [];
    const conditions: SQL[] = [inArray(knowledgeRepositoryAsset.repositoryId, repositoryIds)];
    if (assetType) conditions.push(eq(knowledgeRepositoryAsset.assetType, assetType));
    return this.db
      .select()
      .from(knowledgeRepositoryAsset)
      .where(and(...conditions))
      .orderBy(
        asc(knowledgeRepositoryAsset.repositoryId),
        asc(knowledgeRepositoryAsset.createdAt),
        asc(knowledgeRepositoryAsset.assetId),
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

function mapWorkspace(r: typeof knowledgeWorkspace.$inferSelect): WorkspaceRow {
  return {
    workspace_id: r.workspaceId,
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

function mapRepository(r: typeof knowledgeRepository.$inferSelect): WorkspaceRepositoryRow {
  return {
    repository_id: r.repositoryId,
    service_id: r.serviceId,
    team_id: r.teamId,
    name: r.name,
    description: r.description ?? null,
    repository_urls: parseStringArray(r.repositoryUrlsJson ?? null),
    tags: parseStringArray(r.tagsJson ?? null),
    default_branch: r.defaultBranch ?? null,
    owner_user_id: r.ownerUserId ?? null,
    visibility: normalizeVisibility(r.visibility),
    created_at: r.createdAt,
    updated_at: r.updatedAt,
    deleted_at: r.deletedAt ?? null,
  };
}

function mapAssetBinding(r: typeof knowledgeRepositoryAsset.$inferSelect): RepositoryAssetBindingRow {
  return {
    repository_id: r.repositoryId,
    asset_type: r.assetType as RepositoryAssetType,
    asset_id: r.assetId,
    created_at: r.createdAt,
  };
}
