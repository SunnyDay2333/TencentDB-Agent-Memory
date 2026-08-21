/**
 * Tools Routes — Agent self-discovery HTTP endpoints.
 *
 * Two endpoints for the v7 progressive-exposure pattern:
 *   POST /tools/list — discover available tools for a knowledge resource
 *   POST /tools/call — execute a tool on a knowledge resource
 *
 * Tools are defined per resource type (wiki / code-graph / workspace).
 * Management operations (create/delete/ingest/sync/bind) are NOT exposed — only
 * read-only query tools.
 *
 * Routes are defined WITHOUT /v3 prefix — prefix applied at server.ts mount level.
 */

import { Hono } from "hono";

import type { WikiService, CodeGraphService, WorkspaceService } from "../store/index.js";
import type { WorkspaceRetriever, WorkspaceCodeSearchService, CodeRetrievalOperation } from "../retrieval/index.js";
import type { CodeGraphInstancePool } from "../module.js";
import type {
  WorkspaceRelationSearchService,
  WorkspacePathSearchService,
  WorkspaceImpactAnalysisService,
  CrossRepositoryRelationType,
  WorkspacePathSemantic,
  ImpactLevel,
} from "../relations/index.js";
import {
  isCrossRepositoryRelationType,
  isWorkspacePathSemantic,
  isImpactLevel,
  PHASE_2B_RELATION_TYPES,
  PHASE_2C_PATH_SEMANTICS,
  PHASE_2D_CHANGE_TYPES,
  IMPACT_LEVELS,
  validateChangeDescriptor,
} from "../relations/index.js";
import type { WikiSourceManager } from "../engines/wiki/index.js";
import { executeTool as executeCodeTool } from "../engines/code/index.js";
import { wrapOk, wrapError, isValidIdSegment, toWorkspaceRepositoryDetail } from "../api-helpers.js";
import { isWikiId, isCodeGraphId, isWorkspaceId, isWorkspaceRepositoryId } from "../store/ids.js";

export interface ToolsRouteDeps {
  wikiService: WikiService;
  wikiMgr: WikiSourceManager;
  cgService: CodeGraphService;
  instancePool: CodeGraphInstancePool;
  /** Optional: composite-asset tools are only exposed when both services are wired. */
  workspaceService?: WorkspaceService;
  workspaceRetriever?: WorkspaceRetriever;
  /** Optional: code tools only appear when code retrieval is wired. */
  workspaceCodeSearch?: WorkspaceCodeSearchService;
  /** Optional: the relation tool only appears when relation discovery is wired. */
  relationSearch?: WorkspaceRelationSearchService;
  /** Optional: the path tool only appears when path composition is wired. */
  pathSearch?: WorkspacePathSearchService;
  impactAnalysis?: WorkspaceImpactAnalysisService;
}

// ═══════════════════════════════════════════════════════════════════════
//  Tool Registry — HTTP tool definitions (per resource type)
// ═══════════════════════════════════════════════════════════════════════

interface HttpToolParam {
  type: "string" | "integer" | "boolean" | "array";
  required?: boolean;
  description?: string;
  default?: unknown;
  enum?: string[];
}

interface HttpToolDef {
  name: string;
  description: string;
  params: Record<string, HttpToolParam>;
}

/** Wiki tools (7) — read-only query tools for LLM agents. */
const WIKI_TOOLS: HttpToolDef[] = [
  {
    name: "get_info",
    description: "获取 wiki 元信息（名称、状态、页面数等）。",
    params: {},
  },
  {
    name: "search",
    description: "BM25 全文搜索 wiki 页面内容。用关键词查找相关文档。",
    params: {
      query: { type: "string", required: true, description: "搜索关键词" },
      limit: { type: "integer", required: false, default: 20, description: "返回结果数上限" },
    },
  },
  {
    name: "list_pages",
    description: "列出所有页面引用（id + title + path）。",
    params: {},
  },
  {
    name: "read_page",
    description: "读取指定页面完整内容。",
    params: {
      refs: { type: "array", required: true, description: "页面引用数组（id 或路径）" },
    },
  },
  {
    name: "get_graph",
    description: "获取知识图谱结构（nodes, edges, communities）。",
    params: {},
  },
  {
    name: "list_raw",
    description: "列出原始上传文件。",
    params: {},
  },
  {
    name: "read_raw",
    description: "读取指定原始文件内容。",
    params: {
      filenames: { type: "array", required: true, description: "文件名数组" },
    },
  },
];

