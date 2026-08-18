/**
 * WorkspaceService — business constraints for composite knowledge assets.
 *
 * Layering (design §7.3): routes only parse/serialize, the service owns every rule,
 * the store owns SQLite. Rules enforced here:
 *
 *   - tenant isolation: everything is service-scoped; a Workspace and a Repository can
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
  IWorkspaceStore,
  WorkspaceRow,
  CreateWorkspaceInput,
  WorkspacePatch,
  WorkspaceRepositoryRow,
  CreateWorkspaceRepositoryInput,
  WorkspaceRepositoryPatch,
  RepositoryAssetType,
  RepositoryAssetBindingRow,
  PageOpts,
} from "./types.js";

/** Asset types the model reserves. Only `wiki` is bindable in this phase. */
export const REPOSITORY_ASSET_TYPES: readonly RepositoryAssetType[] = ["wiki", "code_graph"];

/**
 * Binding outcomes. `team_mismatch` and `*_not_found` are kept distinct for tests and
 * logs, but the route maps them all to 404 so a caller can never probe whether a
 * foreign tenant's workspace/repository exists (design §7.4).
 */
export type BindOutcome =
  | { kind: "ok"; created: boolean }
  | { kind: "workspace_not_found" }
  | { kind: "repository_not_found" }
  | { kind: "asset_not_found" }
  | { kind: "team_mismatch" }
  | { kind: "unsupported_asset_type"; assetType: string };

export type UnbindOutcome =
  | { kind: "ok"; removed: boolean }
  | { kind: "workspace_not_found" }
  | { kind: "repository_not_found" }
  | { kind: "team_mismatch" };

export type AssetUnbindOutcome =
  | { kind: "ok"; removed: boolean }
  | { kind: "repository_not_found" }
  | { kind: "team_mismatch" }
  | { kind: "unsupported_asset_type"; assetType: string };

/** One repository plus the assets bound to it — the unit phase 2 expands into wiki queries. */
export interface RepositoryWithAssets {
  repository: WorkspaceRepositoryRow;
  assets: RepositoryAssetBindingRow[];
}

export interface WorkspaceServiceOptions {
  store: IWorkspaceStore;
  /** Wiki/code-graph metadata store — used to validate asset bindings. */
  assetStore: IKnowledgeStore;
}

export class WorkspaceService {
  private readonly store: IWorkspaceStore;
  private readonly assetStore: IKnowledgeStore;

  constructor(opts: WorkspaceServiceOptions) {
    this.store = opts.store;
    this.assetStore = opts.assetStore;
  }

  // ═══════════════════════ Workspace ═══════════════════════

  /** Idempotent by (service_id, team_id, name) — mirrors wiki/code-graph create. */
  createWorkspace(input: CreateWorkspaceInput): { row: WorkspaceRow; existed: boolean } {
    return this.store.createWorkspace(input);
  }

  getWorkspace(serviceId: string, workspaceId: string): WorkspaceRow | null {
    return this.store.getWorkspaceById(serviceId, workspaceId);
  }

  listWorkspaces(serviceId: string, teamId: string, opts?: PageOpts): WorkspaceRow[] {
    return this.store.listWorkspaces(serviceId, teamId, opts);
  }

  countWorkspaces(serviceId: string, teamId: string): number {
    return this.store.countWorkspaces(serviceId, teamId);
  }

  updateWorkspace(
    serviceId: string,
    workspaceId: string,
    patch: WorkspacePatch,
  ): WorkspaceRow | null {
    return this.store.updateWorkspace(serviceId, workspaceId, patch);
  }

  /**
   * Delete a workspace. Its Workspace↔Repository bindings go with it; the Repositories and
   * every bound wiki survive untouched.
   */
  deleteWorkspace(serviceId: string, workspaceId: string): boolean {
    return this.store.deleteWorkspace(serviceId, workspaceId);
  }

  // ═══════════════════════ Repository ═══════════════════════

