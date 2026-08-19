/**
 * Global evidence reranking — the one place candidates from different repositories
 * become comparable.
 *
 * Why anything is needed here at all. Each wiki is its own BM25 index, so its scores are
 * computed against its own corpus statistics. Two hits scoring 8.4 in two different wikis
 * are not equally relevant, and no amount of arithmetic on those numbers fixes it
 * (normalising them just makes incomparable numbers look comparable). Rank fusion does
 * not help either: fusion needs the SAME document to appear in several ranked lists, and
 * a page only ever appears in its own wiki's list.
 *
 * So the ordering has to be re-derived from the query and the candidate text. Two
 * implementations:
 *
 *   LlmEvidenceReranker       asks the model to score candidates against the query, in
 *                             batches, with strict JSON, a timeout and a token budget.
 *   FallbackEvidenceReranker  deterministic: repository routing score blended with a
 *                             local-rank prior. No LLM, no network, always available.
 *
 * The fallback is not a degraded reranker pretending to be a real one: it sets
 * `ranking_source: "fallback"` and leaves `rerank_score` null, so a consumer can always
 * tell a semantic judgement from a heuristic ordering.
 */

import { createLogger } from "../logger.js";
import type { RerankConfig } from "./config.js";
import { candidateId, type KnowledgeEvidence } from "./evidence.js";

const log = createLogger("evidence-reranker");

export interface RerankParams {
  query: string;
  candidates: KnowledgeEvidence[];
  limit: number;
}

export interface EvidenceReranker {
  rerank(params: RerankParams): Promise<KnowledgeEvidence[]>;
}

// ═══════════════════════ Deterministic fallback ═══════════════════════

/** Reciprocal-rank prior constant. Damps the difference between adjacent local ranks. */
const LOCAL_RANK_K = 10;
/** Weight of the repository routing signal vs. the local-rank prior. */
const REPOSITORY_WEIGHT = 0.7;
const LOCAL_RANK_WEIGHT = 0.3;

/**
 * Deterministic ranking used whenever the LLM reranker is unavailable, disabled, or
 * fails.
 *
 * `repositoryScore` is min-max normalised ACROSS THIS RESPONSE's candidates, because raw
 * BM25-derived routing scores have no absolute meaning — only their relative order does.
 * When every candidate shares one repository the term is constant and local rank decides,
 * which is the correct degenerate behaviour.
 *
 * This is an ordering heuristic, not a relevance measurement. It is reported as
 * `ranking_source: "fallback"` and never populates `rerank_score`.
 */
export class FallbackEvidenceReranker implements EvidenceReranker {
  async rerank(params: RerankParams): Promise<KnowledgeEvidence[]> {
    return rankByFallback(params.candidates).slice(0, params.limit);
  }
}

export function rankByFallback(candidates: KnowledgeEvidence[]): KnowledgeEvidence[] {
  const scores = candidates.map((c) => c.repository_score ?? 0);
  const min = Math.min(...scores, 0);
  const max = Math.max(...scores, 0);
  const span = max - min;

  const scored = candidates.map((candidate, index) => {
    const normalizedRepository = span > 0 ? ((candidate.repository_score ?? 0) - min) / span : 0;
    const localPrior = LOCAL_RANK_K / (LOCAL_RANK_K + candidate.local_rank - 1);
    const rankingScore =
      REPOSITORY_WEIGHT * normalizedRepository + LOCAL_RANK_WEIGHT * localPrior;
    return { candidate, index, rankingScore };
  });

  // Ties fall through to the input order, which is itself deterministic (repository
  // order, then wiki binding order, then engine order), so equal scores never reorder
  // between two identical requests.
  scored.sort((a, b) => b.rankingScore - a.rankingScore || a.index - b.index);

  return scored.map(({ candidate, rankingScore }) => ({
    ...candidate,
    rerank_score: null,
    ranking_score: rankingScore,
    ranking_source: "fallback" as const,
  }));
}

// ═══════════════════════ LLM reranker ═══════════════════════

/** Minimal LLM surface this module needs. Matches the wiki engine's `LlmClient.chat`. */
export type RerankChatFn = (params: {
  system: string;
  prompt: string;
  abortSignal?: AbortSignal;
  label?: string;
}) => Promise<string>;

