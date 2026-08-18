/**
 * Knowledge entity support for `type: "workspace"`.
 *
 * The Proxy renders `<knowledge_tools>` from the entity rows it gets back from
 * `/v3/knowledge/list` by ids, so a Collection that cannot be stored or listed as a
 * knowledge entity is invisible to an Agent no matter how the meta asset is bound.
 *
 * Runs against the real SQLite VectorStore (dimensions=0 → no vec0 tables needed).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { VectorStore } from "./sqlite.js";
import { knowledgeTypeSchema, knowledgeCreateRequestSchema } from "../../gateway/knowledge-schemas.js";
import type { KnowledgeEntity } from "./types.js";

const TEAM = "team-pc";
const SERVICE_URL = "http://127.0.0.1:8421/v3";

let dir: string;
let store: VectorStore;

function collectionInput(over: Partial<KnowledgeEntity> = {}) {
  return {
    knowledge_id: over.knowledge_id ?? "ws-4a7b2c31",
    type: "workspace" as const,
    service_url: SERVICE_URL,
    name: over.name ?? "RAG Related Work",
    summary: over.summary ?? "ten related RAG projects",
    team_id: over.team_id ?? TEAM,
    user_id: over.user_id ?? "usr-1",
  };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "core-ws-knowledge-"));
  store = new VectorStore(join(dir, "vectors.db"), 0);
  await store.init();
});

afterEach(async () => {
  try { await store.close(); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("knowledge type schema", () => {
  it("accepts workspace alongside the existing types", () => {
    expect(knowledgeTypeSchema.safeParse("workspace").success).toBe(true);
    expect(knowledgeTypeSchema.safeParse("wiki").success).toBe(true);
    expect(knowledgeTypeSchema.safeParse("code-graph").success).toBe(true);
  });

  it("still rejects an unknown type", () => {
    // The retired prototype spellings must not resolve any more.
    expect(knowledgeTypeSchema.safeParse("project-collection").success).toBe(false);
    expect(knowledgeTypeSchema.safeParse("project_collection").success).toBe(false);
    expect(knowledgeTypeSchema.safeParse("Workspace").success).toBe(false);
  });

  it("validates a full create request for a collection", () => {
    const parsed = knowledgeCreateRequestSchema.safeParse(collectionInput());
    expect(parsed.success).toBe(true);
  });

  it("rejects a create request with a non-URL service_url", () => {
    const parsed = knowledgeCreateRequestSchema.safeParse({ ...collectionInput(), service_url: "not-a-url" });
    expect(parsed.success).toBe(false);
  });
});

describe("knowledge entity CRUD for a collection", () => {
  it("creates and reads back a workspace entity", async () => {
    const created = await store.createKnowledge!(collectionInput());
    expect(created.knowledge_id).toBe("ws-4a7b2c31");
    expect(created.type).toBe("workspace");
    expect(created.service_url).toBe(SERVICE_URL);
    expect(created.name).toBe("RAG Related Work");

    const got = await store.getKnowledge!("ws-4a7b2c31");
    expect(got?.type).toBe("workspace");
    expect(got?.summary).toBe("ten related RAG projects");
  });

  it("updates name / summary / service_url", async () => {
    await store.createKnowledge!(collectionInput());
    const updated = await store.updateKnowledge!("ws-4a7b2c31", {
      name: "Renamed",
      summary: "updated summary",
      service_url: "http://other:8421/v3",
    });
    expect(updated?.name).toBe("Renamed");
    expect(updated?.summary).toBe("updated summary");
    expect(updated?.service_url).toBe("http://other:8421/v3");
    // Type survives an update — it is not silently coerced back to wiki.
    expect(updated?.type).toBe("workspace");
  });

  it("lists by type without picking up wikis", async () => {
    await store.createKnowledge!(collectionInput());
    await store.createKnowledge!({
      knowledge_id: "wiki-11111111",
      type: "wiki",
      service_url: SERVICE_URL,
      name: "A wiki",
      summary: null,
      team_id: TEAM,
      user_id: "usr-1",
    });

    const collections = await store.listKnowledge!({ team_id: TEAM, type: "workspace" });
    expect(collections.items).toHaveLength(1);
    expect(collections.items[0].knowledge_id).toBe("ws-4a7b2c31");

    const wikis = await store.listKnowledge!({ team_id: TEAM, type: "wiki" });
    expect(wikis.items).toHaveLength(1);
    expect(wikis.items[0].knowledge_id).toBe("wiki-11111111");

    const all = await store.listKnowledge!({ team_id: TEAM });
    expect(all.items).toHaveLength(2);
  });

  it("resolves by knowledge_ids — the path the Proxy uses per agent", async () => {
    await store.createKnowledge!(collectionInput());
    await store.createKnowledge!({
      knowledge_id: "wiki-11111111",
      type: "wiki",
      service_url: SERVICE_URL,
      name: "A wiki",
      summary: null,
      team_id: TEAM,
      user_id: "usr-1",
    });

    const byIds = await store.listKnowledge!({ team_id: TEAM, knowledge_ids: ["ws-4a7b2c31"] });
    expect(byIds.items).toHaveLength(1);
    const item = byIds.items[0];
    // Everything renderKnowledgeToolsBlock needs must come back.
    expect(item.type).toBe("workspace");
    expect(item.knowledge_id).toBe("ws-4a7b2c31");
    expect(item.service_url).toBe(SERVICE_URL);
    expect(item.name).toBe("RAG Related Work");
    expect(item.summary).toBe("ten related RAG projects");

    const mixed = await store.listKnowledge!({ team_id: TEAM, knowledge_ids: ["ws-4a7b2c31", "wiki-11111111"] });
    expect(mixed.items).toHaveLength(2);
  });

  it("scopes by team", async () => {
    await store.createKnowledge!(collectionInput());
    const otherTeam = await store.listKnowledge!({ team_id: "team-other", knowledge_ids: ["ws-4a7b2c31"] });
    expect(otherTeam.items).toHaveLength(0);
  });

  it("deletes a collection entity", async () => {
    await store.createKnowledge!(collectionInput());
    const result = await store.deleteKnowledge!(["ws-4a7b2c31"]);
    expect(result.deleted_ids).toContain("ws-4a7b2c31");
    expect(await store.getKnowledge!("ws-4a7b2c31")).toBeNull();
  });
});
