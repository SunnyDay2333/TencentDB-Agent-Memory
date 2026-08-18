/**
 * Repository routing correctness.
 *
 * The bar here is not "the router returned something" but "the router returned the
 * repositories a human would have picked" — measured as Recall@K against the declared
 * ground truth in the microservice fixture.
 */

import { describe, it, expect, beforeEach } from "vitest";

import {
  createMicroserviceWorkspace,
  type MicroserviceWorkspace,
} from "./__fixtures__/workspace-harness.js";
import {
  MICROSERVICE_REPOSITORIES,
  ROUTING_CASES,
  recallAtK,
} from "./__fixtures__/microservices.js";
import { SERVICE_A } from "../store/__fixtures__/workspace.js";
import { ExhaustiveRepositoryRetriever } from "./repository-retriever.js";

let ws: MicroserviceWorkspace;

beforeEach(async () => {
  ws = await createMicroserviceWorkspace();
});

/** Route a query and translate the result back into fixture keys. */
async function routeKeys(query: string, limit = 3): Promise<string[]> {
  const candidates = await ws.router.retrieve({
    serviceId: SERVICE_A,
    workspaceId: ws.workspaceId,
    query,
    limit,
    repositoryIds: ws.repositoryIds,
    repositoryNames: ws.repositoryNames,
  });
  return candidates.map((c) => ws.keyByRepositoryId.get(c.repositoryId)!);
}

describe("lexical repository routing", () => {
  it("indexes all ten repositories", () => {
    expect(ws.repositoryIds).toHaveLength(10);
    for (const spec of MICROSERVICE_REPOSITORIES) {
      const id = ws.repositoryIdByKey.get(spec.key)!;
      expect(ws.profileStore.get(SERVICE_A, id), `${spec.key} has no profile`).not.toBeNull();
    }
  });

  it.each(ROUTING_CASES)("achieves Recall@3 = 1.0 for $query", async ({ query, expected }) => {
    const routed = await routeKeys(query, 3);
    expect(recallAtK(routed, expected, 3), `routed=${routed.join(",")}`).toBe(1);
  });

  it("ranks the most on-topic repository first", async () => {
    expect((await routeKeys("JWT token validation"))[0]).toBe("auth-service");
    expect((await routeKeys("inventory reservation ledger"))[0]).toBe("inventory-service");
    expect((await routeKeys("push notification delivery"))[0]).toBe("notification-service");
    expect((await routeKeys("ranking model serving"))[0]).toBe("recommendation-service");
  });

  it("selects far fewer repositories than the workspace holds", async () => {
    for (const { query } of ROUTING_CASES) {
      const routed = await routeKeys(query, 3);
      expect(routed.length).toBeLessThan(ws.repositoryIds.length);
      expect(routed.length).toBeGreaterThan(0);
    }
  });

  it("keeps unrelated repositories out of the top-3", async () => {
    const routed = await routeKeys("JWT token validation", 3);
    expect(routed).not.toContain("admin-web");
    expect(routed).not.toContain("recommendation-service");
    expect(routed).not.toContain("common-sdk");
  });

  it("attributes matches to the profile fields that carried them", async () => {
    const candidates = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "JWT token validation",
      limit: 3,
      repositoryIds: ws.repositoryIds,
      repositoryNames: ws.repositoryNames,
    });
    const auth = candidates.find((c) => ws.keyByRepositoryId.get(c.repositoryId) === "auth-service")!;
    expect(auth.routingSource).toBe("lexical");
    expect(auth.matchedFields).toContain("tags");
    expect(auth.matchedFields).toContain("description");
    expect(auth.matchedFields).toContain("wiki");
  });

  it("routes on the repository name alone", async () => {
    // "gateway" appears in one repository's NAME and in another's page title; the name
    // weight has to be what decides the ordering.
    expect((await routeKeys("gateway"))[0]).toBe("gateway");
  });

  it("scores candidates in descending order", async () => {
    const candidates = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "refund and order cancellation",
      limit: 5,
      repositoryIds: ws.repositoryIds,
      repositoryNames: ws.repositoryNames,
    });
    const scores = candidates.map((c) => c.routingScore);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(scores[0]).toBeGreaterThan(0);
  });
});

