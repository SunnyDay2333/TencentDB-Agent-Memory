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
