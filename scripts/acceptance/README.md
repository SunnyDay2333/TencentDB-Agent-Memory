# Workspace acceptance

Two levels of acceptance exist for the Workspace retrieval chain.

## 1. In-repo, no deployment needed

```bash
cd MemoryKnowledge && npx vitest run src/retrieval/workspace-acceptance.e2e.test.ts
```

Twelve repositories, real wiki directories on disk indexed by the production wiki engine
(FTS5 + BM25), the production router, and the production retrieval pipeline. It prints a
table of repository Recall@3, evidence hit, repositories opened and latency per query,
and fails if routing regresses. This is the one to run in CI.

## 2. Against a running Memory Hub

The script below uses no mocks and writes no database directly. It creates (or reuses)
twelve topically distinct Wikis and Repositories through MemoryPanel, waits for real wiki
ingest, then measures routed retrieval end to end.

```bash
TDAI_SERVICE_ID=<instance-id> \
TDAI_TEAM_ID=<team-id> \
TDAI_USER_KEY=<user-key> \
TDAI_AGENT_ID=<optional-agent-id> \
node scripts/acceptance/workspace-phase1-2.mjs
```

Optional endpoints default to the local global-images deployment:

```text
PANEL_BASE_URL=http://127.0.0.1:8125/api/v1/knowledge
KNOWLEDGE_BASE_URL=http://127.0.0.1:8424/v3
```

It asserts, per query:

- repository Recall@K against declared ground truth — not just HTTP 200;
- the expected evidence page came back and is citable;
- fewer repositories were opened than the Workspace holds (routing actually routed);
- no `fusion_score` survives anywhere in the response.

It also checks that `/v3/tools/call → search_wikis` routes rather than fanning out, and
that the `exhaustive` baseline still opens every repository.

The script never prints the user key. Assets are intentionally retained for WebUI and dsh
verification; their default prefix is `RAG Phase1-2 Acceptance` (override with
`ACCEPTANCE_PREFIX`).

## 3. Phase 2A — cross-repository code retrieval, live

Clones ten **real public repositories** through the production Panel API, indexes each
with the production CodeGraph engine, binds them to a Workspace, then measures routing
and retrieval through the production Knowledge Service API.

```bash
TDAI_SERVICE_ID=<instance-id> TDAI_TEAM_ID=<team-id> TDAI_USER_KEY=<user-key> \
  OUT=/tmp/p2a-live.json node scripts/acceptance/phase2a-live-setup.mjs

TDAI_SERVICE_ID=<instance-id> WS=<workspace-id> OUT=/tmp/p2a-eval.json \
  node scripts/acceptance/phase2a-live-eval.mjs
```

The setup explicitly binds every created CodeGraph to its logical Repository; creating
the two resources alone is not enough for Workspace retrieval. Set
`KNOWLEDGE_BASE_URL` when the Knowledge Service is not at `http://127.0.0.1:8424/v3`.
If setup uses a custom `PREFIX`, pass the same value to evaluation.

The setup script uses `auth0/node-jsonwebtoken`, `senchalabs/connect`, `colinhacks/zod`,
`tim-kos/node-retry`, `isaacs/node-lru-cache`, `pinojs/pino`, `tj/commander.js`,
`iamkun/dayjs`, `uuidjs/uuid` and `handlebars-lang/handlebars.js` — genuinely distinct
subject matter at real scale (9–500 files, 58–6171 nodes per graph), not single-function
fixtures.

The evaluation covers four query types with declared repository ground truth: exact
symbol, natural-language, domain, and deliberately ambiguous. It reports Recall@1/@3,
evidence hit rate, selectivity, routing-fallback rate and per-stage latency, and writes
them as JSON. The last recorded run is checked in as `phase2a-live-code-eval.json`.

## 4. Phase 2B — cross-repository relations

Two levels again, and this time the in-repo one carries the precision/recall numbers.

### In-repo, no deployment needed

```bash
cd MemoryKnowledge && npx vitest run src/relations/
```

Twelve repositories written to disk and indexed by the production CodeGraph engine, with
a **declared ground-truth edge list** (`src/relations/__fixtures__/multi-repo-system.ts`)
and six **negative cases** — pairs built to look related and not be:

- `legacy-parser` and `report-parser` both export `parse`, `tokenize` and `Options`;
- `analytics-service` serves `GET /users/:id` exactly like `auth-service`;
- `standalone-cli` calls `GET /users/:id` through a `BASE_URL` that names no service;
- `mirror-service` mentions `@acme/common-sdk` in a comment and depends on nothing.

The suite prints edge-level Precision / Recall / F1 overall and per relation type, and
fails on ANY false positive. `relation-performance.e2e.test.ts` additionally measures
5 / 10 / 20 repositories and asserts per-repository cost does not grow with N — the
guard against an O(N² × nodes) implementation that looks fine at N = 3.

### Against a running Memory Hub

The live set is the **Express ecosystem**: twelve real repositories that genuinely depend
on each other (`express` → `serve-static` → `send` → `etag`/`fresh`/`range-parser`, and
so on). Phase 2A's ten unrelated libraries are the wrong dataset here — with no real
dependency between any two, precision is trivially 1.0 and recall is undefined.

```bash
TDAI_SERVICE_ID=<instance-id> TDAI_TEAM_ID=<team-id> TDAI_USER_KEY=<user-key> \
  OUT=/tmp/p2b-live.json node scripts/acceptance/phase2b-live-setup.mjs

# wait for every code graph to reach status=ready

TDAI_SERVICE_ID=<instance-id> SETUP=/tmp/p2b-live.json OUT=/tmp/p2b-eval.json \
  node scripts/acceptance/phase2b-live-eval.mjs
```

The evaluation rebuilds the workspace's relations through the production API and checks:

- **recall** against the npm dependency graph declared in `phase2b-dataset.mjs` — written
  down from the registry, not read back off what the tool produced;
- **evidence integrity** — every relation names a file, a line and a verbatim snippet on
  both sides, both endpoints are different repositories in this workspace, and
  `confidence` equals the sum of its own listed signals;
- **idempotency** — a second rebuild yields identical relation ids and marks nothing stale;
- **the Agent path** — `tools/call → find_cross_repository_relations` returns the same
  relations with `metadata.scope: "workspace"`.

Precision against the declared list is reported but not asserted: the list is deliberately
conservative, so an edge outside it is usually a real dependency nobody bothered to
enumerate. Every such edge is printed with its evidence for review.
