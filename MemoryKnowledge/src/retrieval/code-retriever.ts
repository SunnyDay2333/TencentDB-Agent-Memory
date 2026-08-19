/**
 * CodeRetriever — run an existing single-CodeGraph query across several repositories'
 * graphs and return one normalised evidence list.
 *
 * What it does NOT do, and the distinction matters:
 *
 *   It queries N independent graphs and concatenates the answers. It does not join them.
 *   A `callers` result is always "who calls this symbol *inside this repository*". Two
 *   repositories both containing `UserService` produce two separate, separately-attributed
 *   answers — never one stitched call chain implying a cross-repository edge. That edge
 *   does not exist in the data, and inventing it would be the single most misleading
 *   thing this layer could do.
 *
 * Every evidence item therefore carries `scope: "repository"` in its metadata, so the
 * guarantee is visible in the payload and not just in prose.
 *
 * Repository selection is NOT this module's job — it receives already-routed candidates
 * from the shared `routeWorkspace`, the same routing the wiki path uses.
 */

import pLimit from "p-limit";

import { createLogger } from "../logger.js";
import type { CodeGraphInstance, CodeGraphNode } from "../engines/code/index.js";
import { searchSymbols, findSymbolsByName, getCallersOf, getCalleesOf } from "../engines/code/index.js";
import type { CodeGraphRow, IKnowledgeStore } from "../store/types.js";
import type { RepositoryWithAssets } from "../store/workspace-service.js";
import type { CodeRetrievalConfig } from "./config.js";
import type { CodeEvidenceMetadata, CodeRetrievalOperation, KnowledgeEvidence } from "./evidence.js";
import { withTimeout } from "./workspace-routing.js";

const log = createLogger("code-retriever");

/** Why one code graph produced no evidence. Never silently dropped. */
export type CodeGraphFailureReason = "not_found" | "not_ready" | "unavailable" | "error" | "timeout";

export interface CodeGraphFailure {
  repository_id: string;
  repository_name: string;
  asset_id: string;
  reason: CodeGraphFailureReason;
  message?: string;
  /** Present for `not_ready`; the status that blocked the query. */
  status?: string;
}

/**
 * Opens (or lazily loads) a repository's graph. Injected so the retriever can be tested
 * without an on-disk index, and so instance-pool policy stays in the module factory.
 *
 * Returning null means "this graph is not loadable right now" — a partial failure, not an
 * error: an index can legitimately be missing while it is being rebuilt.
 */
export type LoadCodeGraphFn = (row: CodeGraphRow) => Promise<CodeGraphInstance | null>;

export interface CodeRetrievalRequest {
  serviceId: string;
  /** Query text for `search`; ignored by the relation operations. */
  query: string;
  /** Symbol to resolve for `callers` / `callees`. */
  symbol?: string;
  operation: CodeRetrievalOperation;
  /** Already-routed repositories, in selection order, with their asset bindings. */
  repositories: RepositoryWithAssets[];
  /** Routing score per repository, for evidence attribution. */
  scoreByRepository: Map<string, number | null>;
  /** Candidates taken from each graph before reranking. */
  perGraphLimit: number;
}

export interface CodeRetrievalResult {
  evidence: KnowledgeEvidence[];
  failures: CodeGraphFailure[];
  /** Repository↔CodeGraph binding rows inside the selected repositories. */
  bindingCount: number;
  /** Distinct code-graph assets behind those bindings. */
  uniqueGraphCount: number;
  /** Distinct graphs actually queried. */
  searchedGraphCount: number;
  /** Distinct graphs that could not be queried. */
  failedGraphCount: number;
}

export interface CodeRetrieverOptions {
  /** Code-graph metadata store — resolves existence, tenancy and readiness. */
  assetStore: IKnowledgeStore;
  loadCodeGraph: LoadCodeGraphFn;
  config: CodeRetrievalConfig;
}

/** One (repository, code graph) pair that passed validation and is worth querying. */
interface CodeTarget {
  repositoryId: string;
  repositoryName: string;
  repositoryScore: number | null;
  codeGraphId: string;
  repoName: string;
  row: CodeGraphRow;
}

