import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";

import { createWorkspaceRoutes } from "./workspace.js";
import {
  createHarness,
  makeWiki,
  makeCodeGraph,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  TEAM_B,
  type TestHarness,
} from "../store/__fixtures__/workspace.js";

let h: TestHarness;
let app: Hono;

function post(path: string, body: unknown, serviceId: string | null = SERVICE_A) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (serviceId) headers["x-tdai-service-id"] = serviceId;
  return app.request(`/v3/workspace${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function json(res: Response): Promise<{ code: number; message: string; data: any }> {
  return (await res.json()) as { code: number; message: string; data: any };
}

beforeEach(() => {
  h = createHarness();
  app = new Hono();
  const api = new Hono();
  api.route("/workspace", createWorkspaceRoutes({ workspaceService: h.service }));
  app.route("/v3", api);
});

/** Create a workspace over HTTP and return its id. */
async function createWorkspace(name: string, teamId = TEAM_A, serviceId = SERVICE_A): Promise<string> {
  const res = await post("/create", { team_id: teamId, name }, serviceId);
  const body = await json(res);
  return body.data.workspace_id as string;
}

async function createRepository(name: string, teamId = TEAM_A, serviceId = SERVICE_A): Promise<string> {
  const res = await post("/repository/create", { team_id: teamId, name }, serviceId);
  const body = await json(res);
  return body.data.repository_id as string;
}

describe("parameter validation", () => {
  it("requires the service-id header on every endpoint", async () => {
    for (const path of ["/create", "/get", "/list", "/update", "/delete", "/repository/create", "/repository/list", "/repository/bind", "/asset/bind"]) {
      const res = await post(path, { team_id: TEAM_A, name: "x" }, null);
      expect(res.status, path).toBe(400);
    }
  });

  it("requires team_id on create/list", async () => {
    expect((await post("/create", { name: "C" })).status).toBe(400);
    expect((await post("/list", {})).status).toBe(400);
    expect((await post("/repository/create", { name: "P" })).status).toBe(400);
  });

  it("requires a non-empty name on create", async () => {
    expect((await post("/create", { team_id: TEAM_A, name: "   " })).status).toBe(400);
    expect((await post("/create", { team_id: TEAM_A, name: 42 })).status).toBe(400);
    expect((await post("/create", { team_id: TEAM_A, name: "x".repeat(201) })).status).toBe(400);
  });

  it("rejects malformed ids before touching the store", async () => {
    expect((await post("/get", { workspace_id: "../etc/passwd" })).status).toBe(400);
    expect((await post("/repository/get", { repository_id: "" })).status).toBe(400);
  });
});

describe("workspace endpoints", () => {
  it("creates (201), re-creates idempotently (200) and reads back", async () => {
    const first = await post("/create", { team_id: TEAM_A, name: "RAG Related Work", description: "ten works" });
    expect(first.status).toBe(201);
    const created = await json(first);
    expect(created.data.workspace_id).toMatch(/^ws-[0-9a-z]{8}$/);
    expect(created.data.description).toBe("ten works");

    const second = await post("/create", { team_id: TEAM_A, name: "RAG Related Work" });
    expect(second.status).toBe(200);
    expect((await json(second)).data.workspace_id).toBe(created.data.workspace_id);

    const got = await json(await post("/get", { workspace_id: created.data.workspace_id }));
    expect(got.code).toBe(0);
    expect(got.data.repository_count).toBe(0);
    expect(got.data.repositories).toEqual([]);
  });

  it("lists workspaces of a team with a total, scoped to that team", async () => {
    await createWorkspace("A");
    await createWorkspace("B");
    await createWorkspace("OtherTeam", TEAM_B);

    const body = await json(await post("/list", { team_id: TEAM_A }));
    expect(body.data.total).toBe(2);
    // Insertion order is NOT the contract: the store orders by (created_at,
    // workspace_id), and two workspaces created in the same millisecond fall through to
    // the random id. Assert the contract that actually holds — team scoping, plus a
    // stable order across repeated reads.
    expect(body.data.items.map((i: any) => i.name).sort()).toEqual(["A", "B"]);

    const again = await json(await post("/list", { team_id: TEAM_A }));
    expect(again.data.items.map((i: any) => i.workspace_id)).toEqual(
      body.data.items.map((i: any) => i.workspace_id),
    );
  });

  it("updates and 409s on a name collision", async () => {
    const a = await createWorkspace("A");
    await createWorkspace("B");

    const ok = await json(await post("/update", { workspace_id: a, name: "A2", description: "d" }));
    expect(ok.data.name).toBe("A2");
    expect(ok.data.description).toBe("d");

    const conflict = await post("/update", { workspace_id: a, name: "B" });
    expect(conflict.status).toBe(409);
  });

  it("404s for another tenant's workspace on get/update/delete", async () => {
    const id = await createWorkspace("Private");
    expect((await post("/get", { workspace_id: id }, SERVICE_B)).status).toBe(404);
    expect((await post("/update", { workspace_id: id, name: "x" }, SERVICE_B)).status).toBe(404);
    expect((await post("/delete", { workspace_id: id }, SERVICE_B)).status).toBe(404);
    // Untouched for the real owner.
    expect((await post("/get", { workspace_id: id })).status).toBe(200);
  });
});

describe("repository endpoints", () => {
  it("creates a repository with arrays and reads it back", async () => {
    const res = await post("/repository/create", {
      team_id: TEAM_A,
      name: "LightRAG",
      repository_urls: ["https://example.com/lightrag"],
      tags: ["rag"],
    });
    expect(res.status).toBe(201);
    const created = await json(res);
    expect(created.data.repository_id).toMatch(/^repo-[0-9a-z]{8}$/);

    const got = await json(await post("/repository/get", { repository_id: created.data.repository_id }));
    expect(got.data.repository_urls).toEqual(["https://example.com/lightrag"]);
    expect(got.data.tags).toEqual(["rag"]);
    expect(got.data.assets).toEqual([]);
    expect(got.data.workspace_ids).toEqual([]);
  });

  it("rejects malformed array fields", async () => {
    expect((await post("/repository/create", { team_id: TEAM_A, name: "P", tags: "rag" })).status).toBe(400);
    expect((await post("/repository/create", { team_id: TEAM_A, name: "P", repository_urls: [1, 2] })).status).toBe(400);
  });

  it("lists more than ten repositories for a team", async () => {
    for (let i = 0; i < 25; i++) await createRepository(`P${String(i).padStart(2, "0")}`);
    const body = await json(await post("/repository/list", { team_id: TEAM_A, limit: 100 }));
    expect(body.data.total).toBe(25);
    expect(body.data.items).toHaveLength(25);
  });

  it("lists a workspace's repositories without needing team_id", async () => {
    const workspaceId = await createWorkspace("C");
    const p1 = await createRepository("P1");
    const p2 = await createRepository("P2");
    await post("/repository/bind", { team_id: TEAM_A, workspace_id: workspaceId, repository_id: p1 });
    await post("/repository/bind", { team_id: TEAM_A, workspace_id: workspaceId, repository_id: p2 });

    const body = await json(await post("/repository/list", { workspace_id: workspaceId }));
    expect(body.data.total).toBe(2);
    expect(body.data.workspace.workspace_id).toBe(workspaceId);
    expect(body.data.items.map((i: any) => i.name)).toEqual(["P1", "P2"]);
  });

  it("requires either workspace_id or team_id on repository/list", async () => {
    expect((await post("/repository/list", {})).status).toBe(400);
  });
});

describe("binding endpoints", () => {
  it("binds ten repositories into a workspace and reports idempotency", async () => {
    const workspaceId = await createWorkspace("RAG Related Work");
    const repositoryIds: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const id = await createRepository(`Repository ${String(i).padStart(2, "0")}`);
      repositoryIds.push(id);
      const res = await post("/repository/bind", { team_id: TEAM_A, workspace_id: workspaceId, repository_id: id });
      expect(res.status).toBe(200);
      expect((await json(res)).data.created).toBe(true);
    }

    const dup = await json(
      await post("/repository/bind", { team_id: TEAM_A, workspace_id: workspaceId, repository_id: repositoryIds[0] }),
    );
    expect(dup.data.created).toBe(false);

    const got = await json(await post("/get", { workspace_id: workspaceId }));
    expect(got.data.repository_count).toBe(10);
  });

  it("404s a cross-team repository bind with a generic message", async () => {
    const workspaceId = await createWorkspace("C");
    const foreignRepository = await createRepository("Foreign", TEAM_B);

    const res = await post("/repository/bind", {
      team_id: TEAM_A,
      workspace_id: workspaceId,
      repository_id: foreignRepository,
    });
    expect(res.status).toBe(404);
    const body = await json(res);
    // Must not leak whether the repository exists.
    expect(body.message).toBe("resource not found");
  });

  it("404s a cross-service bind", async () => {
    const workspaceId = await createWorkspace("C");
    const repositoryId = await createRepository("P");
    expect(
      (await post(
        "/repository/bind",
        { team_id: TEAM_A, workspace_id: workspaceId, repository_id: repositoryId },
        SERVICE_B,
      )).status,
    ).toBe(404);
  });

  it("binds a wiki asset, is idempotent, and surfaces it on repository/get", async () => {
    const repositoryId = await createRepository("LightRAG");
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "paper");

    const first = await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: wiki.wiki_id });
    expect(first.status).toBe(200);
    expect((await json(first)).data.created).toBe(true);
    expect((await json(await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: wiki.wiki_id }))).data.created)
      .toBe(false);

    const got = await json(await post("/repository/get", { repository_id: repositoryId }));
    expect(got.data.assets).toEqual([
      expect.objectContaining({ asset_type: "wiki", asset_id: wiki.wiki_id }),
    ]);
  });

  it("binds several wikis to one repository", async () => {
    const repositoryId = await createRepository("LightRAG");
    for (const name of ["paper", "readme", "docs"]) {
      const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, name);
      expect((await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: wiki.wiki_id })).status).toBe(200);
    }
    const got = await json(await post("/repository/get", { repository_id: repositoryId }));
    expect(got.data.assets).toHaveLength(3);
  });

  it("404s a wiki owned by another team or service", async () => {
    const repositoryId = await createRepository("P");
    const otherTeamWiki = makeWiki(h.assetStore, SERVICE_A, TEAM_B, "w1");
    const otherServiceWiki = makeWiki(h.assetStore, SERVICE_B, TEAM_A, "w2");

    expect((await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: otherTeamWiki.wiki_id })).status).toBe(404);
    expect((await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: otherServiceWiki.wiki_id })).status).toBe(404);
  });

  it("binds a code_graph to a repository alongside its wiki", async () => {
    const repositoryId = await createRepository("P");
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "w-cg");
    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, "auth-service");

    expect((await post("/asset/bind", {
      team_id: TEAM_A, repository_id: repositoryId, asset_type: "wiki", asset_id: wiki.wiki_id,
    })).status).toBe(200);
    const res = await post("/asset/bind", {
      team_id: TEAM_A, repository_id: repositoryId, asset_type: "code_graph", asset_id: cg.code_graph_id,
    });
    expect(res.status).toBe(200);
    expect((await json(res)).data).toMatchObject({ asset_type: "code_graph", created: true });

    const detail = await json(await post("/repository/get", { repository_id: repositoryId }));
    expect(detail.data.assets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ asset_type: "wiki", asset_id: wiki.wiki_id }),
        expect.objectContaining({ asset_type: "code_graph", asset_id: cg.code_graph_id }),
      ]),
    );
  });

  it("404s a cross-team code_graph bind with a generic message", async () => {
    const repositoryId = await createRepository("P");
    const foreign = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_B, "foreign-repo");
    const res = await post("/asset/bind", {
      team_id: TEAM_A, repository_id: repositoryId, asset_type: "code_graph", asset_id: foreign.code_graph_id,
    });
    expect(res.status).toBe(404);
    expect((await json(res)).message).toBe("resource not found");
  });

  it("400s an asset_type outside the bindable set", async () => {
    const repositoryId = await createRepository("P");
    const res = await post("/asset/bind", {
      team_id: TEAM_A, repository_id: repositoryId, asset_type: "vector_db", asset_id: "wiki-11111111",
    });
    expect(res.status).toBe(400);
    expect((await json(res)).message).toMatch(/not a bindable asset type/);
  });

  it("unbinds a code_graph without deleting the underlying asset", async () => {
    const repositoryId = await createRepository("P");
    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, "auth-service");
    await post("/asset/bind", {
      team_id: TEAM_A, repository_id: repositoryId, asset_type: "code_graph", asset_id: cg.code_graph_id,
    });

    const res = await post("/asset/unbind", {
      team_id: TEAM_A, repository_id: repositoryId, asset_type: "code_graph", asset_id: cg.code_graph_id,
    });
    expect((await json(res)).data.removed).toBe(true);
    expect(h.assetStore.getCodeGraphById(SERVICE_A, cg.code_graph_id)).not.toBeNull();
  });

  it("unbinds a repository without deleting it", async () => {
    const workspaceId = await createWorkspace("C");
    const repositoryId = await createRepository("P");
    await post("/repository/bind", { team_id: TEAM_A, workspace_id: workspaceId, repository_id: repositoryId });

    const res = await post("/repository/unbind", { team_id: TEAM_A, workspace_id: workspaceId, repository_id: repositoryId });
    expect((await json(res)).data.removed).toBe(true);
    expect((await json(await post("/get", { workspace_id: workspaceId }))).data.repository_count).toBe(0);
    expect((await post("/repository/get", { repository_id: repositoryId })).status).toBe(200);
  });
});

describe("deletion keeps the underlying wiki assets", () => {
  it("delete workspace → repositories and wikis survive", async () => {
    const workspaceId = await createWorkspace("C");
    const repositoryId = await createRepository("P");
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    await post("/repository/bind", { team_id: TEAM_A, workspace_id: workspaceId, repository_id: repositoryId });
    await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: wiki.wiki_id });

    expect((await post("/delete", { workspace_id: workspaceId })).status).toBe(200);
    expect((await post("/get", { workspace_id: workspaceId })).status).toBe(404);
    expect((await post("/repository/get", { repository_id: repositoryId })).status).toBe(200);
    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();
  });

  it("delete repository → wiki survives and can still be re-bound elsewhere", async () => {
    const repositoryId = await createRepository("P");
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: wiki.wiki_id });

    expect((await post("/repository/delete", { repository_id: repositoryId })).status).toBe(200);
    expect((await post("/repository/get", { repository_id: repositoryId })).status).toBe(404);
    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();

    const other = await createRepository("Other");
    expect((await post("/asset/bind", { team_id: TEAM_A, repository_id: other, asset_id: wiki.wiki_id })).status).toBe(200);
  });
});
