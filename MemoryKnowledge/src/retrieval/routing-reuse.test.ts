/**
 * Wiki and code must share ONE repository router.
 *
 * This is a structural guarantee, not a preference: if the two modalities routed
 * independently, the same question could open `auth-service` for docs and
 * `payment-service` for code, and no amount of downstream ranking would repair that. The
 * tests below assert it by observation — same instance, same decision — rather than by
 * trusting that both call sites happen to pass the same object.
 */

import { describe, it, expect, beforeEach } from "vitest";

import { WorkspaceRetriever } from "./workspace-retriever.js";
import { WorkspaceCodeSearchService } from "./workspace-code-search.js";
import { LexicalRepositoryRetriever } from "./repository-retriever.js";
import { SqliteRepositoryProfileStore } from "./repository-profile-store.js";
import { RepositoryProfileService } from "./repository-profile-service.js";
import { resolveWorkspaceRetrievalConfig } from "./config.js";
import type { RepositoryCandidate, RepositoryRetriever, RepositoryRetrieveParams } from "./repository-retriever.js";
import { makeFakeCodeGraph } from "./__fixtures__/code-graphs.js";
import {
  createHarness,
  makeCodeGraph,
  makeWiki,
  SERVICE_A,
  TEAM_A,
  type TestHarness,
} from "../store/__fixtures__/workspace.js";

const CONFIG = resolveWorkspaceRetrievalConfig({});

/** Wraps the real router and records every call, so reuse is observable. */
class RecordingRetriever implements RepositoryRetriever {
  readonly calls: RepositoryRetrieveParams[] = [];
  constructor(private readonly inner: RepositoryRetriever) {}
  async retrieve(params: RepositoryRetrieveParams): Promise<RepositoryCandidate[]> {
    this.calls.push(params);
    return this.inner.retrieve(params);
  }
}

let h: TestHarness;
let workspaceId: string;
let router: RecordingRetriever;
let wiki: WorkspaceRetriever;
let code: WorkspaceCodeSearchService;
let nameById: Map<string, string>;

const SPECS = [
  { name: "auth-service", description: "issues and validates JWT access tokens", tags: ["auth", "jwt"] },
  { name: "payment-service", description: "refund processing and settlement", tags: ["payment", "refund"] },
  { name: "admin-web", description: "operator console dashboards", tags: ["frontend"] },
];

beforeEach(async () => {
  h = createHarness();
  nameById = new Map();
  const { row: workspace } = h.service.createWorkspace({
    service_id: SERVICE_A, team_id: TEAM_A, name: "Platform",
  });
  workspaceId = workspace.workspace_id;

  const graphs = new Map<string, ReturnType<typeof makeFakeCodeGraph>>();
  SPECS.forEach((spec, i) => {
    const { row: repo } = h.service.createRepository({
      service_id: SERVICE_A, team_id: TEAM_A, name: spec.name,
      description: spec.description, tags: spec.tags,
    });
    nameById.set(repo.repository_id, spec.name);
    h.service.bindRepository(SERVICE_A, workspaceId, repo.repository_id, TEAM_A, i);

    const w = makeWiki(h.assetStore, SERVICE_A, TEAM_A, `${spec.name} Wiki`);
    h.service.bindAsset(SERVICE_A, repo.repository_id, "wiki", w.wiki_id, TEAM_A);

    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, spec.name);
    h.service.bindAsset(SERVICE_A, repo.repository_id, "code_graph", cg.code_graph_id, TEAM_A);
    graphs.set(cg.code_graph_id, makeFakeCodeGraph([{ name: `${spec.name}Symbol`, file: "src/a.ts" }]));
  });

  const profileStore = new SqliteRepositoryProfileStore(h.db);
  const profiles = new RepositoryProfileService({
    workspaceStore: h.workspaceStore, assetStore: h.assetStore, profileStore, config: CONFIG.profile,
  });
  for (const id of nameById.keys()) await profiles.refresh(SERVICE_A, id);

  // ONE router instance handed to BOTH services — exactly how module.ts wires it.
  router = new RecordingRetriever(new LexicalRepositoryRetriever({ profileStore, config: CONFIG.routing }));

  wiki = new WorkspaceRetriever({
    workspaceService: h.service,
    assetStore: h.assetStore,
    searchWiki: () => ({ results: [], links: [], count: 0 }),
    repositoryRetriever: router,
    config: CONFIG,
  });
  code = new WorkspaceCodeSearchService({
    workspaceService: h.service,
    assetStore: h.assetStore,
    repositoryRetriever: router,
    loadCodeGraph: async (row) => graphs.get(row.code_graph_id) ?? null,
    config: CONFIG,
  });
});

describe("wiki and code share one repository router", () => {
  it("both modalities call the same retriever", async () => {
    await wiki.search({ serviceId: SERVICE_A, workspaceId, query: "JWT validation" });
    await code.search({ serviceId: SERVICE_A, workspaceId, query: "JWT validation" });

    expect(router.calls).toHaveLength(2);
    // Same question, same universe, same limit — the routing input is identical.
    expect(router.calls[0].query).toBe(router.calls[1].query);
    expect(router.calls[0].repositoryIds).toEqual(router.calls[1].repositoryIds);
    expect(router.calls[0].limit).toBe(router.calls[1].limit);
  });

  it("one question selects the same repositories for docs and for code", async () => {
    for (const query of ["JWT validation", "refund processing", "operator console"]) {
      const w = await wiki.search({ serviceId: SERVICE_A, workspaceId, query, debug: true });
      const c = await code.search({ serviceId: SERVICE_A, workspaceId, query, debug: true });
      if (w.kind !== "ok" || c.kind !== "ok") throw new Error("expected ok");

      const pick = (r: { debug?: { selected_repositories: Array<{ repository_id: string }> } }) =>
        (r.debug?.selected_repositories ?? []).map((s) => nameById.get(s.repository_id));

      expect(pick(c.response), query).toEqual(pick(w.response));
    }
  });

  it("routing scores agree between modalities", async () => {
    const w = await wiki.search({ serviceId: SERVICE_A, workspaceId, query: "refund processing", debug: true });
    const c = await code.search({ serviceId: SERVICE_A, workspaceId, query: "refund processing", debug: true });
    if (w.kind !== "ok" || c.kind !== "ok") throw new Error("expected ok");

    const scores = (r: { debug?: { selected_repositories: Array<{ routing_score: number }> } }) =>
      (r.debug?.selected_repositories ?? []).map((s) => s.routing_score);
    expect(scores(c.response)).toEqual(scores(w.response));
  });

  it("there is no code-specific router in the retrieval module", async () => {
    // A second implementation would defeat the whole arrangement. Guard structurally.
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const dir = dirname(fileURLToPath(import.meta.url));
    const implementers: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
      const text = readFileSync(join(dir, file), "utf-8");
      if (/implements\s+RepositoryRetriever/.test(text)) implementers.push(file);
    }
    // Only the lexical router and the exhaustive baseline, both modality-agnostic.
    expect(implementers).toEqual(["repository-retriever.ts"]);
  });
});
