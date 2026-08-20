/**
 * WorkspacePathSearchService — the read side of Phase 2C.
 *
 * Sits exactly where `relation-search.ts` sits and follows the same rules: workspace
 * first, tenant first, verified only, no LLM anywhere. What it adds is the one thing a
 * single relation cannot express — whether two relations may be joined, and what the
 * join means.
 *
 * Boundaries this service does NOT cross:
 *   - it never writes. Paths are derived per query and nothing is persisted;
 *   - it never opens a CodeGraph. Its whole input is verified relations;
 *   - it never touches `WorkspaceRelationStore`'s schema, `CrossRepositoryRelationManager`,
 *     `CodeRetriever` or `RepositoryRetriever`. It reads the store through the same
 *     public `query()` every other consumer uses;
 *   - it never returns a `stale` relation. A path built on evidence that has
 *     disappeared would be the exact failure the relation layer exists to prevent, and
 *     there is no flag to opt into it — unlike relation search, which lets an OPERATOR
 *     see stale rows, a path has no legitimate operator use for one.
 *
 * The most important thing it returns is not the paths. It is `coverage`: the statement
 * that the graph is incomplete, so that `found: false` can never be read as "no
 * dependency exists".
 */

import type { WorkspaceService } from "../../store/workspace-service.js";
import type { IWorkspaceRelationStore } from "../store/relation-store.js";
import {
  PHASE_2B_RELATION_TYPES,
  type CrossRepositoryRelationType,
  type VerifiedCrossRepositoryRelation,
} from "../types.js";
import {
  WorkspacePathFinder,
  type WorkspacePathQueryOptions,
  type WorkspacePathSearchStats,
} from "./path-finder.js";
import type {
  PathCoverageMetadata,
  RelationCoverageLevel,
  VerifiedWorkspacePath,
  WorkspacePathSemantic,
} from "./types.js";

/**
 * How well each relation type covers reality, from the Phase 2B.5 live validation —
 * not an estimate and not a placeholder.
 *
 *   package_dependency  P = R = F1 = 1.000 over 26 edges checked against manifests
 *                       fetched from GitHub at the indexed commit
 *   import_dependency   31/31 re-read by hand, 0 false positives; recall never measured
 *                       against an external source, so precision is strong and recall is
 *                       simply unknown — reported as `strong` because the claim a path
 *                       makes is about the edges that exist
 *   http_call           route precision 1.000, route recall 0.338 on four real Express
 *                       applications, and zero live external validation of the relation
 *                       itself. Partial, and the number is the reason
 */
const RELATION_COVERAGE: Record<CrossRepositoryRelationType, RelationCoverageLevel> = {
  package_dependency: "strong",
  import_dependency: "strong",
  http_call: "partial",
  // Modelled but never discovered by this build. Nothing is indexed, so nothing is
  // covered — and a path can never contain one.
  rpc_call: "unmeasured",
  grpc_call: "unmeasured",
  event_relation: "unmeasured",
  schema_relation: "unmeasured",
};

/**
 * The sentence that stops a false conclusion.
 *
 * Returned on EVERY path response, found or not. An Agent that forwards a `found: false`
 * to a human without this sentence turns a coverage limit into a factual claim about
 * the code, which is the single worst failure mode this layer has.
 */
const NO_PATH_MEANING =
  "No verified path was found in the currently indexed static relation graph. " +
  "This is not evidence that no dependency exists: the graph is high-precision and " +
  "deliberately incomplete.";

const COVERAGE_NOTES = [
  "http_call route recall measured at 0.338 on four real Express applications " +
    "(15 of 65 endpoints invisible to the indexer, 28 behind mounts no static reader resolves).",
  "http_call has no live external validation; its rules are proven on an authored fixture only.",
  "Only npm manifests are read. Maven, Gradle, Cargo, go.mod and pip produce no relations at all.",
  "A package_dependency edge asserts a NAME-level dependency, not a satisfied version range.",
  "Relations are built by an explicit rebuild. A workspace that has never been rebuilt has no edges and therefore no paths.",
];

export function pathCoverageMetadata(): PathCoverageMetadata {
  return {
    incompleteStaticGraph: true,
    relationCoverage: { ...RELATION_COVERAGE },
    noPathMeaning: NO_PATH_MEANING,
    notes: [...COVERAGE_NOTES],
  };
}

export interface WorkspacePathSearchParams extends WorkspacePathQueryOptions {
  serviceId: string;
  workspaceId: string;
  fromRepositoryId: string;
  /** Omit for source expansion. */
  toRepositoryId?: string;
  relationTypes?: CrossRepositoryRelationType[];
  semantics?: WorkspacePathSemantic[];
  /** Operator affordance. Never forwarded from an Agent tool. */
  debug?: boolean;
}

export interface WorkspacePathSearchResponse {
  workspace: { workspace_id: string; name: string };
  from_repository: { repository_id: string; name: string };
  to_repository?: { repository_id: string; name: string };

  /** `false` — read `coverage.no_path_meaning` before concluding anything from it. */
  found: boolean;
  paths: VerifiedWorkspacePath[];

  coverage: {
    incomplete_static_graph: true;
    relation_coverage: Record<string, RelationCoverageLevel>;
    no_path_meaning: string;
    notes: string[];
  };

  stats: WorkspacePathSearchStats & {
    workspace_repository_count: number;
    relation_counts_by_type: Record<string, number>;
    /** True when the workspace holds more relations than one query could load. */
    relation_load_truncated: boolean;
    supported_path_semantics: WorkspacePathSemantic[];
  };
}

