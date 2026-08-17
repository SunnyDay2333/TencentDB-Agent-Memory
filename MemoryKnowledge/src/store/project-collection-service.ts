/**
 * ProjectCollectionService — business constraints for composite knowledge assets.
 *
 * Layering (design §7.3): routes only parse/serialize, the service owns every rule,
 * the store owns SQLite. Rules enforced here:
 *
 *   - tenant isolation: everything is service-scoped; a Collection and a Project can
 *     only be bound when their `service_id` AND `team_id` match exactly;
 *   - wiki asset binding: the wiki must exist inside the same service AND team;
 *   - idempotency: re-creating by name, re-binding a pair → no duplicate rows;
 *   - deletion never cascades into the underlying wiki asset;
 *   - `code_graph` bindings are modelled but rejected until the cross-CodeGraph phase.
 *
 * What this service explicitly does NOT do: plan work, clone repos, run commands or
 * drive an agent loop. MemoryKnowledge stays a knowledge layer (design §3.1).
 */

import type {
  IKnowledgeStore,
  IProjectCollectionStore,
  ProjectCollectionRow,
  CreateProjectCollectionInput,
  ProjectCollectionPatch,
  KnowledgeProjectRow,
  CreateKnowledgeProjectInput,
  KnowledgeProjectPatch,
  ProjectAssetType,
  ProjectAssetBindingRow,
  PageOpts,
} from "./types.js";

/** Asset types the model reserves. Only `wiki` is bindable in this phase. */
export const PROJECT_ASSET_TYPES: readonly ProjectAssetType[] = ["wiki", "code_graph"];

/**
 * Binding outcomes. `team_mismatch` and `*_not_found` are kept distinct for tests and
 * logs, but the route maps them all to 404 so a caller can never probe whether a
 * foreign tenant's collection/project exists (design §7.4).
 */
export type BindOutcome =
  | { kind: "ok"; created: boolean }
  | { kind: "collection_not_found" }
  | { kind: "project_not_found" }
  | { kind: "asset_not_found" }
  | { kind: "team_mismatch" }
  | { kind: "unsupported_asset_type"; assetType: string };

export type UnbindOutcome =
  | { kind: "ok"; removed: boolean }
  | { kind: "collection_not_found" }
  | { kind: "project_not_found" }
  | { kind: "team_mismatch" };

export type AssetUnbindOutcome =
  | { kind: "ok"; removed: boolean }
  | { kind: "project_not_found" }
  | { kind: "team_mismatch" }
  | { kind: "unsupported_asset_type"; assetType: string };

/** One project plus the assets bound to it — the unit phase 2 expands into wiki queries. */
export interface ProjectWithAssets {
  project: KnowledgeProjectRow;
  assets: ProjectAssetBindingRow[];
}

export interface ProjectCollectionServiceOptions {
  store: IProjectCollectionStore;
  /** Wiki/code-graph metadata store — used to validate asset bindings. */
  assetStore: IKnowledgeStore;
}

export class ProjectCollectionService {
  private readonly store: IProjectCollectionStore;
  private readonly assetStore: IKnowledgeStore;

  constructor(opts: ProjectCollectionServiceOptions) {
    this.store = opts.store;
    this.assetStore = opts.assetStore;
  }

  // ═══════════════════════ Collection ═══════════════════════

  /** Idempotent by (service_id, team_id, name) — mirrors wiki/code-graph create. */
  createCollection(input: CreateProjectCollectionInput): { row: ProjectCollectionRow; existed: boolean } {
    return this.store.createCollection(input);
  }

  getCollection(serviceId: string, collectionId: string): ProjectCollectionRow | null {
    return this.store.getCollectionById(serviceId, collectionId);
  }

  listCollections(serviceId: string, teamId: string, opts?: PageOpts): ProjectCollectionRow[] {
    return this.store.listCollections(serviceId, teamId, opts);
  }

  countCollections(serviceId: string, teamId: string): number {
    return this.store.countCollections(serviceId, teamId);
  }

