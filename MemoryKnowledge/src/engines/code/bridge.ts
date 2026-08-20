/**
 * CodeGraph Bridge — 封装 @colbymchenry/codegraph 的核心 API。
 *
 * 将 CodeGraph 实例 + ToolHandler 包装为简洁的调用接口，
 * 上层 API 只需调 bridge 方法即可，不直接依赖 codegraph 内部结构。
 */

import { createRequire } from "node:module";
import { pathToFileURL } from "url";
import { createLogger } from "../../logger.js";

const log = createLogger("bridge");

let _codegraphModule: any = null;
let _toolsModule: any = null;

/**
 * 解析 ToolHandler 所在的 mcp/tools 模块路径。
 *
 * npm 主包的入口是 npm-sdk.js，它在运行时 require 平台包
 * （如 @colbymchenry/codegraph-linux-x64）的 lib/dist/index.js。
 * mcp/tools.js 在平台包的 lib/dist/mcp/ 下。必须从 npm 主包的路径解析：
 * pnpm 的 strict 隔离不会把主包的 optional dependency 暴露给 KS 根目录。
 */
export function resolveToolsPath(): string {
  const appRequire = createRequire(import.meta.url);
  const platform = `${process.platform}-${process.arch}`;
  const toolsSpecifier = `@colbymchenry/codegraph-${platform}/lib/dist/mcp/tools.js`;
  try {
    const codegraphEntry = appRequire.resolve("@colbymchenry/codegraph");
    const codegraphRequire = createRequire(codegraphEntry);
    return codegraphRequire.resolve(toolsSpecifier);
  } catch {
    throw new Error(
      `codegraph: platform package @colbymchenry/codegraph-${platform} not installed or missing mcp/tools.js. ` +
      `Run: pnpm add @colbymchenry/codegraph`,
    );
  }
}

async function loadModules() {
  if (_codegraphModule) {
    return extractExports();
  }

  const toolsPath = resolveToolsPath();
  log.info("Loading codegraph from npm package");
  _codegraphModule = await import("@colbymchenry/codegraph");
  _toolsModule = await import(pathToFileURL(toolsPath).href);
  log.info("Loaded codegraph from npm package", {
    indexKeys: Object.keys(_codegraphModule),
    toolsKeys: Object.keys(_toolsModule),
  });
  return extractExports();
}

/**
 * CJS 包在 ESM 下 `import()` 会被包成 `{ default: module.exports }`；
 * CJS 模式（tsx）下 `import()` 被转成 `require()`，返回的是展开对象。
 * 这里统一展开，两种模式都能正确取到导出。
 */
function unwrapCjs<T>(mod: T): T {
  const m = mod as unknown as { default?: unknown };
  return m && typeof m === "object" && m.default && typeof m.default === "object"
    ? (m.default as T)
    : mod;
}

function extractExports() {
  const cg = unwrapCjs(_codegraphModule);
  const tools = unwrapCjs(_toolsModule);
  return {
    CodeGraph: cg.CodeGraph,
    ToolHandler: tools.ToolHandler,
    isInitialized: cg.isInitialized,
    getCodeGraphDir: cg.getCodeGraphDir,
  };
}

export interface CodeGraphInstance {
  cg: any;
  handler: any;
  projectRoot: string;
}

/**
 * 打开一个已存在的 codegraph 索引。
 */
export async function openIndex(projectPath: string): Promise<CodeGraphInstance> {
  log.info("openIndex", { projectPath });
  const { CodeGraph, ToolHandler } = await loadModules();
  const cg = await CodeGraph.open(projectPath);
  const stats = cg.getStats();
  log.info("openIndex complete", { projectPath, stats });
  const handler = new ToolHandler(cg);
  // 告诉 ToolHandler 项目根在哪，避免它拿进程 cwd 做 worktree 检测导致误报
  if (typeof handler.setDefaultProjectHint === "function") {
    handler.setDefaultProjectHint(projectPath);
  }
  return { cg, handler, projectRoot: projectPath };
}

/**
 * 对一个项目目录进行全量索引。
 */