export interface LlmEvidenceRerankerOptions {
  /**
   * Resolves the chat function for a tenant, or null when this instance has no usable
   * LLM binding. Returning null is a normal state (not every deployment configures one)
   * and must degrade to the fallback rather than fail the search.
   */
  resolveChat: (serviceId: string) => RerankChatFn | null;
  config: RerankConfig;
  fallback?: EvidenceReranker;
}

const SYSTEM_PROMPT = [
  "You rank search results by how well they answer a user's question.",
  "",
  "You are given a QUERY and a numbered list of CANDIDATES. Each candidate names the",
  "repository it came from and then either a documentation page (wiki, title, location)",
  "or a code symbol (kind, symbol, file, signature), followed by a verbatim snippet.",
  "",
  "Rules:",
  '- Reply with JSON only: {"rankings":[{"id":"c1","score":0.93},...]}. No prose, no markdown fence.',
  "- score is a number from 0 to 1: 1 = directly answers the query, 0 = unrelated.",
  "- Use ONLY the candidate text shown. Never invent a candidate, a page, a symbol, a file or a fact.",
  "- Never change which repository a candidate belongs to; you are ordering them, not editing them.",
  "- Every id you return must be one of the ids given. Do not rename or renumber them.",
  "- Judge each candidate on its own merits; the input order carries no information.",
].join("\n");

interface LlmRanking {
  id: string;
  score: number;
}

/**
 * Parse the model's reply into id→score.
 *
 * Tolerates a fenced block or surrounding prose (weak models add both) by extracting the
 * outermost JSON object, but is strict about content: unknown ids, non-numeric scores and
 * out-of-range values are dropped rather than coerced. A reply that yields nothing usable
 * is a failure, and the caller falls back.
 */
export function parseRerankResponse(text: string, validIds: Set<string>): LlmRanking[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const rankings = (parsed as { rankings?: unknown }).rankings;
  if (!Array.isArray(rankings)) return [];

  const seen = new Set<string>();
  const out: LlmRanking[] = [];
  for (const entry of rankings) {
    if (!entry || typeof entry !== "object") continue;
    const { id, score } = entry as { id?: unknown; score?: unknown };
    if (typeof id !== "string" || !validIds.has(id) || seen.has(id)) continue;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) continue;
    seen.add(id);
    out.push({ id, score });
  }
  return out;
}

/** Render one candidate for the prompt, with its snippet trimmed to the per-item budget. */
function renderCandidate(id: string, evidence: KnowledgeEvidence, snippetChars: number): string {
  const md = evidence.metadata;
  const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
  const snippet = evidence.snippet.slice(0, snippetChars).replace(/\s+/g, " ").trim();

  // Code and wiki candidates describe different things, so they are shown differently: a
  // model judging a symbol needs its kind and file, a model judging a page needs its wiki.
  // Both keep the same envelope fields so ids, provenance and ranking stay uniform.
  const lines = [`[${id}]`, `repository: ${evidence.repository_name}`];
  if (evidence.source_type === "code_graph") {
    const kind = str(md.symbol_type) ?? "symbol";
    lines.push(`kind: code ${kind}`);
    lines.push(`symbol: ${str(md.qualified_name) ?? str(md.symbol) ?? evidence.title}`);
    const file = str(md.file) ?? evidence.location;
    lines.push(`file: ${file}${typeof md.line === "number" ? `:${md.line}` : ""}`);
    const signature = str(md.signature);
    if (signature) lines.push(`signature: ${signature}`);
  } else {
    const wikiName = str(md.wiki_name);
    lines.push(wikiName ? `wiki: ${wikiName}` : `asset: ${evidence.asset_id}`);
    lines.push(`title: ${evidence.title}`);
    lines.push(`location: ${evidence.location}`);
  }
  lines.push(`local_rank: ${evidence.local_rank}`, `snippet: ${snippet}`);
  return lines.join("\n");
}

/**
 * Split candidates into batches that respect BOTH the count cap and the character
 * budget. One LLM call per batch — never one call per candidate, which would multiply
 * latency and cost by the candidate count for no extra signal.
 */
