/**
 * Repository Workspace Routes — composite knowledge asset management (design §7.4).
 *
 * Workspace (5): create / get / list / update / delete
 * Repository    (5): repository/create / get / list / update / delete
 * Bindings   (4): repository/bind / repository/unbind / asset/bind / asset/unbind
 * Query      (4): wiki/search + code/search / code/callers / code/callees
 * Relations  (3): relations/rebuild / relations/search / relations/graph
 * Paths      (1): relations/paths                                    (Phase 2C)
 * Impact     (2): impact/analyze / impact/bounds                     (Phase 2D)
 *
 * The relation endpoints are the only place this service states a fact that CROSSES a
 * repository boundary. Everything else — including code/callers and code/callees — is
 * resolved inside one repository and says so via `metadata.scope = "repository"`.
 *
 * All POST, unified ApiResponseEnvelope, mounted under `/v3/workspace`
 * (the `/v3` prefix is applied once at server.ts, routes stay prefix-free).
 *
 * Multi-tenancy: `x-tdai-service-id` is REQUIRED on every endpoint. Endpoints that
 * create or bind team resources also require `team_id` in the body, which is then
 * checked against the stored rows — a request can never bind resources of a team it
 * did not name. Cross-tenant / cross-team targets return 404 with a generic message so
 * a caller cannot probe whether a foreign resource exists.
 *
 * Routes stay thin: parsing + status mapping only, every rule lives in the service.
 */

import { Hono, type Context } from "hono";

import type { WorkspaceService } from "../store/index.js";
import type {
  RepositoryProfileService,
  WorkspaceRetriever,
  WorkspaceCodeSearchService,
  CodeRetrievalOperation,
} from "../retrieval/index.js";
import type { BindOutcome, UnbindOutcome, AssetUnbindOutcome, AssetVisibility } from "../store/index.js";
import {
  ASSET_VISIBILITIES,
  REPOSITORY_ASSET_TYPES,
  isAssetVisibility,
  isWorkspaceId,
  isWorkspaceRepositoryId,
  isWikiId,
  isCodeGraphId,
} from "../store/index.js";
import type {
  CrossRepositoryRelationManager,
  WorkspaceRelationSearchService,
  WorkspacePathSearchService,
  WorkspaceImpactAnalysisService,
  CrossRepositoryRelationType,
  WorkspacePathSemantic,
} from "../relations/index.js";
import {
  isCrossRepositoryRelationType,
  isWorkspacePathSemantic,
  PHASE_2B_RELATION_TYPES,
  PHASE_2C_PATH_SEMANTICS,
  PATH_BOUNDS,
  PHASE_2D_CHANGE_TYPES,
  IMPACT_BOUNDS,
  IMPACT_LEVELS,
  isImpactLevel,
  impactPropagationMatrix,
  validateChangeDescriptor,
} from "../relations/index.js";
import {
  extractIdFields,
  isValidIdSegment,
  wrapOk,
  wrapError,
  toWorkspaceDetail,
  toWorkspaceRepositoryDetail,
} from "../api-helpers.js";

export interface WorkspaceRouteDeps {
  workspaceService: WorkspaceService;
  /** Optional so management routes can be mounted without the query engine in tests. */
  workspaceRetriever?: WorkspaceRetriever;
  /**
   * Optional so management routes can be mounted without the retrieval layer. When
   * absent, `repository/profile/refresh` reports 503 rather than pretending to succeed.
   */
  repositoryProfileService?: RepositoryProfileService;
  /**
   * Optional so management routes can be mounted without code retrieval. When absent the
   * code endpoints answer 503 rather than pretending the capability exists.
   */
  workspaceCodeSearch?: WorkspaceCodeSearchService;
  /**
   * Optional so management routes can be mounted without the relation layer. When
   * absent the relation endpoints answer 503 rather than pretending the capability
   * exists — the same rule the code endpoints follow.
   */
  relationManager?: CrossRepositoryRelationManager;
  relationSearch?: WorkspaceRelationSearchService;
  /**
   * Optional for the same reason as the two above. Phase 2C composes relations into
   * paths; without it `relations/paths` answers 503 rather than pretending.
   */
  pathSearch?: WorkspacePathSearchService;
  /**
   * Optional for the same reason as the ones above. Phase 2D propagates typed changes
   * across relations; without it `impact/analyze` answers 503 rather than pretending.
   */
  impactAnalysis?: WorkspaceImpactAnalysisService;
  /**
   * Public base URL (already includes the API prefix, e.g. `http://host:8421/v3`).
   * Persisted as the Workspace's `service_url` on create so the control plane can
   * register it as a knowledge asset the Agent can self-discover.
   */
  publicBaseUrl?: string;
}

const QUERY_MAX = 2000;
const REPOSITORY_IDS_MAX = 200;
const SYMBOL_MAX = 200;

/**
 * ID validation is namespace-aware, not just "safe path segment".
 *
 * A wrong prefix is a caller mistake → 400 with a message naming the expected shape.
 * A well-formed id that belongs to another tenant/team still returns 404 with a
 * generic body, so existence can never be probed (design §7.4).
 */
function badPrefix(field: string, expected: string): Response {
  return Response.json(wrapError(400, `${field} must be a valid ${expected} id`), { status: 400 });
}

/** Parse an optional visibility field. `undefined` = absent, `"invalid"` = rejected. */
function readVisibility(value: unknown): AssetVisibility | undefined | "invalid" {
  if (value === undefined || value === null || value === "") return undefined;
  return isAssetVisibility(value) ? value : "invalid";
}

const VISIBILITY_ERROR = `visibility must be one of: ${ASSET_VISIBILITIES.join(", ")}`;

const NAME_MAX = 200;
const DESCRIPTION_MAX = 2000;
const LIST_LIMIT_MAX = 500;
const LIST_LIMIT_DEFAULT = 100;
const TAGS_MAX = 50;
const REPO_URLS_MAX = 50;

/** Read a required non-empty string body field. */
function readName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > NAME_MAX) return null;
  return trimmed;
}