export async function indexProject(projectPath: string): Promise<CodeGraphInstance> {
  log.info("indexProject start", { projectPath });
  const { CodeGraph, ToolHandler, isInitialized } = await loadModules();

  const initialized = isInitialized(projectPath);
  log.debug("isInitialized check", { projectPath, initialized });

  let cg: any;
  if (initialized) {
    // 已有索引，打开并重新全量索引
    log.info("Re-indexing existing project");
    cg = await CodeGraph.open(projectPath);
    await cg.indexAll();
  } else {
    // 首次初始化：创建目录结构 + DB + 全量索引
    log.info("First-time init + index");
    cg = await CodeGraph.init(projectPath, { index: true });
  }

  const stats = cg.getStats();
  log.info("indexProject complete", { projectPath, stats });

  const handler = new ToolHandler(cg);
  if (typeof handler.setDefaultProjectHint === "function") {
    handler.setDefaultProjectHint(projectPath);
  }
  log.debug("ToolHandler created", { availableTools: Object.keys(handler.tools || handler._tools || {}) });
  return { cg, handler, projectRoot: projectPath };
}

/**
 * 增量同步（只处理变化的文件）。
 */
export async function syncIndex(instance: CodeGraphInstance): Promise<{ changed: number }> {
  log.info("syncIndex start", { projectRoot: instance.projectRoot });
  const result = await instance.cg.sync();
  const changed = result?.filesChanged ?? 0;
  log.info("syncIndex complete", { changed });
  return { changed };
}

/**
 * 执行 codegraph MCP 工具（复用 ToolHandler 的格式化输出）。
 */
export async function executeTool(
  instance: CodeGraphInstance,
  toolName: string,
  params: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  log.info("executeTool", { toolName, params, projectRoot: instance.projectRoot });

  // 检查 handler 实例状态
  log.debug("handler state", {
    handlerType: typeof instance.handler,
    handlerKeys: Object.keys(instance.handler),
    hasExecute: typeof instance.handler.execute === "function",
  });

  const result = await instance.handler.execute(toolName, params);

  log.debug("executeTool raw result", {
    toolName,
    resultKeys: Object.keys(result || {}),
    contentLength: result?.content?.length,
    content0: result?.content?.[0],
    isError: result?.isError,
  });

  const text = result.content?.[0]?.text ?? "";
  const isError = result.isError ?? false;

  log.info("executeTool response", { toolName, isError, textLength: text.length, textPreview: text.slice(0, 200) });
  return { text, isError };
}

// ═══════════════════════════════════════════════════════════════════════
//  Structured queries
// ═══════════════════════════════════════════════════════════════════════

/**
 * Why these exist alongside `executeTool`.
 *
 * `executeTool` returns the MCP tool's *formatted markdown* — great for handing an Agent
 * a single graph's answer, useless for aggregating several graphs: you cannot build
 * evidence with a real `symbol` / `file` / `line` out of prose without regex-parsing a
 * presentation format that is free to change.
 *
 * The underlying CodeGraph instance already exposes structured accessors. These wrappers
 * put a typed, minimal surface on them so the retrieval layer never touches
 * `instance.cg` directly and the engine itself stays untouched — the same role the rest
 * of this bridge plays for open/index/sync.
 */

/** One symbol as the graph knows it. Field-for-field what the engine returns, narrowed. */
export interface CodeGraphNode {
  id: string;
  kind: string;
  name: string;
  qualifiedName?: string;
  filePath: string;
  language?: string;
  startLine?: number;
  endLine?: number;
  signature?: string;
  docstring?: string;
  isExported?: boolean;
}

/** A search hit: the symbol plus the engine's own relevance score. */
export interface CodeGraphSearchHit {
  node: CodeGraphNode;
  /** Engine score. Comparable INSIDE one graph only — corpus statistics differ per repo. */
  score: number | null;
}

/** A caller/callee: the related symbol plus how the graph justified the edge. */
export interface CodeGraphRelation {
  node: CodeGraphNode;
  /** e.g. "calls", "references". Absent when the engine did not report one. */
  edgeKind?: string;
  /** Engine confidence in the resolution, when reported. */
  confidence?: number;
}

/** Narrow an engine node object, tolerating fields this build does not populate. */
function toNode(raw: unknown): CodeGraphNode | null {
  if (!raw || typeof raw !== "object") return null;
  const n = raw as Record<string, unknown>;
  const id = typeof n.id === "string" ? n.id : null;
  const name = typeof n.name === "string" ? n.name : null;
  const filePath = typeof n.filePath === "string" ? n.filePath : null;
  if (!id || !name || filePath === null) return null;
  const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  return {
    id,
    name,
    filePath,
    kind: str(n.kind) ?? "symbol",
    ...(str(n.qualifiedName) !== undefined ? { qualifiedName: str(n.qualifiedName)! } : {}),
    ...(str(n.language) !== undefined ? { language: str(n.language)! } : {}),
    ...(num(n.startLine) !== undefined ? { startLine: num(n.startLine)! } : {}),
    ...(num(n.endLine) !== undefined ? { endLine: num(n.endLine)! } : {}),
    ...(str(n.signature) !== undefined ? { signature: str(n.signature)! } : {}),
    ...(str(n.docstring) !== undefined ? { docstring: str(n.docstring)! } : {}),
    ...(typeof n.isExported === "boolean" ? { isExported: n.isExported } : {}),
  };
}