/**
 * Rank a graph's raw hits into what is actually worth showing.
 *
 * The engine ranks by name similarity alone. On a real repository that is badly
 * misleading: asked "JWT token validation", `node-jsonwebtoken` returned ten copies of
 * the `const jwt = require('../')` line that sits at the top of every test file, ahead of
 * the implementation — technically the closest name match, and useless as an answer.
 *
 * Two deterministic preferences fix it, applied before the engine score, in this order:
 *
 *   1. Shipped source over tests. This is the OUTER key on purpose. Someone asking where
 *      something lives wants the implementation; a test helper that happens to be a named
 *      function is still a test. Ranking definitions first regardless of location put
 *      `verifyJWTHelper` from the test suite above the library's own code.
 *   2. Definitions over incidental bindings. A function/method/class/interface IS an
 *      implementation; a constant or variable that merely mentions the name usually is
 *      not — `const jwt = require('../')` is a binding, not an answer. File nodes rank
 *      lowest: "the file is called verify.js" does not answer "where is verify implemented".
 *
 * Both are preferences, not filters: nothing is dropped, so a symbol that only exists in
 * a test file is still findable. Ties fall through to the engine score and then to
 * discovery order, so the result stays deterministic.
 */
const DEFINITION_KINDS = new Set([
  "function", "method", "class", "interface", "type", "enum", "struct", "trait", "component", "route",
]);

/** Path segments that mark a file as tests or fixtures rather than shipped source. */
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs|e2e|fixtures?|benchmarks?|examples?)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/i;

export function isTestPath(filePath: string): boolean {
  return TEST_PATH.test(filePath);
}

/** Higher is better. Kept small and explicit so ordering is explainable from the value. */
export function codeHitTier(node: CodeGraphNode): number {
  const kind = node.kind.toLowerCase();
  const isDefinition = DEFINITION_KINDS.has(kind);
  const isFile = kind === "file";
  const inSource = !isTestPath(node.filePath);
  // Source beats test first, then definition beats binding, then file nodes last.
  const rank = isDefinition ? 2 : isFile ? 0 : 1;
  return (inSource ? 3 : 0) + rank;
}

function rankCodeHits<T extends { node: CodeGraphNode; score: number | null }>(hits: T[], limit: number): T[] {
  return hits
    .map((hit, index) => ({ hit, index, tier: codeHitTier(hit.node) }))
    .sort((a, b) => b.tier - a.tier || (b.hit.score ?? 0) - (a.hit.score ?? 0) || a.index - b.index)
    .slice(0, limit)
    .map((x) => x.hit);
}

/** `file#Symbol:start-end` — stable enough to re-open the exact definition. */
function codeLocation(node: CodeGraphNode): string {
  const span =
    node.startLine === undefined
      ? ""
      : `:${node.startLine}${node.endLine !== undefined && node.endLine !== node.startLine ? `-${node.endLine}` : ""}`;
  return `${node.filePath}#${node.name}${span}`;
}

/**
 * A verbatim-ish one-liner describing the symbol.
 *
 * The graph stores signatures and docstrings, not source bodies, so a snippet is built
 * from what the index actually holds rather than by reading files off disk — which would
 * make retrieval depend on the working tree still matching the index.
 */
function codeSnippet(node: CodeGraphNode): string {
  const head = node.signature ? `${node.name}${node.signature}` : node.name;
  const doc = node.docstring?.trim();
  return doc ? `${head} — ${doc}` : head;
}

export class CodeRetriever {
  private readonly assetStore: IKnowledgeStore;
  private readonly loadCodeGraph: LoadCodeGraphFn;
  private readonly config: CodeRetrievalConfig;

  constructor(opts: CodeRetrieverOptions) {
    this.assetStore = opts.assetStore;
    this.loadCodeGraph = opts.loadCodeGraph;
    this.config = opts.config;
  }

