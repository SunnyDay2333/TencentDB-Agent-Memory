/**
 * Project Collection Routes — composite knowledge asset management (design §7.4).
 *
 * Collection (5): create / get / list / update / delete
 * Project    (5): project/create / get / list / update / delete
 * Bindings   (4): project/bind / project/unbind / asset/bind / asset/unbind
 * Query      (1): wiki/search — one call across every wiki in the collection
 *
 * All POST, unified ApiResponseEnvelope, mounted under `/v3/project-collection`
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

import { Hono } from "hono";

import type { ProjectCollectionService, ProjectCollectionSearchService } from "../store/index.js";
import type { BindOutcome, UnbindOutcome, AssetUnbindOutcome, AssetVisibility } from "../store/index.js";
import {
  ASSET_VISIBILITIES,
  isAssetVisibility,
  isProjectCollectionId,
  isKnowledgeProjectId,
  isWikiId,
  isCodeGraphId,
} from "../store/index.js";
import {
  extractIdFields,
  isValidIdSegment,
  wrapOk,
  wrapError,
  toProjectCollectionDetail,
  toKnowledgeProjectDetail,
} from "../api-helpers.js";

export interface ProjectCollectionRouteDeps {
  collectionService: ProjectCollectionService;
  /** Optional so management routes can be mounted without the query engine in tests. */
  collectionSearchService?: ProjectCollectionSearchService;
  /**
   * Public base URL (already includes the API prefix, e.g. `http://host:8421/v3`).
   * Persisted as the Collection's `service_url` on create so the control plane can
   * register it as a knowledge asset the Agent can self-discover.
   */
  publicBaseUrl?: string;
}

const QUERY_MAX = 2000;
const PROJECT_IDS_MAX = 200;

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
    case "collection_not_found":
    case "project_not_found":
    case "asset_not_found":
    case "team_mismatch":
      return Response.json(wrapError(404, "resource not found"), { status: 404 });
    case "unsupported_asset_type":
      return Response.json(
        wrapError(
          400,
          `asset_type '${outcome.assetType}' is not bindable yet; only 'wiki' is supported in this phase`,
        ),
        { status: 400 },
      );
  }
}