/** Code-Graph tools (9) — read-only query tools for LLM agents. */
const CODE_GRAPH_TOOLS: HttpToolDef[] = [
  {
    name: "get_info",
    description: "获取 code-graph 元信息（仓库名、状态、统计等）。",
    params: {},
  },
  {
    name: "search",
    description:
      "按名称快速搜索符号，只返回位置（不含源码）。想直接拿到源码/理解某块代码，请改用 explore。",
    params: {
      query: { type: "string", required: true, description: "符号名或部分名称（如 \"auth\"、\"signIn\"、\"UserService\"）" },
      kind: {
        type: "string",
        required: false,
        enum: ["function", "method", "class", "interface", "type", "variable", "route", "component"],
        description: "按节点类型过滤。省略则搜索全部类型（不要传 \"any\"/\"symbol\"/\"file\"，这些不是合法值，会导致零结果）。",
      },
      limit: { type: "integer", required: false, default: 10, description: "返回结果数上限" },
    },
  },
  {
    name: "explore",
    description:
      "【首选工具】几乎任何问题都先用它：X 怎么工作、架构、定位 bug、某处在哪。一次调用即按文件分组返回相关符号的完整源码（等价于 Read，返回的文件不要再重复读）。query 可以是自然语言问题，也可以是一组符号/文件名。通常一次就够，无需再 search/get_node/读文件。",
    params: {
      query: {
        type: "string",
        required: true,
        description: "要探索的符号名、文件名或简短代码词（如 \"AuthService loginUser session-manager\"）。可先用 search 找到相关名称。",
      },
      maxFiles: { type: "integer", required: false, default: 12, description: "最多返回源码的文件数（默认 12）" },
    },
  },
  {
    name: "callers",
    description: "列出调用 <symbol> 的函数。想看完整调用流程请用 explore。",
    params: {
      symbol: { type: "string", required: true, description: "要查调用者的函数/方法/类名" },
      limit: { type: "integer", required: false, default: 20, description: "返回结果数上限（默认 20）" },
    },
  },
  {
    name: "callees",
    description: "列出 <symbol> 调用的函数。想看完整调用流程请用 explore。",
    params: {
      symbol: { type: "string", required: true, description: "要查被调用者的函数/方法/类名" },
      limit: { type: "integer", required: false, default: 20, description: "返回结果数上限（默认 20）" },
    },
  },
  {
    name: "impact",
    description: "列出修改 <symbol> 会影响到的符号。重构前先用它评估影响面。",
    params: {
      symbol: { type: "string", required: true, description: "要做影响分析的符号名" },
      depth: { type: "integer", required: false, default: 2, description: "依赖遍历层数（默认 2）" },
    },
  },
  {
    name: "node",
    description:
      "【explore 之后的次选】获取单个符号的完整信息：位置、签名、调用链、以及逐字源码（includeCode=true）。名称有重载/多定义时会一次返回全部匹配定义的完整 body；可用 file/line 精确定位某个重载。需要多个相关符号或完整流程时请用 explore。",
    params: {
      symbol: { type: "string", required: true, description: "要查详情的符号名" },
      includeCode: { type: "boolean", required: false, default: false, description: "是否包含完整源码（默认 false 以节省上下文）" },
      file: { type: "string", required: false, description: "可选：用文件路径/文件名消歧重载（如 \"harness.rs\"）" },
      line: { type: "integer", required: false, description: "可选：用行号消歧到该位置附近的定义" },
    },
  },
  {
    name: "status",
    description: "索引健康检查（文件/节点/边数量）。除非排查问题，一般不需要。",
    params: {},
  },
  {
    name: "files",
    description: "索引到的文件树，含语言与符号数。查看项目结构比 Glob 更快。",
    params: {
      path: { type: "string", required: false, description: "按目录前缀过滤（如 \"src/components\"），不传则返回全部" },
      pattern: { type: "string", required: false, description: "按 glob 模式过滤（如 \"*.tsx\"、\"**/*.test.ts\"）" },
      format: { type: "string", required: false, default: "tree", enum: ["tree", "flat", "grouped"], description: "输出格式：tree（层级，默认）、flat（平铺列表）、grouped（按语言分组）" },
    },
  },
];

/**
 * Workspace tools (6) — read-only, cross-repository.
 *
 * Wiki and code stay separate tools on purpose. They answer different intents, produce
 * different candidate shapes and rank differently; collapsing them into one
 * `search_knowledge` would hide which modality actually answered, and make a wrong answer
 * harder to diagnose. They share routing, evidence and stats underneath.
 *
 * Deliberately NOT here: create/update/delete/bind/unbind. Those are control-plane
 * operations; an Agent gets to read the composite asset, never to reshape it.
 *
 * Also deliberately NOT here: retrieval infrastructure knobs. Routing width, per-wiki
 * depth, concurrency and retrieval mode are server configuration — exposing them would
 * let a caller silently reshape ranking between two identical questions.
 */