  async retrieve(request: CodeRetrievalRequest): Promise<CodeRetrievalResult> {
    const failures: CodeGraphFailure[] = [];
    const targets: CodeTarget[] = [];
    const scopedGraphIds = new Set<string>();
    const failedGraphIds = new Set<string>();
    let bindingCount = 0;

    // ── Resolve the code-graph bindings of the selected repositories ──
    for (const entry of request.repositories) {
      const repositoryId = entry.repository.repository_id;
      for (const asset of entry.assets) {
        // A wiki binding is a different modality, not a failure of this query.
        if (asset.asset_type !== "code_graph") continue;
        bindingCount++;
        scopedGraphIds.add(asset.asset_id);

        const base = {
          repository_id: repositoryId,
          repository_name: entry.repository.name,
          asset_id: asset.asset_id,
        };
        // Service-scoped: a graph deleted or belonging elsewhere resolves to null.
        const row = this.assetStore.getCodeGraphById(request.serviceId, asset.asset_id);
        if (!row) {
          failures.push({ ...base, reason: "not_found" });
          failedGraphIds.add(asset.asset_id);
          continue;
        }
        if (row.status !== "ready") {
          // Indexing or rebuilding is a normal state, not an error.
          failures.push({ ...base, reason: "not_ready", status: row.status });
          failedGraphIds.add(asset.asset_id);
          continue;
        }
        targets.push({
          repositoryId,
          repositoryName: entry.repository.name,
          repositoryScore: request.scoreByRepository.get(repositoryId) ?? null,
          codeGraphId: row.code_graph_id,
          repoName: row.repo_name || row.repo_url,
          row,
        });
      }
    }

    // A graph bound by two repositories is queried ONCE; its hits are then attributed to
    // every owning repository, so no repository silently loses evidence.
    const byGraph = new Map<string, CodeTarget[]>();
    for (const t of targets) {
      const list = byGraph.get(t.codeGraphId);
      if (list) list.push(t);
      else byGraph.set(t.codeGraphId, [t]);
    }

    const limitFn = pLimit(this.config.concurrency);
    const outcomes = await Promise.all(
      [...byGraph.entries()].map(([codeGraphId, owners]) =>
        limitFn(async () => {
          const result = await withTimeout(
            async () => this.queryOneGraph(owners[0], request),
            this.config.timeoutMs,
          );
          return { codeGraphId, owners, result };
        }),
      ),
    );

    const evidence: KnowledgeEvidence[] = [];
    const searchedGraphIds = new Set<string>();

    for (const { codeGraphId, owners, result } of outcomes) {
      if (!result.ok) {
        const reason: CodeGraphFailureReason = result.timedOut ? "timeout" : "error";
        const message = result.timedOut
          ? `code graph query exceeded ${this.config.timeoutMs}ms`
          : result.error;
        // One entry per (repository, graph) so attribution survives; the graph itself is
        // counted once in `failedGraphCount`.
        for (const owner of owners) {
          failures.push({
            repository_id: owner.repositoryId,
            repository_name: owner.repositoryName,
            asset_id: codeGraphId,
            reason,
            ...(message ? { message: message.slice(0, 500) } : {}),
          });
        }
        failedGraphIds.add(codeGraphId);
        continue;
      }

      if (result.value.kind === "unavailable") {
        for (const owner of owners) {
          failures.push({
            repository_id: owner.repositoryId,
            repository_name: owner.repositoryName,
            asset_id: codeGraphId,
            reason: "unavailable",
            message: "code graph index is not loaded",
          });
        }
        failedGraphIds.add(codeGraphId);
        continue;
      }

      searchedGraphIds.add(codeGraphId);
      // Attribute to EVERY owning repository — the same hit legitimately belongs to each.
      for (const owner of owners) {
        result.value.items.forEach((item, index) => {
          evidence.push(this.toEvidence(owner, item, index + 1, request));
        });
      }
    }

    return {
      evidence,
      failures,
      bindingCount,
      uniqueGraphCount: scopedGraphIds.size,
      searchedGraphCount: searchedGraphIds.size,
      failedGraphCount: failedGraphIds.size,
    };
  }

