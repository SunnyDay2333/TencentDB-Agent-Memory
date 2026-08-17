# MemoryKnowledge（Knowledge Service）

本目录是 monorepo 内的 **Knowledge Service（KS）**：用户侧 Wiki + Code-Graph 引擎。  
管控面在 [`../MemoryPanel`](../MemoryPanel/)。

默认端口 **8421**，API 前缀 **`/v3`**。

## 做什么

| 能力 | 说明 |
| --- | --- |
| **LLM-Wiki** | 上传/拉取文档 → LLM 抽取结构化页面 → FTS5 全文检索 + 知识图谱 |
| **Code-Graph** | `git clone` 仓库 → CodeGraph 索引（符号、调用、文件树）→ 探索查询 |
| **Project Collection**（项目知识集） | 把多个 Project 组织成一个复合知识资产，一次请求跨全部 Project 的 Wiki 检索，RRF 融合排名 + 可追溯证据 |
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
│   ├── routes/             # wiki / code-graph / project-collection / tools / llm-binding / health
│   ├── engines/
│   │   ├── wiki/           # ingest-v2、索引、图谱搜索
│   │   └── code/           # CodeGraph bridge
│   ├── store/              # SQLite（Drizzle）+ 构建队列 + llm_binding
│   │                       #   project-collection-{store,service,search}.ts + rrf.ts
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

## Project Collection（跨项目 Wiki）

把「十个相关项目的十个 Wiki」组织成一个可一次检索的复合知识资产。产品上叫**项目知识集**，代码里叫 `ProjectCollection`——它不是 Harness 的执行工作区。

```text
ProjectCollection (pc-)          一次可统一查询的范围
└── KnowledgeProject (proj-)     Wiki 等资产的逻辑归属
    └── Wiki (wiki-)             复用现有单 Wiki 引擎，索引不合并
```

| 概念 | 代码类型 | ID 前缀 | Metadata `asset_type` | Knowledge entity `type` |
| --- | --- | --- | --- | --- |
| 项目知识集 | `ProjectCollection` | `pc-` | `project_collection` | `project-collection` |
| 项目 | `KnowledgeProject` | `proj-` | — | — |

一个 Project 可绑定多个 Wiki，一个 Project 也可加入多个 Collection；删除 Collection/Project **只删绑定关系，不删原 Wiki**。

### 管理接口（15 个，均为 POST）

```text
/v3/project-collection/create | get | list | update | delete
/v3/project-collection/project/create | get | list | update | delete
/v3/project-collection/project/bind | unbind        # Collection ↔ Project
/v3/project-collection/asset/bind   | unbind        # Project ↔ Wiki
/v3/project-collection/wiki/search                  # 跨项目检索
```

约定：

- 每个请求都要 `x-tdai-service-id` 头；创建与绑定类接口还要 body 里的 `team_id`；
- ID 按各自命名空间校验——前缀写错是 **400**，格式正确但跨租户/跨团队是 **404**（不暴露资源是否存在）；
- `visibility` 只接受 `private` / `team` / `restricted` / `agent` / `task`，默认 `team`；
- 绑定 Wiki 要求 Wiki 与 Project 同 `service_id` 且同 `team_id`；
- `asset_type=code_graph` 已在数据模型中预留，但本阶段绑定返回 400。

### 跨项目搜索

```bash
curl -sS -X POST http://127.0.0.1:8421/v3/project-collection/wiki/search \
  -H 'content-type: application/json' \
  -H 'x-tdai-service-id: <service_id>' \
  -d '{
        "collection_id": "pc-4a7b2c31",
        "query": "比较这些项目的文档切分方法",
        "limit": 20
      }'
```

可选：`project_ids`（子集，必须属于该 Collection，否则 400）、`per_wiki_limit`、`concurrency`。`limit` / `per_wiki_limit` / `concurrency` 都在服务端 clamp，不信任客户端取值。

**排名**：不同 Wiki 的 BM25 分数不可横向比较，因此用 Reciprocal Rank Fusion 融合（固定 `k = 60`，不作为请求参数暴露）。每条证据同时给出：

| 字段 | 含义 |
| --- | --- |
| `raw_score` | 本 Wiki 内的 BM25 分（仅供诊断，**不可跨 Wiki 比较**） |
| `local_rank` | 本 Wiki 内的 1-based 排名 |
| `fusion_score` | 唯一可用于跨 Wiki 全局排序的分数 |

每条证据还带 `project_id` / `project_name` / `asset_id` / `location` / `snippet`，可回读原页面。`snippet` 直接来自检索引擎，不由 LLM 生成——本服务只返回证据，不产出结论。

**统计字段**（绑定关系是多对多，所以每个计数都写明数的是什么）：

| 字段 | 含义 |
| --- | --- |
| `wiki_binding_count` | Project↔Wiki 绑定行数（10 个 Project 绑同一个 Wiki → 10） |
| `unique_wiki_count` | 去重后的 Wiki 数（同例 → 1） |
| `searched_wiki_count` | 实际查询过的**唯一** Wiki 数（共享 Wiki 只查一次、只计一次） |
| `failed_wiki_count` | 查询失败的**唯一** Wiki 数 |
| `attribution_failure_count` | `failures[]` 长度，按 (project, wiki) 归属，便于定位哪些项目缺证据 |
| `wiki_count` | `wiki_binding_count` 的向后兼容别名（已废弃） |

**部分失败即成功**：某个 Wiki 不存在 / 未 ready / 查询抛错时，它进 `failures[]`，其余项目照常返回，`stats.partial=true`。空 Collection 与「没有任何 ready Wiki」都返回结构完整的空结果，不返回错误——调用方要能区分「没查到」和「查不了」。

### Agent 自发现

Project Collection 是正式知识资产，`/v3/tools/list` 认 `pc-` 前缀：

```bash
curl -sS -X POST http://127.0.0.1:8421/v3/tools/list \
  -H 'content-type: application/json' -H 'x-tdai-service-id: <service_id>' \
  -d '{"knowledge_id":"pc-4a7b2c31"}'
# → tools: [list_projects, search_wikis]

curl -sS -X POST http://127.0.0.1:8421/v3/tools/call \
  -H 'content-type: application/json' -H 'x-tdai-service-id: <service_id>' \
  -d '{"knowledge_id":"pc-4a7b2c31","tool_name":"search_wikis","params":{"query":"chunking"}}'
```

只读白名单之外的工具名（含全部管理动作）一律 403。MCP stdio 侧对应两个工具：
`project_collection_list_projects`、`project_collection_wiki_search`。

跨项目问题应当**一次** `search_wikis`，而不是循环调用十次单 Wiki `wiki_search`。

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