const WORKSPACE_TOOLS: HttpToolDef[] = [
  {
    name: "list_repositories",
    description:
      "列出该 Workspace 内的全部 Repository 及其绑定的 Wiki / CodeGraph 资产。" +
      "用于先看清这个 Workspace 覆盖了哪些仓库；**不需要**先调它再逐个搜索。",
    params: {},
  },
  {
    name: "search_code",
    description:
      "【跨仓库代码检索】在该 Workspace 中检索代码符号（函数 / 方法 / 类 / 接口）。" +
      "服务端会先判断该问题应该去哪几个 Repository 查，再检索这几个 Repository 各自已有的 CodeGraph，" +
      "最后汇总为带出处的证据。**不要**自己列仓库再逐个调用单仓 code-graph 工具。" +
      "返回的每条证据都带 repository / code graph / 文件路径 / 行号，可直接引用。" +
      "注意：本工具只做**符号检索**，不提供跨仓库的调用链或影响面分析。",
    params: {
      query: { type: "string", required: true, description: "符号名或关键词，如 \"JWT validation\"、\"refund\"" },
      repository_ids: {
        type: "array",
        required: false,
        description: "可选：限定只在这些 Repository 中检索（必须属于本 Workspace）。省略时由服务端自动路由。",
      },
      limit: { type: "integer", required: false, default: 20, description: "返回证据条数上限" },
    },
  },
  {
    name: "code_callers",
    description:
      "查找调用某个符号的位置。**逐仓库独立解析后汇总**：每条结果都只表示「在该 Repository 内部，" +
      "谁调用了这个符号」，不同 Repository 的结果之间**不构成跨仓调用链**（本阶段不具备跨仓库调用图能力）。" +
      "每条证据的 metadata.scope 恒为 \"repository\"。",
    params: {
      symbol: { type: "string", required: true, description: "要查调用者的符号名，如 \"validateJwtToken\"" },
      repository_ids: { type: "array", required: false, description: "可选：限定 Repository 范围。" },
      limit: { type: "integer", required: false, default: 20, description: "返回证据条数上限" },
    },
  },
  {
    name: "code_callees",
    description:
      "查找某个符号调用了哪些符号。与 code_callers 同样是**逐仓库独立解析后汇总**，" +
      "不同 Repository 的结果之间不构成跨仓调用链。每条证据的 metadata.scope 恒为 \"repository\"。",
    params: {
      symbol: { type: "string", required: true, description: "要查被调用者的符号名" },
      repository_ids: { type: "array", required: false, description: "可选：限定 Repository 范围。" },
      limit: { type: "integer", required: false, default: 20, description: "返回证据条数上限" },
    },
  },
  {
    name: "find_cross_repository_relations",
    description:
      "【跨仓库关系】返回该 Workspace 中**已用真实源码证据验证过**的跨仓库依赖关系，" +
      "当前支持三类：package_dependency（A 的 package.json 声明依赖 B 发布的包）、" +
      "import_dependency（A 的某个源文件 import 了 B 发布的包，能唯一定位时还会给出 B 中的导出符号）、" +
      "http_call（A 的客户端调用命中 B 提供的 HTTP 路由，且调用点能独立指明被调方）。" +
      "每条关系都带 source/target 的 repository、文件、行号和可核对的源码片段，metadata.scope 恒为 \"workspace\"。" +
      "与 code_callers / code_callees 的区别：那两个是**单仓库内部**的调用关系（scope=\"repository\"），" +
      "本工具返回的才是真正跨越仓库边界的边。" +
      "注意：本工具**不提供**跨仓库多跳调用链、影响面分析，也不会仅凭同名符号或同路径推断关系；" +
      "证据不足时宁可不返回。关系由服务端离线构建，若结果为空说明尚未构建或确实没有可验证的跨仓依赖。",
    params: {
      query: { type: "string", required: false, description: "可选：按仓库名 / 符号 / 文件 / 证据文本过滤（所有词都要命中）" },
      repository_id: { type: "string", required: false, description: "可选：只看与该 Repository 相关的关系（作为起点或终点均可）" },
      symbol: { type: "string", required: false, description: "可选：精确匹配任一端的符号名，如 \"verifyToken\"" },
      relation_type: {
        type: "string",
        required: false,
        enum: ["package_dependency", "import_dependency", "http_call"],
        description: "可选：只看某一类关系",
      },
      limit: { type: "integer", required: false, default: 50, description: "返回条数上限" },
    },
  },
  {
    name: "find_cross_repository_paths",
    description:
      "【跨仓库路径】把已验证的跨仓库关系**按明确的组合规则**串成一条带证据的路径，回答「A 通过哪些仓库连到 C」。" +
      "每条路径都带 semantic，只有三种，含义严格区分：" +
      "static_dependency（整条链都是构建期 / 源码级引用，可以说 A 的静态依赖闭包到达了 C，**粒度是仓库级**）、" +
      "request_flow（**仅**单条已验证的 http_call 边：该调用点执行时会向对方发请求）、" +
      "graph_connectivity（图上连通，但不能给出更强的含义，例如 package→http 这种跨构建期与运行期的组合）。" +
      "**本工具不做影响面分析，不证明代码真的执行过，也不会把两条 HTTP 调用拼成一条运行时链路。**" +
      "多跳 request_flow 在本版本明确不支持：那需要中间仓库内部「路由处理函数是否走到下一个调用点」的控制流事实，关系图里没有这个事实。" +
      "每条路径都会返回每一跳的 relation、file、line、可核对的源码片段，以及每个 join 用了哪条组合规则、两端是靠仓库 / 文件 / 符号哪一级对上的。" +
      "结果里的 coverage 必读：关系图是**高精度但不完整**的（http 路由召回率约 0.338），" +
      "所以 found=false 只代表**当前已索引的静态关系图里没有找到路径**，不代表两个仓库之间不存在依赖。",
    params: {
      from_repository_id: {
        type: "string",
        required: true,
        description: "起点 Repository（repo- 开头，必须属于本 Workspace）",
      },
      to_repository_id: {
        type: "string",
        required: false,
        description: "终点 Repository。省略时返回从起点出发在 max_hops 内可达的所有 Repository。",
      },
      relation_types: {
        type: "array",
        required: false,
        description: "可选：只允许这些关系类型参与组合，如 [\"package_dependency\", \"import_dependency\"]",
      },
      semantics: {
        type: "array",
        required: false,
        description: "可选：只要这些语义的路径，如 [\"static_dependency\"]",
      },
      max_hops: { type: "integer", required: false, default: 3, description: "最大跳数，服务端上限 5" },
      limit: { type: "integer", required: false, default: 25, description: "返回路径条数上限，服务端上限 200" },
    },
  },
  {
    name: "analyze_cross_repository_impact",
    description:
      "【跨仓库影响面】给定一个**有明确类型**的变更，沿已验证的跨仓库关系推导哪些仓库可能受影响，并给出每一跳的规则与证据。" +
      "Performs evidence-backed static impact analysis over verified cross-repository relations. " +
      "第一原则：**reachable ≠ affected**。图上连通不等于会被影响，本工具只在「边上的证据点名了发生变化的那个东西」时才传播。" +
      "所以变更必须有类型：symbol_removed / symbol_signature_changed / package_api_changed / " +
      "http_endpoint_removed / http_endpoint_changed / http_contract_changed / file_changed。" +
      "「B 里有东西改了」这种没有类型的输入会被拒绝，因为它只能靠遍历所有边来回答，那就是可达性而不是影响面。" +
      "影响的方向与关系存储方向**相反**：A --package_dependency--> B 表示 A 依赖 B，所以 B 变了才可能影响 A，反过来不成立。" +
      "level 有三种，描述的是**传播状态而不是严重程度**：" +
      "direct（一跳，且这条边的证据点名了变化的符号 / 路由 / 包）、" +
      "transitive（多跳且每一跳都是静态关系，只能说目标的构建闭包里含有被改的代码，**不能说目标用到了它**）、" +
      "potential（边是真的，但证据点不出变化的是什么，例如 namespace import、没有 schema 证据的 contract 变更）。" +
      "**本工具不证明代码真的执行过，不做运行时追踪，不做数据流分析，也不给 blast radius 打分。**" +
      "结果里的 coverage 必读：关系图是**高精度但不完整**的（http 路由召回率约 0.338）。" +
      "**found=false 只代表当前已索引的静态关系图里没有找到影响，绝不代表这次变更是安全的**——本接口在设计上就没有 safe 这个语义。",
    params: {
      repository_id: {
        type: "string",
        required: true,
        description: "发生变更的 Repository（repo- 开头，必须属于本 Workspace）",
      },
      change_type: {
        type: "string",
        required: true,
        enum: [...PHASE_2D_CHANGE_TYPES],
        description:
          "变更类型。symbol_* 需要 symbol；http_* 需要 http_method + http_path；file_changed 需要 file。" +
          "填了与类型无关的字段会报 400 而不是被忽略。",
      },
      symbol: { type: "string", required: false, description: "symbol_removed / symbol_signature_changed 必填，如 \"verify\"" },
      qualified_name: { type: "string", required: false, description: "可选：符号的限定名，用于区分同名导出" },
      file: { type: "string", required: false, description: "file_changed 必填，仓库内相对路径" },
      http_method: { type: "string", required: false, description: "http_* 必填，如 \"GET\"" },
      http_path: { type: "string", required: false, description: "http_* 必填，服务端实际提供的路径，如 \"/users/:id\"" },
      package_name: { type: "string", required: false, description: "可选：package_api_changed 时缩小到某个包名" },
      levels: {
        type: "array",
        required: false,
        description: "可选：只要这些 level，如 [\"direct\"]",
      },
      relation_types: {
        type: "array",
        required: false,
        description: "可选：只允许这些关系类型传播变更",
      },
      max_hops: { type: "integer", required: false, default: 3, description: "最大跳数，服务端上限 5" },
      limit: { type: "integer", required: false, default: 50, description: "返回条数上限，服务端上限 500" },
    },
  },
  {
    name: "search_wikis",
    description:
      "【跨仓库首选】一次调用检索该 Workspace 的仓库文档。服务端会自动完成：" +
      "① 判断该问题应该去哪几个 Repository 查；② 只检索这几个 Repository 的 Wiki；" +
      "③ 对候选证据做统一重排，使不同仓库的结果可以直接比较。" +
      "**不要**先 list_repositories 再自己循环调用单 wiki 搜索——那样更慢，而且拿不到可比的排序。" +
      "返回的每条证据都带 repository / wiki / 页面位置，可直接引用并回查原页。",
    params: {
      query: { type: "string", required: true, description: "自然语言问题或关键词" },
      repository_ids: {
        type: "array",
        required: false,
        description:
          "可选：限定只在这些 Repository 中检索（必须属于本 Workspace）。省略时由服务端自动路由。",
      },
      limit: { type: "integer", required: false, default: 20, description: "返回证据条数上限" },
    },
  },
];

