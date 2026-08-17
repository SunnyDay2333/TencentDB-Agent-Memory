import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";

import { createProjectCollectionRoutes } from "./project-collection.js";
import {
  createHarness,
  makeWiki,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  TEAM_B,
  type TestHarness,
} from "../store/__fixtures__/project-collection.js";

let h: TestHarness;
let app: Hono;

function post(path: string, body: unknown, serviceId: string | null = SERVICE_A) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (serviceId) headers["x-tdai-service-id"] = serviceId;
  return app.request(`/v3/project-collection${path}`, {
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
  api.route("/project-collection", createProjectCollectionRoutes({ collectionService: h.service }));
  app.route("/v3", api);
});

/** Create a collection over HTTP and return its id. */
async function createCollection(name: string, teamId = TEAM_A, serviceId = SERVICE_A): Promise<string> {
  const res = await post("/create", { team_id: teamId, name }, serviceId);
  const body = await json(res);
  return body.data.collection_id as string;
}

async function createProject(name: string, teamId = TEAM_A, serviceId = SERVICE_A): Promise<string> {
  const res = await post("/project/create", { team_id: teamId, name }, serviceId);
  const body = await json(res);
  return body.data.project_id as string;
}

describe("parameter validation", () => {
  it("requires the service-id header on every endpoint", async () => {
    for (const path of ["/create", "/get", "/list", "/update", "/delete", "/project/create", "/project/list", "/project/bind", "/asset/bind"]) {
      const res = await post(path, { team_id: TEAM_A, name: "x" }, null);
      expect(res.status, path).toBe(400);
    }
  });

  it("requires team_id on create/list", async () => {
    expect((await post("/create", { name: "C" })).status).toBe(400);
    expect((await post("/list", {})).status).toBe(400);
    expect((await post("/project/create", { name: "P" })).status).toBe(400);
  });

  it("requires a non-empty name on create", async () => {
    expect((await post("/create", { team_id: TEAM_A, name: "   " })).status).toBe(400);
    expect((await post("/create", { team_id: TEAM_A, name: 42 })).status).toBe(400);
    expect((await post("/create", { team_id: TEAM_A, name: "x".repeat(201) })).status).toBe(400);
  });

  it("rejects malformed ids before touching the store", async () => {
    expect((await post("/get", { collection_id: "../etc/passwd" })).status).toBe(400);
    expect((await post("/project/get", { project_id: "" })).status).toBe(400);
  });
});

describe("collection endpoints", () => {
  it("creates (201), re-creates idempotently (200) and reads back", async () => {
    const first = await post("/create", { team_id: TEAM_A, name: "RAG Related Work", description: "ten works" });
    expect(first.status).toBe(201);
    const created = await json(first);
    expect(created.data.collection_id).toMatch(/^pc-[0-9a-z]{8}$/);
    expect(created.data.description).toBe("ten works");

    const second = await post("/create", { team_id: TEAM_A, name: "RAG Related Work" });
    expect(second.status).toBe(200);
    expect((await json(second)).data.collection_id).toBe(created.data.collection_id);

    const got = await json(await post("/get", { collection_id: created.data.collection_id }));
    expect(got.code).toBe(0);
    expect(got.data.project_count).toBe(0);
    expect(got.data.projects).toEqual([]);
  });

  it("lists collections of a team with a total", async () => {
    await createCollection("A");
    await createCollection("B");
    await createCollection("OtherTeam", TEAM_B);

    const body = await json(await post("/list", { team_id: TEAM_A }));
    expect(body.data.total).toBe(2);
    expect(body.data.items.map((i: any) => i.name)).toEqual(["A", "B"]);
  });

  it("updates and 409s on a name collision", async () => {
    const a = await createCollection("A");
    await createCollection("B");

    const ok = await json(await post("/update", { collection_id: a, name: "A2", description: "d" }));
    expect(ok.data.name).toBe("A2");
    expect(ok.data.description).toBe("d");

    const conflict = await post("/update", { collection_id: a, name: "B" });
    expect(conflict.status).toBe(409);
  });

  it("404s for another tenant's collection on get/update/delete", async () => {
    const id = await createCollection("Private");
    expect((await post("/get", { collection_id: id }, SERVICE_B)).status).toBe(404);
    expect((await post("/update", { collection_id: id, name: "x" }, SERVICE_B)).status).toBe(404);
    expect((await post("/delete", { collection_id: id }, SERVICE_B)).status).toBe(404);
    // Untouched for the real owner.
    expect((await post("/get", { collection_id: id })).status).toBe(200);
  });
});

