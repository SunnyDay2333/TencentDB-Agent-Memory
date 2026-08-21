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

Four scripts, run in this order:

```bash
# 1. Repositories, CodeGraph builds, Workspace bindings — all through the Panel API.
#    Waits for every graph to reach ready, registers its meta asset, then binds it.
TDAI_SERVICE_ID=<instance-id> TDAI_TEAM_ID=<team-id> TDAI_USER_KEY=<user-key> \
  OUT=/tmp/p2b-live.json node scripts/acceptance/phase2b-live-setup.mjs

# 2. Ground truth, fetched from GitHub at the indexed commits — NOT from the Hub.
SETUP=/tmp/p2b-live.json OUT=/tmp/p2b-package-gt.json \
  node scripts/acceptance/phase2b-package-ground-truth.mjs

# 3. Rebuild, metrics, provenance, negative cases, idempotency, agent tools.
TDAI_SERVICE_ID=<instance-id> SETUP=/tmp/p2b-live.json GT=/tmp/p2b-package-gt.json \
  OUT=/tmp/p2b-eval.json node scripts/acceptance/phase2b-live-eval.mjs

# 4. Isolation, membership, re-index, partial failure. Mutates Workspaces, so it runs last.
TDAI_SERVICE_ID=<instance-id> TDAI_TEAM_ID=<team-id> TDAI_USER_KEY=<user-key> \
  SETUP=/tmp/p2b-live.json OUT=/tmp/p2b-lifecycle.json \
  node scripts/acceptance/phase2b-live-lifecycle.mjs

# optional: rebuild cost at 5 / 10 / 12 repositories on the deployed Hub
TDAI_SERVICE_ID=<instance-id> TDAI_TEAM_ID=<team-id> TDAI_USER_KEY=<user-key> \
  SETUP=/tmp/p2b-live.json OUT=/tmp/p2b-perf.json \
  node scripts/acceptance/phase2b-live-performance.mjs
```

Step 2 is what makes the recall number mean anything. `phase2b-package-ground-truth.mjs`
reads each repository's `package.json` from `raw.githubusercontent.com` at the exact
commit the Hub indexed and derives the edges from those files — it never reads the
relation store, the checkouts, or the tool's output. The hand-written list in
`phase2b-dataset.mjs` is kept as a conservative floor, written before any of this ran.

The evaluation checks:

- **precision / recall / F1** for `package_dependency` against that external list;
- **provenance from outside the Hub** — every evidence file and line is re-fetched from
  GitHub and the snippet must be findable there. A relation that cannot be re-read
  elsewhere is not evidence;
- **import and http relations in full**, each auto-checked against the real file and
  left in the report for a person to read;
- **negative cases** — no edge may rest on a shared symbol name, a shared route path, a
  package named only in prose, or an unnamed callee;
- **idempotency** over three consecutive rebuilds — identical ids, nothing stale, no
  duplicates;
- **the Agent path** — `tools/list` advertises the relation tool and `tools/call`
  returns `scope: "workspace"` under every filter.

The lifecycle script changes the world underneath a live graph: two Workspaces over the
same repositories (isolation and cross-tenant probing), unbind/rebuild/re-bind
(membership), `code-graph/sync` (refresh), and deleting a CodeGraph the Workspace
depends on (partial failure must not empty the graph).

The last recorded run is checked in as `phase2b-live-result.json`.

## 5. Phase 2C — cross-repository path composition

Two levels, and this time the in-repo one is where the semantics that cannot occur on the
live dataset are measured.

### In-repo, no deployment needed

```bash
cd MemoryKnowledge && npx vitest run src/relations/path/
```

Six files:

- `path-units.test.ts` — the rules that decide what a chain MEANS, one at a time: the
  semantic lattice, every ordered pair of the composition matrix, the endpoint-compatibility
  traps (a route label is not a code symbol; two code graphs of one repository do not share
  a file space), adjacency collapsing, cycles, bounds, confidence, path identity, ranking.
- `path-acceptance.e2e.test.ts` — 34 repositories, 39 authored relations, 15 scored queries
  with **exhaustive** per-query ground truth (`__fixtures__/path-system.ts`). Ground truth is
  per query and complete, so a path that is not expected is a false positive rather than a
  bonus. It prints path Precision / Recall / F1 overall and per semantic, and asserts
  **zero false semantic upgrades** — a chain returned with a stronger meaning than it has.
  Set `PHASE2C_METRICS_OUT=/tmp/p2c-authored.json` to write the numbers out.
- `path-pipeline.e2e.test.ts` — the same composition over relations the REAL Phase 2B
  pipeline discovers, by indexing the twelve-repository Phase 2B fixture with the production
  engine. This is the **only** place real `http_call` edges reach the path layer: the live
  Hub workspace contains none.
- `path-performance.e2e.test.ts` — 5 / 10 / 20 / 35 repositories and 50 → 1000 relations,
  asserting the traversal stays bounded and that hitting a bound is reported rather than
  silently truncating.
