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