  updateCollection(
    serviceId: string,
    collectionId: string,
    patch: ProjectCollectionPatch,
  ): ProjectCollectionRow | null {
    return this.store.updateCollection(serviceId, collectionId, patch);
  }

  /**
   * Delete a collection. Its Collection↔Project bindings go with it; the Projects and
   * every bound wiki survive untouched.
   */
  deleteCollection(serviceId: string, collectionId: string): boolean {
    return this.store.deleteCollection(serviceId, collectionId);
  }

  // ═══════════════════════ Project ═══════════════════════

  createProject(input: CreateKnowledgeProjectInput): { row: KnowledgeProjectRow; existed: boolean } {
    return this.store.createProject(input);
  }

  getProject(serviceId: string, projectId: string): KnowledgeProjectRow | null {
    return this.store.getProjectById(serviceId, projectId);
  }

  listProjects(serviceId: string, teamId: string, opts?: PageOpts): KnowledgeProjectRow[] {
    return this.store.listProjects(serviceId, teamId, opts);
  }

  countProjects(serviceId: string, teamId: string): number {
    return this.store.countProjects(serviceId, teamId);
  }

  updateProject(
    serviceId: string,
    projectId: string,
    patch: KnowledgeProjectPatch,
  ): KnowledgeProjectRow | null {
    return this.store.updateProject(serviceId, projectId, patch);
  }

  /**
   * Delete a project. Removes its collection memberships and its asset bindings;
   * the bound wikis themselves stay alive and queryable on their own.
   */
  deleteProject(serviceId: string, projectId: string): boolean {
    return this.store.deleteProject(serviceId, projectId);
  }

  // ═══════════════════════ Collection ↔ Project ═══════════════════════

  /**
   * Bind a project into a collection.
   * Requires collection and project to live in the same service AND the same team;
   * `expectedTeamId` additionally pins the caller's declared team so a request cannot
   * bind resources of a team it did not name.
   */
  bindProject(
    serviceId: string,
    collectionId: string,
    projectId: string,
    expectedTeamId?: string,
    position?: number,
  ): BindOutcome {
    const collection = this.store.getCollectionById(serviceId, collectionId);
    if (!collection) return { kind: "collection_not_found" };
    if (expectedTeamId !== undefined && collection.team_id !== expectedTeamId) {
      return { kind: "team_mismatch" };
    }
    const project = this.store.getProjectById(serviceId, projectId);
    if (!project) return { kind: "project_not_found" };
    if (project.team_id !== collection.team_id) return { kind: "team_mismatch" };

    const { existed } = this.store.bindProject(collectionId, projectId, position);
    return { kind: "ok", created: !existed };
  }

  unbindProject(
    serviceId: string,
    collectionId: string,
    projectId: string,
    expectedTeamId?: string,
  ): UnbindOutcome {
    const collection = this.store.getCollectionById(serviceId, collectionId);
    if (!collection) return { kind: "collection_not_found" };
    if (expectedTeamId !== undefined && collection.team_id !== expectedTeamId) {
      return { kind: "team_mismatch" };
    }
    const project = this.store.getProjectById(serviceId, projectId);
    if (!project) return { kind: "project_not_found" };
    if (project.team_id !== collection.team_id) return { kind: "team_mismatch" };

    return { kind: "ok", removed: this.store.unbindProject(collectionId, projectId) };
  }

  listCollectionProjects(serviceId: string, collectionId: string): KnowledgeProjectRow[] {
    return this.store.listCollectionProjects(serviceId, collectionId);
  }

  listProjectCollections(serviceId: string, projectId: string): ProjectCollectionRow[] {
    return this.store.listProjectCollections(serviceId, projectId);
  }

  // ═══════════════════════ Project ↔ Asset ═══════════════════════

