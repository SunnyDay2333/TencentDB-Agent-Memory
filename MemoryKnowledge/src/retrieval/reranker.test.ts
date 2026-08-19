/**
 * Global reranking, and — more importantly — what happens when the LLM does not
 * cooperate.
 *
 * A reranker that can fail the whole search is worse than no reranker, so every failure
 * mode here has to degrade to the deterministic ordering: no binding, disabled, invalid
 * JSON, hallucinated ids, out-of-range scores, a thrown error, a timeout.
 */

import { describe, it, expect } from "vitest";

import {
  FallbackEvidenceReranker,
  LlmEvidenceReranker,
  buildRerankBatches,
  parseRerankResponse,
  rankByFallback,
  type RerankChatFn,
} from "./reranker.js";
import { resolveWorkspaceRetrievalConfig } from "./config.js";
import { candidateId, type KnowledgeEvidence } from "./evidence.js";

const RERANK_CONFIG = resolveWorkspaceRetrievalConfig({}).rerank;

function evidence(over: Partial<KnowledgeEvidence> = {}): KnowledgeEvidence {
  return {
    repository_id: "repo-11111111",
    repository_name: "auth-service",
    source_type: "wiki",
    asset_id: "wiki-11111111",
    title: "JWT token validation",
    location: "wiki/concepts/jwt.md",
    snippet: "Tokens are validated against the signing key.",
    repository_score: 1,
    local_rank: 1,
    raw_score: 8.4,
    rerank_score: null,
    ranking_score: 0,
    ranking_source: "fallback",
    metadata: { wiki_id: "wiki-11111111", wiki_name: "Auth", page_ref: "x", page_type: "concept" },
    ...over,
  };
}

/** Three candidates whose fallback order is A, B, C. */
function threeCandidates(): KnowledgeEvidence[] {
  return [
    evidence({ title: "A", repository_score: 10, local_rank: 1 }),
    evidence({ title: "B", repository_score: 5, local_rank: 1, repository_id: "repo-22222222" }),
    evidence({ title: "C", repository_score: 1, local_rank: 3, repository_id: "repo-33333333" }),
  ];
}

describe("deterministic fallback ranking", () => {
  it("blends repository routing score with a local-rank prior", async () => {
    const ranked = await new FallbackEvidenceReranker().rerank({
      query: "q",
      candidates: threeCandidates(),
      limit: 10,
    });
    expect(ranked.map((r) => r.title)).toEqual(["A", "B", "C"]);
  });

  it("never presents itself as a semantic rerank", async () => {
    const ranked = await new FallbackEvidenceReranker().rerank({
      query: "q",
      candidates: threeCandidates(),
      limit: 10,
    });
    for (const item of ranked) {
      expect(item.ranking_source).toBe("fallback");
      expect(item.rerank_score).toBeNull();
      expect(typeof item.ranking_score).toBe("number");
    }
  });

  it("falls back to local rank when every candidate shares a repository score", () => {
    const ranked = rankByFallback([
      evidence({ title: "third", local_rank: 3, repository_score: 5 }),
      evidence({ title: "first", local_rank: 1, repository_score: 5 }),
      evidence({ title: "second", local_rank: 2, repository_score: 5 }),
    ]);
    expect(ranked.map((r) => r.title)).toEqual(["first", "second", "third"]);
  });

  it("is stable: equal scores keep input order", () => {
    const same = [evidence({ title: "x" }), evidence({ title: "y" }), evidence({ title: "z" })];
    expect(rankByFallback(same).map((r) => r.title)).toEqual(["x", "y", "z"]);
    expect(rankByFallback(same).map((r) => r.title)).toEqual(rankByFallback(same).map((r) => r.title));
  });

  it("treats a missing repository score as zero rather than crashing", () => {
    const ranked = rankByFallback([
      evidence({ title: "scored", repository_score: 4 }),
      evidence({ title: "unscored", repository_score: null }),
    ]);
    expect(ranked.map((r) => r.title)).toEqual(["scored", "unscored"]);
  });
});

