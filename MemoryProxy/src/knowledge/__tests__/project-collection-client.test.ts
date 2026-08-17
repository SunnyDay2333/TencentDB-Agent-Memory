/**
 * CoreKnowledgeClient must let `project_collection` through the fixed-asset filter.
 *
 * The filter is what turns an Agent's meta bindings into knowledge ids; if it drops
 * the new asset type, the binding exists in the kernel but the Proxy never looks the
 * collection up and nothing reaches the prompt.
 */

import { describe, it, expect, vi } from "vitest";

import { CoreKnowledgeClient } from "../core-client.js";

const CONFIG = {
  endpoint: "http://kernel:8420",
  serviceToken: "svc-token",
  serviceId: "mem-1",
  timeoutMs: 5000,
};

function jsonResponse(data: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ code: 0, message: "ok", data }),
    text: async () => JSON.stringify({ code: 0, data }),
  } as unknown as Response;
}

describe("listAgentKnowledgeIds filter", () => {
  it("keeps wiki, code-graph AND project collection bindings", async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        items: [
          { asset_id: "wiki-11111111", asset_type: "llm_wiki" },
          { asset_id: "cg-22222222", asset_type: "code_graph" },
          { asset_id: "pc-33333333", asset_type: "project_collection" },
          { asset_id: "skl-44444444", asset_type: "skill" },
          { asset_id: "chat_memory-x", asset_type: "chat_memory" },
        ],
        total: 5,
      }),
    );
    const client = new CoreKnowledgeClient(CONFIG, fetcher as unknown as typeof fetch);

    const ids = await client.listAgentKnowledgeIds("agt-1", "uk-1");
    expect(ids).toContain("pc-33333333");
    expect(ids).toContain("wiki-11111111");
    expect(ids).toContain("cg-22222222");
    // Non-knowledge asset types stay out.
    expect(ids).not.toContain("skl-44444444");
    expect(ids).not.toContain("chat_memory-x");
  });

  it("returns [] without a caller user key rather than falling back to team scope", async () => {
    const fetcher = vi.fn();
    const client = new CoreKnowledgeClient(CONFIG, fetcher as unknown as typeof fetch);
    await expect(client.listAgentKnowledgeIds("agt-1", "")).resolves.toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("listKnowledgeByIds", () => {
  it("returns a project-collection entity with every field the renderer needs", async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        items: [
          {
            knowledge_id: "pc-33333333",
            type: "project-collection",
            service_url: "http://127.0.0.1:8421/v3",
            name: "RAG Related Work",
            summary: "ten related RAG projects",
            team_id: "team-a",
            user_id: "usr-1",
            created_at: "",
            updated_at: "",
          },
        ],
        total: 1,
      }),
    );
    const client = new CoreKnowledgeClient(CONFIG, fetcher as unknown as typeof fetch);

    const items = await client.listKnowledgeByIds("team-a", ["pc-33333333"]);
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe("project-collection");
    expect(items[0].service_url).toBe("http://127.0.0.1:8421/v3");
    expect(items[0].name).toBe("RAG Related Work");
    expect(items[0].summary).toBe("ten related RAG projects");
  });
});