export function createProjectCollectionRoutes(deps: ProjectCollectionRouteDeps): Hono {
  const app = new Hono();
  const { collectionService, collectionSearchService, publicBaseUrl } = deps;

  // ═══════════════════ Cross-project wiki search ═══════════════════

  /**
   * One request → every wiki bound to the collection's projects (design §8.1).
   *
   * Success is returned even when nothing matched or some wikis were unavailable:
   * an empty collection, a collection with no ready wiki, and a partially failing
   * collection all produce a well-formed body with `failures` + `stats.partial`, so a
   * Harness can tell "no evidence" apart from "could not look".
   */
  app.post("/wiki/search", async (c) => {
    if (!collectionSearchService) {
      return c.json(wrapError(503, "cross-project wiki search is not available"), 503);
    }
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();

    const collectionId = body.collection_id;
    if (!isValidIdSegment(collectionId)) return c.json(wrapError(400, "collection_id is required"), 400);
    if (!isProjectCollectionId(collectionId)) return badPrefix("collection_id", "pc-");
    const query = body.query;
    if (typeof query !== "string" || !query.trim()) return c.json(wrapError(400, "query is required"), 400);
    if (query.length > QUERY_MAX) return c.json(wrapError(400, `query exceeds ${QUERY_MAX} chars`), 400);

    let projectIds: string[] | undefined;
    if (body.project_ids !== undefined) {
      if (!Array.isArray(body.project_ids)) return c.json(wrapError(400, "project_ids must be string[]"), 400);
      if (body.project_ids.length > PROJECT_IDS_MAX) {
        return c.json(wrapError(400, `project_ids exceeds max ${PROJECT_IDS_MAX}`), 400);
      }
      if (!body.project_ids.every((v): v is string => isKnowledgeProjectId(v))) {
        return c.json(wrapError(400, "project_ids must all be valid proj- ids"), 400);
      }
      projectIds = body.project_ids;
    }

    // limit / per_wiki_limit / concurrency are clamped server-side; an out-of-range
    // client value is corrected rather than rejected, but never trusted as-is.
    const outcome = await collectionSearchService.search({
      serviceId,
      collectionId,
      query,
      projectIds,
      limit: typeof body.limit === "number" ? body.limit : undefined,
      perWikiLimit: typeof body.per_wiki_limit === "number" ? body.per_wiki_limit : undefined,
      concurrency: typeof body.concurrency === "number" ? body.concurrency : undefined,
    });

    if (outcome.kind === "collection_not_found") {
      return c.json(wrapError(404, "project collection not found"), 404);
    }
    if (outcome.kind === "invalid_project_ids") {
      return c.json(
        wrapError(400, `project_ids not in this collection: ${outcome.projectIds.join(", ")}`),
        400,
      );
    }
    return c.json(wrapOk(outcome.response));
  });

  // ═══════════════════ Collection ═══════════════════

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

    const { row, existed } = collectionService.createCollection({
      service_id: ids.service_id,
      team_id: ids.team_id,
      name,
      description: description ?? null,
      owner_user_id: ids.user_id ?? null,
      visibility,
      // Persisted so the Panel can register the Collection as a knowledge asset and
      // the Agent can reach `/tools/list` | `/tools/call` without extra config.
      service_url: publicBaseUrl || null,
    });
    return c.json(wrapOk(toProjectCollectionDetail(row)), existed ? 200 : 201);
  });

  app.post("/get", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const collectionId = body.collection_id;
    if (!isValidIdSegment(collectionId)) return c.json(wrapError(400, "collection_id is required"), 400);
    if (!isProjectCollectionId(collectionId)) return badPrefix("collection_id", "pc-");

    const row = collectionService.getCollection(serviceId, collectionId);
    if (!row) return c.json(wrapError(404, "project collection not found"), 404);

    const projects = collectionService.listCollectionProjects(serviceId, collectionId);
    const wikiBindings = projects.flatMap(
      (project) => collectionService.listProjectAssets(serviceId, project.project_id, "wiki") ?? [],
    );
    return c.json(
      wrapOk({
        ...toProjectCollectionDetail(row),
        project_count: projects.length,
        wiki_binding_count: wikiBindings.length,
        unique_wiki_count: new Set(wikiBindings.map((binding) => binding.asset_id)).size,
        projects: projects.map(toKnowledgeProjectDetail),
      }),
    );
  });

  app.post("/list", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);

    const { limit, offset } = readPageOpts(body);
    const items = collectionService.listCollections(ids.service_id, ids.team_id, { limit, offset });
    const total = collectionService.countCollections(ids.service_id, ids.team_id);
    return c.json(wrapOk({ items: items.map(toProjectCollectionDetail), total }));
  });

  app.post("/update", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const collectionId = body.collection_id;
    if (!isValidIdSegment(collectionId)) return c.json(wrapError(400, "collection_id is required"), 400);
    if (!isProjectCollectionId(collectionId)) return badPrefix("collection_id", "pc-");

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
      updated = collectionService.updateCollection(serviceId, collectionId, patch);
    } catch (err) {
      // Renaming onto an existing name hits the partial unique index.
      if (/UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
        return c.json(wrapError(409, "a collection with this name already exists in the team"), 409);
      }
      throw err;
    }
    if (!updated) return c.json(wrapError(404, "project collection not found"), 404);
    return c.json(wrapOk(toProjectCollectionDetail(updated)));
  });

  /** Deletes the collection + its project bindings. Projects and wikis survive. */
  app.post("/delete", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const collectionId = body.collection_id;
    if (!isValidIdSegment(collectionId)) return c.json(wrapError(400, "collection_id is required"), 400);
    if (!isProjectCollectionId(collectionId)) return badPrefix("collection_id", "pc-");

    const ok = collectionService.deleteCollection(serviceId, collectionId);
    if (!ok) return c.json(wrapError(404, "project collection not found"), 404);
    return c.json(wrapOk({ collection_id: collectionId, deleted: true }));
  });

  // ═══════════════════ Project ═══════════════════

  app.post("/project/create", async (c) => {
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

    const { row, existed } = collectionService.createProject({
      service_id: ids.service_id,
      team_id: ids.team_id,
      name,
      description: description ?? null,
      repository_urls: repositoryUrls ?? [],
      tags: tags ?? [],
      owner_user_id: ids.user_id ?? null,
      visibility,
    });
    return c.json(wrapOk(toKnowledgeProjectDetail(row)), existed ? 200 : 201);
  });

  app.post("/project/get", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const projectId = body.project_id;
    if (!isValidIdSegment(projectId)) return c.json(wrapError(400, "project_id is required"), 400);
    if (!isKnowledgeProjectId(projectId)) return badPrefix("project_id", "proj-");

    const row = collectionService.getProject(serviceId, projectId);
    if (!row) return c.json(wrapError(404, "knowledge project not found"), 404);

    const assets = collectionService.listProjectAssets(serviceId, projectId) ?? [];
    const collections = collectionService.listProjectCollections(serviceId, projectId);
    return c.json(
      wrapOk({
        ...toKnowledgeProjectDetail(row),
        assets: assets.map((a) => ({ asset_type: a.asset_type, asset_id: a.asset_id, created_at: a.created_at })),
        collection_ids: collections.map((col) => col.collection_id),
      }),
    );
  });

  /**
   * List projects either team-wide (`team_id`) or inside one collection
   * (`collection_id`). Both are service-scoped; `collection_id` wins when both appear
   * so the Agent-facing tool can list a collection without knowing the team.
   */
  app.post("/project/list", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();

    const collectionId = body.collection_id;
    if (collectionId !== undefined) {
      if (!isValidIdSegment(collectionId)) return c.json(wrapError(400, "collection_id is invalid"), 400);
      if (!isProjectCollectionId(collectionId)) return badPrefix("collection_id", "pc-");
      const collection = collectionService.getCollection(serviceId, collectionId);
      if (!collection) return c.json(wrapError(404, "project collection not found"), 404);
      const items = collectionService.listCollectionProjects(serviceId, collectionId);
      return c.json(
        wrapOk({
          collection: { collection_id: collection.collection_id, name: collection.name },
          items: items.map(toKnowledgeProjectDetail),
          total: items.length,
        }),
      );
    }

    const teamId = body.team_id;
    if (!isValidIdSegment(teamId)) {
      return c.json(wrapError(400, "either collection_id or team_id is required"), 400);
    }
    const { limit, offset } = readPageOpts(body);
    const items = collectionService.listProjects(serviceId, teamId, { limit, offset });
    const total = collectionService.countProjects(serviceId, teamId);
    return c.json(wrapOk({ items: items.map(toKnowledgeProjectDetail), total }));
  });

  app.post("/project/update", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const projectId = body.project_id;
    if (!isValidIdSegment(projectId)) return c.json(wrapError(400, "project_id is required"), 400);
    if (!isKnowledgeProjectId(projectId)) return badPrefix("project_id", "proj-");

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
      updated = collectionService.updateProject(serviceId, projectId, patch);
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
        return c.json(wrapError(409, "a project with this name already exists in the team"), 409);
      }
      throw err;
    }
    if (!updated) return c.json(wrapError(404, "knowledge project not found"), 404);
    return c.json(wrapOk(toKnowledgeProjectDetail(updated)));
  });

  /** Deletes the project + all of its bindings. Bound wikis survive. */
  app.post("/project/delete", async (c) => {
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    const body = await c.req.json<Record<string, unknown>>();
    const projectId = body.project_id;
    if (!isValidIdSegment(projectId)) return c.json(wrapError(400, "project_id is required"), 400);
    if (!isKnowledgeProjectId(projectId)) return badPrefix("project_id", "proj-");

    const ok = collectionService.deleteProject(serviceId, projectId);
    if (!ok) return c.json(wrapError(404, "knowledge project not found"), 404);
    return c.json(wrapOk({ project_id: projectId, deleted: true }));
  });

  // ═══════════════════ Collection ↔ Project binding ═══════════════════

  app.post("/project/bind", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);
    const collectionId = body.collection_id;
    const projectId = body.project_id;
    if (!isValidIdSegment(collectionId)) return c.json(wrapError(400, "collection_id is required"), 400);
    if (!isValidIdSegment(projectId)) return c.json(wrapError(400, "project_id is required"), 400);
    if (!isProjectCollectionId(collectionId)) return badPrefix("collection_id", "pc-");
    if (!isKnowledgeProjectId(projectId)) return badPrefix("project_id", "proj-");
    const position =
      typeof body.position === "number" && Number.isInteger(body.position) && body.position >= 0
        ? body.position
        : undefined;

    const outcome = collectionService.bindProject(
      ids.service_id,
      collectionId,
      projectId,
      ids.team_id,
      position,
    );
    const err = bindOutcomeError(outcome);
    if (err) return err;
    return c.json(
      wrapOk({
        collection_id: collectionId,
        project_id: projectId,
        // false → the binding already existed; the call is idempotent either way.
        created: outcome.kind === "ok" && "created" in outcome ? outcome.created : false,
      }),
    );
  });

  app.post("/project/unbind", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);
    const collectionId = body.collection_id;
    const projectId = body.project_id;
    if (!isValidIdSegment(collectionId)) return c.json(wrapError(400, "collection_id is required"), 400);
    if (!isValidIdSegment(projectId)) return c.json(wrapError(400, "project_id is required"), 400);
    if (!isProjectCollectionId(collectionId)) return badPrefix("collection_id", "pc-");
    if (!isKnowledgeProjectId(projectId)) return badPrefix("project_id", "proj-");

    const outcome = collectionService.unbindProject(ids.service_id, collectionId, projectId, ids.team_id);
    const err = bindOutcomeError(outcome);
    if (err) return err;
    return c.json(
      wrapOk({
        collection_id: collectionId,
        project_id: projectId,
        removed: outcome.kind === "ok" && "removed" in outcome ? outcome.removed : false,
      }),
    );
  });

  // ═══════════════════ Project ↔ Asset binding ═══════════════════

  app.post("/asset/bind", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const ids = extractIdFields(c.req.header("x-tdai-service-id"), body);
    if (!ids) return c.json(wrapError(400, "x-tdai-service-id header and team_id are required"), 400);
    const projectId = body.project_id;
    if (!isValidIdSegment(projectId)) return c.json(wrapError(400, "project_id is required"), 400);
    if (!isKnowledgeProjectId(projectId)) return badPrefix("project_id", "proj-");
    const assetId = body.asset_id;
    if (!isValidIdSegment(assetId)) return c.json(wrapError(400, "asset_id is required"), 400);
    const assetType = typeof body.asset_type === "string" && body.asset_type ? body.asset_type : "wiki";
    // Namespace must match the declared type — `wiki-` for wiki, `cg-` for the
    // reserved code_graph type. A mismatch is a caller error, not a missing resource.
    if (assetType === "wiki" && !isWikiId(assetId)) return badPrefix("asset_id", "wiki-");
    if (assetType === "code_graph" && !isCodeGraphId(assetId)) return badPrefix("asset_id", "cg-");

    const outcome = collectionService.bindAsset(ids.service_id, projectId, assetType, assetId, ids.team_id);
    const err = bindOutcomeError(outcome);
    if (err) return err;
    return c.json(
      wrapOk({
        project_id: projectId,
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
    const projectId = body.project_id;
    if (!isValidIdSegment(projectId)) return c.json(wrapError(400, "project_id is required"), 400);
    if (!isKnowledgeProjectId(projectId)) return badPrefix("project_id", "proj-");
    const assetId = body.asset_id;
    if (!isValidIdSegment(assetId)) return c.json(wrapError(400, "asset_id is required"), 400);
    const assetType = typeof body.asset_type === "string" && body.asset_type ? body.asset_type : "wiki";
    // Namespace must match the declared type — `wiki-` for wiki, `cg-` for the
    // reserved code_graph type. A mismatch is a caller error, not a missing resource.
    if (assetType === "wiki" && !isWikiId(assetId)) return badPrefix("asset_id", "wiki-");
    if (assetType === "code_graph" && !isCodeGraphId(assetId)) return badPrefix("asset_id", "cg-");

    const outcome = collectionService.unbindAsset(ids.service_id, projectId, assetType, assetId, ids.team_id);
    const err = bindOutcomeError(outcome);
    if (err) return err;
    return c.json(
      wrapOk({
        project_id: projectId,
        asset_type: assetType,
        asset_id: assetId,
        removed: outcome.kind === "ok" && "removed" in outcome ? outcome.removed : false,
      }),
    );
  });

  return app;
}
