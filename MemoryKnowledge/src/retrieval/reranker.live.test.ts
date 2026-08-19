/**
 * Global reranker against a REAL LLM provider.
 *
 * Skipped unless `KNOWLEDGE_LIVE_LLM=1`, because it costs money and needs network. It is
 * not a substitute for `reranker.test.ts` — that file pins the failure modes with stubs,
 * deterministically, in CI. This file answers the one question a stub cannot: does a real
 * model, given the real prompt, actually return output this parser accepts, and does it
 * respect the contract we claim it does?
 *
 * Run it with the same credentials the service uses:
 *
 *   cd MemoryKnowledge
 *   set -a; . ../deploy/global-images/.env; set +a
 *   KNOWLEDGE_LIVE_LLM=1 \
 *   LLM_BASE_URL="$MEMORY_LLM_BASE_URL" LLM_API_KEY="$MEMORY_LLM_API_KEY" \
 *   LLM_MODEL="$MEMORY_LLM_MODEL" LLM_PROTOCOL="$MEMORY_LLM_PROTOCOL" \
 *   npx vitest run src/retrieval/reranker.live.test.ts
 */

import { describe, it, expect, beforeAll } from "vitest";

import { LlmEvidenceReranker, type RerankChatFn } from "./reranker.js";
import { resolveWorkspaceRetrievalConfig } from "./config.js";
import { candidateId, type KnowledgeEvidence } from "./evidence.js";
// The SAME provider abstraction wiki ingest uses. A second client would prove nothing
// about the path that actually runs in production.
import { createLlmClient } from "../engines/wiki/ingest-v2/llm.js";

const LIVE = process.env.KNOWLEDGE_LIVE_LLM === "1";
const CONFIG = resolveWorkspaceRetrievalConfig({}).rerank;

/** Distinct, topically separable candidates so a correct ranking is recognisable. */
const SUBJECTS: Array<{ repository: string; title: string; snippet: string }> = [
  { repository: "auth-service", title: "JWT token validation", snippet: "Access tokens are validated against the rotating signing key on every request." },
  { repository: "payment-service", title: "Refund processing", snippet: "Refunds are submitted to the provider and reconciled on settlement." },
  { repository: "inventory-service", title: "Reservation ledger", snippet: "A reservation holds stock for the duration of a checkout." },
  { repository: "notification-service", title: "Email template rendering", snippet: "Templates are rendered per locale before delivery." },
  { repository: "admin-web", title: "Dashboard layout", snippet: "The console renders a grid of operator widgets." },
  { repository: "common-sdk", title: "Retry and backoff policy", snippet: "Requests retry with jittered exponential backoff." },
  { repository: "search-service", title: "Facet computation", snippet: "Facets are computed from the catalogue index at query time." },
  { repository: "shipping-service", title: "Label generation", snippet: "Labels are generated per carrier from the shipment manifest." },
];

function makeCandidates(count: number): KnowledgeEvidence[] {
  return Array.from({ length: count }, (_, i) => {
    const s = SUBJECTS[i % SUBJECTS.length];
    const suffix = i >= SUBJECTS.length ? ` (part ${Math.floor(i / SUBJECTS.length) + 1})` : "";
    return {
      repository_id: `repo-${String(i).padStart(8, "0")}`,
      repository_name: s.repository,
      source_type: "wiki" as const,
      asset_id: `wiki-${String(i).padStart(8, "0")}`,
      title: `${s.title}${suffix}`,
      location: `wiki/concepts/page-${i}.md`,
      snippet: s.snippet,
      repository_score: 1,
      local_rank: (i % 3) + 1,
      raw_score: 5,
      rerank_score: null,
      ranking_score: 0,
      ranking_source: "fallback" as const,
      metadata: { wiki_id: `wiki-${i}`, wiki_name: s.repository, page_ref: "x", page_type: "concept" },
    };
  });
}

let chat: RerankChatFn;
/** Every prompt the reranker sent, so budget claims can be checked against reality. */
let prompts: string[];

beforeAll(() => {
  if (!LIVE) return;
  const client = createLlmClient({
    protocol: (process.env.LLM_PROTOCOL as "openai" | "anthropic") ?? "openai",
    baseUrl: process.env.LLM_BASE_URL ?? "",
    apiKey: process.env.LLM_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "",
    timeoutMs: 120_000,
  });
  prompts = [];
  chat = async (params) => {
    prompts.push(params.prompt);
    return client.chat(params);
  };
});

function reranker(overrides: Partial<typeof CONFIG> = {}) {
  return new LlmEvidenceReranker({
    config: { ...CONFIG, ...overrides },
    resolveChat: () => chat,
  }).forService("live");
}