- `path-api.test.ts` — the HTTP route, the bounds endpoint and the Agent tool, including
  that the operator-only traversal knobs are not reachable from `tools/call`.
- `path-metric-schema.test.ts` — what an acceptance number is allowed to say. Pins that an
  undefined ratio is `null` rather than 1, and re-derives every ratio in the checked-in
  `phase2c-live-result.json` from its own TP / FP / FN so the artifact cannot drift from
  the counts it publishes.

The four negative composition cases are the ones worth reading:
`package ∘ http` and `http ∘ http` are never a request flow, a static chain is never a
request flow, and the same-repository bridge (two edges touching two unrelated files of one
repository) never produces a symbol-level claim.

### Against a running Memory Hub

Reuses the Phase 2B.5 workspace — no new setup, no cloning:

```bash
TDAI_SERVICE_ID=<instance-id> WS=<ws-id> OTHER_WS=<peer-ws-id>,<other-peer-ws-id> \
  OUT=/tmp/p2c-eval.json node scripts/acceptance/phase2c-live-eval.mjs
```

`OTHER_WS` is a comma-separated list, and passing more than one peer is not optional
decoration. Two of the six isolation checks only exist when a peer supplies the repository
they need: a peer that SHARES a repository with `WS` produces the "composes only its own
relations" checks, and a peer holding a repository `WS` does **not** hold produces the
"refused as an endpoint" check. Pass a single subset peer and the run silently records five
checks instead of six — it does not fail, so the count is worth reading.

Paths have no external oracle — nobody publishes "the set of two-hop dependency paths in the
Express ecosystem" — so the oracle is an **independent re-implementation** of the composition
rules and the traversal, written inside the eval script and sharing no code with
`src/relations/path/`. It reads only the relation list the API returns, enumerates every
simple path, and scores the service's answers against it over EVERY ordered repository pair
at 2 and 3 hops, plus source expansion from every repository, plus type-constrained queries.
Nothing is sampled.

It also checks, on every answer: the coverage block and its sentence are present; no returned
path visits a repository twice; no composed path publishes a granularity finer than
repository; every edge is quotable and its relation re-fetchable by id; the published
confidence really is `min(edge) × Π(join factors)`; workspace isolation over a repository two
Workspaces share; and the Agent path through `tools/list` / `tools/call`.

Then the stdio surface, against the real entry point over real JSON-RPC framing:

```bash
TDAI_SERVICE_ID=<instance-id> WS=<ws-id> FROM=<repo-id> TO=<repo-id> \
  MCP_ENTRY=$PWD/MemoryKnowledge/dist/mcp/server.mjs OUT=/tmp/p2c-mcp.json \
  node scripts/acceptance/phase2c-mcp-check.mjs
```

Phase 2C must consume the relation layer, not perturb it, so the relation regression is
re-measured against the recorded Phase 2B.5 numbers under the new bundle:

```bash
TDAI_SERVICE_ID=<instance-id> WS=<ws-id> \
  BASELINE=scripts/acceptance/phase2b-live-result.json \
  OUT=/tmp/p2c-regression-p2b.json \
  node scripts/acceptance/phase2c-relation-regression.mjs
```

It re-checks relation counts by type, the repository graph, three idempotent rebuilds and
every `find_cross_repository_relations` filter against the recorded artifact — the parts of
the Phase 2B.5 run that do not need the twelve repositories re-cloned.

And finally collapse everything into the checked-in artifact:

```bash
EVAL=/tmp/p2c-eval.json MCP=/tmp/p2c-mcp.json AUTHORED=/tmp/p2c-authored.json \
  OUT=scripts/acceptance/phase2c-live-result.json \
  node scripts/acceptance/phase2c-live-result.mjs
```

Two limits the artifact records rather than hides: the live Express graph is **acyclic**, so
cycle handling is measured on the authored fixture and the live run only proves termination;
and the live workspace holds **zero** `http_call` relations, so `request_flow` and every rule
involving HTTP is measured on the authored fixture and on the real Phase 2B pipeline instead.

Both limits reach the JSON as data rather than as prose. A semantic with no instance in the
dataset is written as

```json
{ "measurable": false, "tp": 0, "fp": 0, "fn": 0,
  "precision": null, "recall": null, "f1": null, "reason": "..." }
```

and never as `precision: 1`. An empty dataset is not a perfect measured result: precision is
undefined when nothing was predicted, recall is undefined when there is no ground truth, and
defaulting either to 1 reports a category as measured and flawless when it was never measured
at all. `path-metric-schema.test.ts` pins both the arithmetic and the checked-in artifact, so
neither a generator change nor a hand-edited JSON can put the 1 back.

The artifact also names its commits separately — `provenance.code_commit` (the last commit
that changed production path code), `provenance.validated_source_commit` (the tree the run
was made from) and `artifact_commit: null` (unknowable at write time) — plus a `deployment`
block recording the Hub image the numbers came from and whether it was hot-patched. Pass
`HUB_IMAGE` / `HUB_IMAGE_ID` / `HUB_IMAGE_ARCH` / `HUB_IMAGE_BUILT_FROM_SOURCE` /
`HUB_HOT_PATCHED` / `HUB_IMAGE_NOTE` to `phase2c-live-result.mjs` to fill it in.

