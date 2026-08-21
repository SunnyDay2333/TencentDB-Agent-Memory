# MemoryKnowledge（Knowledge Service）

本目录是 monorepo 内的 **Knowledge Service（KS）**：用户侧 Wiki + Code-Graph 引擎。  
管控面在 [`../MemoryPanel`](../MemoryPanel/)。

默认端口 **8421**，API 前缀 **`/v3`**。

## 做什么

| 能力 | 说明 |
| --- | --- |
| **LLM-Wiki** | 上传/拉取文档 → LLM 抽取结构化页面 → FTS5 全文检索 + 知识图谱 |
| **Code-Graph** | `git clone` 仓库 → CodeGraph 索引（符号、调用、文件树）→ 探索查询 |
| **Workspace**（跨仓库知识工作区） | 把一个团队的多个 Repository 组织成复合知识资产。Agent 一次提问，服务端自动路由到最相关的若干仓库、只检索它们的 Wiki / CodeGraph，再统一重排，返回带仓库出处的可追溯证据；并可在这些仓库之间发现**有源码证据支撑**的跨仓依赖关系 |
| **Auto-Sync**（可选） | 定时扫描 code-graph，FIFO 队列 + worker pool 自动拉取 git 更新并重建索引。默认关闭，见 `docs/data-flow.md` §9。 |
| **Tools** | `POST /v3/tools/list`、`/v3/tools/call`，供 Agent / Kernel 自发现调用 |
| **状态回调** | ingest/sync 完成后回调 Panel（`TMC_CALLBACK_URL`），再写远端 meta / knowledge |

单独 `pnpm dev` 可以起服务；产品链路里必须有 Panel 推 `llm_binding`、收 callback、写远端元数据。

## 源码结构

```text
MemoryKnowledge/
├── src/
│   ├── server.ts           # Hono 入口：挂路由、Swagger、启动监听
│   ├── module.ts           # 组装 store / wiki / code-graph / 队列 / 恢复
│   ├── config.ts           # 环境变量
│   ├── callback.ts         # → Panel status-callback
│   ├── telemetry.ts        # 可选 Langfuse（未配 KEY 则关闭）
│   ├── routes/             # wiki / code-graph / workspace / tools / llm-binding / health
│   ├── engines/
│   │   ├── wiki/           # ingest-v2、索引、图谱搜索
│   │   └── code/           # CodeGraph bridge
│   ├── retrieval/          # 检索大脑：repository-profile / repository-retriever
│   │                       #   reranker / workspace-retriever / evidence / config
│   ├── store/              # SQLite（Drizzle）+ 构建队列 + llm_binding
│   │                       #   workspace-{store,service}.ts
│   ├── source-fetcher/     # Git 拉取
│   ├── mcp/                # MCP stdio（转发到本机 HTTP API）
│   ├── db/                 # schema / client
│   └── middleware/
├── docs/                   # 设计与 API 细节
├── Dockerfile              # KS 单镜像（可选）
└── docker-compose.yml      # 本地一键跑 KS 容器（可选）
```

## 本地启动