describe("parseRerankResponse", () => {
  const ids = new Set(["c1", "c2", "c3"]);

  it("accepts the documented shape", () => {
    expect(parseRerankResponse('{"rankings":[{"id":"c2","score":0.9}]}', ids)).toEqual([
      { id: "c2", score: 0.9 },
    ]);
  });

  it("tolerates a fenced block and surrounding prose", () => {
    const reply = 'Sure!\n```json\n{"rankings":[{"id":"c1","score":0.5}]}\n```\nHope that helps.';
    expect(parseRerankResponse(reply, ids)).toEqual([{ id: "c1", score: 0.5 }]);
  });

  it("drops ids the model invented", () => {
    const reply = '{"rankings":[{"id":"c1","score":0.5},{"id":"c99","score":1}]}';
    expect(parseRerankResponse(reply, ids)).toEqual([{ id: "c1", score: 0.5 }]);
  });

  it("drops non-numeric and out-of-range scores instead of coercing them", () => {
    const reply =
      '{"rankings":[{"id":"c1","score":"high"},{"id":"c2","score":1.5},{"id":"c3","score":-1}]}';
    expect(parseRerankResponse(reply, ids)).toEqual([]);
  });

  it("keeps the first entry when an id is repeated", () => {
    const reply = '{"rankings":[{"id":"c1","score":0.9},{"id":"c1","score":0.1}]}';
    expect(parseRerankResponse(reply, ids)).toEqual([{ id: "c1", score: 0.9 }]);
  });

  it("returns nothing for junk", () => {
    for (const junk of ["", "not json", "{}", '{"rankings":"nope"}', "[1,2,3]"]) {
      expect(parseRerankResponse(junk, ids)).toEqual([]);
    }
  });
});

describe("batching", () => {
  it("batches candidates instead of calling once per candidate", () => {
    const rendered = Array.from({ length: 70 }, () => "x".repeat(100));
    const batches = buildRerankBatches(rendered, 30, 1_000_000);
    expect(batches).toHaveLength(3);
    expect(batches.flat()).toHaveLength(70);
  });

  it("splits on the character budget as well as the count", () => {
    const rendered = Array.from({ length: 10 }, () => "x".repeat(1_000));
    const batches = buildRerankBatches(rendered, 100, 2_500);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      const chars = batch.reduce((n, i) => n + rendered[i].length, 0);
      expect(chars).toBeLessThanOrEqual(3_000);
    }
  });

  it("gives an oversized candidate its own batch rather than dropping it", () => {
    const rendered = ["x".repeat(50_000), "y"];
    const batches = buildRerankBatches(rendered, 10, 1_000);
    expect(batches.flat()).toEqual([0, 1]);
  });
});

describe("code evidence", () => {
  function codeEvidence(over: Partial<KnowledgeEvidence> = {}): KnowledgeEvidence {
    return evidence({
      source_type: "code_graph",
      asset_id: "cg-11111111",
      title: "AuthService::login",
      location: "src/auth.ts#login:19-21",
      snippet: "login(user: string): Token | null",
      metadata: {
        code_graph_id: "cg-11111111",
        symbol: "login",
        symbol_type: "method",
        qualified_name: "AuthService::login",
        file: "src/auth.ts",
        line: 19,
        signature: "(user: string): Token | null",
        operation: "search",
        scope: "repository",
      },
      ...over,
    });
  }

  it("renders a code candidate with its symbol, kind and file", async () => {
    const prompts: string[] = [];
    const chat: RerankChatFn = async ({ prompt }) => {
      prompts.push(prompt);
      return '{"rankings":[{"id":"c1","score":0.9}]}';
    };
    await new LlmEvidenceReranker({ config: RERANK_CONFIG, resolveChat: () => chat })
      .forService("mem-a")
      .rerank({ query: "who logs a user in", candidates: [codeEvidence()], limit: 5 });

    const prompt = prompts[0];
    expect(prompt).toContain("kind: code method");
    expect(prompt).toContain("symbol: AuthService::login");
    expect(prompt).toContain("file: src/auth.ts:19");
    expect(prompt).toContain("signature: (user: string): Token | null");
  });

  it("ranks mixed wiki and code candidates in one call", async () => {
    const chat: RerankChatFn = async () =>
      '{"rankings":[{"id":"c1","score":0.4},{"id":"c2","score":0.95}]}';
    const ranked = await new LlmEvidenceReranker({ config: RERANK_CONFIG, resolveChat: () => chat })
      .forService("mem-a")
      .rerank({
        query: "how is login implemented",
        candidates: [evidence({ title: "Login docs" }), codeEvidence()],
        limit: 5,
      });

    expect(ranked[0].source_type).toBe("code_graph");
    expect(ranked.every((r) => r.ranking_source === "llm")).toBe(true);
  });

  it("never lets the model rewrite provenance", async () => {
    const chat: RerankChatFn = async () => '{"rankings":[{"id":"c1","score":1}]}';
    const input = codeEvidence();
    const [out] = await new LlmEvidenceReranker({ config: RERANK_CONFIG, resolveChat: () => chat })
      .forService("mem-a")
      .rerank({ query: "login", candidates: [input], limit: 5 });

    expect(out.repository_id).toBe(input.repository_id);
    expect(out.repository_name).toBe(input.repository_name);
    expect(out.asset_id).toBe(input.asset_id);
    expect(out.location).toBe(input.location);
    expect(out.snippet).toBe(input.snippet);
    expect(out.metadata).toEqual(input.metadata);
    expect((out.metadata as { scope: string }).scope).toBe("repository");
  });

  it("falls back deterministically for code just like for wiki", async () => {
    const ranked = await new LlmEvidenceReranker({
      config: RERANK_CONFIG,
      resolveChat: () => async () => "not json",
    })
      .forService("mem-a")
      .rerank({ query: "login", candidates: [codeEvidence(), codeEvidence({ local_rank: 3 })], limit: 5 });

    expect(ranked.every((r) => r.ranking_source === "fallback")).toBe(true);
    expect(ranked.every((r) => r.rerank_score === null)).toBe(true);
  });

  it("tells the model not to reassign a repository", async () => {
    const prompts: string[] = [];
    await new LlmEvidenceReranker({
      config: RERANK_CONFIG,
      resolveChat: () => async ({ system }) => {
        prompts.push(system);
        return '{"rankings":[]}';
      },
    })
      .forService("mem-a")
      .rerank({ query: "q", candidates: [codeEvidence()], limit: 5 });

    expect(prompts[0]).toMatch(/Never change which repository/i);
    expect(prompts[0]).toMatch(/never invent a candidate, a page, a symbol, a file/i);
  });
});

