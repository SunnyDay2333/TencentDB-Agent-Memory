/**
 * Workspace retrieval configuration — every knob the retrieval brain uses.
 *
 * These are SERVER settings, not request parameters. The prototype let a caller pass
 * `concurrency` (and friends) on every search, which meant two identical queries could
 * be ranked differently depending on who asked. Anything that reshapes ranking or
 * consumes shared capacity lives here, is read from the environment once, and is
 * clamped to a sane band so a bad env var degrades rather than breaks the service.
 *
 * A request may still narrow the result set (`limit`, an explicit `repository_ids`) and
 * a debug caller may override a few fields explicitly — see `WorkspaceSearchParams`.
 */

/** Retrieval strategies. `routed` is production; `exhaustive` is the baseline. */
export type RetrievalMode = "routed" | "exhaustive";

export interface RepositoryRoutingConfig {
  /** How many repositories a routed search may open. Top-K of the routing ranking. */
  topK: number;
  /**
   * When the query matches NO repository profile lexically, fall back to this many
   * repositories (workspace order) rather than returning nothing. Always reported as
   * `routing_fallback: true` — a fallback must never look like a confident routing.
   */
  fallbackLimit: number;
  /** Hard ceiling on candidates the router will score, whatever the caller asks for. */
  maxCandidates: number;
}

export interface WikiRetrievalConfig {
  /** Parallel wiki searches in flight. Shared capacity → server-owned. */
  concurrency: number;
  /** Per-wiki wall-clock budget. A slow wiki degrades to a failure, never a hang. */
  timeoutMs: number;
  /** Candidates taken from each wiki before reranking. */
  perWikiLimit: number;
  /** Default evidence count returned to the caller. */
  defaultLimit: number;
  /** Ceiling on the caller's `limit`. */
  maxLimit: number;
}

export interface RerankConfig {
  /** Off → the deterministic fallback ranking is used directly (still `ranking_source`). */
  enabled: boolean;
  /** Candidates the LLM may see. Everything beyond this keeps its fallback score. */
  maxCandidates: number;
  /** One batch's candidate count — reranking is batched, never one call per candidate. */
  batchSize: number;
  /**
   * Wall-clock budget for the whole rerank step, ALL batches included.
   *
   * Sizing note: at `maxCandidates`/`batchSize` this is several sequential provider
   * calls, so the budget has to cover the slowest of them plus provider variance. Set it
   * too tight and the step does not fail loudly — it silently degrades every full-size
   * query to the deterministic fallback, which is the worst outcome because the search
   * still returns plausible results.
   */
  timeoutMs: number;
  /** Character budget for one batch's rendered candidates; snippets are trimmed to fit. */
  charBudget: number;
  /** Per-candidate snippet cap fed to the LLM. */
  snippetChars: number;
}

export interface CodeRetrievalConfig {
  /** Parallel code-graph queries in flight. Shared capacity → server-owned. */
  concurrency: number;
  /** Per-graph wall-clock budget. A slow graph degrades to a failure, never a hang. */
  timeoutMs: number;
  /** Candidates taken from each graph before reranking. */
  perGraphLimit: number;
  /** Default evidence count returned to the caller. */
  defaultLimit: number;
  /** Ceiling on the caller's `limit`. */
  maxLimit: number;
  /**
   * Whether code candidates are reranked by the LLM at all.
   *
   * Off by default, deliberately. A symbol hit is a name, a signature and maybe a
   * docstring — far less text for a model to judge than a wiki paragraph — while the
   * candidate count is typically higher. The graph's own relevance ordering is already
   * decent, so the first version keeps the deterministic ordering and lets an operator
   * opt in rather than paying LLM latency on every code query by default.
   */
  rerankEnabled: boolean;
}

export interface RepositoryProfileConfig {
  /** Bound wiki names kept in the profile. */
  maxWikiTitles: number;
  /** Wiki page titles kept as routing hints. NOT the wiki content. */
  maxPageHints: number;
  /** Hard cap on the generated `search_text`, so a profile can never grow into a KB. */
  maxSearchTextChars: number;
}

export interface WorkspaceRetrievalConfig {
  routing: RepositoryRoutingConfig;
  wiki: WikiRetrievalConfig;
  code: CodeRetrievalConfig;
  rerank: RerankConfig;
  profile: RepositoryProfileConfig;
  /** Strategy used when the request does not name one. */
  defaultMode: RetrievalMode;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function envInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isNaN(n) ? fallback : clamp(n, min, max);
}

function envBool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

/** Defaults, named so tests and docs can point at one place. */
export const WORKSPACE_RETRIEVAL_DEFAULTS = {
  routingTopK: 3,
  routingFallbackLimit: 3,
  routingMaxCandidates: 50,
  wikiConcurrency: 4,
  wikiTimeoutMs: 10_000,
  perWikiLimit: 10,
  defaultLimit: 20,
  maxLimit: 200,
  rerankEnabled: true,
  rerankMaxCandidates: 60,
  rerankBatchSize: 30,
  // Measured against a real provider: 60 candidates = 2 batches ≈ 15s end to end, with
  // per-call variance on top. 15s sat exactly on that boundary and lost the race often
  // enough that full-size reranks routinely fell back. 45s leaves ~3x headroom while
  // still bounding the request.
  rerankTimeoutMs: 45_000,
  rerankCharBudget: 24_000,
  rerankSnippetChars: 400,
  profileMaxWikiTitles: 20,
  profileMaxPageHints: 60,
  profileMaxSearchTextChars: 4_000,
  codeConcurrency: 4,
  codeTimeoutMs: 15_000,
  codePerGraphLimit: 10,
  codeResultLimit: 20,
  codeMaxResultLimit: 200,
  codeRerankEnabled: false,
} as const;

