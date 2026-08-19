/**
 * The shared front half of every Workspace query: expand the Workspace, then route.
 *
 * Both modalities — wiki and code — must answer "which repositories does this question
 * belong to?" the same way. Giving code its own router would mean two rankings that drift
 * apart, two fallback policies, and two things to tune; a question routed to
 * `auth-service` for docs must route to `auth-service` for code too.
 *
 * So this module owns expansion + routing exactly once, and each modality only decides
 * what to do with the repositories it is handed. It deliberately knows nothing about
 * wikis, code graphs, evidence or reranking.
 */

import type { WorkspaceService } from "../store/workspace-service.js";
import type { WorkspaceRow } from "../store/types.js";
import type { RepositoryWithAssets } from "../store/workspace-service.js";
import type { RetrievalMode, WorkspaceRetrievalConfig } from "./config.js";
import type { RepositoryCandidate, RepositoryRetriever } from "./repository-retriever.js";
import { ExhaustiveRepositoryRetriever } from "./repository-retriever.js";

/** Why a Workspace query could not even start. Shared by both modalities. */
export type WorkspaceRoutingOutcome =
  | { kind: "ok"; routing: WorkspaceRouting }
  | { kind: "workspace_not_found" }
  | { kind: "invalid_repository_ids"; repositoryIds: string[] };

export interface WorkspaceRouting {
  workspace: WorkspaceRow;
  /** Every repository in scope, in workspace order — the routing universe. */
  repositories: RepositoryWithAssets[];
  /** Everything the router scored. */
  candidates: RepositoryCandidate[];
  /** What the query will actually open (Top-K of `candidates`). */
  selected: RepositoryCandidate[];
  /** Fast membership test for `selected`. */
  selectedIds: Set<string>;
  /**
   * Routing score per selected repository. `null` in exhaustive mode: no routing ran, so
   * reporting a score would be a fiction.
   */
  scoreByRepository: Map<string, number | null>;
  /** True when nothing matched lexically and the deterministic fallback chose. */
  routingFallback: boolean;
  mode: RetrievalMode;
  routingLatencyMs: number;
}

export interface RouteWorkspaceParams {
  serviceId: string;
  workspaceId: string;
  query: string;
  /** Caller-pinned subset. Narrows the universe BEFORE routing, but is still ranked. */
  repositoryIds?: string[];
  /** Routing Top-K. Clamped by the caller against server config. */
  repositoryLimit: number;
  mode: RetrievalMode;
}

export interface RouteWorkspaceDeps {
  workspaceService: WorkspaceService;
  repositoryRetriever: RepositoryRetriever;
  config: WorkspaceRetrievalConfig;
  now: () => number;
}

/** Baseline router, shared so both modalities get the same exhaustive semantics. */
const EXHAUSTIVE = new ExhaustiveRepositoryRetriever();

export async function routeWorkspace(
  params: RouteWorkspaceParams,
  deps: RouteWorkspaceDeps,
): Promise<WorkspaceRoutingOutcome> {
  const expanded = deps.workspaceService.expandWorkspace(
    params.serviceId,
    params.workspaceId,
    params.repositoryIds,
  );
  if (!expanded) return { kind: "workspace_not_found" };
  if (expanded.unknownRepositoryIds.length > 0) {
    // Searching a smaller set than asked for would look like "no evidence exists".
    return { kind: "invalid_repository_ids", repositoryIds: expanded.unknownRepositoryIds };
  }

  const { workspace, repositories } = expanded;
  const repositoryIds = repositories.map((r) => r.repository.repository_id);
  const repositoryNames = new Map(
    repositories.map((r) => [r.repository.repository_id, r.repository.name]),
  );

  const routingStart = deps.now();
  const retriever = params.mode === "exhaustive" ? EXHAUSTIVE : deps.repositoryRetriever;
  const candidates = await retriever.retrieve({
    serviceId: params.serviceId,
    workspaceId: params.workspaceId,
    query: params.query,
    limit: params.repositoryLimit,
    repositoryIds,
    repositoryNames,
  });
  const routingLatencyMs = deps.now() - routingStart;

  const selected = params.mode === "exhaustive" ? candidates : candidates.slice(0, params.repositoryLimit);
  const routingFallback =
    params.mode === "routed" &&
    selected.length > 0 &&
    selected.every((c) => c.routingSource === "fallback");

  return {
    kind: "ok",
    routing: {
      workspace,
      repositories,
      candidates,
      selected,
      selectedIds: new Set(selected.map((c) => c.repositoryId)),
      scoreByRepository: new Map(
        selected.map((c) => [c.repositoryId, params.mode === "exhaustive" ? null : c.routingScore]),
      ),
      routingFallback,
      mode: params.mode,
      routingLatencyMs,
    },
  };
}

/** One selected repository, echoed under `debug` so a routing decision is auditable. */
export interface SelectedRepository {
  repository_id: string;
  repository_name: string;
  routing_score: number;
  matched_fields?: string[];
}

export function toSelectedRepositories(
  candidates: RepositoryCandidate[],
  mode: RetrievalMode,
): SelectedRepository[] {
  return candidates.map((c) => ({
    repository_id: c.repositoryId,
    repository_name: c.repositoryName,
    // Exhaustive mode ran no routing, so reporting a score would be a fiction.
    routing_score: mode === "exhaustive" ? 0 : c.routingScore,
    ...(c.matchedFields && c.matchedFields.length > 0 ? { matched_fields: c.matchedFields } : {}),
  }));
}

/** Clamp a caller-supplied integer into a server-owned band. Shared by both modalities. */
export function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** Run `task`, resolving to a timeout marker if it outlives `ms`. Never throws. */
export async function withTimeout<T>(
  task: () => Promise<T>,
  ms: number,
): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<{ ok: false; timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, timedOut: true }), ms);
    });
    return await Promise.race([task().then((value) => ({ ok: true as const, value })), timeout]);
  } catch (err) {
    return { ok: false, timedOut: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