  /**
   * Bind a knowledge asset to a project.
   *
   * `wiki`: the wiki must resolve inside the same service (`getWikiById` is already
   * service-filtered) and carry the same `team_id` as the project. A wiki from another
   * tenant or team resolves to not-found/team-mismatch → 404, never a leak.
   *
   * `code_graph`: the table accepts the type so the model is future-proof, but binding
   * is refused until the cross-CodeGraph phase turns on its validation and queries.
   */
  bindAsset(
    serviceId: string,
    projectId: string,
    assetType: string,
    assetId: string,
    expectedTeamId?: string,
  ): BindOutcome {
    const project = this.store.getProjectById(serviceId, projectId);
    if (!project) return { kind: "project_not_found" };
    if (expectedTeamId !== undefined && project.team_id !== expectedTeamId) {
      return { kind: "team_mismatch" };
    }

    if (assetType !== "wiki") {
      return { kind: "unsupported_asset_type", assetType };
    }

    const wiki = this.assetStore.getWikiById(serviceId, assetId);
    if (!wiki) return { kind: "asset_not_found" };
    if (wiki.team_id !== project.team_id) return { kind: "team_mismatch" };

    const { existed } = this.store.bindAsset(projectId, "wiki", assetId);
    return { kind: "ok", created: !existed };
  }

  unbindAsset(
    serviceId: string,
    projectId: string,
    assetType: string,
    assetId: string,
    expectedTeamId?: string,
  ): AssetUnbindOutcome {
    const project = this.store.getProjectById(serviceId, projectId);
    if (!project) return { kind: "project_not_found" };
    if (expectedTeamId !== undefined && project.team_id !== expectedTeamId) {
      return { kind: "team_mismatch" };
    }
    if (!PROJECT_ASSET_TYPES.includes(assetType as ProjectAssetType)) {
      return { kind: "unsupported_asset_type", assetType };
    }
    // Unbind stays permissive across reserved types so a stale binding can always be
    // cleaned up, even for a type whose bind path is not enabled yet.
    const removed = this.store.unbindAsset(projectId, assetType as ProjectAssetType, assetId);
    return { kind: "ok", removed };
  }

  listProjectAssets(
    serviceId: string,
    projectId: string,
    assetType?: ProjectAssetType,
  ): ProjectAssetBindingRow[] | null {
    const project = this.store.getProjectById(serviceId, projectId);
    if (!project) return null;
    return this.store.listProjectAssets(projectId, assetType);
  }

  // ═══════════════════════ Expansion (used by cross-project search) ═══════════════════════

  /**
   * Expand a collection into `[project, assets]` pairs, optionally narrowed to a subset
   * of `projectIds`. Returns null when the collection does not resolve in this service.
   *
   * `projectIds` entries that are not members of the collection are reported back so the
   * caller can 400 instead of silently searching a smaller set (design §8.1).
   */
  expandCollection(
    serviceId: string,
    collectionId: string,
    projectIds?: string[],
  ): { collection: ProjectCollectionRow; projects: ProjectWithAssets[]; unknownProjectIds: string[] } | null {
    const collection = this.store.getCollectionById(serviceId, collectionId);
    if (!collection) return null;

    const members = this.store.listCollectionProjects(serviceId, collectionId);

    let selected = members;
    const unknownProjectIds: string[] = [];
    if (projectIds && projectIds.length > 0) {
      const memberIds = new Set(members.map((p) => p.project_id));
      const requested = new Set<string>();
      for (const id of projectIds) {
        if (requested.has(id)) continue;
        requested.add(id);
        if (!memberIds.has(id)) unknownProjectIds.push(id);
      }
      // Filter the collection's own ordering instead of following request order, so the
      // expansion (and the phase-2 tie-break order) is deterministic however the caller
      // sorted `project_ids` — and duplicates in the request collapse to one project.
      selected = members.filter((p) => requested.has(p.project_id));
    }

    const projects: ProjectWithAssets[] = selected.map((project) => ({
      project,
      assets: this.store.listProjectAssets(project.project_id),
    }));

    return { collection, projects, unknownProjectIds };
  }
}
