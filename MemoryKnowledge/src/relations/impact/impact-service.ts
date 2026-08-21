/**
 * Workspace-scoped impact analysis — the layer between the HTTP route and the engine.
 *
 * Its jobs, in order of how badly each would hurt if omitted:
 *
 *   1. **Workspace isolation**, enforced before a single relation is read. The changed
 *      repository must be a member of the workspace, even if the caller's tenant owns it
 *      elsewhere. Impact is workspace-local for the same reason relations are: the same
 *      Repository bound into two Workspaces has two independent relation sets, and mixing
 *      them would let a change in one tenant's graph answer a question about another's.
 *   2. **Coverage on every response**, found or not. Without it a caller cannot tell
 *      "no verified impact in the indexed graph" from "this change is safe", and those are
 *      very different sentences to put in front of a person about to ship.
 *   3. Bound clamping and shape translation. The engine owns the bounds; the route only
 *      forwards, so a caller may lower a limit and can never raise one past its maximum.
 *
 * Impact is derived per request. There is no `ImpactStore` and no cache: a stored impact
 * would be stale the moment a rebuild, an unbind or a `code-graph/sync` changed a relation
 * beneath it, and the invalidation problem is strictly worse than the recomputation it
 * would save. Relations are persistent; paths and impacts are derived.
 */

import type { WorkspaceService } from "../../store/workspace-service.js";
import type { IWorkspaceRelationStore } from "../store/relation-store.js";
import type { CrossRepositoryRelationType, VerifiedCrossRepositoryRelation } from "../types.js";
import type { RelationCoverageLevel } from "../path/types.js";
import { ImpactPropagationEngine, IMPACT_BOUNDS, type ImpactQueryOptions } from "./impact-engine.js";
import type {
  ChangeDescriptor,
  ImpactCoverageMetadata,
  ImpactLevel,
  ImpactRejection,
  ImpactResult,
} from "./types.js";

/**
 * Coverage per relation type. Identical to the path layer's — impact reads the same graph,
 * so it inherits the same limits verbatim and narrows none of them.
 */
const RELATION_COVERAGE: Record<CrossRepositoryRelationType, RelationCoverageLevel> = {
  package_dependency: "strong",
  import_dependency: "strong",
  http_call: "partial",
  rpc_call: "unmeasured",
  grpc_call: "unmeasured",
  event_relation: "unmeasured",
  schema_relation: "unmeasured",
};

/**
 * The sentence that stops the worst possible conclusion.
 *
 * Note what it does NOT say: it never uses the word "safe", and it never says "no
 * repositories are affected". A false *safe* is the one error in this layer that gets
 * someone hurt — a person reads it and ships — so the sentence states only what was
 * searched and what was not found.
 */
const NO_IMPACT_MEANING =
  "No verified impact was found in the currently indexed static relation graph. " +
  "This is not evidence that the change is safe: the graph is high-precision and " +
  "deliberately incomplete, and this analysis is static, not runtime.";

/**
 * What this analysis is not, returned on every response.
 *
 * An Agent forwarding a result to a human has to be able to read these without inferring
 * them, which is why they are data rather than prose in a tool description.
 */
const ANALYSIS_LIMITS = [
  "Static analysis over verified cross-repository relations. Nothing here proves that any code executed.",
  "An impact is a CANDIDATE backed by evidence, not a proof that the target will break.",
  "Absence of impact is never a safety claim. There is no 'safe' verdict in this API by design.",
  "A transitive impact says the target's build closure contains the changed code. It does not say the target uses it.",
  "No runtime tracing, no data-flow analysis, no blast-radius scoring, and no LLM inference is involved.",
];

const COVERAGE_NOTES = [
  "http_call route recall measured at 0.338 on four real Express applications " +
    "(15 of 65 endpoints invisible to the indexer, 28 behind mounts no static reader resolves).",
  "http_call has no live external validation; its impact rules are proven on an authored fixture only.",
  "Only npm manifests are read. Maven, Gradle, Cargo, go.mod and pip produce no relations and therefore no impact.",
  "A package_dependency edge asserts a NAME-level dependency, not a satisfied version range, " +
    "so package_version_changed is modelled but not propagated.",
  "An import that resolved to no exported symbol yields repository-level potential impact only.",
  "Relations are built by an explicit rebuild. A workspace that has never been rebuilt has no edges and therefore no impact.",
];

export function impactCoverageMetadata(): ImpactCoverageMetadata {
  return {
    incompleteStaticGraph: true,
    relationCoverage: { ...RELATION_COVERAGE },
    noImpactMeaning: NO_IMPACT_MEANING,
    analysisLimits: [...ANALYSIS_LIMITS],
    notes: [...COVERAGE_NOTES],
  };
}

export interface ImpactAnalysisParams extends ImpactQueryOptions {
  serviceId: string;
  change: ChangeDescriptor;
}

export interface ImpactAnalysisResponse {
  workspace: { workspace_id: string; name: string };
  changed_repository: { repository_id: string; name: string };

  change: {
    change_type: string;
    symbol?: string;
    qualified_name?: string;
    file?: string;
    http_method?: string;
    http_path?: string;
    package_name?: string;
    description?: string;
  };

  /** `false` — read `coverage.no_impact_meaning` before concluding anything from it. */
  found: boolean;
  impacts: ImpactResult[];

  /** Counts per level, so a caller can summarise without walking the array. */
  summary: {
    total: number;
    direct: number;
    transitive: number;
    potential: number;
    /** Distinct repositories named. Equals `total` — one result per repository. */
    repositories: number;
  };