/** Pull `{node, edge}` / `{node, score}` wrappers apart, tolerating a bare node. */
function unwrapNode(raw: unknown): { node: CodeGraphNode | null; wrapper: Record<string, unknown> } {
  const w = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { node: toNode(w.node ?? raw), wrapper: w };
}

/**
 * How many candidates to gather per graph before the caller ranks them. The engine's own
 * ordering is name-similarity only, so a pool is needed for any preference to act on.
 */
const SEARCH_OVERFETCH = 6;
/** Absolute ceiling on that pool, so a huge repository cannot flood memory. */
const SEARCH_POOL_CAP = 300;

/** Words too generic to be worth a separate symbol lookup. */
const CODE_QUERY_STOP_WORDS = new Set([
  "the", "a", "an", "of", "for", "to", "in", "on", "and", "or", "is", "are",
  "where", "what", "which", "how", "who", "does", "do", "code", "function", "method",
  "class", "find", "search", "show", "me", "all", "any", "with", "using", "used",
]);

/** Split a natural-language query into terms worth searching for on their own. */
export function codeQueryTerms(query: string): string[] {
  const terms = query
    .split(/[^A-Za-z0-9_]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 2 && !CODE_QUERY_STOP_WORDS.has(t.toLowerCase()));
  return [...new Set(terms)];
}

/**
 * Symbol search inside ONE graph.
 *
 * Two things this has to work around, both verified against a real index:
 *
 * 1. The engine's second argument is NOT a limit — asking for 1 still returned every
 *    match — so capping happens here or the caller silently gets far more candidates
 *    than it budgeted for.
 *
 * 2. The engine matches against symbol NAMES. A natural-language phrase therefore finds
 *    nothing: "inventory reservation" never reaches `reserveInventory`, because no symbol
 *    is called that. Searching the whole phrase AND each significant term, then merging,
 *    is what makes a question a person would actually type work. Results are deduplicated
 *    by node id keeping the best score, and whole-phrase matches rank ahead of
 *    single-term matches, so a precise query is not diluted by its own words.
 */
export async function searchSymbols(
  instance: CodeGraphInstance,
  query: string,
  limit: number,
): Promise<CodeGraphSearchHit[]> {
  // Collect well beyond `limit` before ranking. The engine orders by name similarity
  // alone, which on a real repository puts a `const jwt = require('../')` line from every
  // test file ahead of the implementation. Slicing at `limit` here would throw the useful
  // candidates away before anything could prefer them; the caller ranks and cuts.
  const poolLimit = Math.min(Math.max(limit * SEARCH_OVERFETCH, limit), SEARCH_POOL_CAP);
  const terms = codeQueryTerms(query);
  // Whole phrase first so its hits win ties; then each term, in query order.
  const attempts = [query, ...terms.filter((t) => t.toLowerCase() !== query.toLowerCase())];

  const best = new Map<string, CodeGraphSearchHit>();
  const order: string[] = [];
  for (const attempt of attempts) {
    const raw: unknown = await instance.cg.searchNodes(attempt);
    if (!Array.isArray(raw)) continue;
    for (const entry of raw) {
      const { node, wrapper } = unwrapNode(entry);
      if (!node) continue;
      const score = typeof wrapper.score === "number" ? wrapper.score : null;
      const existing = best.get(node.id);
      if (!existing) {
        best.set(node.id, { node, score });
        order.push(node.id);
      } else if (score !== null && (existing.score === null || score > existing.score)) {
        existing.score = score;
      }
    }
  }

  // Rank by the engine's score, falling back to discovery order for unscored hits.
  return order
    .map((id) => best.get(id)!)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, poolLimit);
}

/** Resolve a symbol NAME to its definitions inside one graph. Empty when unknown. */
export async function findSymbolsByName(
  instance: CodeGraphInstance,
  symbol: string,
): Promise<CodeGraphNode[]> {
  const raw: unknown = await instance.cg.getNodesByName(symbol);
  if (!Array.isArray(raw)) return [];
  return raw.map((e) => unwrapNode(e).node).filter((n): n is CodeGraphNode => n !== null);
}

