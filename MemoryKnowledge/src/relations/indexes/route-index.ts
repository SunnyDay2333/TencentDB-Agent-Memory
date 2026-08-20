/**
 * RouteEndpointIndex — every HTTP route a repository SERVES.
 *
 * This half is free. The CodeGraph engine's framework resolvers already emit a `route`
 * node per handler, for express, nestjs, Django, Rails, Spring, Laravel and the rest,
 * with a stable shape verified against a real index:
 *
 *     name          "GET /users/:id"
 *     qualifiedName "src/users.controller.ts::GET:/users/:id"
 *     filePath      "src/users.controller.ts"
 *     startLine     5
 *
 * So the server side of an HTTP relation is a first-class fact from the engine, not
 * something this layer reconstructs. Only the CLIENT side has to be scanned — see
 * `http-client-index.ts`, and the Stage A audit for why.
 */

import type { CodeGraphNode } from "../../engines/code/index.js";
import type { RelationRepository } from "../context.js";
import { isTestFile } from "./symbol-index.js";

/** Ceiling on route nodes read per graph. */
const MAX_ROUTES_PER_GRAPH = 5_000;

/** Methods worth matching. `ALL` / `USE` are mounts, not endpoints, and are dropped. */
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

export interface RouteEndpoint {
  repositoryId: string;
  repositoryName: string;
  codeGraphId: string;
  method: string;
  /** As written, e.g. `/users/:id`. Kept for evidence. */
  rawPath: string;
  /** Parameter-erased, e.g. `/users/{}`. What matching compares. */
  normalizedPath: string;
  /** Path segment count, so a match can require the same shape. */
  segmentCount: number;
  file: string;
  line?: number;
  /** Route node name, e.g. `GET /users/:id`. */
  label: string;
}

export interface RouteIndex {
  /** repository id → its routes. */
  byRepository: Map<string, RouteEndpoint[]>;
  /** `${METHOD} ${normalizedPath}` → every repository route matching it. */
  byMethodAndPath: Map<string, RouteEndpoint[]>;
  totalRoutes: number;
}

/**
 * Erase path parameters so a client's concrete URL can be compared with a server's
 * template.
 *
 *   `/users/:id`          → `/users/{}`
 *   `/users/{id}`         → `/users/{}`
 *   `/users/<int:id>`     → `/users/{}`      (Django)
 *   `/users/*`            → `/users/{}`
 *   `/users/123`          → `/users/{}`      (a bare number is a value, not a route name)
 *   `/api/v1/users`       → `/api/v1/users`  (v1 is part of the path, not a parameter)
 *
 * A trailing slash is dropped and the result is lower-cased: HTTP paths are
 * case-sensitive in principle and case-insensitive in practice, and matching a client
 * that wrote `/Users` against a server that wrote `/users` is the right call.
 *
 * The numeric rule is the one that carries risk: it is what lets `/users/123` match
 * `/users/:id`, and it is also why path matching ALONE can never verify a relation.
 */
export function normalizePath(path: string): string {
  const withoutQuery = path.split(/[?#]/)[0];
  const trimmed = withoutQuery.replace(/\/+$/, "") || "/";
  const segments = trimmed.split("/").map((segment) => {
    if (!segment) return segment;
    // Explicit parameter syntaxes across frameworks.
    if (/^[:*$]/.test(segment)) return "{}";
    if (/^\{.*\}$/.test(segment)) return "{}";
    if (/^<.*>$/.test(segment)) return "{}";
    if (/^\[.*\]$/.test(segment)) return "{}";
    // A segment that is entirely a number, a uuid, or a template hole is a value.
    if (/^\d+$/.test(segment)) return "{}";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return "{}";
    if (/^\$\{.*\}$/.test(segment)) return "{}";
    return segment.toLowerCase();
  });
  return segments.join("/") || "/";
}

export function routeKey(method: string, normalizedPath: string): string {
  return `${method.toUpperCase()} ${normalizedPath}`;
}

/**
 * Split a `route` node's name into method and path.
 *
 * Returns null for anything that is not `<METHOD> <path>` — a GraphQL operation node,
 * a framework mount, a route the engine could not name. Silence is correct: a route we
 * cannot read is not a route we should guess at.
 */
export function parseRouteNode(node: CodeGraphNode): { method: string; path: string } | null {
  const raw = node.name.trim();
  const space = raw.indexOf(" ");
  if (space === -1) return null;
  const method = raw.slice(0, space).toUpperCase();
  const path = raw.slice(space + 1).trim();
  if (!HTTP_METHODS.has(method)) return null;
  if (!path.startsWith("/")) return null;
  return { method, path };
}

export function buildRouteIndex(repositories: RelationRepository[]): RouteIndex {
  const index: RouteIndex = {
    byRepository: new Map(),
    byMethodAndPath: new Map(),
    totalRoutes: 0,
  };

  for (const repo of repositories) {
    for (const handle of repo.graphs) {
      const nodes = handle.nodesOfKind("route").slice(0, MAX_ROUTES_PER_GRAPH);
      for (const node of nodes) {
        // A route defined in a test fixture is not a service this workspace serves.
        if (isTestFile(node.filePath)) continue;
        const parsed = parseRouteNode(node);
        if (!parsed) continue;

        const normalizedPath = normalizePath(parsed.path);
        const endpoint: RouteEndpoint = {
          repositoryId: handle.repositoryId,
          repositoryName: handle.repositoryName,
          codeGraphId: handle.codeGraphId,
          method: parsed.method,
          rawPath: parsed.path,
          normalizedPath,
          segmentCount: normalizedPath.split("/").filter(Boolean).length,
          file: node.filePath,
          ...(node.startLine !== undefined ? { line: node.startLine } : {}),
          label: node.name,
        };

        const byRepo = index.byRepository.get(handle.repositoryId);
        if (byRepo) byRepo.push(endpoint);
        else index.byRepository.set(handle.repositoryId, [endpoint]);

        const key = routeKey(parsed.method, normalizedPath);
        const byKey = index.byMethodAndPath.get(key);
        if (byKey) byKey.push(endpoint);
        else index.byMethodAndPath.set(key, [endpoint]);

        index.totalRoutes++;
      }
    }
  }

  return index;
}

/**
 * Routes matching a method and path, excluding the calling repository.
 *
 * A service calling its own route is not a cross-repository relation, and a workspace
 * where a gateway proxies its own paths would otherwise produce a self-edge.
 */
export function routesMatching(
  index: RouteIndex,
  method: string,
  normalizedPath: string,
  excludeRepositoryId: string,
): RouteEndpoint[] {
  const exact = index.byMethodAndPath.get(routeKey(method, normalizedPath)) ?? [];
  return exact.filter((r) => r.repositoryId !== excludeRepositoryId);
}