/**
 * Read the retrieval configuration from the environment.
 *
 * Every value is clamped; an out-of-band env var is corrected, not fatal, because a
 * typo in `KNOWLEDGE_WORKSPACE_WIKI_CONCURRENCY` should not stop a service booting.
 */
export function resolveWorkspaceRetrievalConfig(
  env: NodeJS.ProcessEnv = process.env,
): WorkspaceRetrievalConfig {
  const d = WORKSPACE_RETRIEVAL_DEFAULTS;
  return {
    routing: {
      topK: envInt(env, "KNOWLEDGE_WORKSPACE_ROUTING_TOP_K", d.routingTopK, 1, 50),
      fallbackLimit: envInt(
        env,
        "KNOWLEDGE_WORKSPACE_ROUTING_FALLBACK_LIMIT",
        d.routingFallbackLimit,
        1,
        50,
      ),
      maxCandidates: envInt(
        env,
        "KNOWLEDGE_WORKSPACE_ROUTING_MAX_CANDIDATES",
        d.routingMaxCandidates,
        1,
        500,
      ),
    },
    wiki: {
      concurrency: envInt(env, "KNOWLEDGE_WORKSPACE_WIKI_CONCURRENCY", d.wikiConcurrency, 1, 32),
      timeoutMs: envInt(env, "KNOWLEDGE_WORKSPACE_WIKI_TIMEOUT_MS", d.wikiTimeoutMs, 200, 120_000),
      perWikiLimit: envInt(env, "KNOWLEDGE_WORKSPACE_PER_WIKI_LIMIT", d.perWikiLimit, 1, 50),
      defaultLimit: envInt(env, "KNOWLEDGE_WORKSPACE_RESULT_LIMIT", d.defaultLimit, 1, 200),
      maxLimit: envInt(env, "KNOWLEDGE_WORKSPACE_MAX_RESULT_LIMIT", d.maxLimit, 1, 500),
    },
    rerank: {
      enabled: envBool(env, "KNOWLEDGE_WORKSPACE_RERANK_ENABLED", d.rerankEnabled),
      maxCandidates: envInt(
        env,
        "KNOWLEDGE_WORKSPACE_RERANK_MAX_CANDIDATES",
        d.rerankMaxCandidates,
        1,
        500,
      ),
      batchSize: envInt(env, "KNOWLEDGE_WORKSPACE_RERANK_BATCH_SIZE", d.rerankBatchSize, 1, 200),
      timeoutMs: envInt(env, "KNOWLEDGE_WORKSPACE_RERANK_TIMEOUT_MS", d.rerankTimeoutMs, 500, 120_000),
      charBudget: envInt(
        env,
        "KNOWLEDGE_WORKSPACE_RERANK_CHAR_BUDGET",
        d.rerankCharBudget,
        1_000,
        200_000,
      ),
      snippetChars: envInt(
        env,
        "KNOWLEDGE_WORKSPACE_RERANK_SNIPPET_CHARS",
        d.rerankSnippetChars,
        80,
        4_000,
      ),
    },
    code: {
      concurrency: envInt(env, "KNOWLEDGE_WORKSPACE_CODE_CONCURRENCY", d.codeConcurrency, 1, 32),
      timeoutMs: envInt(env, "KNOWLEDGE_WORKSPACE_CODE_TIMEOUT_MS", d.codeTimeoutMs, 200, 120_000),
      perGraphLimit: envInt(env, "KNOWLEDGE_WORKSPACE_CODE_PER_GRAPH_LIMIT", d.codePerGraphLimit, 1, 100),
      defaultLimit: envInt(env, "KNOWLEDGE_WORKSPACE_CODE_RESULT_LIMIT", d.codeResultLimit, 1, 200),
      maxLimit: envInt(env, "KNOWLEDGE_WORKSPACE_CODE_MAX_RESULT_LIMIT", d.codeMaxResultLimit, 1, 500),
      rerankEnabled: envBool(env, "KNOWLEDGE_WORKSPACE_CODE_RERANK_ENABLED", d.codeRerankEnabled),
    },
    profile: {
      maxWikiTitles: envInt(
        env,
        "KNOWLEDGE_WORKSPACE_PROFILE_MAX_WIKI_TITLES",
        d.profileMaxWikiTitles,
        1,
        200,
      ),
      maxPageHints: envInt(
        env,
        "KNOWLEDGE_WORKSPACE_PROFILE_MAX_PAGE_HINTS",
        d.profileMaxPageHints,
        0,
        500,
      ),
      maxSearchTextChars: envInt(
        env,
        "KNOWLEDGE_WORKSPACE_PROFILE_MAX_SEARCH_TEXT_CHARS",
        d.profileMaxSearchTextChars,
        200,
        50_000,
      ),
    },
    defaultMode: "routed",
  };
}