/** Read an optional nullable description; `undefined` = not provided. */
function readDescription(value: unknown): string | null | undefined | "invalid" {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return "invalid";
  if (value.length > DESCRIPTION_MAX) return "invalid";
  return value;
}

/** Read an optional string array; `undefined` = not provided, `"invalid"` = malformed. */
function readStringArray(value: unknown, max: number): string[] | undefined | "invalid" {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return "invalid";
  if (value.length > max) return "invalid";
  if (!value.every((v): v is string => typeof v === "string" && v.length <= NAME_MAX)) {
    return "invalid";
  }
  return value;
}

function readPageOpts(body: Record<string, unknown>): { limit: number; offset: number } {
  const rawLimit = typeof body.limit === "number" && Number.isInteger(body.limit) ? body.limit : LIST_LIMIT_DEFAULT;
  const rawOffset = typeof body.offset === "number" && Number.isInteger(body.offset) ? body.offset : 0;
  return {
    limit: Math.min(Math.max(rawLimit, 1), LIST_LIMIT_MAX),
    offset: Math.max(rawOffset, 0),
  };
}

/**
 * Map a binding outcome to an HTTP response.
 * Every "you cannot reach this resource" reason collapses to the same 404 body, so a
 * caller cannot distinguish "does not exist" from "belongs to another team/tenant".
 */
function bindOutcomeError(outcome: BindOutcome | UnbindOutcome | AssetUnbindOutcome): Response | null {
  switch (outcome.kind) {
    case "ok":
      return null;
    case "workspace_not_found":
    case "repository_not_found":
    case "asset_not_found":
    case "team_mismatch":
      return Response.json(wrapError(404, "resource not found"), { status: 404 });
    case "unsupported_asset_type":
      return Response.json(
        wrapError(
          400,
          `asset_type '${outcome.assetType}' is not a bindable asset type; expected one of: ${REPOSITORY_ASSET_TYPES.join(", ")}`,
        ),
        { status: 400 },
      );
  }
}