  createRepository(input: CreateWorkspaceRepositoryInput): { row: WorkspaceRepositoryRow; existed: boolean } {
    return this.store.createRepository(input);
  }

  getRepository(serviceId: string, repositoryId: string): WorkspaceRepositoryRow | null {
    return this.store.getRepositoryById(serviceId, repositoryId);
  }

  listRepositories(serviceId: string, teamId: string, opts?: PageOpts): WorkspaceRepositoryRow[] {
    return this.store.listRepositories(serviceId, teamId, opts);
  }

  countRepositories(serviceId: string, teamId: string): number {
    return this.store.countRepositories(serviceId, teamId);
  }

  updateRepository(
    serviceId: string,
    repositoryId: string,
    patch: WorkspaceRepositoryPatch,
  ): WorkspaceRepositoryRow | null {
    return this.store.updateRepository(serviceId, repositoryId, patch);
  }

  /**
   * Delete a repository. Removes its workspace memberships and its asset bindings;
   * the bound wikis themselves stay alive and queryable on their own.
   */
  deleteRepository(serviceId: string, repositoryId: string): boolean {
    return this.store.deleteRepository(serviceId, repositoryId);
  }

  // ═══════════════════════ Workspace ↔ Repository ═══════════════════════

  /**
   * Bind a repository into a workspace.
   * Requires workspace and repository to live in the same service AND the same team;
   * `expectedTeamId` additionally pins the caller's declared team so a request cannot
   * bind resources of a team it did not name.
   */
  bindRepository(
    serviceId: string,
    workspaceId: string,
    repositoryId: string,
    expectedTeamId?: string,
    position?: number,
  ): BindOutcome {
    const workspace = this.store.getWorkspaceById(serviceId, workspaceId);
    if (!workspace) return { kind: "workspace_not_found" };
    if (expectedTeamId !== undefined && workspace.team_id !== expectedTeamId) {
      return { kind: "team_mismatch" };
    }
    const repository = this.store.getRepositoryById(serviceId, repositoryId);
    if (!repository) return { kind: "repository_not_found" };
    if (repository.team_id !== workspace.team_id) return { kind: "team_mismatch" };

    const { existed } = this.store.bindRepository(workspaceId, repositoryId, position);
    return { kind: "ok", created: !existed };
  }

  unbindRepository(
    serviceId: string,
    workspaceId: string,
    repositoryId: string,
    expectedTeamId?: string,
  ): UnbindOutcome {
    const workspace = this.store.getWorkspaceById(serviceId, workspaceId);
    if (!workspace) return { kind: "workspace_not_found" };
    if (expectedTeamId !== undefined && workspace.team_id !== expectedTeamId) {
      return { kind: "team_mismatch" };
    }
    const repository = this.store.getRepositoryById(serviceId, repositoryId);
    if (!repository) return { kind: "repository_not_found" };
    if (repository.team_id !== workspace.team_id) return { kind: "team_mismatch" };

    return { kind: "ok", removed: this.store.unbindRepository(workspaceId, repositoryId) };
  }

  listWorkspaceRepositories(serviceId: string, workspaceId: string): WorkspaceRepositoryRow[] {
    return this.store.listWorkspaceRepositories(serviceId, workspaceId);
  }

  listRepositoryWorkspaces(serviceId: string, repositoryId: string): WorkspaceRow[] {
    return this.store.listRepositoryWorkspaces(serviceId, repositoryId);
  }

  // ═══════════════════════ Repository ↔ Asset ═══════════════════════