  /** One graph's answer: the raw nodes plus whatever the operation attached to them. */
  private async queryOneGraph(
    target: CodeTarget,
    request: CodeRetrievalRequest,
  ): Promise<
    | { kind: "unavailable" }
    | { kind: "ok"; items: Array<{ node: CodeGraphNode; score: number | null; edgeKind?: string; confidence?: number }> }
  > {
    const instance = await this.loadCodeGraph(target.row);
    if (!instance) return { kind: "unavailable" };

    if (request.operation === "search") {
      // The bridge over-fetches; ranking and the per-graph cut happen here.
      const pool = await searchSymbols(instance, request.query, request.perGraphLimit);
      const hits = rankCodeHits(pool, request.perGraphLimit);
      return { kind: "ok", items: hits.map((h) => ({ node: h.node, score: h.score })) };
    }

    // callers / callees: resolve the symbol INSIDE THIS GRAPH first. A repository that
    // does not define the symbol simply contributes nothing — it is not a failure.
    const symbol = request.symbol ?? request.query;
    const defs = await findSymbolsByName(instance, symbol);
    if (defs.length === 0) return { kind: "ok", items: [] };

    const relate = request.operation === "callers" ? getCallersOf : getCalleesOf;
    const items: Array<{ node: CodeGraphNode; score: number | null; edgeKind?: string; confidence?: number }> = [];
    for (const def of defs) {
      const relations = await relate(instance, def.id, request.perGraphLimit);
      for (const r of relations) {
        items.push({
          node: r.node,
          score: null,
          ...(r.edgeKind !== undefined ? { edgeKind: r.edgeKind } : {}),
          ...(r.confidence !== undefined ? { confidence: r.confidence } : {}),
        });
        if (items.length >= request.perGraphLimit) return { kind: "ok", items };
      }
    }
    return { kind: "ok", items };
  }

  private toEvidence(
    target: CodeTarget,
    item: { node: CodeGraphNode; score: number | null; edgeKind?: string; confidence?: number },
    localRank: number,
    request: CodeRetrievalRequest,
  ): KnowledgeEvidence {
    const node = item.node;
    const metadata: CodeEvidenceMetadata = {
      code_graph_id: target.codeGraphId,
      symbol: node.name,
      symbol_type: node.kind,
      ...(node.qualifiedName !== undefined ? { qualified_name: node.qualifiedName } : {}),
      file: node.filePath,
      ...(node.startLine !== undefined ? { line: node.startLine } : {}),
      ...(node.endLine !== undefined ? { end_line: node.endLine } : {}),
      ...(node.language !== undefined ? { language: node.language } : {}),
      ...(node.signature !== undefined ? { signature: node.signature } : {}),
      operation: request.operation,
      // Always repository — this service never joins two graphs.
      scope: "repository",
      ...(request.operation !== "search" ? { related_to: request.symbol ?? request.query } : {}),
      ...(item.edgeKind !== undefined ? { edge_kind: item.edgeKind } : {}),
      ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
    };

    return {
      repository_id: target.repositoryId,
      repository_name: target.repositoryName,
      source_type: "code_graph",
      asset_id: target.codeGraphId,
      title: node.qualifiedName || node.name,
      location: codeLocation(node),
      snippet: codeSnippet(node),
      repository_score: target.repositoryScore,
      local_rank: localRank,
      raw_score: item.score,
      // Filled in by the reranker; no ordering signal exists yet.
      rerank_score: null,
      ranking_score: 0,
      ranking_source: "fallback",
      metadata,
    };
  }
}

/** Build the lazy loader the module factory wires in. Exported for reuse in tests. */
export function createInstancePoolLoader(deps: {
  dirFor: (serviceId: string, teamId: string, codeGraphId: string) => string;
  get: (codeGraphId: string) => CodeGraphInstance | undefined;
  loadIfMissing?: (codeGraphId: string, dir: string) => Promise<CodeGraphInstance | undefined>;
}): LoadCodeGraphFn {
  return async (row: CodeGraphRow) => {
    const existing = deps.get(row.code_graph_id);
    if (existing) return existing;
    if (!deps.loadIfMissing) return null;
    try {
      const dir = deps.dirFor(row.service_id, row.team_id, row.code_graph_id);
      return (await deps.loadIfMissing(row.code_graph_id, dir)) ?? null;
    } catch (err) {
      // A graph that cannot be opened is a partial failure, never a thrown search.
      log.warn(
        `could not load code graph ${row.code_graph_id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  };
}