export function createWorkspaceRoutes(deps: WorkspaceRouteDeps): Hono {
  const app = new Hono();
  const {
    workspaceService,
    workspaceRetriever,
    repositoryProfileService,
    workspaceCodeSearch,
    relationManager,
    relationSearch,
    pathSearch,
    impactAnalysis,
    publicBaseUrl,
  } = deps;

  // ═══════════════════ Cross-repository wiki search ═══════════════════

  /**
   * One request → routing → the wikis of the selected repositories → reranked evidence.
   *
   * The request surface is deliberately small: `workspace_id`, `query`, `limit`, and an
   * optional `repository_ids` to pin a subset. Everything that reshapes ranking or
   * consumes shared capacity (concurrency, per-wiki depth, routing width, retrieval
   * mode) is server configuration — a caller must not be able to make two identical
   * queries rank differently. `repository_limit` / `per_wiki_limit` / `retrieval_mode` /
   * `debug` are accepted as INTERNAL diagnostics and are always clamped to server bounds.
   *
   * Success is returned even when nothing matched or some wikis were unavailable: an
   * empty workspace, a workspace with no ready wiki, and a partially failing workspace
   * all produce a well-formed body with `failures` + `stats.partial`, so an Agent can
   * tell "no evidence" apart from "could not look".
   */
  app.post("/wiki/search", async (c) => {
    if (!workspaceRetriever) {
      return c.json(wrapError(503, "cross-repository wiki search is not available"), 503);
    }
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();

    const workspaceId = body.workspace_id;
    if (!isValidIdSegment(workspaceId)) return c.json(wrapError(400, "workspace_id is required"), 400);
    if (!isWorkspaceId(workspaceId)) return badPrefix("workspace_id", "ws-");
    const query = body.query;
    if (typeof query !== "string" || !query.trim()) return c.json(wrapError(400, "query is required"), 400);
    if (query.length > QUERY_MAX) return c.json(wrapError(400, `query exceeds ${QUERY_MAX} chars`), 400);

    let repositoryIds: string[] | undefined;
    if (body.repository_ids !== undefined) {
      if (!Array.isArray(body.repository_ids)) return c.json(wrapError(400, "repository_ids must be string[]"), 400);
      if (body.repository_ids.length > REPOSITORY_IDS_MAX) {
        return c.json(wrapError(400, `repository_ids exceeds max ${REPOSITORY_IDS_MAX}`), 400);
      }
      if (!body.repository_ids.every((v): v is string => isWorkspaceRepositoryId(v))) {
        return c.json(wrapError(400, "repository_ids must all be valid repo- ids"), 400);
      }
      repositoryIds = body.repository_ids;
    }

    const retrievalMode = body.retrieval_mode;
    if (retrievalMode !== undefined && retrievalMode !== "routed" && retrievalMode !== "exhaustive") {
      return c.json(wrapError(400, "retrieval_mode must be 'routed' or 'exhaustive'"), 400);
    }

    // Every numeric knob is clamped server-side; an out-of-range client value is
    // corrected rather than rejected, but never trusted as-is.
    const outcome = await workspaceRetriever.search({
      serviceId,
      workspaceId,
      query,
      repositoryIds,
      limit: typeof body.limit === "number" ? body.limit : undefined,
      repositoryLimit: typeof body.repository_limit === "number" ? body.repository_limit : undefined,
      perWikiLimit: typeof body.per_wiki_limit === "number" ? body.per_wiki_limit : undefined,
      retrievalMode,
      debug: body.debug === true,
    });

    if (outcome.kind === "workspace_not_found") {
      return c.json(wrapError(404, "workspace not found"), 404);
    }
    if (outcome.kind === "invalid_repository_ids") {
      return c.json(
        wrapError(400, `repository_ids not in this workspace: ${outcome.repositoryIds.join(", ")}`),
        400,
      );
    }
    return c.json(wrapOk(outcome.response));
  });

  // ═══════════════════ Cross-repository code search ═══════════════════

  /**
   * Shared handler for the three code operations. They differ only in which input is
   * required — `search` needs a query, the relation operations need a symbol — so the
   * validation, clamping and error mapping live in one place.
   *
   * IMPORTANT SEMANTICS: `callers`/`callees` are resolved INSIDE each selected
   * repository's own graph and then aggregated. This service never joins two graphs, so a
   * result never implies a cross-repository call edge. Every evidence item says so via
   * `metadata.scope = "repository"`.
   */
  const handleCodeSearch = async (c: Context, operation: CodeRetrievalOperation): Promise<Response> => {
    if (!workspaceCodeSearch) {
      return c.json(wrapError(503, "workspace code search is not available"), 503);
    }
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();

    const workspaceId = body.workspace_id;
    if (!isValidIdSegment(workspaceId)) return c.json(wrapError(400, "workspace_id is required"), 400);
    if (!isWorkspaceId(workspaceId)) return badPrefix("workspace_id", "ws-");

    const rawSymbol = typeof body.symbol === "string" ? body.symbol.trim() : "";
    const rawQuery = typeof body.query === "string" ? body.query.trim() : "";
    if (operation === "search") {
      if (!rawQuery) return c.json(wrapError(400, "query is required"), 400);
    } else if (!rawSymbol) {
      return c.json(wrapError(400, "symbol is required"), 400);
    }
    const query = rawQuery || rawSymbol;
    if (query.length > QUERY_MAX) return c.json(wrapError(400, `query exceeds ${QUERY_MAX} chars`), 400);
    if (rawSymbol.length > SYMBOL_MAX) return c.json(wrapError(400, `symbol exceeds ${SYMBOL_MAX} chars`), 400);

    let repositoryIds: string[] | undefined;
    if (body.repository_ids !== undefined) {
      if (!Array.isArray(body.repository_ids)) return c.json(wrapError(400, "repository_ids must be string[]"), 400);
      if (body.repository_ids.length > REPOSITORY_IDS_MAX) {
        return c.json(wrapError(400, `repository_ids exceeds max ${REPOSITORY_IDS_MAX}`), 400);
      }
      if (!body.repository_ids.every((v): v is string => isWorkspaceRepositoryId(v))) {
        return c.json(wrapError(400, "repository_ids must all be valid repo- ids"), 400);
      }
      repositoryIds = body.repository_ids;
    }

    const retrievalMode = body.retrieval_mode;
    if (retrievalMode !== undefined && retrievalMode !== "routed" && retrievalMode !== "exhaustive") {
      return c.json(wrapError(400, "retrieval_mode must be 'routed' or 'exhaustive'"), 400);
    }

    const outcome = await workspaceCodeSearch.search({
      serviceId,
      workspaceId,
      query,
      ...(rawSymbol ? { symbol: rawSymbol } : {}),
      operation,
      ...(repositoryIds ? { repositoryIds } : {}),
      limit: typeof body.limit === "number" ? body.limit : undefined,
      repositoryLimit: typeof body.repository_limit === "number" ? body.repository_limit : undefined,
      perGraphLimit: typeof body.per_graph_limit === "number" ? body.per_graph_limit : undefined,
      retrievalMode,
      debug: body.debug === true,
    });

    if (outcome.kind === "workspace_not_found") return c.json(wrapError(404, "workspace not found"), 404);
    if (outcome.kind === "symbol_required") return c.json(wrapError(400, "symbol is required"), 400);
    if (outcome.kind === "invalid_repository_ids") {
      return c.json(
        wrapError(400, `repository_ids not in this workspace: ${outcome.repositoryIds.join(", ")}`),
        400,
      );
    }
    return c.json(wrapOk(outcome.response));
  };

  app.post("/code/search", async (c) => handleCodeSearch(c, "search"));
  app.post("/code/callers", async (c) => handleCodeSearch(c, "callers"));
  app.post("/code/callees", async (c) => handleCodeSearch(c, "callees"));

  // ═══════════════ Cross-repository relations (Phase 2B) ═══════════════

  /**
   * Shared front half of the three relation endpoints: tenant header, workspace id and
   * the optional relation-type filter. Kept together so a caller gets the same error
   * for the same mistake whichever endpoint they hit.
   */
  const readRelationRequest = async (
    c: Context,
  ): Promise<
    | { ok: true; serviceId: string; workspaceId: string; body: Record<string, unknown>; relationTypes?: CrossRepositoryRelationType[] }
    | { ok: false; response: Response }
  > => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) {
      return { ok: false, response: c.json(wrapError(400, "x-tdai-service-id header is required"), 400) };
    }
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);

    const workspaceId = body.workspace_id;
    if (!isValidIdSegment(workspaceId)) {
      return { ok: false, response: c.json(wrapError(400, "workspace_id is required"), 400) };
    }
    if (!isWorkspaceId(workspaceId)) {
      return { ok: false, response: badPrefix("workspace_id", "ws-") };
    }

    let relationTypes: CrossRepositoryRelationType[] | undefined;
    const raw = body.relation_types ?? (body.relation_type !== undefined ? [body.relation_type] : undefined);
    if (raw !== undefined) {
      if (!Array.isArray(raw)) {
        return { ok: false, response: c.json(wrapError(400, "relation_types must be string[]"), 400) };
      }
      const invalid = raw.filter((v) => !isCrossRepositoryRelationType(v));
      if (invalid.length > 0) {
        return {
          ok: false,
          response: c.json(
            wrapError(
              400,
              `unknown relation type: ${invalid.join(", ")}. Supported: ${PHASE_2B_RELATION_TYPES.join(", ")}`,
            ),
            400,
          ),
        };
      }
      relationTypes = raw as CrossRepositoryRelationType[];
    }

    return { ok: true, serviceId, workspaceId, body, ...(relationTypes ? { relationTypes } : {}) };
  };

  /**
   * Rebuild a Workspace's verified relations.
   *
   * Explicit rather than automatic, on purpose. Wiring this into CodeGraph sync would
   * couple the engine's lifecycle to the Workspace relation layer, and a rebuild is
   * expensive enough that it should not fire on every incremental index. Repeating the
   * call is safe: relation ids are deterministic, so a rebuild upserts.
   *
   * A repository whose graph could not be read is reported in `failures`, `stats.partial`
   * goes true, and its existing relations are left alone — one unreadable index never
   * empties a Workspace's graph.
   */
  app.post("/relations/rebuild", async (c) => {
    if (!relationManager) {
      return c.json(wrapError(503, "cross-repository relation discovery is not available"), 503);
    }
    const parsed = await readRelationRequest(c);
    if (!parsed.ok) return parsed.response;

    const outcome = await relationManager.rebuild({
      serviceId: parsed.serviceId,
      workspaceId: parsed.workspaceId,
      ...(parsed.relationTypes ? { relationTypes: parsed.relationTypes } : {}),
      ...(parsed.body.skip_stale === true ? { skipStale: true } : {}),
    });
    if (outcome.kind === "workspace_not_found") return c.json(wrapError(404, "workspace not found"), 404);
    return c.json(wrapOk(outcome.response));
  });

  /**
   * List / filter verified relations.
   *
   * Returns only `verified` rows unless `include_stale` is set, which is an operator
   * affordance: an Agent must never be handed a relation whose evidence has gone.
   */
  app.post("/relations/search", async (c) => {
    if (!relationSearch) {
      return c.json(wrapError(503, "cross-repository relation search is not available"), 503);
    }
    const parsed = await readRelationRequest(c);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;

    const query = typeof body.query === "string" ? body.query.trim() : "";
    if (query.length > QUERY_MAX) return c.json(wrapError(400, `query exceeds ${QUERY_MAX} chars`), 400);
    const symbol = typeof body.symbol === "string" ? body.symbol.trim() : "";
    if (symbol.length > SYMBOL_MAX) return c.json(wrapError(400, `symbol exceeds ${SYMBOL_MAX} chars`), 400);

    const repositoryId = body.repository_id;
    if (repositoryId !== undefined) {
      if (typeof repositoryId !== "string" || !isValidIdSegment(repositoryId)) {
        return c.json(wrapError(400, "repository_id must be a string"), 400);
      }
      if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");
    }

    const outcome = relationSearch.search({
      serviceId: parsed.serviceId,
      workspaceId: parsed.workspaceId,
      ...(query ? { query } : {}),
      ...(symbol ? { symbol } : {}),
      ...(typeof repositoryId === "string" ? { repositoryId } : {}),
      ...(parsed.relationTypes ? { relationTypes: parsed.relationTypes } : {}),
      ...(typeof body.min_confidence === "number" ? { minConfidence: body.min_confidence } : {}),
      ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
      ...(typeof body.offset === "number" ? { offset: body.offset } : {}),
      ...(body.include_stale === true ? { includeStale: true } : {}),
    });
    if (outcome.kind === "workspace_not_found") return c.json(wrapError(404, "workspace not found"), 404);
    return c.json(wrapOk(outcome.response));
  });

  /**
   * Repository-level overview of the crossing edges.
   *
   * Only edges that cross a repository boundary are here — per-repository call graphs
   * stay in their own CodeGraph and are reached through `code_callers` / `code_callees`.
   */
  app.post("/relations/graph", async (c) => {
    if (!relationSearch) {
      return c.json(wrapError(503, "cross-repository relation search is not available"), 503);
    }
    const parsed = await readRelationRequest(c);
    if (!parsed.ok) return parsed.response;

    const outcome = relationSearch.graph({
      serviceId: parsed.serviceId,
      workspaceId: parsed.workspaceId,
    });
    if (outcome.kind === "workspace_not_found") return c.json(wrapError(404, "workspace not found"), 404);
    return c.json(wrapOk({ workspace: outcome.workspace, graph: outcome.graph }));
  });

  // ═══════════════ Cross-repository paths (Phase 2C) ═══════════════

  /**
   * Compose verified relations into evidence-backed paths.
   *
   * Derived per request — there is no path table. A path disappears the moment the
   * relation under it does, which is exactly what makes rebuild / unbind / re-index
   * need no path invalidation at all.
   *
   * The response ALWAYS carries `coverage`, whether or not a path was found. Without it
   * a caller cannot tell "no path in the indexed graph" from "no dependency exists",
   * and those are very different sentences to put in front of a person.
   */
  app.post("/relations/paths", async (c) => {
    if (!pathSearch) {
      return c.json(wrapError(503, "cross-repository path composition is not available"), 503);
    }
    const parsed = await readRelationRequest(c);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;

    const from = body.from_repository_id;
    if (typeof from !== "string" || !isValidIdSegment(from)) {
      return c.json(wrapError(400, "from_repository_id is required"), 400);
    }
    if (!isWorkspaceRepositoryId(from)) return badPrefix("from_repository_id", "repo-");

    const to = body.to_repository_id;
    if (to !== undefined && to !== null) {
      if (typeof to !== "string" || !isValidIdSegment(to)) {
        return c.json(wrapError(400, "to_repository_id must be a string"), 400);
      }
      if (!isWorkspaceRepositoryId(to)) return badPrefix("to_repository_id", "repo-");
    }

    let semantics: WorkspacePathSemantic[] | undefined;
    const rawSemantics = body.semantics ?? (body.semantic !== undefined ? [body.semantic] : undefined);
    if (rawSemantics !== undefined) {
      if (!Array.isArray(rawSemantics)) {
        return c.json(wrapError(400, "semantics must be string[]"), 400);
      }
      const invalid = rawSemantics.filter((v) => !isWorkspacePathSemantic(v));
      if (invalid.length > 0) {
        return c.json(
          wrapError(
            400,
            `unknown path semantic: ${invalid.join(", ")}. Supported: ${PHASE_2C_PATH_SEMANTICS.join(", ")}`,
          ),
          400,
        );
      }
      semantics = rawSemantics as WorkspacePathSemantic[];
    }

    // Every bound is clamped server-side in the finder; the route only forwards. A
    // caller may lower a limit and can never raise one past its hard maximum.
    const outcome = pathSearch.findPaths({
      serviceId: parsed.serviceId,
      workspaceId: parsed.workspaceId,
      fromRepositoryId: from,
      ...(typeof to === "string" ? { toRepositoryId: to } : {}),
      ...(parsed.relationTypes ? { relationTypes: parsed.relationTypes } : {}),
      ...(semantics ? { semantics } : {}),
      ...(typeof body.max_hops === "number" ? { maxHops: body.max_hops } : {}),
      ...(typeof body.max_paths === "number" ? { maxPaths: body.max_paths } : {}),
      ...(typeof body.limit === "number" ? { maxPaths: body.limit } : {}),
      ...(typeof body.max_expansions === "number" ? { maxExpansions: body.max_expansions } : {}),
      ...(typeof body.timeout_ms === "number" ? { timeoutMs: body.timeout_ms } : {}),
      ...(typeof body.min_confidence === "number" ? { minConfidence: body.min_confidence } : {}),
      ...(body.debug === true ? { debug: true } : {}),
    });

    if (outcome.kind === "workspace_not_found") return c.json(wrapError(404, "workspace not found"), 404);
    if (outcome.kind === "repository_not_in_workspace") {
      return c.json(
        wrapError(
          404,
          `repository not in this workspace: ${outcome.repositoryIds.join(", ")}`,
        ),
        404,
      );
    }
    return c.json(wrapOk(outcome.response));
  });

  /** Server-side traversal bounds, so a caller can see them without probing. */
  app.post("/relations/paths/bounds", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) {
      return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    }
    return c.json(
      wrapOk({
        max_hops: { default: PATH_BOUNDS.defaultMaxHops, hard_maximum: PATH_BOUNDS.hardMaxHops },
        max_paths: { default: PATH_BOUNDS.defaultMaxPaths, hard_maximum: PATH_BOUNDS.hardMaxPaths },
        max_expansions: {
          default: PATH_BOUNDS.defaultMaxExpansions,
          hard_maximum: PATH_BOUNDS.hardMaxExpansions,
        },
        timeout_ms: {
          default: PATH_BOUNDS.defaultTimeoutMs,
          hard_maximum: PATH_BOUNDS.hardTimeoutMs,
        },
        supported_path_semantics: PHASE_2C_PATH_SEMANTICS,
        supported_relation_types: PHASE_2B_RELATION_TYPES,
      }),
    );
  });

  // ═══════════════════ Impact (Phase 2D) ═══════════════════

  /**
   * Propagate a TYPED change across verified relations.
   *
   * Derived per request — there is no impact table, for the same reason there is no path
   * table. An impact disappears the moment the relation under it does, so rebuild, unbind
   * and re-index need no invalidation.
   *
   * Two things this endpoint refuses, both deliberate:
   *
   *   - **An untyped change.** `change_type` is required and `repository_changed` is
   *     rejected by name. "Something in B changed" can only be answered by walking every
   *     edge, which is reachability, not impact.
   *   - **A field that has no meaning for the type.** Sending `symbol` with
   *     `http_endpoint_removed` is a 400, not a silently ignored field, because ignoring
   *     it answers a question the caller did not ask.
   *
   * The response ALWAYS carries `coverage`, whether or not an impact was found. Without it
   * a caller cannot tell "no verified impact in the indexed graph" from "this change is
   * safe", and only the first of those is a thing this service can know.
   */
  app.post("/impact/analyze", async (c) => {
    if (!impactAnalysis) {
      return c.json(wrapError(503, "cross-repository impact analysis is not available"), 503);
    }
    const parsed = await readRelationRequest(c);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;

    const repositoryId = body.repository_id;
    if (typeof repositoryId !== "string" || !isValidIdSegment(repositoryId)) {
      return c.json(wrapError(400, "repository_id is required"), 400);
    }
    if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");

    // One validator for the whole descriptor, so a caller gets every problem at once
    // rather than discovering them one request at a time.
    const validation = validateChangeDescriptor({
      workspaceId: parsed.workspaceId,
      repositoryId,
      changeType: body.change_type,
      symbol: body.symbol,
      qualifiedName: body.qualified_name,
      file: body.file,
      httpMethod: body.http_method,
      httpPath: body.http_path,
      packageName: body.package_name,
      description: body.description,
    });
    if (!validation.ok) {
      return c.json(
        wrapError(400, validation.problems.map((p) => `${p.field}: ${p.message}`).join("; ")),
        400,
      );
    }

    let levels: typeof IMPACT_LEVELS[number][] | undefined;
    const rawLevels = body.levels ?? (body.level !== undefined ? [body.level] : undefined);
    if (rawLevels !== undefined) {
      if (!Array.isArray(rawLevels)) {
        return c.json(wrapError(400, "levels must be string[]"), 400);
      }
      const invalid = rawLevels.filter((v) => !isImpactLevel(v));
      if (invalid.length > 0) {
        return c.json(
          wrapError(
            400,
            `unknown impact level: ${invalid.join(", ")}. Supported: ${IMPACT_LEVELS.join(", ")}`,
          ),
          400,
        );
      }
      levels = rawLevels as typeof IMPACT_LEVELS[number][];
    }

    // Every bound is clamped in the engine; the route only forwards. A caller may lower a
    // limit and can never raise one past its hard maximum.
    const outcome = impactAnalysis.analyze({
      serviceId: parsed.serviceId,
      change: validation.change,
      ...(parsed.relationTypes ? { relationTypes: parsed.relationTypes } : {}),
      ...(levels ? { levels } : {}),
      ...(typeof body.max_hops === "number" ? { maxHops: body.max_hops } : {}),
      ...(typeof body.max_results === "number" ? { maxResults: body.max_results } : {}),
      ...(typeof body.limit === "number" ? { maxResults: body.limit } : {}),
      ...(typeof body.max_expansions === "number" ? { maxExpansions: body.max_expansions } : {}),
      ...(typeof body.timeout_ms === "number" ? { timeoutMs: body.timeout_ms } : {}),
      ...(typeof body.min_confidence === "number" ? { minConfidence: body.min_confidence } : {}),
      ...(body.debug === true ? { debug: true } : {}),
    });

    if (outcome.kind === "workspace_not_found") return c.json(wrapError(404, "workspace not found"), 404);
    if (outcome.kind === "repository_not_in_workspace") {
      return c.json(
        wrapError(404, `repository not in this workspace: ${outcome.repositoryIds.join(", ")}`),
        404,
      );
    }
    return c.json(wrapOk(outcome.response));
  });

  /**
   * Server-side bounds and the propagation matrix, so a caller can see both without
   * probing. The matrix is RENDERED FROM THE RULES rather than transcribed, so it cannot
   * drift away from what the engine actually does.
   */
  app.post("/impact/bounds", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) {
      return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    }
    return c.json(
      wrapOk({
        max_hops: { default: IMPACT_BOUNDS.defaultMaxHops, hard_maximum: IMPACT_BOUNDS.hardMaxHops },
        max_results: {
          default: IMPACT_BOUNDS.defaultMaxResults,
          hard_maximum: IMPACT_BOUNDS.hardMaxResults,
        },
        max_expansions: {
          default: IMPACT_BOUNDS.defaultMaxExpansions,
          hard_maximum: IMPACT_BOUNDS.hardMaxExpansions,
        },
        timeout_ms: {
          default: IMPACT_BOUNDS.defaultTimeoutMs,
          hard_maximum: IMPACT_BOUNDS.hardTimeoutMs,
        },
        supported_change_types: PHASE_2D_CHANGE_TYPES,
        supported_impact_levels: IMPACT_LEVELS,
        supported_relation_types: PHASE_2B_RELATION_TYPES,
        propagation_matrix: impactPropagationMatrix(PHASE_2D_CHANGE_TYPES, PHASE_2B_RELATION_TYPES),
      }),
    );
  });

  // ═══════════════════ Workspace ═══════════════════

  app.post("/create", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const name = readName(body.name);
    if (!name) return c.json(wrapError(400, `name is required (1..${NAME_MAX} chars)`), 400);
    const description = readDescription(body.description);
    if (description === "invalid") return c.json(wrapError(400, "description must be a string"), 400);
    const visibility = readVisibility(body.visibility);
    if (visibility === "invalid") return c.json(wrapError(400, VISIBILITY_ERROR), 400);

    const { row, existed } = workspaceService.createWorkspace({
      service_id: ids.service_id,
      team_id: ids.team_id,
      name,
      description: description ?? null,
      owner_user_id: ids.user_id ?? null,
      visibility,
      // Persisted so the Panel can register the Workspace as a knowledge asset and
      // the Agent can reach `/tools/list` | `/tools/call` without extra config.
      service_url: publicBaseUrl || null,
    });
    return c.json(wrapOk(toWorkspaceDetail(row)), existed ? 200 : 201);
  });

  app.post("/get", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const workspaceId = body.workspace_id;
    if (!isValidIdSegment(workspaceId)) return c.json(wrapError(400, "workspace_id is required"), 400);
    if (!isWorkspaceId(workspaceId)) return badPrefix("workspace_id", "ws-");

    const row = workspaceService.getWorkspace(serviceId, workspaceId);
    if (!row) return c.json(wrapError(404, "workspace not found"), 404);

    const repositories = workspaceService.listWorkspaceRepositories(serviceId, workspaceId);
    const wikiBindings = repositories.flatMap(
      (repository) => workspaceService.listRepositoryAssets(serviceId, repository.repository_id, "wiki") ?? [],
    );
    return c.json(
      wrapOk({
        ...toWorkspaceDetail(row),
        repository_count: repositories.length,
        wiki_binding_count: wikiBindings.length,
        unique_wiki_count: new Set(wikiBindings.map((binding) => binding.asset_id)).size,
        repositories: repositories.map(toWorkspaceRepositoryDetail),
      }),
    );
  });

  app.post("/list", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const { limit, offset } = readPageOpts(body);
    const items = workspaceService.listWorkspaces(ids.service_id, ids.team_id, { limit, offset });
    const total = workspaceService.countWorkspaces(ids.service_id, ids.team_id);
    return c.json(wrapOk({ items: items.map(toWorkspaceDetail), total }));
  });

  app.post("/update", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const workspaceId = body.workspace_id;
    if (!isValidIdSegment(workspaceId)) return c.json(wrapError(400, "workspace_id is required"), 400);
    if (!isWorkspaceId(workspaceId)) return badPrefix("workspace_id", "ws-");

    const patch: { name?: string; description?: string | null; visibility?: AssetVisibility } = {};
    if (body.name !== undefined) {
      const name = readName(body.name);
      if (!name) return c.json(wrapError(400, `name must be 1..${NAME_MAX} chars`), 400);
      patch.name = name;
    }
    const description = readDescription(body.description);
    if (description === "invalid") return c.json(wrapError(400, "description must be a string"), 400);
    if (description !== undefined) patch.description = description;
    const visibility = readVisibility(body.visibility);
    if (visibility === "invalid") return c.json(wrapError(400, VISIBILITY_ERROR), 400);
    if (visibility !== undefined) patch.visibility = visibility;
    if (Object.keys(patch).length === 0) {
      return c.json(wrapError(400, "at least one of name/description/visibility must be provided"), 400);
    }

    let updated;
    try {
      updated = workspaceService.updateWorkspace(serviceId, workspaceId, patch);
    } catch (err) {
      // Renaming onto an existing name hits the partial unique index.
      if (/UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
        return c.json(wrapError(409, "a workspace with this name already exists in the team"), 409);
      }
      throw err;
    }
    if (!updated) return c.json(wrapError(404, "workspace not found"), 404);
    return c.json(wrapOk(toWorkspaceDetail(updated)));
  });

  /** Deletes the workspace + its repository bindings. Repositories and wikis survive. */
  app.post("/delete", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const workspaceId = body.workspace_id;
    if (!isValidIdSegment(workspaceId)) return c.json(wrapError(400, "workspace_id is required"), 400);
    if (!isWorkspaceId(workspaceId)) return badPrefix("workspace_id", "ws-");

    const ok = workspaceService.deleteWorkspace(serviceId, workspaceId);
    if (!ok) return c.json(wrapError(404, "workspace not found"), 404);
    return c.json(wrapOk({ workspace_id: workspaceId, deleted: true }));
  });

  // ═══════════════════ Repository ═══════════════════

  app.post("/repository/create", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const name = readName(body.name);
    if (!name) return c.json(wrapError(400, `name is required (1..${NAME_MAX} chars)`), 400);
    const description = readDescription(body.description);
    if (description === "invalid") return c.json(wrapError(400, "description must be a string"), 400);
    const repositoryUrls = readStringArray(body.repository_urls, REPO_URLS_MAX);
    if (repositoryUrls === "invalid") return c.json(wrapError(400, "repository_urls must be string[]"), 400);
    const tags = readStringArray(body.tags, TAGS_MAX);
    if (tags === "invalid") return c.json(wrapError(400, "tags must be string[]"), 400);
    const visibility = readVisibility(body.visibility);
    if (visibility === "invalid") return c.json(wrapError(400, VISIBILITY_ERROR), 400);

    const { row, existed } = workspaceService.createRepository({
      service_id: ids.service_id,
      team_id: ids.team_id,
      name,
      description: description ?? null,
      repository_urls: repositoryUrls ?? [],
      tags: tags ?? [],
      owner_user_id: ids.user_id ?? null,
      visibility,
    });
    return c.json(wrapOk(toWorkspaceRepositoryDetail(row)), existed ? 200 : 201);
  });

  app.post("/repository/get", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const repositoryId = body.repository_id;
    if (!isValidIdSegment(repositoryId)) return c.json(wrapError(400, "repository_id is required"), 400);
    if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");

    const row = workspaceService.getRepository(serviceId, repositoryId);
    if (!row) return c.json(wrapError(404, "knowledge repository not found"), 404);

    const assets = workspaceService.listRepositoryAssets(serviceId, repositoryId) ?? [];
    const workspaces = workspaceService.listRepositoryWorkspaces(serviceId, repositoryId);
    return c.json(
      wrapOk({
        ...toWorkspaceRepositoryDetail(row),
        assets: assets.map((a) => ({ asset_type: a.asset_type, asset_id: a.asset_id, created_at: a.created_at })),
        workspace_ids: workspaces.map((col) => col.workspace_id),
      }),
    );
  });

  /**
   * List repositories either team-wide (`team_id`) or inside one workspace
   * (`workspace_id`). Both are service-scoped; `workspace_id` wins when both appear
   * so the Agent-facing tool can list a workspace without knowing the team.
   */
  app.post("/repository/list", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();

    const workspaceId = body.workspace_id;
    if (workspaceId !== undefined) {
      if (!isValidIdSegment(workspaceId)) return c.json(wrapError(400, "workspace_id is invalid"), 400);
      if (!isWorkspaceId(workspaceId)) return badPrefix("workspace_id", "ws-");
      const workspace = workspaceService.getWorkspace(serviceId, workspaceId);
      if (!workspace) return c.json(wrapError(404, "workspace not found"), 404);
      const items = workspaceService.listWorkspaceRepositories(serviceId, workspaceId);
      return c.json(
        wrapOk({
          workspace: { workspace_id: workspace.workspace_id, name: workspace.name },
          items: items.map(toWorkspaceRepositoryDetail),
          total: items.length,
        }),
      );
    }

    const teamId = body.team_id;
    if (!isValidIdSegment(teamId)) {
      return c.json(wrapError(400, "either workspace_id or team_id is required"), 400);
    }
    const { limit, offset } = readPageOpts(body);
    const items = workspaceService.listRepositories(serviceId, teamId, { limit, offset });
    const total = workspaceService.countRepositories(serviceId, teamId);
    return c.json(wrapOk({ items: items.map(toWorkspaceRepositoryDetail), total }));
  });

  app.post("/repository/update", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const repositoryId = body.repository_id;
    if (!isValidIdSegment(repositoryId)) return c.json(wrapError(400, "repository_id is required"), 400);
    if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");

    const patch: {
      name?: string;
      description?: string | null;
      repository_urls?: string[];
      tags?: string[];
      visibility?: AssetVisibility;
    } = {};
    if (body.name !== undefined) {
      const name = readName(body.name);
      if (!name) return c.json(wrapError(400, `name must be 1..${NAME_MAX} chars`), 400);
      patch.name = name;
    }
    const description = readDescription(body.description);
    if (description === "invalid") return c.json(wrapError(400, "description must be a string"), 400);
    if (description !== undefined) patch.description = description;
    const repositoryUrls = readStringArray(body.repository_urls, REPO_URLS_MAX);
    if (repositoryUrls === "invalid") return c.json(wrapError(400, "repository_urls must be string[]"), 400);
    if (repositoryUrls !== undefined) patch.repository_urls = repositoryUrls;
    const tags = readStringArray(body.tags, TAGS_MAX);
    if (tags === "invalid") return c.json(wrapError(400, "tags must be string[]"), 400);
    if (tags !== undefined) patch.tags = tags;
    const visibility = readVisibility(body.visibility);
    if (visibility === "invalid") return c.json(wrapError(400, VISIBILITY_ERROR), 400);
    if (visibility !== undefined) patch.visibility = visibility;
    if (Object.keys(patch).length === 0) {
      return c.json(wrapError(400, "at least one updatable field must be provided"), 400);
    }

    let updated;
    try {
      updated = workspaceService.updateRepository(serviceId, repositoryId, patch);
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
        return c.json(wrapError(409, "a repository with this name already exists in the team"), 409);
      }
      throw err;
    }
    if (!updated) return c.json(wrapError(404, "knowledge repository not found"), 404);
    return c.json(wrapOk(toWorkspaceRepositoryDetail(updated)));
  });

  /** Deletes the repository + all of its bindings. Bound wikis survive. */
  app.post("/repository/delete", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const repositoryId = body.repository_id;
    if (!isValidIdSegment(repositoryId)) return c.json(wrapError(400, "repository_id is required"), 400);
    if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");

    const ok = workspaceService.deleteRepository(serviceId, repositoryId);
    if (!ok) return c.json(wrapError(404, "repository not found"), 404);
    return c.json(wrapOk({ repository_id: repositoryId, deleted: true }));
  });

  /**
   * Explicit routing-profile refresh.
   *
   * Profiles are normally refreshed automatically on create / metadata update /
   * bind / unbind. This endpoint exists for the case the automatic path cannot cover
   * today: a wiki was re-ingested and its page titles changed, which is an
   * asset-side event the Workspace layer does not observe. It is also the repair
   * path when a profile has drifted for any other reason.
   */
  app.post("/repository/profile/refresh", async (c) => {
    if (!repositoryProfileService) {
      return c.json(wrapError(503, "repository profile refresh is not available"), 503);
    }
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();

    // Either refresh one repository, or fan out from a wiki to every repository that
    // binds it — one wiki can back many repositories and they all go stale together.
    const wikiId = body.wiki_id;
    if (wikiId !== undefined) {
      if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is invalid"), 400);
      if (!isWikiId(wikiId)) return badPrefix("wiki_id", "wiki-");
      const refreshed = await repositoryProfileService.refreshForWiki(serviceId, wikiId);
      return c.json(wrapOk({ wiki_id: wikiId, refreshed_repository_count: refreshed }));
    }

    const repositoryId = body.repository_id;
    if (!isValidIdSegment(repositoryId)) {
      return c.json(wrapError(400, "either repository_id or wiki_id is required"), 400);
    }
    if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");

    const profile = await repositoryProfileService.refresh(serviceId, repositoryId);
    if (!profile) return c.json(wrapError(404, "repository not found"), 404);
    return c.json(
      wrapOk({
        repository_id: profile.repositoryId,
        name: profile.name,
        tags: profile.tags,
        wiki_titles: profile.wikiTitles,
        wiki_page_hint_count: profile.wikiPageHints.length,
        search_text_length: profile.searchText.length,
        updated_at: profile.updatedAt,
      }),
    );
  });

  // ═══════════════════ Workspace ↔ Repository binding ═══════════════════

  app.post("/repository/bind", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);
    const workspaceId = body.workspace_id;
    const repositoryId = body.repository_id;
    if (!isValidIdSegment(workspaceId)) return c.json(wrapError(400, "workspace_id is required"), 400);
    if (!isValidIdSegment(repositoryId)) return c.json(wrapError(400, "repository_id is required"), 400);
    if (!isWorkspaceId(workspaceId)) return badPrefix("workspace_id", "ws-");
    if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");
    const position =
      typeof body.position === "number" && Number.isInteger(body.position) && body.position >= 0
        ? body.position
        : undefined;

    const outcome = workspaceService.bindRepository(
      ids.service_id,
      workspaceId,
      repositoryId,
      ids.team_id,
      position,
    );
    const err = bindOutcomeError(outcome);
    if (err) return err;
    return c.json(
      wrapOk({
        workspace_id: workspaceId,
        repository_id: repositoryId,
        // false → the binding already existed; the call is idempotent either way.
        created: outcome.kind === "ok" && "created" in outcome ? outcome.created : false,
      }),
    );
  });

  app.post("/repository/unbind", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);
    const workspaceId = body.workspace_id;
    const repositoryId = body.repository_id;
    if (!isValidIdSegment(workspaceId)) return c.json(wrapError(400, "workspace_id is required"), 400);
    if (!isValidIdSegment(repositoryId)) return c.json(wrapError(400, "repository_id is required"), 400);
    if (!isWorkspaceId(workspaceId)) return badPrefix("workspace_id", "ws-");
    if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");

    const outcome = workspaceService.unbindRepository(ids.service_id, workspaceId, repositoryId, ids.team_id);
    const err = bindOutcomeError(outcome);
    if (err) return err;
    return c.json(
      wrapOk({
        workspace_id: workspaceId,
        repository_id: repositoryId,
        removed: outcome.kind === "ok" && "removed" in outcome ? outcome.removed : false,
      }),
    );
  });

  // ═══════════════════ Repository ↔ Asset binding ═══════════════════

  app.post("/asset/bind", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);
    const repositoryId = body.repository_id;
    if (!isValidIdSegment(repositoryId)) return c.json(wrapError(400, "repository_id is required"), 400);
    if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");
    const assetId = body.asset_id;
    if (!isValidIdSegment(assetId)) return c.json(wrapError(400, "asset_id is required"), 400);
    const assetType = typeof body.asset_type === "string" && body.asset_type ? body.asset_type : "wiki";
    // Namespace must match the declared type — `wiki-` for wiki, `cg-` for code_graph.
    // A mismatch is a caller error, not a missing resource.
    if (assetType === "wiki" && !isWikiId(assetId)) return badPrefix("asset_id", "wiki-");
    if (assetType === "code_graph" && !isCodeGraphId(assetId)) return badPrefix("asset_id", "cg-");

    const outcome = workspaceService.bindAsset(ids.service_id, repositoryId, assetType, assetId, ids.team_id);
    const err = bindOutcomeError(outcome);
    if (err) return err;
    return c.json(
      wrapOk({
        repository_id: repositoryId,
        asset_type: assetType,
        asset_id: assetId,
        created: outcome.kind === "ok" && "created" in outcome ? outcome.created : false,
      }),
    );
  });

  app.post("/asset/unbind", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);
    const repositoryId = body.repository_id;
    if (!isValidIdSegment(repositoryId)) return c.json(wrapError(400, "repository_id is required"), 400);
    if (!isWorkspaceRepositoryId(repositoryId)) return badPrefix("repository_id", "repo-");
    const assetId = body.asset_id;
    if (!isValidIdSegment(assetId)) return c.json(wrapError(400, "asset_id is required"), 400);
    const assetType = typeof body.asset_type === "string" && body.asset_type ? body.asset_type : "wiki";
    // Namespace must match the declared type — `wiki-` for wiki, `cg-` for code_graph.
    // A mismatch is a caller error, not a missing resource.
    if (assetType === "wiki" && !isWikiId(assetId)) return badPrefix("asset_id", "wiki-");
    if (assetType === "code_graph" && !isCodeGraphId(assetId)) return badPrefix("asset_id", "cg-");

    const outcome = workspaceService.unbindAsset(ids.service_id, repositoryId, assetType, assetId, ids.team_id);
    const err = bindOutcomeError(outcome);
    if (err) return err;
    return c.json(
      wrapOk({
        repository_id: repositoryId,
        asset_type: assetType,
        asset_id: assetId,
        removed: outcome.kind === "ok" && "removed" in outcome ? outcome.removed : false,
      }),
    );
  });

  return app;
}
