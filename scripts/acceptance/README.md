# Project Collection Phase 1/2 acceptance

This directory contains local acceptance checks for the real deployed chain. The
script does not use mocks or write a database directly. It creates/reuses ten
clearly-prefixed Wikis and Projects through MemoryPanel, waits for real Wiki ingest,
then verifies cross-project search and Knowledge `tools/list` / `tools/call`.

```bash
TDAI_SERVICE_ID=<instance-id> \
TDAI_TEAM_ID=<team-id> \
TDAI_USER_KEY=<user-key> \
TDAI_AGENT_ID=<optional-agent-id> \
node scripts/acceptance/project-collection-phase1-2.mjs
```

Optional endpoints default to the local global-images deployment:

```text
PANEL_BASE_URL=http://127.0.0.1:8125/api/v1/knowledge
KNOWLEDGE_BASE_URL=http://127.0.0.1:8424/v3
```

The script never prints the user key. Assets are intentionally retained for WebUI
and dsh verification; their default prefix is `RAG Phase1-2 Acceptance`.