describe("project endpoints", () => {
  it("creates a project with arrays and reads it back", async () => {
    const res = await post("/project/create", {
      team_id: TEAM_A,
      name: "LightRAG",
      repository_urls: ["https://example.com/lightrag"],
      tags: ["rag"],
    });
    expect(res.status).toBe(201);
    const created = await json(res);
    expect(created.data.project_id).toMatch(/^proj-[0-9a-z]{8}$/);

    const got = await json(await post("/project/get", { project_id: created.data.project_id }));
    expect(got.data.repository_urls).toEqual(["https://example.com/lightrag"]);
    expect(got.data.tags).toEqual(["rag"]);
    expect(got.data.assets).toEqual([]);
    expect(got.data.collection_ids).toEqual([]);
  });

  it("rejects malformed array fields", async () => {
    expect((await post("/project/create", { team_id: TEAM_A, name: "P", tags: "rag" })).status).toBe(400);
    expect((await post("/project/create", { team_id: TEAM_A, name: "P", repository_urls: [1, 2] })).status).toBe(400);
  });

  it("lists more than ten projects for a team", async () => {
    for (let i = 0; i < 25; i++) await createProject(`P${String(i).padStart(2, "0")}`);
    const body = await json(await post("/project/list", { team_id: TEAM_A, limit: 100 }));
    expect(body.data.total).toBe(25);
    expect(body.data.items).toHaveLength(25);
  });

  it("lists a collection's projects without needing team_id", async () => {
    const collectionId = await createCollection("C");
    const p1 = await createProject("P1");
    const p2 = await createProject("P2");
    await post("/project/bind", { team_id: TEAM_A, collection_id: collectionId, project_id: p1 });
    await post("/project/bind", { team_id: TEAM_A, collection_id: collectionId, project_id: p2 });

    const body = await json(await post("/project/list", { collection_id: collectionId }));
    expect(body.data.total).toBe(2);
    expect(body.data.collection.collection_id).toBe(collectionId);
    expect(body.data.items.map((i: any) => i.name)).toEqual(["P1", "P2"]);
  });

  it("requires either collection_id or team_id on project/list", async () => {
    expect((await post("/project/list", {})).status).toBe(400);
  });
});