/** Agent read-only whitelist — management ops NOT included. */
const WIKI_TOOL_NAMES = new Set(WIKI_TOOLS.map((t) => t.name));
const CODE_GRAPH_TOOL_NAMES = new Set(CODE_GRAPH_TOOLS.map((t) => t.name));
const WORKSPACE_TOOL_NAMES = new Set(WORKSPACE_TOOLS.map((t) => t.name));
/** The code subset — gated on code retrieval actually being wired. */
const CODE_TOOL_NAMES = new Set(["search_code", "code_callers", "code_callees"]);
/** The relation subset — gated on relation discovery actually being wired. */
const RELATION_TOOL_NAMES = new Set(["find_cross_repository_relations"]);
/** The path subset — gated on path composition actually being wired. */
const PATH_TOOL_NAMES = new Set(["find_cross_repository_paths"]);
/** The impact subset — gated on impact analysis actually being wired. */
const IMPACT_TOOL_NAMES = new Set(["analyze_cross_repository_impact"]);
/** Agent tool name → the code operation it runs. */
const CODE_TOOL_OPERATION: Record<string, CodeRetrievalOperation> = {
  search_code: "search",
  code_callers: "callers",
  code_callees: "callees",
};

// ═══════════════════════════════════════════════════════════════════════
//  Route Factory
// ═══════════════════════════════════════════════════════════════════════