export function buildRerankBatches(
  rendered: string[],
  batchSize: number,
  charBudget: number,
): number[][] {
  const batches: number[][] = [];
  let current: number[] = [];
  let chars = 0;
  rendered.forEach((text, index) => {
    const cost = text.length + 2;
    // A single oversized candidate still gets its own batch rather than being dropped.
    if (current.length > 0 && (current.length >= batchSize || chars + cost > charBudget)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(index);
    chars += cost;
  });
  if (current.length > 0) batches.push(current);
  return batches;
}

export class LlmEvidenceReranker implements EvidenceReranker {
  private readonly resolveChat: (serviceId: string) => RerankChatFn | null;
  private readonly config: RerankConfig;
  private readonly fallback: EvidenceReranker;

  constructor(opts: LlmEvidenceRerankerOptions) {
    this.resolveChat = opts.resolveChat;
    this.config = opts.config;
    this.fallback = opts.fallback ?? new FallbackEvidenceReranker();
  }

  /** Bound to a tenant so `resolveChat` can pick that instance's LLM binding. */
  forService(serviceId: string): EvidenceReranker {
    return { rerank: (params) => this.rerankFor(serviceId, params) };
  }

  async rerank(params: RerankParams): Promise<KnowledgeEvidence[]> {
    return this.fallback.rerank(params);
  }

  private async rerankFor(serviceId: string, params: RerankParams): Promise<KnowledgeEvidence[]> {
    // The fallback ordering is computed first and unconditionally: it is both the
    // degraded path AND the ordering for any candidate the LLM does not score.
    const baseline = rankByFallback(params.candidates);
    if (!this.config.enabled || baseline.length === 0) return baseline.slice(0, params.limit);

    const chat = this.resolveChat(serviceId);
    if (!chat) {
      log.debug(`no LLM binding for ${serviceId}; using deterministic ranking`);
      return baseline.slice(0, params.limit);
    }

    // Only the strongest N candidates are worth an LLM's attention; the rest keep their
    // fallback score and sit behind the scored ones.
    const scoreable = baseline.slice(0, this.config.maxCandidates);
    const tail = baseline.slice(this.config.maxCandidates);

    const rendered = scoreable.map((c, i) =>
      renderCandidate(candidateId(i), c, this.config.snippetChars),
    );
    const batches = buildRerankBatches(rendered, this.config.batchSize, this.config.charBudget);
    const validIds = new Set(scoreable.map((_, i) => candidateId(i)));

    // ONE timeout for the whole step, not per batch: the caller's latency budget is for
    // reranking as a whole, and a partially-reranked response is still usable.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    const scoreById = new Map<string, number>();
    try {
      for (const batch of batches) {
        if (controller.signal.aborted) break;
        const prompt = [
          `QUERY: ${params.query}`,
          "",
          "CANDIDATES:",
          batch.map((i) => rendered[i]).join("\n\n"),
        ].join("\n");
        try {
          const reply = await chat({
            system: SYSTEM_PROMPT,
            prompt,
            abortSignal: controller.signal,
            label: "workspace-rerank",
          });
          for (const { id, score } of parseRerankResponse(reply, validIds)) {
            scoreById.set(id, score);
          }
        } catch (err) {
          // A failing batch loses only its own candidates' semantic scores.
          log.warn(
            `rerank batch failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } finally {
      clearTimeout(timer);
    }

    if (scoreById.size === 0) {
      log.warn("reranker produced no usable scores; using deterministic ranking");
      return baseline.slice(0, params.limit);
    }

    // Scored candidates first (by semantic score), then everything the model did not
    // score, in fallback order. Mixing the two score scales would be meaningless, so
    // they are kept as two ordered groups rather than interleaved.
    const scored: KnowledgeEvidence[] = [];
    const unscored: KnowledgeEvidence[] = [];
    scoreable.forEach((candidate, index) => {
      const score = scoreById.get(candidateId(index));
      if (score === undefined) {
        unscored.push(candidate);
        return;
      }
      scored.push({
        ...candidate,
        rerank_score: score,
        ranking_score: score,
        ranking_source: "llm" as const,
      });
    });
    scored.sort((a, b) => (b.rerank_score ?? 0) - (a.rerank_score ?? 0));

    return [...scored, ...unscored, ...tail].slice(0, params.limit);
  }
}