describe("LLM reranker", () => {
  const SERVICE = "mem-a";

  function makeReranker(chat: RerankChatFn | null, overrides: Partial<typeof RERANK_CONFIG> = {}) {
    return new LlmEvidenceReranker({
      config: { ...RERANK_CONFIG, ...overrides },
      resolveChat: () => chat,
    }).forService(SERVICE);
  }

  it("uses the model's ordering when it returns valid scores", async () => {
    const chat: RerankChatFn = async () =>
      JSON.stringify({
        rankings: [
          { id: "c1", score: 0.1 },
          { id: "c2", score: 0.2 },
          { id: "c3", score: 0.99 },
        ],
      });
    const ranked = await makeReranker(chat).rerank({
      query: "q",
      candidates: threeCandidates(),
      limit: 10,
    });
    // Fallback order was A,B,C; the model says C is best.
    expect(ranked.map((r) => r.title)).toEqual(["C", "B", "A"]);
    for (const item of ranked) {
      expect(item.ranking_source).toBe("llm");
      expect(item.rerank_score).not.toBeNull();
      expect(item.ranking_score).toBe(item.rerank_score);
    }
  });

  it("sends the query and every candidate, addressed by stable id", async () => {
    const prompts: string[] = [];
    const chat: RerankChatFn = async ({ prompt }) => {
      prompts.push(prompt);
      return '{"rankings":[{"id":"c1","score":1}]}';
    };
    await makeReranker(chat).rerank({ query: "why JWT", candidates: threeCandidates(), limit: 10 });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("why JWT");
    for (let i = 0; i < 3; i++) expect(prompts[0]).toContain(`[${candidateId(i)}]`);
    expect(prompts[0]).toContain("auth-service");
  });

  it("makes one call per batch, not per candidate", async () => {
    let calls = 0;
    const chat: RerankChatFn = async () => {
      calls++;
      return '{"rankings":[]}';
    };
    const many = Array.from({ length: 25 }, (_, i) => evidence({ title: `t${i}` }));
    await makeReranker(chat, { batchSize: 10 }).rerank({ query: "q", candidates: many, limit: 25 });
    expect(calls).toBe(3);
    expect(calls).toBeLessThan(many.length);
  });

  it("falls back when the model returns invalid output", async () => {
    for (const reply of ["not json", "{}", '{"rankings":[{"id":"c99","score":1}]}']) {
      const ranked = await makeReranker(async () => reply).rerank({
        query: "q",
        candidates: threeCandidates(),
        limit: 10,
      });
      expect(ranked.map((r) => r.title)).toEqual(["A", "B", "C"]);
      expect(ranked.every((r) => r.ranking_source === "fallback")).toBe(true);
      expect(ranked.every((r) => r.rerank_score === null)).toBe(true);
    }
  });

  it("falls back when the model throws", async () => {
    const ranked = await makeReranker(async () => {
      throw new Error("upstream 502");
    }).rerank({ query: "q", candidates: threeCandidates(), limit: 10 });
    expect(ranked.map((r) => r.title)).toEqual(["A", "B", "C"]);
    expect(ranked.every((r) => r.ranking_source === "fallback")).toBe(true);
  });

  it("falls back on timeout without failing the search", async () => {
    const chat: RerankChatFn = ({ abortSignal }) =>
      new Promise((_resolve, reject) => {
        abortSignal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const started = Date.now();
    const ranked = await makeReranker(chat, { timeoutMs: 50 }).rerank({
      query: "q",
      candidates: threeCandidates(),
      limit: 10,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(ranked.map((r) => r.title)).toEqual(["A", "B", "C"]);
    expect(ranked.every((r) => r.ranking_source === "fallback")).toBe(true);
  });

  it("falls back when the tenant has no LLM binding", async () => {
    const ranked = await makeReranker(null).rerank({
      query: "q",
      candidates: threeCandidates(),
      limit: 10,
    });
    expect(ranked.every((r) => r.ranking_source === "fallback")).toBe(true);
  });

  it("falls back when reranking is disabled", async () => {
    let called = false;
    const ranked = await makeReranker(
      async () => {
        called = true;
        return '{"rankings":[{"id":"c1","score":1}]}';
      },
      { enabled: false },
    ).rerank({ query: "q", candidates: threeCandidates(), limit: 10 });
    expect(called).toBe(false);
    expect(ranked.every((r) => r.ranking_source === "fallback")).toBe(true);
  });

  it("keeps unscored candidates behind scored ones rather than dropping them", async () => {
    const chat: RerankChatFn = async () => '{"rankings":[{"id":"c3","score":0.9}]}';
    const ranked = await makeReranker(chat).rerank({
      query: "q",
      candidates: threeCandidates(),
      limit: 10,
    });
    expect(ranked).toHaveLength(3);
    expect(ranked[0].title).toBe("C");
    expect(ranked[0].ranking_source).toBe("llm");
    expect(ranked.slice(1).map((r) => r.title)).toEqual(["A", "B"]);
    expect(ranked.slice(1).every((r) => r.ranking_source === "fallback")).toBe(true);
  });

  it("only sends the strongest N candidates to the model", async () => {
    let promptedIds = 0;
    const chat: RerankChatFn = async ({ prompt }) => {
      promptedIds += (prompt.match(/^\[c\d+\]$/gm) ?? []).length;
      return '{"rankings":[]}';
    };
    const many = Array.from({ length: 40 }, (_, i) => evidence({ title: `t${i}` }));
    await makeReranker(chat, { maxCandidates: 5, batchSize: 50 }).rerank({
      query: "q",
      candidates: many,
      limit: 40,
    });
    expect(promptedIds).toBe(5);
  });

  it("never invents evidence — output is a permutation of the input", async () => {
    const chat: RerankChatFn = async () =>
      '{"rankings":[{"id":"c1","score":0.3},{"id":"c2","score":0.8},{"id":"c3","score":0.5}]}';
    const input = threeCandidates();
    const ranked = await makeReranker(chat).rerank({ query: "q", candidates: input, limit: 10 });
    expect(ranked.map((r) => r.title).sort()).toEqual(input.map((r) => r.title).sort());
    for (const item of ranked) {
      const original = input.find((i) => i.title === item.title)!;
      expect(item.snippet).toBe(original.snippet);
      expect(item.location).toBe(original.location);
      expect(item.asset_id).toBe(original.asset_id);
    }
  });

  it("never emits a fusion_score", async () => {
    const chat: RerankChatFn = async () => '{"rankings":[{"id":"c1","score":1}]}';
    const ranked = await makeReranker(chat).rerank({
      query: "q",
      candidates: threeCandidates(),
      limit: 10,
    });
    expect(JSON.stringify(ranked)).not.toContain("fusion_score");
  });
});