/** Shared shape for the two relation queries — they differ only in direction. */
async function relations(
  instance: CodeGraphInstance,
  method: "getCallers" | "getCallees",
  nodeId: string,
  limit: number,
): Promise<CodeGraphRelation[]> {
  const raw: unknown = await instance.cg[method](nodeId);
  if (!Array.isArray(raw)) return [];
  const out: CodeGraphRelation[] = [];
  for (const entry of raw) {
    const { node, wrapper } = unwrapNode(entry);
    if (!node) continue;
    const edge = (wrapper.edge && typeof wrapper.edge === "object" ? wrapper.edge : {}) as Record<string, unknown>;
    const meta = (edge.metadata && typeof edge.metadata === "object" ? edge.metadata : {}) as Record<string, unknown>;
    out.push({
      node,
      ...(typeof edge.kind === "string" ? { edgeKind: edge.kind } : {}),
      ...(typeof meta.confidence === "number" ? { confidence: meta.confidence } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Symbols that call `nodeId`. WITHIN ONE GRAPH — never across repositories. */
export async function getCallersOf(
  instance: CodeGraphInstance,
  nodeId: string,
  limit: number,
): Promise<CodeGraphRelation[]> {
  return relations(instance, "getCallers", nodeId, limit);
}

/** Symbols `nodeId` calls. WITHIN ONE GRAPH — never across repositories. */
export async function getCalleesOf(
  instance: CodeGraphInstance,
  nodeId: string,
  limit: number,
): Promise<CodeGraphRelation[]> {
  return relations(instance, "getCallees", nodeId, limit);
}

/**
 * 获取索引统计信息。
 */
export function getStats(instance: CodeGraphInstance) {
  const stats = instance.cg.getStats();
  log.debug("getStats", { stats });
  return stats;
}

/**
 * 关闭索引（释放 SQLite 连接）。
 */
export function closeIndex(instance: CodeGraphInstance): void {
  log.info("closeIndex", { projectRoot: instance.projectRoot });
  try {
    instance.cg.close?.();
  } catch {
    // best-effort
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  Bulk accessors — cross-repository relation discovery
// ═══════════════════════════════════════════════════════════════════════

/**
 * Why these are here and not in the relations layer.
 *
 * Phase 2A needed to ASK a graph a question. Phase 2B needs to ENUMERATE parts of one:
 * every import specifier, every route, every exported symbol. That is a different shape
 * of access, but it is the same rule — the relation layer must never touch
 * `instance.cg`, so the narrowing lives here next to the queries it belongs with.
 *
 * All three are bounded by an explicit cap. A repository with 200k symbols must not be
 * able to turn one rebuild into an out-of-memory event.
 */

/** Node kinds the engine can enumerate. Mirrors the engine's `NODE_KINDS`. */
export type CodeGraphNodeKind =
  | "file" | "module" | "class" | "struct" | "interface" | "trait" | "protocol"
  | "function" | "method" | "property" | "field" | "variable" | "constant"
  | "enum" | "enum_member" | "type_alias" | "namespace" | "parameter"
  | "import" | "export" | "route" | "component";

/**
 * Every node of one kind, capped.
 *
 * The engine returns them unordered; ordering is left to the caller so this stays a
 * thin narrowing. Returns `[]` — never throws — when the kind produced nothing, which
 * is the normal case for `route` in a library.
 */
export function getNodesOfKind(
  instance: CodeGraphInstance,
  kind: CodeGraphNodeKind,
  limit: number,
): CodeGraphNode[] {
  const raw: unknown = instance.cg.getNodesByKind(kind);
  if (!Array.isArray(raw)) return [];
  const out: CodeGraphNode[] = [];
  for (const entry of raw) {
    const node = toNode(entry);
    if (!node) continue;
    out.push(node);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Repository-relative paths of the files the graph indexed, capped.
 *
 * The relation layer scans source for things the graph does not store (HTTP client
 * calls). Driving that scan from THIS list rather than from a directory walk is what
 * keeps it honest: it inherits the engine's ignore rules, never sees `node_modules`,
 * and can never read a file the index does not already cover.
 */
export function listIndexedFiles(instance: CodeGraphInstance, limit: number): string[] {
  const raw: unknown = instance.cg.getFiles();
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    const path = (entry as { path?: unknown })?.path;
    if (typeof path !== "string" || !path) continue;
    out.push(path);
    if (out.length >= limit) break;
  }
  return out;
}

/** Absolute path of the checkout this graph was built from. */
export function getProjectRoot(instance: CodeGraphInstance): string {
  const fromEngine: unknown = instance.cg.getProjectRoot?.();
  return typeof fromEngine === "string" && fromEngine ? fromEngine : instance.projectRoot;
}
