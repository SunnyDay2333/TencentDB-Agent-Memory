/**
 * Project Collection injection into `<knowledge_tools>`.
 *
 * This is the last link in the chain: a collection can be created, registered and
 * bound to an Agent, but unless the Proxy lists it in the system prompt with the
 * right type/id/url, the Agent never discovers it and falls back to looping
 * single-wiki calls (or nothing at all).
 */

import { describe, it, expect } from "vitest";

import {
  renderKnowledgeToolsBlock,
  KnowledgeToolsInjector,
} from "../knowledge-tools-injector.js";
import type { KnowledgeItem } from "../../../knowledge/core-client.js";
import { DEFAULT_ASSET_CAPABILITIES } from "../../../tdai/capabilities.js";
import type { AssetCapabilityFlags } from "../../types.js";

const SERVICE_ID = "mem-1";
const KS_URL = "http://127.0.0.1:8421/v3";

const collection: KnowledgeItem = {
  knowledge_id: "pc-4a7b2c31",
  type: "project-collection",
  service_url: KS_URL,
  name: "RAG Related Work",
  summary: "ten related RAG projects",
  team_id: "team-a",
  user_id: "usr-1",
  created_at: "",
  updated_at: "",
};

const wiki: KnowledgeItem = {
  knowledge_id: "wiki-9c1f2ba0",
  type: "wiki",
  service_url: KS_URL,
  name: "Design Wiki",
  summary: "architecture notes",
  team_id: "team-a",
  user_id: "usr-1",
  created_at: "",
  updated_at: "",
};

const codeGraph: KnowledgeItem = {
  knowledge_id: "cg-7e3d1099",
  type: "code-graph",
  service_url: KS_URL,
  name: "backend",
  summary: "120 files, 3400 symbols",
  team_id: "team-a",
  user_id: "usr-1",
  repo_url: "https://example.com/org/backend.git",
  branch: "main",
  created_at: "",
  updated_at: "",
};

describe("capability flags", () => {
  it("enables project_collection by default", () => {
    expect(DEFAULT_ASSET_CAPABILITIES.project_collection).toBe(true);
  });

  it("keeps the other defaults untouched", () => {
    expect(DEFAULT_ASSET_CAPABILITIES.skill).toBe(true);
    expect(DEFAULT_ASSET_CAPABILITIES.llm_wiki).toBe(true);
    expect(DEFAULT_ASSET_CAPABILITIES.code_graph).toBe(true);
    expect(DEFAULT_ASSET_CAPABILITIES.chat_memory).toBe(true);
  });
});

describe("renderKnowledgeToolsBlock — project collection resource tag", () => {
  it("renders type, id, url, name and about", () => {
    const block = renderKnowledgeToolsBlock([collection], SERVICE_ID)!;
    expect(block).toContain('<knowledge type="project-collection" id="pc-4a7b2c31"');
    expect(block).toContain(`url="${KS_URL}"`);
    expect(block).toContain('name="RAG Related Work"');
    // `about` is how the agent decides whether this collection is relevant.
    expect(block).toContain('about="ten related RAG projects"');
  });

  it("does not give a collection a repo anchor — it has no workspace to match", () => {
    const block = renderKnowledgeToolsBlock([collection], SERVICE_ID)!;
    const tag = block.slice(block.indexOf("<knowledge type=\"project-collection\""));
    const tagEnd = tag.slice(0, tag.indexOf("/>"));
    expect(tagEnd).not.toContain("match=");
    expect(tagEnd).not.toContain("branch=");
  });

  it("bakes the tenant header into the curl examples", () => {
    const block = renderKnowledgeToolsBlock([collection], SERVICE_ID)!;
    expect(block).toContain(`x-tdai-service-id: ${SERVICE_ID}`);
    expect(block).toContain("/tools/list");
    expect(block).toContain("/tools/call");
  });

  it("tells the agent to make ONE cross-project call, not ten single-wiki calls", () => {
    const block = renderKnowledgeToolsBlock([collection], SERVICE_ID)!;
    expect(block).toContain("search_wikis");
    expect(block).toContain("list_projects");
    expect(block).toContain("一次调用");
    expect(block).toContain("不要");
  });

  it("warns that raw_score is not comparable across wikis", () => {
    const block = renderKnowledgeToolsBlock([collection], SERVICE_ID)!;
    expect(block).toContain("fusion_score");
    expect(block).toContain("raw_score");
    expect(block).toContain("partial");
  });

  it("states that management tools are not available to the agent", () => {
    const block = renderKnowledgeToolsBlock([collection], SERVICE_ID)!;
    expect(block).toMatch(/管理动作不对 Agent 开放/);
  });

  it("renders all three resource types together without regression", () => {
    const block = renderKnowledgeToolsBlock([wiki, codeGraph, collection], SERVICE_ID)!;
    expect(block).toContain('<knowledge type="wiki" id="wiki-9c1f2ba0"');
    expect(block).toContain('<knowledge type="code-graph" id="cg-7e3d1099"');
    expect(block).toContain('<knowledge type="project-collection" id="pc-4a7b2c31"');
    // code-graph keeps its anchor; the collection still does not get one.
    expect(block).toContain('match="org/backend"');
  });

  it("returns null when there is nothing to inject", () => {
    expect(renderKnowledgeToolsBlock([], SERVICE_ID)).toBeNull();
  });

  it("escapes a name that would otherwise break the tag", () => {
    const block = renderKnowledgeToolsBlock(
      [{ ...collection, name: 'Rag "quoted" & <odd>' }],
      SERVICE_ID,
    )!;
    expect(block).toContain("&quot;quoted&quot;");
    expect(block).toContain("&amp;");
    expect(block).toContain("&lt;odd&gt;");
  });
});