describe("deterministic fallback", () => {
  it("falls back to workspace order when nothing matches, and says so", async () => {
    const candidates = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "zzzz-nonexistent-subject-matter",
      limit: 3,
      repositoryIds: ws.repositoryIds,
      repositoryNames: ws.repositoryNames,
    });
    expect(candidates.length).toBe(ws.config.routing.fallbackLimit);
    expect(candidates.every((c) => c.routingSource === "fallback")).toBe(true);
    expect(candidates.every((c) => c.routingScore === 0)).toBe(true);
    // Deterministic: the first N repositories in workspace order.
    expect(candidates.map((c) => c.repositoryId)).toEqual(
      ws.repositoryIds.slice(0, ws.config.routing.fallbackLimit),
    );
  });

  it("returns nothing for an empty workspace rather than inventing candidates", async () => {
    const candidates = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "anything",
      limit: 3,
      repositoryIds: [],
      repositoryNames: new Map(),
    });
    expect(candidates).toEqual([]);
  });

  it("treats a query that tokenizes to nothing as no signal", async () => {
    // Punctuation-only survives validation upstream but produces zero tokens, which
    // would make an unguarded FTS5 MATCH expression a syntax error rather than a miss.
    const candidates = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "--- ///",
      limit: 3,
      repositoryIds: ws.repositoryIds,
      repositoryNames: ws.repositoryNames,
    });
    expect(candidates.every((c) => c.routingSource === "fallback")).toBe(true);
    expect(candidates.length).toBe(ws.config.routing.fallbackLimit);
  });

  it("does not crash on FTS5 syntax characters in the query", async () => {
    for (const query of ['"unterminated', "AND OR NOT", "auth*", "col:umn", "(nested"]) {
      const candidates = await ws.router.retrieve({
        serviceId: SERVICE_A,
        workspaceId: ws.workspaceId,
        query,
        limit: 3,
        repositoryIds: ws.repositoryIds,
        repositoryNames: ws.repositoryNames,
      });
      expect(Array.isArray(candidates), `query ${query}`).toBe(true);
    }
  });
});

describe("tenant and workspace scoping", () => {
  it("never routes to a repository outside the given workspace membership", async () => {
    const onlyTwo = ws.repositoryIds.slice(0, 2);
    const candidates = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "notification email delivery",
      limit: 5,
      repositoryIds: onlyTwo,
      repositoryNames: ws.repositoryNames,
    });
    for (const c of candidates) expect(onlyTwo).toContain(c.repositoryId);
  });

  it("scoping happens before the top-K cut, not after", async () => {
    // notification-service is the only strong match for this query and is NOT in the
    // narrowed set. A router that took a global top-K and then filtered would return
    // nothing here; scoping first must still produce the in-scope fallback.
    const narrowed = [ws.repositoryIdByKey.get("admin-web")!, ws.repositoryIdByKey.get("common-sdk")!];
    const candidates = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "notification email delivery",
      limit: 3,
      repositoryIds: narrowed,
      repositoryNames: ws.repositoryNames,
    });
    expect(candidates.length).toBeGreaterThan(0);
    for (const c of candidates) expect(narrowed).toContain(c.repositoryId);
  });
});

describe("exhaustive baseline", () => {
  it("returns every repository, in workspace order, marked as non-lexical", async () => {
    const candidates = await new ExhaustiveRepositoryRetriever().retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "JWT token validation",
      limit: 3,
      repositoryIds: ws.repositoryIds,
      repositoryNames: ws.repositoryNames,
    });
    expect(candidates.map((c) => c.repositoryId)).toEqual(ws.repositoryIds);
    expect(candidates.every((c) => c.routingSource === "fallback")).toBe(true);
  });
});