export type WorkspacePathSearchOutcome =
  | { kind: "ok"; response: WorkspacePathSearchResponse }
  | { kind: "workspace_not_found" }
  | { kind: "repository_not_in_workspace"; repositoryIds: string[] };

/** The store clamps a single query at 1000 rows, so a large workspace is paged. */
const RELATION_PAGE = 1000;
/**
 * Ceiling on relations loaded for one path query.
 *
 * Twenty thousand crossing edges is far beyond any workspace this system has seen (the
 * live 12-repository workspace holds 57). The cap exists so a pathological workspace
 * degrades into a reported truncation rather than an unbounded read, and
 * `relation_load_truncated` says when it happened — a silently truncated graph would
 * make "no path" mean something different without saying so.
 */
const RELATION_LOAD_CAP = 20_000;

export interface WorkspacePathSearchOptions {
  workspaceService: WorkspaceService;
  relationStore: IWorkspaceRelationStore;
  now?: () => number;
}

export class WorkspacePathSearchService {
  private readonly workspaceService: WorkspaceService;
  private readonly relationStore: IWorkspaceRelationStore;
  private readonly now: () => number;

  constructor(opts: WorkspacePathSearchOptions) {
    this.workspaceService = opts.workspaceService;
    this.relationStore = opts.relationStore;
    this.now = opts.now ?? (() => Date.now());
  }

  findPaths(params: WorkspacePathSearchParams): WorkspacePathSearchOutcome {
    const expanded = this.workspaceService.expandWorkspace(params.serviceId, params.workspaceId);
    if (!expanded) return { kind: "workspace_not_found" };
    const { workspace, repositories } = expanded;

    // Workspace isolation, enforced before anything is read: a repository that is not a
    // member cannot be an endpoint, even if it exists in another Workspace this tenant
    // owns. Paths are Workspace-local for the same reason relations are.
    const nameById = new Map(
      repositories.map((r) => [r.repository.repository_id, r.repository.name] as const),
    );
    const missing = [params.fromRepositoryId, params.toRepositoryId]
      .filter((id): id is string => typeof id === "string")
      .filter((id) => !nameById.has(id));
    if (missing.length > 0) {
      return { kind: "repository_not_in_workspace", repositoryIds: [...new Set(missing)] };
    }

    const { relations, truncated } = this.loadRelations(params.serviceId, workspace.workspace_id);

    const finder = new WorkspacePathFinder({ repositoryNames: nameById, now: this.now });
    const result = finder.find(relations, {
      workspaceId: workspace.workspace_id,
      fromRepositoryId: params.fromRepositoryId,
      ...(params.toRepositoryId ? { toRepositoryId: params.toRepositoryId } : {}),
      ...(params.relationTypes ? { relationTypes: params.relationTypes } : {}),
      ...(params.semantics ? { semantics: params.semantics } : {}),
      ...(params.maxHops !== undefined ? { maxHops: params.maxHops } : {}),
      ...(params.maxPaths !== undefined ? { maxPaths: params.maxPaths } : {}),
      ...(params.maxExpansions !== undefined ? { maxExpansions: params.maxExpansions } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      ...(params.minConfidence !== undefined ? { minConfidence: params.minConfidence } : {}),
      ...(params.debug ? { debug: true } : {}),
    });

    const coverage = pathCoverageMetadata();
    const counts = this.relationStore.countByType(params.serviceId, workspace.workspace_id);

    return {
      kind: "ok",
      response: {
        workspace: { workspace_id: workspace.workspace_id, name: workspace.name },
        from_repository: {
          repository_id: params.fromRepositoryId,
          name: nameById.get(params.fromRepositoryId) ?? params.fromRepositoryId,
        },
        ...(params.toRepositoryId
          ? {
              to_repository: {
                repository_id: params.toRepositoryId,
                name: nameById.get(params.toRepositoryId) ?? params.toRepositoryId,
              },
            }
          : {}),
        found: result.found,
        paths: result.paths,
        coverage: {
          incomplete_static_graph: true,
          relation_coverage: coverage.relationCoverage,
          no_path_meaning: coverage.noPathMeaning,
          notes: coverage.notes,
        },
        stats: {
          ...result.stats,
          workspace_repository_count: repositories.length,
          relation_counts_by_type: counts.byType,
          relation_load_truncated: truncated,
          supported_path_semantics: ["graph_connectivity", "static_dependency", "request_flow"],
        },
      },
    };
  }

  /**
   * Every verified relation of the workspace, paged.
   *
   * `statuses: ["verified"]` is not configurable here. A stale relation is one whose
   * evidence was looked for and not found; composing it into a path would produce a
   * chain that reads as current and is not.
   */
  private loadRelations(
    serviceId: string,
    workspaceId: string,
  ): { relations: VerifiedCrossRepositoryRelation[]; truncated: boolean } {
    const relations: VerifiedCrossRepositoryRelation[] = [];
    let offset = 0;

    for (;;) {
      const page = this.relationStore.query(serviceId, {
        workspaceId,
        statuses: ["verified"],
        limit: RELATION_PAGE,
        offset,
      });
      relations.push(...page);
      if (page.length < RELATION_PAGE) return { relations, truncated: false };
      offset += RELATION_PAGE;
      if (relations.length >= RELATION_LOAD_CAP) return { relations, truncated: true };
    }
  }
}

/** Relation types a path may contain in this build. Mirrors `PHASE_2B_RELATION_TYPES`. */
export const PATH_RELATION_TYPES = PHASE_2B_RELATION_TYPES;