describe.skipIf(!LIVE)("real LLM reranker", () => {
  it("ranks 5 candidates and puts the on-topic one first", async () => {
    const candidates = makeCandidates(5);
    const ranked = await reranker().rerank({
      query: "how are refunds processed and reconciled?",
      candidates,
      limit: 5,
    });

    expect(ranked).toHaveLength(5);
    expect(ranked[0].ranking_source).toBe("llm");
    expect(ranked[0].repository_name).toBe("payment-service");
    // eslint-disable-next-line no-console
    console.log(
      "  5 candidates →",
      ranked.map((r) => `${r.repository_name}:${r.rerank_score ?? "—"}`).join(", "),
    );
  }, 120_000);

  it("ranks 20 candidates in batches, not one call per candidate", async () => {
    prompts.length = 0;
    const candidates = makeCandidates(20);
    const ranked = await reranker().rerank({
      query: "JWT token validation on every request",
      candidates,
      limit: 20,
    });

    expect(ranked).toHaveLength(20);
    expect(ranked.some((r) => r.ranking_source === "llm")).toBe(true);
    expect(prompts.length).toBeLessThan(candidates.length);
    expect(ranked[0].repository_name).toBe("auth-service");
    // eslint-disable-next-line no-console
    console.log(`  20 candidates → ${prompts.length} LLM call(s), top=${ranked[0].repository_name}`);
  }, 180_000);

  it("handles the configured maximum candidate count", async () => {
    prompts.length = 0;
    const candidates = makeCandidates(CONFIG.maxCandidates);
    const ranked = await reranker().rerank({
      query: "email notification delivery",
      candidates,
      limit: CONFIG.maxCandidates,
    });

    expect(ranked).toHaveLength(CONFIG.maxCandidates);
    expect(ranked.some((r) => r.ranking_source === "llm")).toBe(true);
    // eslint-disable-next-line no-console
    console.log(`  ${CONFIG.maxCandidates} candidates → ${prompts.length} LLM call(s)`);
  }, 300_000);

  it("keeps every prompt inside the configured character budget", async () => {
    prompts.length = 0;
    await reranker().rerank({
      query: "inventory reservation",
      candidates: makeCandidates(CONFIG.maxCandidates),
      limit: CONFIG.maxCandidates,
    });

    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) {
      // The budget bounds the rendered candidates; the query and headers add a little.
      expect(prompt.length).toBeLessThanOrEqual(CONFIG.charBudget + 4_000);
    }
    // eslint-disable-next-line no-console
    console.log(
      `  prompt sizes: ${prompts.map((p) => p.length).join(", ")} (budget ${CONFIG.charBudget})`,
    );
  }, 300_000);

  it("never truncates a snippet beyond the configured cap", async () => {
    prompts.length = 0;
    const long = makeCandidates(3).map((c) => ({ ...c, snippet: "x".repeat(5_000) }));
    await reranker().rerank({ query: "anything", candidates: long, limit: 3 });

    for (const prompt of prompts) {
      for (const line of prompt.split("\n").filter((l) => l.startsWith("snippet: "))) {
        expect(line.length - "snippet: ".length).toBeLessThanOrEqual(CONFIG.snippetChars);
      }
    }
  }, 120_000);

  it("returns a permutation of the input — it cannot invent evidence", async () => {
    const candidates = makeCandidates(8);
    const ranked = await reranker().rerank({
      query: "how does the platform handle retries?",
      candidates,
      limit: 8,
    });

    const key = (e: KnowledgeEvidence) => `${e.repository_id}|${e.asset_id}|${e.location}`;
    expect(ranked.map(key).sort()).toEqual(candidates.map(key).sort());
    // Provenance and verbatim text must survive untouched.
    for (const item of ranked) {
      const original = candidates.find((c) => c.asset_id === item.asset_id)!;
      expect(item.repository_id).toBe(original.repository_id);
      expect(item.repository_name).toBe(original.repository_name);
      expect(item.snippet).toBe(original.snippet);
      expect(item.title).toBe(original.title);
      expect(item.location).toBe(original.location);
    }
  }, 120_000);

  it("addresses candidates by stable id and scores them in range", async () => {
    prompts.length = 0;
    const candidates = makeCandidates(6);
    const ranked = await reranker().rerank({ query: "shipping labels", candidates, limit: 6 });

    for (let i = 0; i < candidates.length; i++) {
      expect(prompts.join("\n")).toContain(`[${candidateId(i)}]`);
    }
    for (const item of ranked.filter((r) => r.ranking_source === "llm")) {
      expect(item.rerank_score).toBeGreaterThanOrEqual(0);
      expect(item.rerank_score).toBeLessThanOrEqual(1);
      expect(item.ranking_score).toBe(item.rerank_score);
    }
  }, 120_000);

  it("falls back rather than failing when the provider is unreachable", async () => {
    const broken = new LlmEvidenceReranker({
      config: CONFIG,
      resolveChat: () =>
        createLlmClient({
          protocol: "openai",
          baseUrl: "http://127.0.0.1:9/unreachable",
          apiKey: "dummy",
          model: "none",
          timeoutMs: 5_000,
        }).chat,
    }).forService("live");

    const candidates = makeCandidates(4);
    const ranked = await broken.rerank({ query: "anything", candidates, limit: 4 });

    expect(ranked).toHaveLength(4);
    expect(ranked.every((r) => r.ranking_source === "fallback")).toBe(true);
    expect(ranked.every((r) => r.rerank_score === null)).toBe(true);
  }, 120_000);

  it("falls back on a timeout shorter than the provider can answer in", async () => {
    const ranked = await reranker({ timeoutMs: 500 }).rerank({
      query: "how are refunds processed?",
      candidates: makeCandidates(20),
      limit: 20,
    });
    expect(ranked).toHaveLength(20);
    expect(ranked.every((r) => r.ranking_source === "fallback")).toBe(true);
  }, 120_000);
});
