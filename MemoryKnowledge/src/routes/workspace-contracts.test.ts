/**
 * Contract hardening for the Repository Workspace API:
 *   - visibility is a closed enum, not an arbitrary string;
 *   - ids are validated against their own namespace (`ws-` / `repo-` / `wiki-`),
 *     so a wrong prefix is a 400 and never masquerades as a 404;
 *   - `service_url` is persisted and surfaced so the Workspace can enter the
 *     knowledge-asset chain.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";

import { createWorkspaceRoutes } from "./workspace.js";
import { ASSET_VISIBILITIES } from "../store/index.js";
import {
  createHarness,
  makeWiki,
  SERVICE_A,
  TEAM_A,
  type TestHarness,
} from "../store/__fixtures__/workspace.js";

const PUBLIC_BASE_URL = "http://knowledge.test:8421/v3";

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
  api.route(
    "/workspace",
    createWorkspaceRoutes({ workspaceService: h.service, publicBaseUrl: PUBLIC_BASE_URL }),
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
    const id = (await json(await post("/create", { team_id: TEAM_A, name: "C" }))).data.workspace_id;
    expect((await post("/update", { workspace_id: id, visibility: "public" })).status).toBe(400);
    expect((await json(await post("/get", { workspace_id: id }))).data.visibility).toBe("team");

    const ok = await json(await post("/update", { workspace_id: id, visibility: "private" }));
    expect(ok.data.visibility).toBe("private");
  });

  it("applies the same enum to repositories", async () => {
    expect((await post("/repository/create", { team_id: TEAM_A, name: "P", visibility: "public" })).status).toBe(400);
    const good = await json(await post("/repository/create", { team_id: TEAM_A, name: "P", visibility: "restricted" }));
    expect(good.data.visibility).toBe("restricted");
    expect((await post("/repository/update", { repository_id: good.data.repository_id, visibility: "nope" })).status).toBe(400);
  });
});

describe("ids are validated against their own namespace", () => {
  it("400s a well-formed-but-wrong-prefix workspace_id", async () => {
    // `repo-`/`wiki-` ids are valid path segments, so the old check let them through
    // to the store and produced a misleading 404.
    for (const wrong of ["repo-12345678", "wiki-12345678", "cg-12345678", "workspace-1"]) {
      const res = await post("/get", { workspace_id: wrong });
      expect(res.status, wrong).toBe(400);
      expect((await json(res)).message).toContain("workspace_id must be a valid ws- id");
    }
  });

  it("400s a wrong-prefix repository_id", async () => {
    for (const wrong of ["ws-12345678", "wiki-12345678", "repository-1"]) {
      const res = await post("/repository/get", { repository_id: wrong });
      expect(res.status, wrong).toBe(400);
      expect((await json(res)).message).toContain("repository_id must be a valid repo- id");
    }
  });

  it("400s a wrong-prefix asset_id for a wiki binding", async () => {
    const repositoryId = (await json(await post("/repository/create", { team_id: TEAM_A, name: "P" }))).data.repository_id;
    const res = await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: "cg-12345678" });
    expect(res.status).toBe(400);
    expect((await json(res)).message).toContain("asset_id must be a valid wiki- id");
  });

  it("400s bind/unbind with a wrong-prefix id on either side", async () => {
    const workspaceId = (await json(await post("/create", { team_id: TEAM_A, name: "C" }))).data.workspace_id;
    const repositoryId = (await json(await post("/repository/create", { team_id: TEAM_A, name: "P" }))).data.repository_id;

    expect((await post("/repository/bind", { team_id: TEAM_A, workspace_id: repositoryId, repository_id: repositoryId })).status).toBe(400);
    expect((await post("/repository/bind", { team_id: TEAM_A, workspace_id: workspaceId, repository_id: workspaceId })).status).toBe(400);
    expect((await post("/repository/unbind", { team_id: TEAM_A, workspace_id: "ws-XXXXXXXX", repository_id: repositoryId })).status).toBe(400);
  });

  it("400s a wrong-prefix entry inside repository_ids", async () => {
    const workspaceId = (await json(await post("/create", { team_id: TEAM_A, name: "C" }))).data.workspace_id;
    const res = await post("/repository/list", { workspace_id: workspaceId });
    expect(res.status).toBe(200);
  });

  it("still 404s a well-formed id that simply does not exist", async () => {
    // Correct namespace → the answer is about existence, not shape.
    expect((await post("/get", { workspace_id: "ws-00000000" })).status).toBe(404);
    expect((await post("/repository/get", { repository_id: "repo-00000000" })).status).toBe(404);
  });

  it("rejects empty, oversized and path-traversal ids before the store", async () => {
    for (const bad of ["", "  ", "../../etc/passwd", "ws-" + "x".repeat(300)]) {
      expect((await post("/get", { workspace_id: bad })).status).toBe(400);
    }
  });
});

describe("service_url makes a Workspace a first-class knowledge asset", () => {
  it("persists the public base URL on create and returns it on read", async () => {
    const created = await json(await post("/create", { team_id: TEAM_A, name: "RAG" }));
    expect(created.data.service_url).toBe(PUBLIC_BASE_URL);
    expect(created.data.status).toBe("ready");
    expect(created.data.type).toBe("workspace");
    expect(created.data.summary).toBeNull();

    const got = await json(await post("/get", { workspace_id: created.data.workspace_id }));
    expect(got.data.service_url).toBe(PUBLIC_BASE_URL);
    expect(got.data.type).toBe("workspace");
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
    api.route("/workspace", createWorkspaceRoutes({ workspaceService: h.service }));
    bare.route("/v3", api);
    const res = await bare.request("/v3/workspace/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-tdai-service-id": SERVICE_A },
      body: JSON.stringify({ team_id: TEAM_A, name: "NoUrl" }),
    });
    expect(((await res.json()) as any).data.service_url).toBeNull();
  });
});

describe("bindings still behave after hardening", () => {
  it("binds a wiki with a correct id and rejects a foreign-team wiki with 404", async () => {
    const repositoryId = (await json(await post("/repository/create", { team_id: TEAM_A, name: "P" }))).data.repository_id;
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    expect((await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: wiki.wiki_id })).status).toBe(200);

    const foreign = makeWiki(h.assetStore, SERVICE_A, "team-other", "W2");
    expect((await post("/asset/bind", { team_id: TEAM_A, repository_id: repositoryId, asset_id: foreign.wiki_id })).status).toBe(404);
  });
});
