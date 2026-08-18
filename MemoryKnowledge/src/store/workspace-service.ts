/**
 * WorkspaceService — business constraints for composite knowledge assets.
 *
 * Layering (design §7.3): routes only parse/serialize, the service owns every rule,
 * the store owns SQLite. Rules enforced here:
 *
 *   - tenant isolation: everything is service-scoped; a Workspace and a Repository can
 *     only be bound when their `service_id` AND `team_id` match exactly;
 *   - asset binding: wiki AND code-graph go through ONE abstraction — the asset must
 *     resolve inside the same service, carry the same `team_id` as the repository, and
 *     its id namespace must match the declared type;
 *   - idempotency: re-creating by name, re-binding a pair → no duplicate rows;
 *   - deletion never cascades into the underlying wiki / code-graph asset.
 *
 * What this service explicitly does NOT do: plan work, clone repos, run commands,
 * drive an agent loop, or run retrieval. Retrieval lives in `src/retrieval/` and only
 * *reads* through `expandWorkspace` — Workspace CRUD and query stay decoupled.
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

/** Asset types a Repository can bind. Both are bindable; only `wiki` is queried today. */
export const REPOSITORY_ASSET_TYPES: readonly RepositoryAssetType[] = ["wiki", "code_graph"];

/** Narrowing guard so a route's raw `asset_type` string reaches the store already typed. */
export function isRepositoryAssetType(value: string): value is RepositoryAssetType {
  return (REPOSITORY_ASSET_TYPES as readonly string[]).includes(value);
}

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

/**
 * Notified whenever a repository's routing-relevant state changes: created, metadata
 * updated, an asset bound or unbound, or deleted (`deleted: true`).
 *
 * This is the ONLY coupling between Workspace CRUD and retrieval, and it points the
 * safe way: CRUD announces a change, retrieval decides what to do with it. The service
 * has no idea what a profile is, works fine with no listener attached, and must never
 * fail an operation because a listener did — so implementations are expected to be
 * best-effort and non-throwing.
 */
export type RepositoryChangeListener = (change: {
  serviceId: string;
  repositoryId: string;
  deleted?: boolean;
}) => void;

export interface WorkspaceServiceOptions {
  store: IWorkspaceStore;
  /** Wiki/code-graph metadata store — used to validate asset bindings. */
  assetStore: IKnowledgeStore;
  /** Optional retrieval-side hook; see `RepositoryChangeListener`. */
  onRepositoryChanged?: RepositoryChangeListener;
}

export class WorkspaceService {
  private readonly store: IWorkspaceStore;
  private readonly assetStore: IKnowledgeStore;
  private readonly onRepositoryChanged?: RepositoryChangeListener;

  constructor(opts: WorkspaceServiceOptions) {
    this.store = opts.store;
    this.assetStore = opts.assetStore;
    this.onRepositoryChanged = opts.onRepositoryChanged;
  }

  /**
   * Announce a routing-relevant change. Swallows listener errors on purpose: the
   * caller's write has already committed, and a broken retrieval hook must not turn a
   * successful create/bind into a failure the user has to retry.
   */
  private notifyRepositoryChanged(serviceId: string, repositoryId: string, deleted = false): void {
    if (!this.onRepositoryChanged) return;
    try {
      this.onRepositoryChanged({ serviceId, repositoryId, deleted });
    } catch {
      /* best-effort by contract */
    }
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
    const result = this.store.createRepository(input);
    this.notifyRepositoryChanged(input.service_id, result.row.repository_id);
    return result;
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
    const updated = this.store.updateRepository(serviceId, repositoryId, patch);
    // Name / description / tags / urls / branch all feed routing, so any successful
    // metadata update is a routing-relevant change.
    if (updated) this.notifyRepositoryChanged(serviceId, repositoryId);
    return updated;
  }

  /**
   * Delete a repository. Removes its workspace memberships and its asset bindings;
   * the bound wikis themselves stay alive and queryable on their own.
   */
  deleteRepository(serviceId: string, repositoryId: string): boolean {
    const deleted = this.store.deleteRepository(serviceId, repositoryId);
    if (deleted) this.notifyRepositoryChanged(serviceId, repositoryId, true);
    return deleted;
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
   * Bind a knowledge asset to a repository. ONE path for both asset kinds.
   *
   * Whatever the type, the asset must resolve inside the same service (`get*ById` is
   * already service-filtered) and carry the same `team_id` as the repository. An asset
   * from another tenant or team resolves to not-found / team-mismatch, and the route
   * collapses both to the same 404 — a caller can never probe a foreign team's assets.
   *
   * `wiki` is queried by workspace search today. `code_graph` is a real, validated
   * binding as of this phase, but nothing queries it across repositories yet: it exists
   * so the Workspace → Repository → CodeGraph edge is recorded now and the next phase
   * has a data model to traverse. No Agent tool claims cross-repository code reasoning.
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
    if (!isRepositoryAssetType(assetType)) {
      return { kind: "unsupported_asset_type", assetType };
    }

    const asset = this.resolveAsset(serviceId, assetType, assetId);
    if (!asset) return { kind: "asset_not_found" };
    if (asset.team_id !== repository.team_id) return { kind: "team_mismatch" };

    const { existed } = this.store.bindAsset(repositoryId, assetType, assetId);
    if (!existed) this.notifyRepositoryChanged(serviceId, repositoryId);
    return { kind: "ok", created: !existed };
  }

  /**
   * Resolve a bindable asset to the only two fields binding cares about. Returning a
   * narrow shape (rather than the full wiki / code-graph row) is what lets `bindAsset`
   * stay type-agnostic instead of branching per asset kind.
   */
  private resolveAsset(
    serviceId: string,
    assetType: RepositoryAssetType,
    assetId: string,
  ): { team_id: string } | null {
    return assetType === "wiki"
      ? this.assetStore.getWikiById(serviceId, assetId)
      : this.assetStore.getCodeGraphById(serviceId, assetId);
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
    if (!isRepositoryAssetType(assetType)) {
      return { kind: "unsupported_asset_type", assetType };
    }
    // Unbind never checks that the asset still exists: a binding whose wiki was deleted
    // is exactly the binding an operator most needs to be able to remove.
    const removed = this.store.unbindAsset(repositoryId, assetType, assetId);
    if (removed) this.notifyRepositoryChanged(serviceId, repositoryId);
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