export function createToolsRoutes(deps: ToolsRouteDeps): Hono {
  const app = new Hono();
  const {
    wikiService, wikiMgr, cgService, instancePool,
    workspaceService, workspaceRetriever, workspaceCodeSearch, relationSearch, pathSearch,
    impactAnalysis,
  } = deps;

  // ── POST /tools/list ──

  app.post("/list", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) {
      return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    }
    const knowledgeId = body.knowledge_id;
    if (typeof knowledgeId !== "string" || !knowledgeId) {
      return c.json(wrapError(400, "knowledge_id is required"), 400);
    }

    let type: "wiki" | "code-graph" | "workspace";
    let tools: HttpToolDef[];
    let name: string;
    let summary: string | null;
    let status: string;

    if (isWorkspaceId(knowledgeId)) {
      if (!workspaceService) {
        return c.json(wrapError(404, "knowledge resource not found"), 404);
      }
      type = "workspace";
      // Never advertise a capability this deployment cannot serve: without code search
      // wired, the code tools would 503 on first use.
      tools = WORKSPACE_TOOLS.filter(
        (t) =>
          (workspaceCodeSearch || !CODE_TOOL_NAMES.has(t.name)) &&
          (relationSearch || !RELATION_TOOL_NAMES.has(t.name)) &&
          (pathSearch || !PATH_TOOL_NAMES.has(t.name)) &&
          (impactAnalysis || !IMPACT_TOOL_NAMES.has(t.name)),
      );
      const row = workspaceService.getWorkspace(serviceId, knowledgeId);
      if (!row) return c.json(wrapError(404, "knowledge resource not found"), 404);
      name = row.name;
      summary = row.description ?? null;
      // A collection has no build pipeline of its own — it is queryable as soon as it
      // exists; per-wiki readiness surfaces as `failures` inside a search response.
      status = "ready";
    } else if (isWikiId(knowledgeId)) {
      type = "wiki";
      tools = WIKI_TOOLS;
      const row = wikiService.getById(serviceId, knowledgeId);
      if (!row) return c.json(wrapError(404, "knowledge resource not found"), 404);
      name = row.name;
      summary = row.summary ?? null;
      status = row.status;
    } else if (isCodeGraphId(knowledgeId)) {
      type = "code-graph";
      tools = CODE_GRAPH_TOOLS;
      const row = cgService.getById(serviceId, knowledgeId);
      if (!row) return c.json(wrapError(404, "knowledge resource not found"), 404);
      name = row.repo_name || row.repo_url;
      summary = row.summary ?? null;
      status = row.status;
    } else {
      return c.json(wrapError(400, `invalid knowledge_id format: ${knowledgeId}`), 400);
    }

    return c.json(wrapOk({
      knowledge_id: knowledgeId,
      type,
      name,
      summary,
      status,
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        params: t.params,
      })),
    }));
  });

  // ── POST /tools/call ──

  app.post("/call", async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const serviceId = c.req.header("x-tdai-service-id");
    if (!isValidIdSegment(serviceId)) {
      return c.json(wrapError(400, "x-tdai-service-id header is required"), 400);
    }
    const knowledgeId = body.knowledge_id;
    if (typeof knowledgeId !== "string" || !knowledgeId) {
      return c.json(wrapError(400, "knowledge_id is required"), 400);
    }
    const toolName = body.tool_name;
    if (typeof toolName !== "string" || !toolName) {
      return c.json(wrapError(400, "tool_name is required"), 400);
    }
    const params = body.params;
    if (!params || typeof params !== "object") {
      return c.json(wrapError(400, "params is required (object)"), 400);
    }

    const toolParams = params as Record<string, unknown>;

    if (isWorkspaceId(knowledgeId)) {
      if (!workspaceService || !workspaceRetriever) {
        return c.json(wrapError(404, "workspace not found"), 404);
      }
      // Whitelist check — management tools are not reachable from here at all.
      if (!WORKSPACE_TOOL_NAMES.has(toolName)) {
        return c.json(wrapError(403, `unknown tool: '${toolName}' for workspace '${knowledgeId}'. Use tools/list to discover available tools.`), 403);
      }

      const row = workspaceService.getWorkspace(serviceId, knowledgeId);
      if (!row) return c.json(wrapError(404, "workspace not found"), 404);

      if (IMPACT_TOOL_NAMES.has(toolName)) {
        if (!impactAnalysis) {
          return c.json(wrapError(503, "cross-repository impact analysis is not available"), 503);
        }
        return executeWorkspaceImpactTool(serviceId, knowledgeId, toolParams, impactAnalysis);
      }

      if (PATH_TOOL_NAMES.has(toolName)) {
        if (!pathSearch) {
          return c.json(wrapError(503, "cross-repository path composition is not available"), 503);
        }
        return executeWorkspacePathTool(serviceId, knowledgeId, toolParams, pathSearch);
      }

      if (RELATION_TOOL_NAMES.has(toolName)) {
        if (!relationSearch) {
          return c.json(wrapError(503, "cross-repository relation search is not available"), 503);
        }
        return executeWorkspaceRelationTool(serviceId, knowledgeId, toolParams, relationSearch);
      }

      if (CODE_TOOL_NAMES.has(toolName)) {
        if (!workspaceCodeSearch) {
          return c.json(wrapError(503, "workspace code search is not available"), 503);
        }
        return executeWorkspaceCodeTool(
          serviceId,
          knowledgeId,
          CODE_TOOL_OPERATION[toolName],
          toolParams,
          workspaceCodeSearch,
        );
      }

      return executeWorkspaceTool(
        serviceId,
        toolName,
        knowledgeId,
        toolParams,
        workspaceService,
        workspaceRetriever,
      );
    }

    if (isWikiId(knowledgeId)) {
      // Whitelist check
      if (!WIKI_TOOL_NAMES.has(toolName)) {
        return c.json(wrapError(403, `unknown tool: '${toolName}' for wiki resource '${knowledgeId}'. Use tools/list to discover available tools.`), 403);
      }

      const row = wikiService.getById(serviceId, knowledgeId);
      if (!row) return c.json(wrapError(404, "wiki not found"), 404);

      return executeWikiTool(serviceId, toolName, row, toolParams, wikiService, wikiMgr);
    }

    if (isCodeGraphId(knowledgeId)) {
      // Whitelist check
      if (!CODE_GRAPH_TOOL_NAMES.has(toolName)) {
        return c.json(wrapError(403, `unknown tool: '${toolName}' for code-graph resource '${knowledgeId}'. Use tools/list to discover available tools.`), 403);
      }

      const row = cgService.getById(serviceId, knowledgeId);
      if (!row) return c.json(wrapError(404, "code graph not found"), 404);

      return executeCodeGraphTool(serviceId, toolName, row, toolParams, cgService, instancePool);
    }

    return c.json(wrapError(400, `invalid knowledge_id format: ${knowledgeId}`), 400);
  });

  return app;
}

// ═══════════════════════════════════════════════════════════════════════
//  Wiki tool execution
// ═══════════════════════════════════════════════════════════════════════