生产/联调若要用 **Panel + KS 一体镜像**，直接拉 [`agentmemory/memory-hub`](https://hub.docker.com/r/agentmemory/memory-hub)（用法见 [`../deploy/panel-knowledge-combined/README.md`](../deploy/panel-knowledge-combined/README.md)）。下面是只跑本服务源码的方式：

```bash
cd MemoryKnowledge
pnpm install --ignore-workspace
cp .env.example .env
# 编辑 .env（见下）
pnpm dev
```

```bash
curl -s http://127.0.0.1:8421/health
# Swagger: http://127.0.0.1:8421/docs
```

与 Panel 联调时（Panel 默认 `8123`），KS `.env` 至少：

```dotenv
PORT=8421
API_PREFIX=/v3
KNOWLEDGE_DATA_DIR=./data
KNOWLEDGE_DB_PATH=./data/knowledge.db
KNOWLEDGE_PUBLIC_BASE_URL=http://127.0.0.1:8421/v3   # Agent 可达，必须含 /v3
TMC_CALLBACK_URL=http://127.0.0.1:8123               # Panel 根地址，不要带 callback path
LLM_MODE=proxy
LLM_MODEL=Memory-Model
```

Panel 侧（Panel 自己的 `.env`，不是 KS）：

```dotenv
KNOWLEDGE_SERVICE_URL=http://127.0.0.1:8421
```

| 变量 | 谁读 | 带 `/v3`？ |
| --- | --- | --- |
| `KNOWLEDGE_PUBLIC_BASE_URL` | KS → 写入资源 `service_url` | 要 |
| Panel `KNOWLEDGE_SERVICE_URL` | Panel → 调 KS 管理 API | 不要 |
| `TMC_CALLBACK_URL` | KS → 回调 Panel | 不要（只填根） |

`LLM_MODE=proxy`（默认）：Wiki 用 Panel 按 `x-tdai-service-id` 推送的 `llm_binding`，本地不必起 Proxy。  
`LLM_MODE=custom`：在 `.env` 设 `LLM_API_KEY` / `LLM_BASE_URL`（及可选 `LLM_PROTOCOL=anthropic`）。

## 常用命令

```bash
pnpm dev          # HTTP API（tsx 热更）
pnpm dev:mcp      # MCP stdio（另开终端；需 HTTP 已起）
pnpm typecheck
pnpm test
pnpm build        # tsdown → dist/
```

## Workspace（跨仓库知识工作区）

把「一个团队的十几个仓库文档」组织成一个 Agent 可以**一次提问**的复合知识资产。
Workspace 只是知识组织 + 检索范围，**不是** Harness 的执行工作区，也不对应任何工作目录。

```text
Team
└── Workspace (ws-)              一个团队内的跨仓库知识范围
    └── Repository (repo-)       一个软件仓库
        ├── Wiki (wiki-)         绑定已有资产，复用现有单 Wiki 引擎，索引不合并
        └── CodeGraph (cg-)      绑定已有资产，复用现有单图引擎，图不合并

跨仓库关系（Phase 2B）单独存放，只存**跨越仓库边界**的边：

    Workspace
      └── CrossRepositoryRelation (rel-)   已用真实源码证据验证过的跨仓依赖

跨仓库路径（Phase 2C）**不落库**，按查询即时组合，因此没有第二份图存储、也没有需要
失效的缓存：关系变了路径自然跟着变。

    VerifiedCrossRepositoryRelation × N
      └── VerifiedWorkspacePath (wpath-)   按明确组合规则串起来的多跳路径
```

| 概念 | 代码类型 | ID 前缀 | Metadata `asset_type` | Knowledge entity `type` |
| --- | --- | --- | --- | --- |
| 知识工作区 | `Workspace` | `ws-` | `workspace` | `workspace` |
| 仓库 | `WorkspaceRepository` | `repo-` | — | — |

一个 Repository 可绑定多个 Wiki，也可同时加入多个 Workspace；删除 Workspace / Repository
**只删绑定关系，不删原 Wiki / CodeGraph 资产**。

> TypeScript 里用 `WorkspaceRepository` 而不是 `Repository`，避免和 git 库的
> `Repository` 类型撞名；对外 UI / API 一律简称 Repository。

### 管理接口（16 个，均为 POST）

```text
/v3/workspace/create | get | list | update | delete
/v3/workspace/repository/create | get | list | update | delete
/v3/workspace/repository/bind | unbind        # Workspace ↔ Repository
/v3/workspace/repository/profile/refresh      # 重建路由用的 Repository Profile
/v3/workspace/asset/bind   | unbind           # Repository ↔ Wiki / CodeGraph
/v3/workspace/wiki/search                     # 跨仓库文档检索
/v3/workspace/code/search | callers | callees # 跨仓库代码检索（逐仓解析后汇总）
/v3/workspace/relations/rebuild | search | graph  # 跨仓库关系（Phase 2B）
/v3/workspace/relations/paths | paths/bounds     # 跨仓库路径组合（Phase 2C）
```

约定：

- 每个请求都要 `x-tdai-service-id` 头；创建与绑定类接口还要 body 里的 `team_id`；
- ID 按各自命名空间校验——前缀写错是 **400**，格式正确但跨租户 / 跨团队是 **404**（不暴露资源是否存在）；
- `visibility` 只接受 `private` / `team` / `restricted` / `agent` / `task`，默认 `team`；
- 绑定资产要求资产与 Repository 同 `service_id` 且同 `team_id`；`wiki` 与 `code_graph`
  走同一条绑定路径，各自校验 `wiki-` / `cg-` 命名空间。

### 检索链路

```text
query
  → 载入 Workspace
  → RepositoryRetriever         判断该去哪几个仓库查
  → Top-K Repositories
  → 解析这些仓库绑定的 Wiki 资产
  → 并行单 Wiki 检索（复用现有引擎，索引不合并）
  → Evidence 归一化
  → Global Reranker             产生跨仓库可比的统一排序
  → Top-N Evidence
```

**路由由服务端负责**。Agent 只问一次，不需要先列仓库、自己判断、再循环调用十次单 Wiki 搜索。

路由打分对象是每个仓库的 **Repository Profile**：仓库名 + 描述 + 标签 + 绑定的 Wiki 名 +
Wiki 页面标题。它是确定性生成的（不调 LLM），只收录标题一类的轻量元数据，**不复制 Wiki 正文**，
各字段长度都有服务端上限——它的唯一职责是回答「这个问题该优先去哪些仓库搜」。
**Profile 的维护是自动的**，共三条路径：

| 触发 | 机制 |
| --- | --- |
| 仓库创建 / 元数据更新 / 绑定 / 解绑 | `WorkspaceService` 的 `onRepositoryChanged` 通知，best-effort，失败不回滚用户的写操作 |
| Wiki ingest 完成 | `WikiService` 的 `onWikiIndexed` 通知 → 刷新**所有**绑定该 Wiki 的仓库（页面标题参与路由，重新 ingest 会让它们一起过期） |
| 服务启动 | 扫描没有 Profile 的仓库并补建。建表并不会填表——早于该功能的库有仓库行却没有 Profile，而没有 Profile 的仓库永远赢不了词面匹配，整个 Workspace 会长期停在兜底路由上 |

`POST /v3/workspace/repository/profile/refresh` 仍然保留，作为 Profile 漂移时的显式修复入口
（传 `repository_id` 修一个，传 `wiki_id` 修所有绑定该 Wiki 的仓库）。

> WikiService 不知道 Workspace / Repository / Profile 的存在，它只是宣告「这个 Wiki 的内容变了」；
> 由 Workspace 侧决定要不要重建什么。路由逻辑不会渗进 Wiki 引擎。

若某个 query 在所有仓库 Profile 上都没有词面命中，则按 Workspace 顺序确定性地退化选取前 N 个仓库，
并在 `stats.routing_fallback=true` 中如实标记——兜底不会被包装成一次自信的路由决策。

```bash
curl -sS -X POST http://127.0.0.1:8421/v3/workspace/wiki/search \
  -H 'content-type: application/json' \
  -H 'x-tdai-service-id: <service_id>' \
  -d '{
        "workspace_id": "ws-4a7b2c31",
        "query": "JWT token 是怎么校验的",
        "limit": 20
      }'
```

可选 `repository_ids`（子集，必须属于该 Workspace，否则 400）。
`repository_limit` / `per_wiki_limit` / `retrieval_mode` / `debug` 属于**内部/调试参数**，
一律在服务端 clamp；并发、超时等基础设施参数只读服务端配置，不接受请求覆盖——
否则同一个问题两次调用可能得到不同的排序。

**排名**：不同 Wiki 的 BM25 分数彼此不可比，所以最终顺序由 reranker 重新判定。每条证据都写明每个分数的含义：

| 字段 | 含义 |
| --- | --- |
| `repository_score` | 所属仓库对本 query 的路由分（`exhaustive` 模式下为 null，因为没有跑路由） |
| `local_rank` | 本 Wiki 内的 1-based 排名 |
| `raw_score` | 本 Wiki 内的 BM25 分，**仅供诊断，不可跨 Wiki 比较**，也不用于最终排序 |
| `rerank_score` | LLM 语义重排分；`ranking_source` 不是 `llm` 时为 `null` |
| `ranking_score` | 实际决定最终顺序的分数 |
| `ranking_source` | `llm`（语义重排）或 `fallback`（确定性兜底） |

Reranker 复用现有的按 `service_id` 解析的 `llm_binding`，不引入第二套凭据链路；批量打分、
严格 JSON 输出、稳定 candidate id、超时与候选数/字符预算齐全。**任何一种失败都退化为确定性排序**
（仓库路由分 + 本地排名先验），并且兜底不会伪装成语义分：此时 `rerank_score` 为 `null`，
`ranking_source` 为 `fallback`。

> 早期版本用跨 Wiki RRF 产出 `fusion_score`，但候选 key 里含 Wiki 身份，同一候选不可能出现在两个
> 排名列表中，所谓「融合」实际只是 local rank 的换算，并不是相关度信号。该字段已删除。

**统计字段**（绑定关系是多对多，所以每个计数都写明数的是什么）：

| 字段 | 含义 |
| --- | --- |
| `workspace_repository_count` | Workspace 内的仓库数（路由的全集） |
| `repository_candidate_count` | 路由打分过的仓库数 |
| `selected_repository_count` | 实际打开的仓库数（`routed` 模式下通常远小于全集——这正是路由的意义） |
| `wiki_binding_count` | 被选中仓库内的 Repository↔Wiki 绑定行数（10 个仓库绑同一个 Wiki → 10） |
| `unique_wiki_count` | 去重后的 Wiki 数（同例 → 1） |
| `searched_wiki_count` | 实际查询过的**唯一** Wiki 数（共享 Wiki 只查一次、只计一次） |
| `failed_wiki_count` | 查询失败的**唯一** Wiki 数 |
| `attribution_failure_count` | `failures[]` 长度，按 (repository, wiki) 归属，便于定位哪些仓库缺证据 |
| `candidate_count` / `reranked_candidate_count` / `returned_count` | 重排前候选数 / 重排后候选数 / 实际返回条数 |
| `routing_fallback` | 路由是否退化为默认选择 |
| `retrieval_mode` | `routed`（默认）或 `exhaustive`（基线/调试） |
| `ranking_source` | 最终顺序由 `llm` 还是 `fallback` 产生 |
| `routing_latency_ms` / `retrieval_latency_ms` / `rerank_latency_ms` / `total_latency_ms` | 分阶段耗时 |

`debug: true` 时额外返回 `debug.selected_repositories`（含 `routing_score` 与命中的 Profile 字段）；
普通 Agent 请求不会收到这块内容。

**部分失败即成功**：某个 Wiki 不存在 / 未 ready / 超时 / 查询抛错时，它进 `failures[]`，其余仓库
照常返回，`stats.partial=true`。空 Workspace 与「没有任何 ready Wiki」都返回结构完整的空结果，
不返回错误——调用方要能区分「没查到」和「查不了」。

**穷举模式**：`retrieval_mode: "exhaustive"` 会打开 Workspace 内的全部 Wiki。它保留下来是为了做
基线对比和排障，**不是生产路径**；仓库数量少时也不会偷偷切回穷举，路由永远走同一条代码路径。

### Agent 自发现

Workspace 是正式知识资产，`/v3/tools/list` 认 `ws-` 前缀：

```bash
curl -sS -X POST http://127.0.0.1:8421/v3/tools/list \
  -H 'content-type: application/json' -H 'x-tdai-service-id: <service_id>' \
  -d '{"knowledge_id":"ws-4a7b2c31"}'
# → tools: [list_repositories, search_wikis]

curl -sS -X POST http://127.0.0.1:8421/v3/tools/call \
  -H 'content-type: application/json' -H 'x-tdai-service-id: <service_id>' \
  -d '{"knowledge_id":"ws-4a7b2c31","tool_name":"search_wikis","params":{"query":"JWT 校验"}}'
```

只读白名单之外的工具名（含全部管理动作）一律 403。

**MCP stdio 是同等的正式入口**（Phase 2B.5 决议：Option A）。HTTP Agent 面有的 Workspace
能力，stdio 侧一个不少，共 7 个工具：

| MCP 工具 | 转发到 | evidence scope |
| --- | --- | --- |
| `workspace_list_repositories` | `/v3/workspace/repository/list` | — |
| `workspace_wiki_search` | `/v3/workspace/wiki/search` | `repository` |
| `workspace_code_search` | `/v3/workspace/code/search` | `repository` |
| `workspace_code_callers` | `/v3/workspace/code/callers` | `repository` |
| `workspace_code_callees` | `/v3/workspace/code/callees` | `repository` |
| `workspace_find_cross_repository_relations` | `/v3/workspace/relations/search` | **`workspace`** |
| `workspace_find_cross_repository_paths` | `/v3/workspace/relations/paths` | **`workspace`** |

每个都只是转发到 `/v3/tools/call` 用的**同一条** HTTP 路由，不存在第二份检索或关系发现实现。
`workspace_` 前缀是有意义的：`code_callers` 是**单个 CodeGraph 内**的调用关系
（`scope=repository`），`workspace_code_callers` 是 Workspace 内每个仓库**各自独立**解析后汇总
（仍然 `scope=repository`，不构成跨仓调用链）；只有
`workspace_find_cross_repository_relations` 返回真正跨越仓库边界的边（`scope=workspace`）；
`workspace_find_cross_repository_paths` 是**唯一**会把这些边串起来的工具，而且只按显式的
组合规则串（见下文 Phase 2C），绝不因为图上连通就给出更强的结论。

启动 stdio server 时必须提供租户：

```bash
KNOWLEDGE_API_URL=http://127.0.0.1:8421 \
KNOWLEDGE_SERVICE_ID=<service_id> node dist/mcp/server.js
```

`KNOWLEDGE_SERVICE_ID` 是**服务端配置**，不是工具参数——能自己挑租户的 Agent 等于能自己挑
读谁的数据。缺它时单资产的 code / wiki 工具照常可用，`workspace_*` 会因缺
`x-tdai-service-id` 而 400（启动时会打 warn）。

`search_wikis` 只接受 `query` / `repository_ids` / `limit`——检索基础设施参数不对 Agent 开放。
跨仓库问题应当**一次** `search_wikis`，而不是循环调用十次单 Wiki `wiki_search`。

### 跨仓库代码检索（Phase 2A）

Wiki 之外，Workspace 现在也能跨仓库检索**代码符号**，走的是同一条路由：

```text
query
  → RepositoryRetriever          ← 与 Wiki 检索**同一个**组件，同一套排序
  → Top-K Repositories
  → 解析这些仓库绑定的 CodeGraph
  → 并行单图查询（复用已有 CodeGraph engine）
  → Evidence 归一化
  → Top-N Evidence
```

```text
/v3/workspace/code/search     # 符号检索
/v3/workspace/code/callers    # 谁调用了某符号（逐仓库）
/v3/workspace/code/callees    # 某符号调用了谁（逐仓库）
```

对应 Agent 工具：`search_code` / `code_callers` / `code_callees`。

每条证据 `source_type = "code_graph"`，metadata 带 `symbol` / `symbol_type` / `file` /
`line` / `signature` / `code_graph_id`，`location` 形如 `src/auth.ts#validateJwtToken:4-8`，
可直接定位到定义。Wiki 与代码共用同一个 `KnowledgeEvidence` 信封、同一个 reranker、同一套 stats。

**真实环境验证结果**（10 个真实公开仓库，9–500 文件 / 58–6171 节点每图，见
`scripts/acceptance/phase2a-live-code-eval.json`）：Repository Recall@1 = Recall@3 = 1.00，
证据命中率 1.00，平均只打开 1.25 / 10 个 CodeGraph，routing fallback 仅出现在故意设计的
歧义 query 上，平均总延迟 7.3ms。抽样证据与克隆下来的源码逐行核对一致；同名符号（`parse`
同时存在于 4 个仓库）各自归属正确，未串仓。

> **本阶段做到哪一步**：它把**多个独立图的查询结果拼在一起**，而**不是把图连起来**。
> `callers` / `callees` 一律在**单个仓库自己的图内**解析后再汇总：两个仓库都有 `UserService`
> 会产生两条各自归属的结果，**不会**被拼成一条跨仓调用链——那条边在数据里根本不存在。
> 每条证据的 `metadata.scope` 恒为 `"repository"`，把这个保证写进 payload 而不只写在文档里。
>
> **本节仍然成立**：`search_code` / `code_callers` / `code_callees` 永远不产生跨仓边。
> 跨仓关系是**另一层**、另一套 API、另一个 `scope`——见下一节。
>
> **仍未实现**：跨仓库调用图 / 跨仓影响面传播 / 多跳链路 / RPC·gRPC 关系推断 /
> 事件订阅关系 / GraphRAG。`impact` 本阶段**不对外暴露**：底层 `getImpactRadius` 返回的
> node 映射为空，要产出诚实的证据还需额外解析；而「repository-local impact」这个说法
> 很容易被 Agent 读成跨仓影响面。宁可少一个工具，也不要一个会被误解的工具。

**代码检索的四个实现细节**（都来自真实仓库上的验证）：

1. 图是按**符号名**匹配的，所以"inventory reservation"这样的自然语言短语找不到
   `reserveInventory`。检索会同时搜整个短语和其中每个有意义的词，再按 node id 合并去重，
   整句命中排在前面——否则一个能用的问句会返回空。
2. Profile 是**主题性**的（仓库名 / 描述 / 标签 / Wiki 标题），没有哪条写着 `LRUCache`。
   因此**任何单标识符 query**（search / callers / callees 都一样）在路由前会被拆成词
   （`LRU` `Cache`），符号查找本身仍用精确名字。真实环境实测：`LRUCache` 直接查会退化成
   兜底路由并错过仓库，拆词后一次命中 cache-service。短语 query 不受影响，不会被自己的词重复填充。
3. 图的排序只看名字相似度，在真实仓库上会把每个测试文件顶部的 `const jwt = require('../')`
   排到实现代码前面。因此检索会**超量取候选再排序**：先分「已发布源码 / 测试」，再分
   「定义 / 附带绑定」，file 节点最后。两者都是**偏好而非过滤**——只存在于测试里的符号仍然搜得到。
4. 一个 CodeGraph 被多个 Repository 绑定时只查询一次，但结果会归属到每个绑定它的 Repository。

### 跨仓库关系（Phase 2B）

Phase 2A 回答"代码在哪"，Phase 2B 开始回答"这些仓库**凭什么**、**通过什么证据**发生关系"。

```text
每个 Repository 的 CodeGraph（互不相连）
  → package / symbol / route / client 四个索引
  → PackageDependencyResolver    manifest 依赖键 ↔ manifest 包名
  → ImportRelationResolver       import 语句 ↔ 目标导出符号
  → HttpRelationResolver         客户端调用 ↔ 路由定义，且调用点**指名**被调方
  → verify()                     候选升级为关系的**唯一**通道
  → WorkspaceRelationStore       只存跨仓边，per-repo 图原样不动
```

**Candidate ≠ Relation**，这是整层的地基。同名符号、相似路径、相似文件名**只能**作为
候选信号，永远不能直接成边：

| 看起来像关系 | 实际 | 本层输出 |
| --- | --- | --- |
| A 和 B 都导出 `parse` | 两个无关的解析库 | **无边** |
| A 和 B 都提供 `GET /users/:id` | 两个独立服务 | **无边** |
| C 调 `${BASE_URL}/users/1`，A/B 都提供该路由 | 无法判断在调谁 | **无边**（记为 `insufficient_evidence`） |
| A 的注释里提到 `@acme/common-sdk` | 只是 TODO | **无边** |

已实现三类关系，每条都带 source/target 两端的文件、行号和逐字片段：

| 关系 | 证据 | 端点粒度 |
| --- | --- | --- |
| `package_dependency` | A 的 `package.json` 依赖键 == B 的 `package.json` `name` | 仓库级 |
| `import_dependency` | A 某源文件的 `import` 语句**或** `require()` 命中 B 发布的包；能唯一定位时再落到 B 的导出符号 | 文件级 → 符号级 |
| `http_call` | A 的 `fetch` / `axios.<method>` 调用命中 B **实际提供**的 route，**且**调用点通过 host / base 常量 / 环境变量 / 配置字段指名 B | 符号级 |

**两种模块写法都读**（Phase 2B.5）：`import x from "pkg"` 走 engine 的 `import` 节点，
`var x = require('pkg')` 走 `variable` / `constant` 节点上逐字的 `= require('pkg')` 签名，
两者产出同一种 `import_dependency` 证据，`metadata.reference_form` 记录是哪一种。
这不是补齐语法糖：Express 生态那 12 个真实仓库全是 CommonJS，只读 `import` 节点时
**一条 import 关系都产不出来**。已知盲区：解构 `const { a } = require('pkg')` 在 engine 里
不产生任何节点，属于漏报，不会误报。

**路由挂载前缀会被还原**（Phase 2B.5）：`app.use("/api", router)` + `router.get("/users/:id")`
索引成服务真正提供的 `/api/users/:id`，挂载链上每一条 `app.use(...)` 都作为
`http_route_mount` 证据带文件行号一起返回。前缀不是字符串字面量（`app.use(PREFIX, r)`）
时不做组合。**更重要的是**：挂载不明的 Router 上的 handler **不再被当作 endpoint 收录**——
对四个真实 Express 应用的实测显示，engine 报出的 50 个 handler 里只有 22 个真的服务于它
声明的路径，把 `/register` 当成 endpoint 会让调 `/register` 的客户端误命中一条服务端
根本没有的路由。宁可漏（`stats.route_unmounted_count` 会报出漏了多少）也不误报。

engine 侧的硬限制（实测得出，非推测）：framework resolver 只对**字面量名为 `app` 或
`router`** 的 receiver 产出 route 节点，`server.get(...)` / `apiRouter.get(...)` /
`fastify.get(...)` 一律没有节点；应用在函数内部构造（json-server 那种）也没有节点。
这属于 parser 侧缺口，本层无论怎么写都看不见。

**未实现**（已建模但不产出）：`rpc_call` / `grpc_call` / `event_relation` /
`schema_relation`。CodeGraph 里没有 IDL、没有字符串字面量、没有 broker topic，产出它们只能靠猜。

`confidence` 是**signals 权重之和**，不是黑盒分数——把 `signals` 里的 weight 加起来就能得到它。
HTTP 关系的三个必需 signal（`http_client_call` + `http_route_definition` +
`service_target_identified`）缺一不可，且**先查 signal 是否齐全再看分数**，任何数量的可选
signal 都无法替代缺失的必需 signal。

**关系 ID 是确定性哈希**（workspace + type + 两端 endpoint），不含行号：
重建幂等、可 upsert；import 上方插一行不会凭空产生一条"新关系"。

**部分失败不会清空图**：一个 CodeGraph 读不出来只会进 `failures[]` 并置 `stats.partial`，
它的既有关系原样保留。只有**两端仓库本次都成功读取**且关系没有被重新产出，才会标记 `stale`。
一次索引故障永远不能删掉整张图。

**成员变化则是另一回事**（Phase 2B.5）：「索引读不出来」是不确定，「这个 Repository 已经不在
本 Workspace 了」是调用方刚刚声明的事实。任何一端不在当前成员表里的关系会被**删除**并计入
`stats.removed_count`，且不受 `skip_stale` 影响——`skip_stale` 收回的是对证据的判断，不是对
成员关系的判断。删除是安全的：relation id 是确定性哈希，重新绑定再 rebuild 会原样长回来。

Agent 工具：`find_cross_repository_relations`（只读；重建是控制面动作，不对 Agent 开放）。
每条证据 `source_type = "cross_repository_relation"`、`metadata.scope = "workspace"`——
与代码证据的 `scope = "repository"` 形成对照，Agent 一眼就能分辨哪些结果可以跨仓组合。

**验收结果**分三层，互不混算：

| 层次 | 数据来源 | 结果 |
| --- | --- | --- |
| Authored GT | 12 个自写仓库真实建图（`src/relations/relation-acceptance.e2e.test.ts`） | P = R = F1 = 1.000，假边 0，6 个 negative case 全过 |
| **Live external GT** | Express 生态 12 个真实仓库，ground truth 从 GitHub 按索引 commit 拉取 `package.json` 算出 | `package_dependency` TP=26 FP=0 FN=0，**P = R = F1 = 1.000** |
| Manual real-world | 31 条 `import_dependency` 逐条把 file:line:snippet 回 GitHub 原文校验 | 31/31 命中，假阳 0；共 114 条 evidence 全部可回读 |

Live 环境同时验证：连续 3 次 rebuild 幂等（57 条 id 完全一致、stale 0、重复 0）、
Workspace 隔离（同一组仓库在两个 Workspace 里 id 无交集、跨租户读写均 404）、
成员变更（unbind 后相关边消失、rebind 后 id 原样长回）、
部分失败（删掉一个索引后 partial=true 且既有关系一条不少）、
Agent 工具（`/v3/tools/call` 五种过滤全部 `scope=workspace`）。
19/19 lifecycle 检查通过，详见 `PHASE_2B5_LIVE_VALIDATION_REPORT.md`。

**路由侧的真实数据**（4 个真实 Express 应用）：真实提供 65 个 endpoint，engine 只看得见 50 个，
本层收录 22 个且**全部是真实服务路径**（precision 1.000 / recall 0.338）。差额已量化：
15 个 engine 侧不可见（`router.route().get()`、函数内建 app、`if` 块内的 handler），
28 个挂载方式静态不可解（循环挂载、链式匿名 Router）。

性能：live Hub 上 5 / 10 / 12 仓库单仓成本 2.60 → 1.70 → 1.42 ms（不升反降）；
authored benchmark 在 5 / 10 / 20 仓库上同样结论——走的是索引查表而非 O(N² × nodes)。

### 跨仓库路径（Phase 2C）

Phase 2B 回答"这两个仓库**凭什么**有关系"，Phase 2C 回答一个更难的问题：

> 已经验证过的多条关系，**什么时候**可以拼成一条有明确语义的路径？

```text
VerifiedCrossRepositoryRelation（Phase 2B，原样不动）
  → buildAdjacency          同 (source, target, type) 的关系合并为一条边
  → composeRelations        按**关系类型有序对**查组合规则矩阵
  → EndpointCompatibility   两条边到底在仓库 / 文件 / 符号哪一级对上
  → WorkspacePathFinder     有界遍历，同一路径内不重复访问同一仓库
  → VerifiedWorkspacePath   带每一跳证据、每个 join 用了哪条规则
```

**图上连通 ≠ 可以下结论。** 这是整层的地基。

```text
A --package_dependency--> B --http_call--> C
```

图上确实连通，含义是"A 打包了 B 的代码，且 B 运行时会请求 C"。它**不是**"A 静态依赖
C"（C 的代码没进 A 的构建），也**不是**"A 会请求 C"（发请求的是 B）。所以这条链的诚实
标签是 `graph_connectivity`——而 `graph_connectivity` 是一个**真实答案**，不是找不到答案。

三种语义，界限是硬的：

| semantic | 含义 | 什么时候产出 |
| --- | --- | --- |
| `static_dependency` | 每一跳都是构建期 / 源码级引用，所以源仓库的静态闭包到达了目标仓库。**粒度恒为仓库级** | 全 package / import 的链 |
| `request_flow` | 该调用点执行时会向对方发出这个请求 | **仅**单条已验证的 `http_call` 边 |
| `graph_connectivity` | 图上连通，不给出更强含义 | 静态跳与 HTTP 跳混合、或两条 HTTP 跳相连 |

**多跳 `request_flow` 在本版本明确不支持**，并且写成了一个测试会去断言的常量
（`MULTI_HOP_REQUEST_FLOW_IMPLEMENTED = false`）：把两条 HTTP 调用拼起来，需要"中间仓库
里第一条路由的 handler 是否走到了第二个调用点"这个**仓库内部控制流**事实，而关系图里
根本没有记录它。哪怕两端落在同一个文件里，那也只是同模块共处，不是控制流。

**组合规则集中在一处**（`src/relations/path/composition.ts`），每条规则有名字、有理由、
可枚举，被拒绝的组合和被允许的组合一样是一等公民——遍历层自己**不含任何语义**。

**端点兼容不是只看 repository id。** Stage A 审计（`PHASE_2C_STAGE_A_AUDIT.md`）先确定了
三件事，每一件都改变了设计：

1. `import_dependency` 的 source 端**没有符号**，只有文件——所以 import∘import 的符号级
   串联从来就不可能，不是因为符号对不上，而是因为有一端根本没有符号；
2. `http_call` 的 target `symbol` 是**路由标签**（`GET /users/:id`），不是代码符号。
   一个通用的"符号相等"检查会拿路由标签去比函数名，而且看起来像是能用的功能；
3. 文件路径是 code-graph 相对的，所以任何文件比较都要先确认是同一个 code graph。

因此 join 的强度分三级（`symbol` / `file` / `repository`），并且**只在本来能比而没比上时
才扣分**：`package_dependency` 两端天生就到不了文件级，为此扣分是罚它的类型而不是罚它的
证据；而两端都指名了文件却指向不同文件（同仓库桥接陷阱），才是真的更弱。

**路径可信度**：

```text
confidence = min(各边 confidence) × Π(各 join 的组合系数)
```

上界是最弱的那条边，且随跳数只降不升。不用各边相乘：三条独立的 0.9 边不是一个 0.73 的结论，
那样会让证据充分的长链看起来像瞎猜。真正随长度衰减的是"这些 join 到底是不是它们看起来的
意思"，组合系数定价的正是这个。每条路径都带 `confidenceBasis`，两个因子都给出来，可手算复现。

**路径不落库**：没有 path 表、没有第二份图存储、没有缓存。因此 rebuild / unbind / 重新索引
都不需要任何路径维护，路径也不可能比它的证据活得更久（验收里有一条测试：删掉中间那条关系，
路径立即消失；恢复后**连 pathId 都一样**）。pathId 由**逻辑边身份**（`repoA>repoB:type`）
构成，不含 relation id——因为 CodeGraph 资产被重建时 relation id 会变（Phase 2B.5 P2 债务 #5）。

**`found: false` 的含义**，以及为什么每个响应都必须带 `coverage`：

> 当前已索引的静态关系图里没有找到路径。这**不是**"两个仓库之间不存在依赖"的证据。

HTTP 路由召回率实测 0.338，所以这句话不是客套。`coverage` 在**找到和没找到时都会返回**，
里面有每种关系类型的覆盖等级（package / import = `strong`，http = `partial`）和具体原因。

**遍历上限**由服务端强制，调用方只能调低不能调高：`max_hops` 默认 3 / 上限 5，
`max_paths` 默认 25 / 上限 200，`max_expansions` 默认 10000 / 上限 50000，
`timeout_ms` 默认 1500 / 上限 5000。任何一个上限触发都会在 `stats` 里显式说明——
被截断的答案绝不会伪装成完整答案。返回的是**已探索路径里排序最好的**那些，
不是遍历顺序里最先撞上的那些。

Agent 工具：`find_cross_repository_paths`（HTTP）/ `workspace_find_cross_repository_paths`
（MCP）。两者都只转发到 `/v3/workspace/relations/paths`，`src/mcp/` 里没有任何组合逻辑
（有测试直接扫源码断言这一点）。`debug` / `min_confidence` / `max_expansions` / `timeout_ms`
**不对 Agent 开放**——能悄悄改变"没有路径"含义的旋钮不该出现在 Agent 面上。

**明确不提供**：影响面分析、变更传播、blast radius、运行时链路追踪、数据流分析、
LLM 推断或 LLM 排序的路径。解释文本是确定性模板拼的，每个名词都来自真实 manifest /
import 语句 / 路由节点。

**验收结果**分两层，互不混算：

| 层次 | 数据来源 | 结果 |
| --- | --- | --- |
| Authored GT | 34 个仓库、39 条关系、15 个查询的**穷尽式** ground truth（`src/relations/path/__fixtures__/path-system.ts`） | 19/19 路径，P = R = F1 = 1.000，**false semantic upgrade = 0**，4 个 negative composition case 全过 |
| **Live** | Express 生态 12 个真实仓库、57 条真实关系，284 个查询（所有有序仓库对 × 2/3 跳 + 全部展开 + 类型过滤） | 547/547 路径，P = R = F1 = 1.000，upgrade 0，evidence / granularity / coverage / cycle 问题各 0 |

Live 的 ground truth 是 `phase2c-live-eval.mjs` 里**独立重写的一份**组合规则与遍历——
和 `src/relations/path/` 不共享任何代码。两份实现在 12 个仓库的所有有序对上完全一致，
说明它们不太可能以同一种方式出错。

Live 图是无环的（脚本自己测了），所以**环处理是在 authored fixture 上验证的**；live 侧
只能证明遍历在 `max_hops=99 → 5` 下正常终止、且返回的路径没有一条重复访问同一仓库。
同理，live 的 12 个仓库里 `http_call` 关系数为 0，所以 `request_flow` 与所有涉及 HTTP 的
组合规则也只在 authored fixture 与真实 Phase 2B 流水线产出的关系上验证过。

这两条限制现在是**结构化数据，不只是这段说明**。数据集里没有实例的语义，在结果文件中写作
`measurable: false` + `precision/recall/f1: null` + 一句 `reason`，而不是 `precision: 1`：
空数据集不等于满分——没有预测时 precision 无定义，没有 ground truth 时 recall 无定义，
把任一项默认成 1，等于把"没测"报成"测了且完美"。真正有 ground truth 的指标（authored
19/19、live static 547/547）一个都没动。`src/relations/path/path-metric-schema.test.ts`
同时钉住这套算术和已入库的 `phase2c-live-result.json`。

详见 `PHASE_2C_DELIVERY_REPORT.md` 与 `scripts/acceptance/phase2c-live-result.json`。

### 跨仓库影响面（Phase 2D）

在 Phase 2C 的「关系能不能串、串起来是什么意思」之后，回答它刻意停下的那个问题：

> 给定一个**有明确类型**的变更，它可能传播到哪些仓库？依据是什么？

第一原则，整层代码都围绕它排布：

```text
reachable ≠ affected
```

只有当**这条边上的证据点名了发生变化的那个东西**时才传播——import 边点名的符号就是被删的符号、
被调用的路由就是被删的路由、manifest 里声明的包就是变了的包。仅仅图上连通，不传播任何东西。

所以变更必须有类型：`symbol_removed`、`symbol_signature_changed`、`package_api_changed`、
`http_endpoint_removed`、`http_endpoint_changed`、`http_contract_changed`、`file_changed`。
`repository_changed` 建模了但**按名字拒绝**——「B 里有东西改了」只能靠遍历所有边来回答，那就是可达性。
填了与类型无关的字段会报 400，而不是被忽略。

**影响方向与关系存储方向相反。** `A --package_dependency--> B` 表示 A 依赖 B，所以 B 变了才可能影响 A。
引擎自己建一份反向邻接，**从不**把 `WorkspacePath.edges` 的顺序当作传播顺序——复用它会得到一个
把变更往下游传的引擎，方向正好错了，而且演示起来毫无破绽。`http_call` 上没有任何正向传播路径：
这条边不记录服务端 handler 消费了什么。

三种 level，描述的是**传播状态而不是严重程度**：

| level | 含义 |
| --- | --- |
| `direct` | 一跳，且这条边的证据点名了变化的符号 / 路由 / 包 |
| `transitive` | 多跳且每跳都是静态关系——目标的构建闭包里含有被改的代码，**不代表目标用到了它** |
| `potential` | 边是真的，但证据点不出变化的是什么：namespace import、没有 schema 证据的 contract 变更 |

单条规则里最关键的一行是 `PackageImpactRule.supports()` 对 `symbol_removed` 返回 `false`：
manifest 只点名包、从不点名符号，用它回答符号问题会把所有消费方都报出来，无论改的是哪个符号。

**这一层没有 `safe` 语义**——模型、API、工具描述、MCP schema、OpenAPI 里都没有可以写入安全结论的字段。
`found=false` 只代表当前已索引的静态关系图里没找到影响，是关于索引的陈述，不是关于代码的陈述。

| 层次 | 数据来源 | 结果 |
| --- | --- | --- |
| Authored GT | 19 个仓库、24 个场景（其中 8 个必须返回空）、29 条声明影响 | 29/29，P = R = F1 = 1.000，false impact 0，false safe 0，level upgrade 0 |
| **Live** | Express 生态 12 个真实仓库、57 条真实关系 | 31/31，P = R = F1 = 1.000，direct 26 + transitive 5，false impact 0 |

Live 的 ground truth 来自 **Hub 之外**：按 Hub 索引的那个 commit 从 GitHub 拉每个仓库的
`package.json`，用 manifest 推出依赖图再反向——12 个文件、26 条依赖边，一个字节都不来自关系库。

两条 live 限制，在结果文件里写作 `measurable: false` + `reason`，而不是空集合上的 1.0：
live 的 Express 是 CommonJS，**没有任何 import 关系解析到单个导出符号**，所以符号级影响在 live
只能验证负向（不产生 direct、不走 package 边），正向在 authored fixture 上验证；live 的
`http_call` 关系数为 0，所以 HTTP 影响 live 不可测。

详见 `PHASE_2D_DELIVERY_REPORT.md` 与 `scripts/acceptance/phase2d-live-result.json`。

### 代码检索服务端配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KNOWLEDGE_WORKSPACE_CODE_CONCURRENCY` | `4` | 并行查询的 CodeGraph 数 |
| `KNOWLEDGE_WORKSPACE_CODE_TIMEOUT_MS` | `15000` | 单图查询超时（超时记入 `failures[]`） |
| `KNOWLEDGE_WORKSPACE_CODE_PER_GRAPH_LIMIT` | `10` | 每个图取多少候选 |
| `KNOWLEDGE_WORKSPACE_CODE_RESULT_LIMIT` | `20` | 默认返回条数 |
| `KNOWLEDGE_WORKSPACE_CODE_MAX_RESULT_LIMIT` | `200` | 客户端 limit 的上限 |
| `KNOWLEDGE_WORKSPACE_CODE_RERANK_ENABLED` | `false` | 代码候选是否走 LLM 重排。默认关闭：符号命中的可判断文本（名字 + 签名）远少于 Wiki 段落，而候选数通常更多，图自身的排序已经够用；需要时由运维显式打开 |

### 已验证到什么程度

| 验证 | 内容 | 结果 |
| --- | --- | --- |
| 确定性验收 | 12 个主题各异的 Repository，真实磁盘 FTS5/BM25 Wiki 索引，真实 RepositoryRetriever（无 LLM） | Repository Recall@3 = 1.000（6 个 ground-truth query），平均只打开 1.67/12 个仓库 |
| 真实 LLM Reranker | 通过与 Wiki ingest 相同的 provider 抽象，跑 5 / 20 / 最大候选数、字符预算、快照截断、排序完整性、provider 不可达与超时兜底 | 9/9 通过 |
| Live Hub 全链路 | 部署环境（MemoryCore + MemoryKnowledge + MemoryPanel + MemoryProxy）+ 真实 Wiki ingest + 真实 LLM 重排 | 通过：Recall@1 = 0.833、Recall@3 = 1.000、证据 100% 来自预期仓库、routing fallback 0%、部分失败 0%、路由在重复请求间确定 |

复现命令见 `scripts/acceptance/README.md`。

> 这些数字衡量的是**文档检索**：仓库路由是否选对、证据是否可追溯回原页。
> 代码检索（Phase 2A）与跨仓关系（Phase 2B）的数字见各自小节。

### 检索相关服务端配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KNOWLEDGE_WORKSPACE_ROUTING_TOP_K` | `3` | 一次检索最多打开几个仓库 |
| `KNOWLEDGE_WORKSPACE_ROUTING_FALLBACK_LIMIT` | `3` | 无词面命中时的兜底选取数 |
| `KNOWLEDGE_WORKSPACE_WIKI_CONCURRENCY` | `4` | 并行 Wiki 检索数 |
| `KNOWLEDGE_WORKSPACE_WIKI_TIMEOUT_MS` | `10000` | 单个 Wiki 的检索超时 |
| `KNOWLEDGE_WORKSPACE_PER_WIKI_LIMIT` | `10` | 每个 Wiki 取多少候选 |
| `KNOWLEDGE_WORKSPACE_RESULT_LIMIT` | `20` | 默认返回条数 |
| `KNOWLEDGE_WORKSPACE_RERANK_ENABLED` | `true` | 关闭后直接使用确定性排序 |
| `KNOWLEDGE_WORKSPACE_RERANK_MAX_CANDIDATES` | `60` | 送进 LLM 的最大候选数 |
| `KNOWLEDGE_WORKSPACE_RERANK_BATCH_SIZE` | `30` | 单次 LLM 调用的候选数 |
| `KNOWLEDGE_WORKSPACE_RERANK_TIMEOUT_MS` | `15000` | 整个重排阶段的超时 |
| `KNOWLEDGE_WORKSPACE_RERANK_CHAR_BUDGET` | `24000` | 单批候选文本的字符预算 |
| `KNOWLEDGE_WORKSPACE_PROFILE_MAX_WIKI_TITLES` | `20` | Profile 收录的 Wiki 名数量上限 |
| `KNOWLEDGE_WORKSPACE_PROFILE_MAX_PAGE_HINTS` | `60` | Profile 收录的页面标题数量上限 |
| `KNOWLEDGE_WORKSPACE_PROFILE_MAX_SEARCH_TEXT_CHARS` | `4000` | Profile 检索文本的字符上限 |

## 可选：ClickHouse 工具调用埋点

默认关闭。设置以下环境变量后，Knowledge Service 会把 `POST /v3/tools/call` 写入与 Memory/Skill 兼容的 `tool_call_logs`；启动时会幂等建表，批写或建表失败均不阻断业务请求。

```dotenv
KNOWLEDGE_CLICKHOUSE_ENABLED=true
KNOWLEDGE_CLICKHOUSE_URL=http://clickhouse.example.com:8123
KNOWLEDGE_CLICKHOUSE_DATABASE=default
KNOWLEDGE_CLICKHOUSE_TABLE=tool_call_logs
KNOWLEDGE_CLICKHOUSE_USER=knowledge_writer
KNOWLEDGE_CLICKHOUSE_PASSWORD=              # 仅从环境注入，不写入代码
```

可选调优项见 `.env.example`。若调用方传入 `x-conversation-id`、`x-tdai-user-id`、`x-tdai-team-id`、`x-tdai-agent-id`、`x-tdai-agent-source`、`x-tdai-space-id`、`x-tdai-turn-seq`，这些维度会一并入库；缺失时对应列为空。请求正文递归脱敏并截断到 512 bytes。

## 可选：Langfuse

配置 `LANGFUSE_PUBLIC_KEY` + `LANGFUSE_SECRET_KEY`（及可选 `LANGFUSE_BASE_URL`）即可上报 Wiki LLM 调用。  
未配置时关闭 Trace，不影响业务。