// ── Injector end-to-end over a stub core client ──

interface StubCalls {
  listAgentKnowledgeIds: Array<{ agentId: string }>;
  listKnowledgeByIds: Array<{ teamId: string; ids: string[] }>;
}

function makeInjector(items: KnowledgeItem[], calls: StubCalls) {
  const client = {
    listAgentKnowledgeIds: async (agentId: string) => {
      calls.listAgentKnowledgeIds.push({ agentId });
      return items.map((i) => i.knowledge_id);
    },
    listKnowledgeByIds: async (teamId: string, ids: string[]) => {
      calls.listKnowledgeByIds.push({ teamId, ids });
      return items.filter((i) => ids.includes(i.knowledge_id));
    },
    listKnowledge: async () => items,
  } as never;
  return new KnowledgeToolsInjector(
    { coreSkill: { endpoint: "http://kernel", serviceToken: "t", serviceId: SERVICE_ID, timeoutMs: 5000 } as never },
    client,
  );
}

function prewarmInput(over: Partial<Record<string, unknown>> = {}) {
  return {
    keyId: "key-1",
    userId: "usr-1",
    agentSource: "claude-code",
    callerUserKey: "uk-1",
    sessionInfo: { team_id: "team-a", agent_id: "agt-1", user_id: "usr-1", space_id: SERVICE_ID },
    ...over,
  } as never;
}

describe("KnowledgeToolsInjector with a bound collection", () => {
  it("resolves the collection per agent and injects it", async () => {
    const calls: StubCalls = { listAgentKnowledgeIds: [], listKnowledgeByIds: [] };
    const blocks = await makeInjector([collection], calls).prewarm(prewarmInput());

    expect(calls.listAgentKnowledgeIds).toHaveLength(1);
    expect(calls.listKnowledgeByIds[0].ids).toEqual(["pc-4a7b2c31"]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].content).toContain('type="project-collection"');
    expect(blocks[0].content).toContain("pc-4a7b2c31");
    // The URL the agent will curl must be the KS base, not the kernel.
    expect(blocks[0].content).toContain(KS_URL);
  });

  it("injects the collection alongside a wiki", async () => {
    const calls: StubCalls = { listAgentKnowledgeIds: [], listKnowledgeByIds: [] };
    const blocks = await makeInjector([wiki, collection], calls).prewarm(prewarmInput());
    expect(blocks[0].content).toContain('id="wiki-9c1f2ba0"');
    expect(blocks[0].content).toContain('id="pc-4a7b2c31"');
  });

  it("omits the collection when the capability is off, keeping the wiki", async () => {
    const caps: AssetCapabilityFlags = { ...DEFAULT_ASSET_CAPABILITIES, project_collection: false };
    const calls: StubCalls = { listAgentKnowledgeIds: [], listKnowledgeByIds: [] };
    const blocks = await makeInjector([wiki, collection], calls).prewarm(
      prewarmInput({ assetCapabilities: caps }),
    );
    expect(blocks[0].content).toContain('id="wiki-9c1f2ba0"');
    expect(blocks[0].content).not.toContain("pc-4a7b2c31");
  });

  it("injects nothing when the only resource is a disabled collection", async () => {
    const caps: AssetCapabilityFlags = { ...DEFAULT_ASSET_CAPABILITIES, project_collection: false };
    const calls: StubCalls = { listAgentKnowledgeIds: [], listKnowledgeByIds: [] };
    const blocks = await makeInjector([collection], calls).prewarm(
      prewarmInput({ assetCapabilities: caps }),
    );
    expect(blocks).toHaveLength(0);
  });

  it("injects nothing when the agent has no binding", async () => {
    const calls: StubCalls = { listAgentKnowledgeIds: [], listKnowledgeByIds: [] };
    const blocks = await makeInjector([], calls).prewarm(prewarmInput());
    expect(blocks).toHaveLength(0);
  });

  it("skips injection entirely without a team", async () => {
    const calls: StubCalls = { listAgentKnowledgeIds: [], listKnowledgeByIds: [] };
    const blocks = await makeInjector([collection], calls).prewarm(
      prewarmInput({ sessionInfo: { team_id: "", agent_id: "agt-1" } }),
    );
    expect(blocks).toHaveLength(0);
  });

  it("degrades to no block when the client throws", async () => {
    const failing = {
      listAgentKnowledgeIds: async () => {
        throw new Error("kernel down");
      },
    } as never;
    const injector = new KnowledgeToolsInjector(
      { coreSkill: { endpoint: "http://kernel", serviceToken: "t", serviceId: SERVICE_ID, timeoutMs: 5000 } as never },
      failing,
    );
    await expect(injector.prewarm(prewarmInput())).resolves.toEqual([]);
  });
});
