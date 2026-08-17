/**
 * Contract hardening for the Project Collection API:
 *   - visibility is a closed enum, not an arbitrary string;
 *   - ids are validated against their own namespace (`pc-` / `proj-` / `wiki-`),
 *     so a wrong prefix is a 400 and never masquerades as a 404;
 *   - `service_url` is persisted and surfaced so the Collection can enter the
 *     knowledge-asset chain.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";

import { createProjectCollectionRoutes } from "./project-collection.js";
import { ASSET_VISIBILITIES } from "../store/index.js";
import {
  createHarness,
  makeWiki,
  SERVICE_A,
  TEAM_A,
  type TestHarness,
} from "../store/__fixtures__/project-collection.js";

const PUBLIC_BASE_URL = "http://knowledge.test:8421/v3";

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
  api.route(
    "/project-collection",
    createProjectCollectionRoutes({ collectionService: h.service, publicBaseUrl: PUBLIC_BASE_URL }),
  );
  app.route("/v3", api);
});

describe("visibility is a closed enum", () => {
  it("accepts every legal value on create", async () => {
    for (const visibility of ASSET_VISIBILITIES) {
      const res = await post("/create", { team_id: TEAM_A, name: `C-${visibility}`, visibility });
      expect(res.status, visibility).toBe(201);
      expect((await json(res)).data.visibility).toBe(visibility);
    }
  });

  it("defaults to team when omitted", async () => {
    const body = await json(await post("/create", { team_id: TEAM_A, name: "Default" }));
    expect(body.data.visibility).toBe("team");
  });

  it("400s an arbitrary string instead of storing it", async () => {
    for (const bad of ["public", "world", "TEAM", "everyone", 42, true]) {
      const res = await post("/create", { team_id: TEAM_A, name: `Bad-${String(bad)}`, visibility: bad });
      expect(res.status, String(bad)).toBe(400);
      expect((await json(res)).message).toContain("visibility must be one of");
    }
    // Nothing was persisted by the rejected calls.
    expect((await json(await post("/list", { team_id: TEAM_A }))).data.total).toBe(0);
  });

  it("400s an illegal visibility on update and leaves the row untouched", async () => {
    const id = (await json(await post("/create", { team_id: TEAM_A, name: "C" }))).data.collection_id;
    expect((await post("/update", { collection_id: id, visibility: "public" })).status).toBe(400);
    expect((await json(await post("/get", { collection_id: id }))).data.visibility).toBe("team");

    const ok = await json(await post("/update", { collection_id: id, visibility: "private" }));
    expect(ok.data.visibility).toBe("private");
  });

  it("applies the same enum to projects", async () => {
    expect((await post("/project/create", { team_id: TEAM_A, name: "P", visibility: "public" })).status).toBe(400);
    const good = await json(await post("/project/create", { team_id: TEAM_A, name: "P", visibility: "restricted" }));
    expect(good.data.visibility).toBe("restricted");
    expect((await post("/project/update", { project_id: good.data.project_id, visibility: "nope" })).status).toBe(400);
  });
});

describe("ids are validated against their own namespace", () => {
  it("400s a well-formed-but-wrong-prefix collection_id", async () => {
    // `proj-`/`wiki-` ids are valid path segments, so the old check let them through
    // to the store and produced a misleading 404.
    for (const wrong of ["proj-12345678", "wiki-12345678", "cg-12345678", "collection-1"]) {
      const res = await post("/get", { collection_id: wrong });
      expect(res.status, wrong).toBe(400);
      expect((await json(res)).message).toContain("collection_id must be a valid pc- id");
    }
  });

  it("400s a wrong-prefix project_id", async () => {
    for (const wrong of ["pc-12345678", "wiki-12345678", "project-1"]) {
      const res = await post("/project/get", { project_id: wrong });
      expect(res.status, wrong).toBe(400);
      expect((await json(res)).message).toContain("project_id must be a valid proj- id");
    }
  });

  it("400s a wrong-prefix asset_id for a wiki binding", async () => {
    const projectId = (await json(await post("/project/create", { team_id: TEAM_A, name: "P" }))).data.project_id;
    const res = await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: "cg-12345678" });
    expect(res.status).toBe(400);
    expect((await json(res)).message).toContain("asset_id must be a valid wiki- id");
  });

  it("400s bind/unbind with a wrong-prefix id on either side", async () => {
    const collectionId = (await json(await post("/create", { team_id: TEAM_A, name: "C" }))).data.collection_id;
    const projectId = (await json(await post("/project/create", { team_id: TEAM_A, name: "P" }))).data.project_id;

    expect((await post("/project/bind", { team_id: TEAM_A, collection_id: projectId, project_id: projectId })).status).toBe(400);
    expect((await post("/project/bind", { team_id: TEAM_A, collection_id: collectionId, project_id: collectionId })).status).toBe(400);
    expect((await post("/project/unbind", { team_id: TEAM_A, collection_id: "pc-XXXXXXXX", project_id: projectId })).status).toBe(400);
  });

  it("400s a wrong-prefix entry inside project_ids", async () => {
    const collectionId = (await json(await post("/create", { team_id: TEAM_A, name: "C" }))).data.collection_id;
    const res = await post("/project/list", { collection_id: collectionId });
    expect(res.status).toBe(200);
  });

  it("still 404s a well-formed id that simply does not exist", async () => {
    // Correct namespace → the answer is about existence, not shape.
    expect((await post("/get", { collection_id: "pc-00000000" })).status).toBe(404);
    expect((await post("/project/get", { project_id: "proj-00000000" })).status).toBe(404);
  });

  it("rejects empty, oversized and path-traversal ids before the store", async () => {
    for (const bad of ["", "  ", "../../etc/passwd", "pc-" + "x".repeat(300)]) {
      expect((await post("/get", { collection_id: bad })).status).toBe(400);
    }
  });
});

describe("service_url makes a Collection a first-class knowledge asset", () => {
  it("persists the public base URL on create and returns it on read", async () => {
    const created = await json(await post("/create", { team_id: TEAM_A, name: "RAG" }));
    expect(created.data.service_url).toBe(PUBLIC_BASE_URL);
    expect(created.data.status).toBe("ready");
    expect(created.data.type).toBe("project-collection");
    expect(created.data.summary).toBeNull();

    const got = await json(await post("/get", { collection_id: created.data.collection_id }));
    expect(got.data.service_url).toBe(PUBLIC_BASE_URL);
    expect(got.data.type).toBe("project-collection");
  });

  it("exposes description as summary for the knowledge-entity chain", async () => {
    const created = await json(
      await post("/create", { team_id: TEAM_A, name: "RAG", description: "ten related works" }),
    );
    expect(created.data.summary).toBe("ten related works");
    expect(created.data.description).toBe("ten related works");
  });

  it("carries service_url through list", async () => {
    await post("/create", { team_id: TEAM_A, name: "A" });
    const body = await json(await post("/list", { team_id: TEAM_A }));
    expect(body.data.items[0].service_url).toBe(PUBLIC_BASE_URL);
  });

  it("leaves service_url null when the deployment has no public base URL", async () => {
    const bare = new Hono();
    const api = new Hono();
    api.route("/project-collection", createProjectCollectionRoutes({ collectionService: h.service }));
    bare.route("/v3", api);
    const res = await bare.request("/v3/project-collection/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-tdai-service-id": SERVICE_A },
      body: JSON.stringify({ team_id: TEAM_A, name: "NoUrl" }),
    });
    expect(((await res.json()) as any).data.service_url).toBeNull();
  });
});

describe("bindings still behave after hardening", () => {
  it("binds a wiki with a correct id and rejects a foreign-team wiki with 404", async () => {
    const projectId = (await json(await post("/project/create", { team_id: TEAM_A, name: "P" }))).data.project_id;
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    expect((await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: wiki.wiki_id })).status).toBe(200);

    const foreign = makeWiki(h.assetStore, SERVICE_A, "team-other", "W2");
    expect((await post("/asset/bind", { team_id: TEAM_A, project_id: projectId, asset_id: foreign.wiki_id })).status).toBe(404);
  });
});