  /**
   * Bind a knowledge asset to a repository.
   *
   * `wiki`: the wiki must resolve inside the same service (`getWikiById` is already
   * service-filtered) and carry the same `team_id` as the repository. A wiki from another
   * tenant or team resolves to not-found/team-mismatch → 404, never a leak.
   *
   * `code_graph`: the table accepts the type so the model is future-proof, but binding
   * is refused until the cross-CodeGraph phase turns on its validation and queries.
   */
  bindAsset(
    serviceId: string,
    repositoryId: string,
    assetType: string,
    assetId: string,
    expectedTeamId?: string,
  ): BindOutcome {
    const repository = this.store.getRepositoryById(serviceId, repositoryId);
    if (!repository) return { kind: "repository_not_found" };
    if (expectedTeamId !== undefined && repository.team_id !== expectedTeamId) {
      return { kind: "team_mismatch" };
    }

    if (assetType !== "wiki") {
      return { kind: "unsupported_asset_type", assetType };
    }

    const wiki = this.assetStore.getWikiById(serviceId, assetId);
    if (!wiki) return { kind: "asset_not_found" };
    if (wiki.team_id !== repository.team_id) return { kind: "team_mismatch" };

    const { existed } = this.store.bindAsset(repositoryId, "wiki", assetId);
    return { kind: "ok", created: !existed };
  }

  unbindAsset(
    serviceId: string,
    repositoryId: string,
    assetType: string,
    assetId: string,
    expectedTeamId?: string,
  ): AssetUnbindOutcome {
    const repository = this.store.getRepositoryById(serviceId, repositoryId);
    if (!repository) return { kind: "repository_not_found" };
    if (expectedTeamId !== undefined && repository.team_id !== expectedTeamId) {
      return { kind: "team_mismatch" };
    }
    if (!REPOSITORY_ASSET_TYPES.includes(assetType as RepositoryAssetType)) {
      return { kind: "unsupported_asset_type", assetType };
    }
    // Unbind stays permissive across reserved types so a stale binding can always be
    // cleaned up, even for a type whose bind path is not enabled yet.
    const removed = this.store.unbindAsset(repositoryId, assetType as RepositoryAssetType, assetId);
    return { kind: "ok", removed };
  }

  listRepositoryAssets(
    serviceId: string,
    repositoryId: string,
    assetType?: RepositoryAssetType,
  ): RepositoryAssetBindingRow[] | null {
    const repository = this.store.getRepositoryById(serviceId, repositoryId);
    if (!repository) return null;
    return this.store.listRepositoryAssets(repositoryId, assetType);
  }

  // ═══════════════════════ Expansion (used by cross-repository search) ═══════════════════════

  /**
   * Expand a workspace into `[repository, assets]` pairs, optionally narrowed to a subset
   * of `repositoryIds`. Returns null when the workspace does not resolve in this service.
   *
   * `repositoryIds` entries that are not members of the workspace are reported back so the
   * caller can 400 instead of silently searching a smaller set (design §8.1).
   */
  expandWorkspace(
    serviceId: string,
    workspaceId: string,
    repositoryIds?: string[],
  ): { workspace: WorkspaceRow; repositories: RepositoryWithAssets[]; unknownRepositoryIds: string[] } | null {
    const workspace = this.store.getWorkspaceById(serviceId, workspaceId);
    if (!workspace) return null;

    const members = this.store.listWorkspaceRepositories(serviceId, workspaceId);

    let selected = members;
    const unknownRepositoryIds: string[] = [];
    if (repositoryIds && repositoryIds.length > 0) {
      const memberIds = new Set(members.map((p) => p.repository_id));
      const requested = new Set<string>();
      for (const id of repositoryIds) {
        if (requested.has(id)) continue;
        requested.add(id);
        if (!memberIds.has(id)) unknownRepositoryIds.push(id);
      }
      // Filter the workspace's own ordering instead of following request order, so the
      // expansion (and the phase-2 tie-break order) is deterministic however the caller
      // sorted `repository_ids` — and duplicates in the request collapse to one repository.
      selected = members.filter((p) => requested.has(p.repository_id));
    }

    const repositories: RepositoryWithAssets[] = selected.map((repository) => ({
      repository,
      assets: this.store.listRepositoryAssets(repository.repository_id),
    }));

    return { workspace, repositories, unknownRepositoryIds };
  }
}