The last recorded run is checked in as `phase2c-live-result.json`.

## 6. Phase 2D — cross-repository impact and change propagation

Two levels again, and this time the in-repo one is where every level and every change type
is measurable at all — see the live limits at the end.

### In-repo, no deployment needed

```bash
cd MemoryKnowledge && npx vitest run src/relations/impact/
```

Four files:

- `impact-units.test.ts` — the rules that decide whether a change may travel an edge, one at
  a time. Mostly negatives: `supports()` returning `false` is the mechanism that separates
  impact analysis from reachability, and it is asserted per forbidden row of the matrix.
- `impact-acceptance.e2e.test.ts` — 19 repositories, 17 relations, **24 scenarios** with
  exhaustive per-scenario ground truth, of which **8 must return nothing**. Ground truth is
  per scenario and complete, so an impact that is not expected is a false positive rather
  than a bonus. It prints impact Precision / Recall / F1 overall and per level, and asserts
  **zero false impacts** and **zero level upgrades** — a repository returned at a stronger
  level than the evidence allows. Set `PHASE2D_METRICS_OUT=/tmp/p2d-authored.json` to write
  the numbers out.
- `impact-api.test.ts` — the HTTP route, the bounds endpoint and the Agent tool, including
  that the operator-only traversal knobs are not reachable from `tools/call` and that the
  Agent and HTTP surfaces give the same 400 for the same mistake.
- `impact-performance.e2e.test.ts` — 10 / 20 / 35 repositories and up to 1000 relations,
  asserting the traversal stays bounded and that hitting a bound is **reported** rather than
  silently truncating.

The negative cases are the ones worth reading: a symbol change never travels a package edge,
a route change never travels a static edge, an internal file no edge names reaches nothing,
a change never reaches its own provider, and a chain that has crossed a runtime edge may not
be extended even through a static one.

### Against a running Memory Hub

Reuses the Phase 2B.5 workspace — no new setup, no cloning:

```bash
TDAI_SERVICE_ID=<instance-id> WS=<ws-id> OTHER_WS=<peer-ws-id>,<other-peer-ws-id> \
  OUT=/tmp/p2d-eval.json node scripts/acceptance/phase2d-live-eval.mjs
```

The ground truth here comes from **outside the Hub entirely**, the same way Phase 2B's did:
each repository's `package.json` is fetched from `raw.githubusercontent.com` at the exact
commit the Hub indexed, and the dependency graph derived from those manifests
(`A depends on B ⟺ a dependency key in A's manifest equals B's manifest "name"`). Reverse it
and you have, by definition, the repositories a change to B's package API may reach. Twelve
files a reviewer can open, and not one byte read from the relation store.

It also checks, on every answer: the coverage block and its sentence are present and deny
safety; every step runs from the relation's TARGET to its SOURCE (the direction trap); the
published confidence really is `min(edge) × rule × specificity × hop^(hops-1)`; every step is
quotable and its relation re-fetchable by id; no returned chain repeats a repository; every
explanation has one sentence per step plus a conclusion that states the level; workspace
isolation over a repository two Workspaces share; and that every refusal — untyped change,
unknown type, missing required field, meaningless field, unimplemented type — is a 400 that
names the problem.

Then collapse everything into the checked-in artifact:

```bash
EVAL=/tmp/p2d-eval.json AUTHORED=/tmp/p2d-authored.json \
  P2C=/tmp/p2d-regression-p2c.json P2B=/tmp/p2d-regression-p2b.json \
  P2A=/tmp/p2d-regression-p2a.json P1=/tmp/p2d-regression-p1.json \
  OUT=scripts/acceptance/phase2d-live-result.json \
  node scripts/acceptance/phase2d-live-result.mjs
```

Pass `HUB_IMAGE` / `HUB_IMAGE_ID` / `HUB_IMAGE_ARCH` / `HUB_IMAGE_BUILT_FROM_SOURCE` /
`HUB_HOT_PATCHED` / `HUB_IMAGE_NOTE` to fill in the `deployment` block.

Three limits the artifact records rather than hides, all of them written as
`measurable: false` with a reason rather than as a ratio over an empty set:

- **Symbol-level impact is not measurable positively on this dataset.** The live Express
  estate is CommonJS, so **zero** `import_dependency` relations resolve to a single exported
  symbol. What the live run proves instead is the negative — a symbol change produces no
  direct impact and never travels a package edge — and the positive is measured on the
  authored fixture.
- **HTTP impact is not measurable live.** The workspace holds zero `http_call` relations, so
  no route change can propagate in it.
- **`potential` has no live ground truth.** The manifest oracle defines direct and transitive
  impact exactly and has no notion of an unnamed used surface, so inventing an expectation
  for `potential` would be inventing ground truth.

The last recorded run is checked in as `phase2d-live-result.json`.