describe("binding endpoints", () => {
  it("binds ten projects into a collection and reports idempotency", async () => {
    const collectionId = await createCollection("RAG Related Work");
    const projectIds: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const id = await createProject(`Project ${String(i).padStart(2, "0")}`);
      projectIds.push(id);
      const res = await post("/project/bind", { team_id: TEAM_A, collection_id: collectionId, project_id: id });
      expect(res.status).toBe(200);
      expect((await json(res)).data.created).toBe(true);
    }

    const dup = await json(
      await post("/project/bind", { team_id: TEAM_A, collection_id: collectionId, project_id: projectIds[0] }),
    );
    expect(dup.data.created).toBe(false);

    const got = await json(await post("/get", { collection_id: collectionId }));
    expect(got.data.project_count).toBe(10);
  });

  it("404s a cross-team project bind with a generic message", async () => {
    const collectionId = await createCollection("C");
    const foreignProject = await createProject("Foreign", TEAM_B);

    const res = await post("/project/bind", {
      team_id: TEAM_A,
      collection_id: collectionId,
      project_id: foreignProject,
    });
    expect(res.status).toBe(404);
    const body = await json(res);
    // Must not leak whether the project exists.
    expect(body.message).toBe("resource not found");
  });

  it("404s a cross-service bind", async () => {
    const collectionId = await createCollection("C");
    const projectId = await createProject("P");
    expect(
      (await post(
        "/project/bind",
        { team_id: TEAM_A, collection_id: collectionId, project_id: projectId },
        SERVICE_B,
      )).status,
    ).toBe(404);
  });

  it("binds a wiki asset, is idempotent, and surfaces it on project/get", async () => {
    const projectId = await createProject("LightRAG");
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "paper");

    const first = await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: wiki.wiki_id });
    expect(first.status).toBe(200);
    expect((await json(first)).data.created).toBe(true);
    expect((await json(await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: wiki.wiki_id }))).data.created)
      .toBe(false);

    const got = await json(await post("/project/get", { project_id: projectId }));
    expect(got.data.assets).toEqual([
      expect.objectContaining({ asset_type: "wiki", asset_id: wiki.wiki_id }),
    ]);
  });

  it("binds several wikis to one project", async () => {
    const projectId = await createProject("LightRAG");
    for (const name of ["paper", "readme", "docs"]) {
      const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, name);
      expect((await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: wiki.wiki_id })).status).toBe(200);
    }
    const got = await json(await post("/project/get", { project_id: projectId }));
    expect(got.data.assets).toHaveLength(3);
  });

  it("404s a wiki owned by another team or service", async () => {
    const projectId = await createProject("P");
    const otherTeamWiki = makeWiki(h.assetStore, SERVICE_A, TEAM_B, "w1");
    const otherServiceWiki = makeWiki(h.assetStore, SERVICE_B, TEAM_A, "w2");

    expect((await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: otherTeamWiki.wiki_id })).status).toBe(404);
    expect((await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: otherServiceWiki.wiki_id })).status).toBe(404);
  });

  it("400s a code_graph binding — the type is reserved for a later phase", async () => {
    const projectId = await createProject("P");
    const res = await post("/asset/bind", {
      team_id: TEAM_A,
      project_id: projectId,
      asset_type: "code_graph",
      asset_id: "cg-abcdefgh",
    });
    expect(res.status).toBe(400);
    expect((await json(res)).message).toMatch(/not bindable yet/);
  });

  it("unbinds a project without deleting it", async () => {
    const collectionId = await createCollection("C");
    const projectId = await createProject("P");
    await post("/project/bind", { team_id: TEAM_A, collection_id: collectionId, project_id: projectId });

    const res = await post("/project/unbind", { team_id: TEAM_A, collection_id: collectionId, project_id: projectId });
    expect((await json(res)).data.removed).toBe(true);
    expect((await json(await post("/get", { collection_id: collectionId }))).data.project_count).toBe(0);
    expect((await post("/project/get", { project_id: projectId })).status).toBe(200);
  });
});

describe("deletion keeps the underlying wiki assets", () => {
  it("delete collection → projects and wikis survive", async () => {
    const collectionId = await createCollection("C");
    const projectId = await createProject("P");
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    await post("/project/bind", { team_id: TEAM_A, collection_id: collectionId, project_id: projectId });
    await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: wiki.wiki_id });

    expect((await post("/delete", { collection_id: collectionId })).status).toBe(200);
    expect((await post("/get", { collection_id: collectionId })).status).toBe(404);
    expect((await post("/project/get", { project_id: projectId })).status).toBe(200);
    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();
  });

  it("delete project → wiki survives and can still be re-bound elsewhere", async () => {
    const projectId = await createProject("P");
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: wiki.wiki_id });

    expect((await post("/project/delete", { project_id: projectId })).status).toBe(200);
    expect((await post("/project/get", { project_id: projectId })).status).toBe(404);
    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();

    const other = await createProject("Other");
    expect((await post("/asset/bind", { team_id: TEAM_A, project_id: other, asset_id: wiki.wiki_id })).status).toBe(200);
  });
});