  coverage: {
    incomplete_static_graph: true;
    relation_coverage: Record<CrossRepositoryRelationType, RelationCoverageLevel>;
    no_impact_meaning: string;
    analysis_limits: string[];
    notes: string[];
  };

  stats: Record<string, unknown>;

  /** Operator-only. Present only when `debug` was requested from a non-Agent surface. */
  debug?: { rejections: ImpactRejection[] };
}

export type ImpactAnalysisOutcomeKind =
  | { kind: "ok"; response: ImpactAnalysisResponse }
  | { kind: "workspace_not_found" }
  | { kind: "repository_not_in_workspace"; repositoryIds: string[] };

export interface ImpactAnalysisServiceOptions {
  workspaceService: WorkspaceService;
  relationStore: IWorkspaceRelationStore;
  now?: () => number;
}

/** Relations are paged out of the store; this bounds a single analysis. */
const RELATION_PAGE = 1000;
const MAX_RELATIONS = 20_000;

export class WorkspaceImpactAnalysisService {
  private readonly workspaceService: WorkspaceService;
  private readonly relationStore: IWorkspaceRelationStore;
  private readonly now: () => number;

  constructor(opts: ImpactAnalysisServiceOptions) {
    this.workspaceService = opts.workspaceService;
    this.relationStore = opts.relationStore;
    this.now = opts.now ?? (() => Date.now());
  }

  analyze(params: ImpactAnalysisParams): ImpactAnalysisOutcomeKind {
    const expanded = this.workspaceService.expandWorkspace(params.serviceId, params.change.workspaceId);
    if (!expanded) return { kind: "workspace_not_found" };
    const { workspace, repositories } = expanded;

    const nameById = new Map(
      repositories.map((r) => [r.repository.repository_id, r.repository.name] as const),
    );

    // Isolation, before anything is read. A repository that is not a member of this
    // workspace cannot be the origin of a change analysed in it, even if this tenant owns
    // it in another workspace.
    if (!nameById.has(params.change.repositoryId)) {
      return { kind: "repository_not_in_workspace", repositoryIds: [params.change.repositoryId] };
    }

    const relations = this.loadRelations(params.serviceId, workspace.workspace_id);

    const engine = new ImpactPropagationEngine({ repositoryNames: nameById, now: this.now });
    const outcome = engine.analyze(params.change, relations, {
      ...(params.maxHops !== undefined ? { maxHops: params.maxHops } : {}),
      ...(params.maxResults !== undefined ? { maxResults: params.maxResults } : {}),
      ...(params.maxExpansions !== undefined ? { maxExpansions: params.maxExpansions } : {}),
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      ...(params.minConfidence !== undefined ? { minConfidence: params.minConfidence } : {}),
      ...(params.relationTypes ? { relationTypes: params.relationTypes } : {}),
      ...(params.levels ? { levels: params.levels } : {}),
      ...(params.debug ? { debug: true } : {}),
    });

    const coverage = impactCoverageMetadata();
    const change = params.change;

    return {
      kind: "ok",
      response: {
        workspace: { workspace_id: workspace.workspace_id, name: workspace.name },
        changed_repository: {
          repository_id: change.repositoryId,
          name: nameById.get(change.repositoryId) ?? change.repositoryId,
        },
        change: {
          change_type: change.changeType,
          ...(change.symbol !== undefined ? { symbol: change.symbol } : {}),
          ...(change.qualifiedName !== undefined ? { qualified_name: change.qualifiedName } : {}),
          ...(change.file !== undefined ? { file: change.file } : {}),
          ...(change.httpMethod !== undefined ? { http_method: change.httpMethod } : {}),
          ...(change.httpPath !== undefined ? { http_path: change.httpPath } : {}),
          ...(change.packageName !== undefined ? { package_name: change.packageName } : {}),
          ...(change.description !== undefined ? { description: change.description } : {}),
        },
        found: outcome.found,
        impacts: outcome.impacts,
        summary: summarise(outcome.impacts),
        coverage: {
          incomplete_static_graph: true,
          relation_coverage: coverage.relationCoverage,
          no_impact_meaning: coverage.noImpactMeaning,
          analysis_limits: coverage.analysisLimits,
          notes: coverage.notes,
        },
        stats: { ...outcome.stats },
        ...(params.debug ? { debug: { rejections: outcome.rejections } } : {}),
      },
    };
  }

  /** Every verified relation in the workspace, paged. Impact reads the whole graph. */
  private loadRelations(serviceId: string, workspaceId: string): VerifiedCrossRepositoryRelation[] {
    const out: VerifiedCrossRepositoryRelation[] = [];
    for (let offset = 0; offset < MAX_RELATIONS; offset += RELATION_PAGE) {
      const page = this.relationStore.query(serviceId, {
        workspaceId,
        limit: RELATION_PAGE,
        offset,
        statuses: ["verified"],
      });
      out.push(...page);
      if (page.length < RELATION_PAGE) break;
    }
    return out;
  }
}

function summarise(impacts: ImpactResult[]): ImpactAnalysisResponse["summary"] {
  const count = (level: ImpactLevel) => impacts.filter((i) => i.level === level).length;
  return {
    total: impacts.length,
    direct: count("direct"),
    transitive: count("transitive"),
    potential: count("potential"),
    repositories: new Set(impacts.map((i) => i.impactedRepositoryId)).size,
  };
}

export { IMPACT_BOUNDS };