async function executeWikiTool(
  serviceId: string,
  toolName: string,
  row: { wiki_id: string; team_id: string; status: string; name: string },
  params: Record<string, unknown>,
  wikiService: WikiService,
  wikiMgr: WikiSourceManager,
): Promise<Response> {
  const { wiki_id, team_id } = row;

  switch (toolName) {
    case "get_info": {
      const detail = wikiService.get(serviceId, team_id, wiki_id);
      if (!detail) return Response.json(wrapError(404, "wiki not found"), { status: 404 });
      return Response.json(wrapOk(detail));
    }
    case "search": {
      const query = params.query;
      if (typeof query !== "string" || !query) {
        return Response.json(wrapError(400, "query is required"), { status: 400 });
      }
      if (row.status !== "ready") {
        return Response.json(wrapOk({ results: [], links: [], count: 0 }));
      }
      const limit = typeof params.limit === "number" ? params.limit : 20;
      const response = wikiMgr.search(wiki_id, query, limit);
      return Response.json(wrapOk(response));
    }
    case "list_pages": {
      if (row.status !== "ready") {
        return Response.json(wrapOk({ items: [] }));
      }
      const items = wikiService.pageLs(serviceId, team_id, wiki_id);
      if (items === null) return Response.json(wrapError(404, "wiki not found"), { status: 404 });
      return Response.json(wrapOk({ items }));
    }
    case "read_page": {
      const refs = params.refs;
      if (!Array.isArray(refs) || refs.length === 0) {
        return Response.json(wrapError(400, "refs is required (non-empty array)"), { status: 400 });
      }
      if (row.status !== "ready") {
        return Response.json(wrapOk({ items: [] }));
      }
      const result = wikiService.pageReadMany(serviceId, team_id, wiki_id, refs as string[]);
      return Response.json(wrapOk({ items: result }));
    }
    case "get_graph": {
      if (row.status !== "ready") {
        return Response.json(wrapOk({ nodes: [], edges: [], communities: [] }));
      }
      const graphData = wikiMgr.graph(wiki_id);
      return Response.json(wrapOk(graphData));
    }
    case "list_raw": {
      const items = wikiService.rawLs(serviceId, team_id, wiki_id);
      if (items === null) return Response.json(wrapError(404, "wiki not found"), { status: 404 });
      return Response.json(wrapOk({ items }));
    }
    case "read_raw": {
      const filenames = params.filenames;
      if (!Array.isArray(filenames) || filenames.length === 0) {
        return Response.json(wrapError(400, "filenames is required (non-empty array)"), { status: 400 });
      }
      const result = wikiService.rawReadMany(serviceId, team_id, wiki_id, filenames as string[]);
      return Response.json(wrapOk({ items: result }));
    }
    default:
      return Response.json(wrapError(403, `unknown tool: ${toolName}`), { status: 403 });
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  Workspace tool execution (read-only)
// ═══════════════════════════════════════════════════════════════════════

async function executeWorkspaceTool(
  serviceId: string,
  toolName: string,
  workspaceId: string,
  params: Record<string, unknown>,
  workspaceService: WorkspaceService,
  searchService: WorkspaceRetriever,
): Promise<Response> {
  switch (toolName) {
    case "list_repositories": {
      const repositories = workspaceService.listWorkspaceRepositories(serviceId, workspaceId);
      return Response.json(
        wrapOk({
          workspace_id: workspaceId,
          total: repositories.length,
          items: repositories.map((p) => ({
            ...toWorkspaceRepositoryDetail(p),
            assets: (workspaceService.listRepositoryAssets(serviceId, p.repository_id) ?? []).map((a) => ({
              asset_type: a.asset_type,
              asset_id: a.asset_id,
            })),
          })),
        }),
      );
    }
    case "search_wikis": {
      const query = params.query;
      if (typeof query !== "string" || !query.trim()) {
        return Response.json(wrapError(400, "query is required"), { status: 400 });
      }
      let repositoryIds: string[] | undefined;
      if (params.repository_ids !== undefined) {
        // Namespace-strict, like every other id on this service: a `wiki-` id here is a
        // caller mistake and is named as such, not silently reported as "not a member".
        if (
          !Array.isArray(params.repository_ids) ||
          !params.repository_ids.every((v): v is string => typeof v === "string" && isWorkspaceRepositoryId(v))
        ) {
          return Response.json(
            wrapError(400, "repository_ids must be an array of repo- ids"),
            { status: 400 },
          );
        }
        repositoryIds = params.repository_ids;
      }

      // Only `query`, `repository_ids` and `limit` are forwarded. Retrieval
      // infrastructure — routing width, per-wiki depth, concurrency, retrieval mode,
      // debug output — is server configuration and is deliberately NOT reachable from an
      // Agent: it would let a caller silently reshape ranking between calls.
      const outcome = await searchService.search({
        serviceId,
        workspaceId,
        query,
        repositoryIds,
        limit: typeof params.limit === "number" ? params.limit : undefined,
      });
      if (outcome.kind === "workspace_not_found") {
        return Response.json(wrapError(404, "workspace not found"), { status: 404 });
      }
      if (outcome.kind === "invalid_repository_ids") {
        return Response.json(
          wrapError(400, `repository_ids not in this workspace: ${outcome.repositoryIds.join(", ")}`),
          { status: 400 },
        );
      }
      // Structured JSON with explicit sources — the Harness summarises, not this service.
      return Response.json(wrapOk(outcome.response));
    }
    default:
      return Response.json(wrapError(403, `unknown tool: ${toolName}`), { status: 403 });
  }
}

/**
 * Workspace CODE tool execution (read-only, cross-repository aggregation).
 *
 * Only `query`/`symbol`, `repository_ids` and `limit` are forwarded. Routing width,
 * per-graph depth, concurrency and retrieval mode are server configuration and are not
 * reachable from a tool call — an Agent must not be able to reshape ranking between two
 * identical questions.
 */
async function executeWorkspaceCodeTool(
  serviceId: string,
  workspaceId: string,
  operation: CodeRetrievalOperation,
  params: Record<string, unknown>,
  codeSearch: WorkspaceCodeSearchService,
): Promise<Response> {
  const symbol = typeof params.symbol === "string" ? params.symbol.trim() : "";
  const query = typeof params.query === "string" ? params.query.trim() : "";

  if (operation === "search" && !query) {
    return Response.json(wrapError(400, "query is required"), { status: 400 });
  }
  if (operation !== "search" && !symbol) {
    return Response.json(wrapError(400, "symbol is required"), { status: 400 });
  }

  let repositoryIds: string[] | undefined;
  if (params.repository_ids !== undefined) {
    if (
      !Array.isArray(params.repository_ids) ||
      !params.repository_ids.every((v): v is string => typeof v === "string" && isWorkspaceRepositoryId(v))
    ) {
      return Response.json(wrapError(400, "repository_ids must be an array of repo- ids"), { status: 400 });
    }
    repositoryIds = params.repository_ids;
  }

  const outcome = await codeSearch.search({
    serviceId,
    workspaceId,
    query: query || symbol,
    ...(symbol ? { symbol } : {}),
    operation,
    ...(repositoryIds ? { repositoryIds } : {}),
    limit: typeof params.limit === "number" ? params.limit : undefined,
  });

  if (outcome.kind === "workspace_not_found") {
    return Response.json(wrapError(404, "workspace not found"), { status: 404 });
  }
  if (outcome.kind === "symbol_required") {
    return Response.json(wrapError(400, "symbol is required"), { status: 400 });
  }
  if (outcome.kind === "invalid_repository_ids") {
    return Response.json(
      wrapError(400, `repository_ids not in this workspace: ${outcome.repositoryIds.join(", ")}`),
      { status: 400 },
    );
  }
  // Structured evidence with explicit provenance — the Agent reasons, not this service.
  return Response.json(wrapOk(outcome.response));
}

/**
 * Workspace RELATION tool execution (read-only, cross-repository).
 *
 * Reads only. This tool cannot trigger a rebuild: discovery is expensive and is a
 * control-plane operation, exactly like create/bind. An Agent reads the relation graph;
 * it does not get to rebuild it.
 *
 * `include_stale` is also NOT forwarded — a stale relation is one whose evidence has
 * disappeared, and handing that to an Agent as an answer would be the one thing this
 * whole layer exists to prevent.
 */
async function executeWorkspaceRelationTool(
  serviceId: string,
  workspaceId: string,
  params: Record<string, unknown>,
  relationSearch: WorkspaceRelationSearchService,
): Promise<Response> {
  const query = typeof params.query === "string" ? params.query.trim() : "";
  const symbol = typeof params.symbol === "string" ? params.symbol.trim() : "";

  const repositoryId = params.repository_id;
  if (repositoryId !== undefined) {
    if (typeof repositoryId !== "string" || !isWorkspaceRepositoryId(repositoryId)) {
      return Response.json(wrapError(400, "repository_id must be a repo- id"), { status: 400 });
    }
  }

  let relationTypes: CrossRepositoryRelationType[] | undefined;
  if (params.relation_type !== undefined) {
    if (!isCrossRepositoryRelationType(params.relation_type)) {
      return Response.json(
        wrapError(
          400,
          `unknown relation_type. Supported: ${PHASE_2B_RELATION_TYPES.join(", ")}`,
        ),
        { status: 400 },
      );
    }
    relationTypes = [params.relation_type];
  }

  const outcome = relationSearch.search({
    serviceId,
    workspaceId,
    ...(query ? { query } : {}),
    ...(symbol ? { symbol } : {}),
    ...(typeof repositoryId === "string" ? { repositoryId } : {}),
    ...(relationTypes ? { relationTypes } : {}),
    limit: typeof params.limit === "number" ? params.limit : undefined,
  });

  if (outcome.kind === "workspace_not_found") {
    return Response.json(wrapError(404, "workspace not found"), { status: 404 });
  }
  return Response.json(wrapOk(outcome.response));
}

/**
 * Workspace PATH tool execution (read-only, cross-repository, derived).
 *
 * Reads only, like the relation tool: composing paths does not build relations, and
 * rebuild stays a control-plane action.
 *
 * Two things are deliberately NOT forwarded from the Agent surface:
 *   - `debug`, which returns the rejected-composition log. That is an operator's view of
 *     why the rules said no, not an answer;
 *   - `min_confidence`, `max_expansions` and `timeout_ms`, which are traversal
 *     infrastructure knobs. Exposing them would let a caller silently reshape what
 *     "no path" means between two identical questions — the same reasoning that keeps
 *     routing width and rerank mode off the search tools.
 */
async function executeWorkspacePathTool(
  serviceId: string,
  workspaceId: string,
  params: Record<string, unknown>,
  pathSearch: WorkspacePathSearchService,
): Promise<Response> {
  const from = params.from_repository_id;
  if (typeof from !== "string" || !isWorkspaceRepositoryId(from)) {
    return Response.json(wrapError(400, "from_repository_id must be a repo- id"), { status: 400 });
  }

  const to = params.to_repository_id;
  if (to !== undefined && to !== null && to !== "") {
    if (typeof to !== "string" || !isWorkspaceRepositoryId(to)) {
      return Response.json(wrapError(400, "to_repository_id must be a repo- id"), { status: 400 });
    }
  }

  let relationTypes: CrossRepositoryRelationType[] | undefined;
  if (params.relation_types !== undefined) {
    if (!Array.isArray(params.relation_types)) {
      return Response.json(wrapError(400, "relation_types must be an array"), { status: 400 });
    }
    const invalid = params.relation_types.filter((v) => !isCrossRepositoryRelationType(v));
    if (invalid.length > 0) {
      return Response.json(
        wrapError(400, `unknown relation type: ${invalid.join(", ")}. Supported: ${PHASE_2B_RELATION_TYPES.join(", ")}`),
        { status: 400 },
      );
    }
    relationTypes = params.relation_types as CrossRepositoryRelationType[];
  }

  let semantics: WorkspacePathSemantic[] | undefined;
  if (params.semantics !== undefined) {
    if (!Array.isArray(params.semantics)) {
      return Response.json(wrapError(400, "semantics must be an array"), { status: 400 });
    }
    const invalid = params.semantics.filter((v) => !isWorkspacePathSemantic(v));
    if (invalid.length > 0) {
      return Response.json(
        wrapError(400, `unknown path semantic: ${invalid.join(", ")}. Supported: ${PHASE_2C_PATH_SEMANTICS.join(", ")}`),
        { status: 400 },
      );
    }
    semantics = params.semantics as WorkspacePathSemantic[];
  }

  const outcome = pathSearch.findPaths({
    serviceId,
    workspaceId,
    fromRepositoryId: from,
    ...(typeof to === "string" && to ? { toRepositoryId: to } : {}),
    ...(relationTypes ? { relationTypes } : {}),
    ...(semantics ? { semantics } : {}),
    ...(typeof params.max_hops === "number" ? { maxHops: params.max_hops } : {}),
    ...(typeof params.limit === "number" ? { maxPaths: params.limit } : {}),
  });

  if (outcome.kind === "workspace_not_found") {
    return Response.json(wrapError(404, "workspace not found"), { status: 404 });
  }
  if (outcome.kind === "repository_not_in_workspace") {
    return Response.json(
      wrapError(404, `repository not in this workspace: ${outcome.repositoryIds.join(", ")}`),
      { status: 404 },
    );
  }
  return Response.json(wrapOk(outcome.response));
}

/**
 * `analyze_cross_repository_impact` — the Agent surface over Phase 2D.
 *
 * Same discipline as the path tool: the Agent gets the question and the bounds it can
 * reason about, and NOT the operator knobs. Deliberately absent here:
 *
 *   - `debug`, which returns the propagations the rules declined. That is a diagnostic
 *     about why the engine said no, not an answer, and an Agent that saw a list of
 *     rejected repositories would be strongly tempted to report them as maybes;
 *   - `min_confidence`, `max_expansions` and `timeout_ms`, which are traversal
 *     infrastructure. Exposing them would let a caller silently reshape what "no impact"
 *     means between two identical questions — and "no impact" is the one answer in this
 *     API that must never be cheap to manufacture.
 *
 * Validation is the shared `validateChangeDescriptor`, so the Agent gets exactly the same
 * errors as the HTTP route for exactly the same mistakes.
 */
async function executeWorkspaceImpactTool(
  serviceId: string,
  workspaceId: string,
  params: Record<string, unknown>,
  impactAnalysis: WorkspaceImpactAnalysisService,
): Promise<Response> {
  const repositoryId = params.repository_id;
  if (typeof repositoryId !== "string" || !isWorkspaceRepositoryId(repositoryId)) {
    return Response.json(wrapError(400, "repository_id must be a repo- id"), { status: 400 });
  }

  const validation = validateChangeDescriptor({
    workspaceId,
    repositoryId,
    changeType: params.change_type,
    symbol: params.symbol,
    qualifiedName: params.qualified_name,
    file: params.file,
    httpMethod: params.http_method,
    httpPath: params.http_path,
    packageName: params.package_name,
    description: params.description,
  });
  if (!validation.ok) {
    return Response.json(
      wrapError(400, validation.problems.map((pr) => `${pr.field}: ${pr.message}`).join("; ")),
      { status: 400 },
    );
  }

  let relationTypes: CrossRepositoryRelationType[] | undefined;
  if (params.relation_types !== undefined) {
    if (!Array.isArray(params.relation_types)) {
      return Response.json(wrapError(400, "relation_types must be an array"), { status: 400 });
    }
    const invalid = params.relation_types.filter((v) => !isCrossRepositoryRelationType(v));
    if (invalid.length > 0) {
      return Response.json(
        wrapError(400, `unknown relation type: ${invalid.join(", ")}. Supported: ${PHASE_2B_RELATION_TYPES.join(", ")}`),
        { status: 400 },
      );
    }
    relationTypes = params.relation_types as CrossRepositoryRelationType[];
  }

  let levels: ImpactLevel[] | undefined;
  if (params.levels !== undefined) {
    if (!Array.isArray(params.levels)) {
      return Response.json(wrapError(400, "levels must be an array"), { status: 400 });
    }
    const invalid = params.levels.filter((v) => !isImpactLevel(v));
    if (invalid.length > 0) {
      return Response.json(
        wrapError(400, `unknown impact level: ${invalid.join(", ")}. Supported: ${IMPACT_LEVELS.join(", ")}`),
        { status: 400 },
      );
    }
    levels = params.levels as ImpactLevel[];
  }

  const outcome = impactAnalysis.analyze({
    serviceId,
    change: validation.change,
    ...(relationTypes ? { relationTypes } : {}),
    ...(levels ? { levels } : {}),
    ...(typeof params.max_hops === "number" ? { maxHops: params.max_hops } : {}),
    ...(typeof params.limit === "number" ? { maxResults: params.limit } : {}),
  });

  if (outcome.kind === "workspace_not_found") {
    return Response.json(wrapError(404, "workspace not found"), { status: 404 });
  }
  if (outcome.kind === "repository_not_in_workspace") {
    return Response.json(
      wrapError(404, `repository not in this workspace: ${outcome.repositoryIds.join(", ")}`),
      { status: 404 },
    );
  }
  return Response.json(wrapOk(outcome.response));
}

// ═══════════════════════════════════════════════════════════════════════
//  Code-Graph tool execution
// ═══════════════════════════════════════════════════════════════════════

// Reuse the query specs from code-graph routes

/**
 * 对外暴露的 codegraph 查询工具名（不含 get_info，get_info 在调用方特殊处理）。
 * 单一真相源：tools.ts 的 CODE_GRAPH_TOOLS、code-graph.ts 的路由注册、
 * toCodeGraphToolName 的校验列表，全部从这里来。
 */
export const CODEGRAPH_QUERY_TOOL_NAMES: readonly string[] = [
  "search", "explore", "callers", "callees", "impact", "node", "status", "files",
];

/**
 * 把对外暴露的工具名映射为 executeTool 接受的内部工具名。
 * 对外统一用短名（node / status / files），内部统一加 codegraph_ 前缀。
 */
export function toCodeGraphToolName(externalName: string): string | undefined {
  return CODEGRAPH_QUERY_TOOL_NAMES.includes(externalName) ? `codegraph_${externalName}` : undefined;
}

async function executeCodeGraphTool(
  serviceId: string,
  toolName: string,
  row: { code_graph_id: string; team_id: string; status: string },
  params: Record<string, unknown>,
  cgService: CodeGraphService,
  instancePool: CodeGraphInstancePool,
): Promise<Response> {
  const { code_graph_id, team_id } = row;

  // get_info is a simple metadata return
  if (toolName === "get_info") {
    const detail = cgService.get(serviceId, team_id, code_graph_id);
    if (!detail) return Response.json(wrapError(404, "code graph not found"), { status: 404 });
    return Response.json(wrapOk(detail));
  }

  // All other tools require synced status
  if (row.status !== "ready") {
    return Response.json(wrapOk({ text: "", isError: false }));
  }

  // Map tool name to internal codegraph action
  const cgToolName = toCodeGraphToolName(toolName);
  if (!cgToolName) {
    return Response.json(wrapError(403, `unknown tool: ${toolName}`), { status: 403 });
  }

  // Build toolParams — map HTTP params to code-graph executeTool params
  const toolParams: Record<string, unknown> = { code_graph_id };
  for (const [k, v] of Object.entries(params)) {
    toolParams[k] = v;
  }

  let instance = instancePool.get(code_graph_id);
  if (!instance && instancePool.loadIfMissing) {
    const dir = cgService.dirFor(serviceId, team_id, code_graph_id);
    instance = await instancePool.loadIfMissing(code_graph_id, dir);
  }
  if (!instance) {
    return Response.json(wrapError(503, "code graph instance not loaded"), { status: 503 });
  }

  const result = await executeCodeTool(instance, cgToolName, toolParams);
  return Response.json(wrapOk(result), { status: result.isError ? 500 : 200 });
}
