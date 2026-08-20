# Phase 2B.5 — Live Validation and Baseline Freeze Report

Every number below states where it came from. Three kinds of evidence are kept apart on
purpose and never added together:

| | what it proves |
| --- | --- |
| **Authored GT** | the resolvers obey the rules we wrote, on repositories we wrote |
| **Live external GT** | the rules produce correct edges on real repositories, scored against data fetched from GitHub |
| **Manual real-world validation** | a person (or a script re-reading GitHub) opened the evidence and it says what the relation claims |

---

## 1. Baseline

| | commit |
| --- | --- |
| Phase 2A freeze | `52ccb92` |
| Phase 2B implementation baseline (start of this round) | `e597b5d` |
| **Phase 2B.5 code freeze** | `db02d45` — the last commit that changes shipped code |
| Branch tip | this report and the recorded results sit on top of it |

The live validation below ran against a Knowledge Service bundle built from `db02d45`;
nothing after it touches `MemoryKnowledge/src`.

Branch: `feat/workspace-cross-repo-relations-phase2b`.

Working tree at the start of the round contained three untracked documents and one
uncommitted edit in `deploy/global-images/start-memory-core.sh` belonging to the user.
None of them was reset, committed or modified.

Commits added this round, smallest coherent change each:

```
d2c1705  fix(relations): read the CommonJS requires real repositories are written in
0076dba  fix(http-relations): serve a mounted router at the path it is actually served
c186b67  fix(relations): drop the edges of a repository that left the Workspace
607f7c2  feat(mcp): expose the Workspace advanced tools over stdio
3f3e02e  fix(http-relations): do not claim an endpoint at a path nothing answers on
fd1cbea  test(relations): make the phase 2B live acceptance complete the production path
db02d45  fix(mcp): start the stdio server when its path is not plain ASCII
```

---

## 2. Stage A — audit of Phase 2B as found

Read before touching anything: `MemoryKnowledge/src/relations/**`,
`PHASE_2B_STAGE_A_AUDIT.md`, `PHASE_2B_DELIVERY_REPORT.md`, both live acceptance
scripts, and the whole diff `52ccb92..e597b5d`.

| Area | Item | Verdict |
| --- | --- | --- |
| Domain model | Candidate / VerifiedRelation separation, endpoints, evidence, deterministic id, workspace-scoped store | IMPLEMENTED |
| Resolvers | `PackageDependencyResolver` | IMPLEMENTED |
| | `ImportRelationResolver` | **PARTIAL** — ESM `import` nodes only |
| | `HttpRelationResolver` | **PARTIAL** — route paths ignored router mounts |
| Indexes | package, symbol, http-client | IMPLEMENTED |
| | route | **PARTIAL** — `USE` mount nodes discarded; unmounted routers indexed at a path they do not serve |
| Lifecycle | rebuild / stale / CodeGraph unavailable | IMPLEMENTED |
| | Repository removed from Workspace | **MISSING** — its edges stayed `verified` and queryable |
| Agent / API | rebuild, search, graph routes; `find_cross_repository_relations` | IMPLEMENTED |
| | MCP stdio parity | **MISSING** |

Forbidden capabilities confirmed absent, by grep and by reading: no BFS/DFS, no path
finding, no transitive closure, no cross-repository call chaining, no impact analysis.
`workspace-relation-graph.ts` answers one hop and says so in its own comment.

Every PARTIAL and MISSING above was fixed this round, and each fix was forced by
something the live run showed rather than by reading the code.

---

## 3. Live environment

| component | image / port |
| --- | --- |
| MemoryCore | `tencentdb-agent-memory-local/memory-core:2.0.1-beta.2-local`, `:8420` |
| MemoryHub (Panel + Knowledge) | `tencentdb-agent-memory-local/memory-hub:2.0.1-beta.2-local`, `:8125` / `:8424` |
| MemoryProxy | `tencentdb-agent-memory-local/memory-proxy:2.0.1-beta.2-local`, `:8096` |
| CodeGraph engine | `@colbymchenry/codegraph` + `codegraph-darwin-arm64`, in-process |
| LLM provider | DeepSeek (`deepseek-v4-flash`) via MemoryProxy |
| database | SQLite at `/data/knowledge/knowledge.db` (volume `tdai-panel-data`) |

Tenant: `service_id = default`, `team_id = team-xkfhl4anh3`.

The Knowledge Service bundle running during validation was built from the freeze commit
with the project's own `npm run build` and deployed into the running Hub
(`md5 dfd7f603752fc9a81e7da0e4be84199b`, identical on host and inside the container).
Every live figure in this report — evaluation, lifecycle, route survey and performance —
was produced against that one bundle. The container image was then rebuilt from the same
commit with `deploy/dockerhub/publish.sh memory-hub`, the Hub was **recreated from that
image** with `deploy/global-images/start-memory-hub.sh`, and the evaluation was run once
more on the fresh container: the bundle inside it carries the same md5 and every number
reproduced — 26/26 package edges, 114/114 evidence entries, 31/31 imports, three identical
rebuilds, `scope: workspace` on every tool call. The image is the canonical artifact and
it is what is running.

Workspaces used:

| workspace | purpose |
| --- | --- |
| `ws-h61u4o2u` | the 12-repository Express ecosystem — the measured dataset |
| `ws-ycvs3tf7` | 4 real Express applications — the route survey |
| `ws-86dpprsj` | Phase 2A's 10 unrelated libraries — the control |
| isolation B / partial C / perf 5·10·12 | created by the lifecycle and performance scripts |

---

## 4. Dataset

Twelve real repositories that genuinely depend on each other, each cloned and indexed by
the production CodeGraph engine through the Panel API:

| repository | source | branch | commit | files | nodes | edges | publishes |
| --- | --- | --- | --- | ---: | ---: | ---: | --- |
| express | expressjs/express | 4.x | 61ccf2ea8c1b | 157 | 1202 | 4068 | express |
| serve-static | expressjs/serve-static | master | 74be78a8ffad | 8 | 41 | 211 | serve-static |
| send | pillarjs/send | master | 092f3fc77f0e | 9 | 98 | 524 | send |
| finalhandler | pillarjs/finalhandler | master | 5546c4350db8 | 10 | 75 | 266 | finalhandler |
| parseurl | pillarjs/parseurl | master | 97cab2ffdba7 | 14 | 66 | 112 | parseurl |
| encodeurl | pillarjs/encodeurl | master | 059977240f83 | 8 | 8 | 41 | encodeurl |
| etag | jshttp/etag | master | 5df2cfdd46d3 | 15 | 84 | 149 | etag |
| fresh | jshttp/fresh | master | ee7367318cf8 | 11 | 29 | 58 | fresh |
| range-parser | jshttp/range-parser | master | f4bf1736f28a | 7 | 12 | 93 | range-parser |
| on-finished | jshttp/on-finished | master | 500c84cec0c4 | 8 | 33 | 140 | on-finished |
| http-errors | jshttp/http-errors | master | 814207e1f69e | 10 | 47 | 141 | http-errors |
| escape-html | component/escape-html | master | b42947eefa79 | 6 | 12 | 41 | escape-html |

Setup could not complete at all when the round began: it bound each CodeGraph to its
Repository immediately after `create`, but the meta asset a bind requires is registered
only when the graph reaches `ready`, so every run died on `KNOWLEDGE_NOT_FOUND`. Fixed
by making the script follow the real order — create → poll until ready → register meta →
bind — all through the Panel API.

---

## 5. Relation types actually validated

| type | live relations | how validated |
| --- | ---: | --- |
| `package_dependency` | 26 | external ground truth, precision / recall / F1 |
| `import_dependency` | 31 | every relation's evidence re-read from GitHub |
| `http_call` | **0** | not present in this dataset — see §7 |

---

## 6. Package dependency — live external ground truth

Ground truth is built by `scripts/acceptance/phase2b-package-ground-truth.mjs`, which
fetches each repository's `package.json` from `raw.githubusercontent.com` **at the commit
the Hub indexed** and derives the edges from those twelve files. It never reads the
relation store, the checkouts, or the tool's output.

```
ground truth edges   26
discovered           26
TP  26      FP  0      FN  0
Precision  1.000    Recall  1.000    F1  1.000
```

The hand-written list in `phase2b-dataset.mjs` (24 edges, written before any of this ran)
is kept as a conservative floor; the two edges it omitted — `express → http-errors` and
`express → range-parser` — are in express 4.x's manifest and were correctly found.

### Negative validation

- every package edge quotes a `package.json` line on both sides — 26/26;
- no edge rests on a repository display name, a similar package name or a substring;
- **the control workspace**: Phase 2A's ten topically unrelated libraries produced
  exactly one edge, `uuid → commander`. It is REAL — `uuidjs/uuid` declares
  `"commander": "14.0.3"` in devDependencies and `tj/commander.js` publishes `commander`,
  both confirmed against GitHub. The premise that those ten share nothing was wrong; the
  tool was right. The check now asserts that every edge there is quoted from a manifest,
  with a ceiling so a new crop of edges fails the run instead of being absorbed.

---

## 7. Import dependency — real-world validation

The audit's most consequential finding came from running, not reading. The first live
rebuild over twelve real repositories produced **zero** import relations, because the
resolver only read the engine's `import` node and the entire Express ecosystem is
CommonJS:

```
var send = require('send')
```

Probing a real index showed the specifier is present, under a different node kind: a
`variable` named `send` whose signature is `= require('send')`. Both spellings are now
normalised into one `ModuleReference`.

After the fix:

```
import relations       31
sampled                31  (all of them)
verified               31
false positives         0
ambiguous / unresolved  0 symbol-level targets, by design
```

Every one was checked by re-fetching the file from GitHub at the indexed commit and
requiring the snippet to be findable on the stated line. Four spot-checked by hand:

| relation | evidence | GitHub at that commit |
| --- | --- | --- |
| express → send | `lib/response.js:32` | `var send = require('send');` |
| send → range-parser | `index.js:25` | `var parseRange = require('range-parser')` |
| serve-static → send | `index.js:20` | `var send = require('send')` |
| finalhandler → parseurl | `index.js:18` | `var parseUrl = require('parseurl')` |

**No symbol-level target was attached to any of them, and that is correct.** CommonJS
`module.exports = x` is not flagged as an export by the engine, so the target symbol is
undetermined; the relation stays at repository level with
`symbol_target: "commonjs_require_names_no_symbol"` on the evidence. Refusing to pick is
the accurate answer, and it is the same rule that stops a same-named symbol becoming an
edge.

Known gap, measured not assumed: a destructured `const { createError } = require('x')`
produces no node of any kind in the engine, so those dependencies are invisible. False
negative, never false positive.

---

## 8. HTTP call — what live validation actually found

**Zero `http_call` relations exist in the live dataset, and that is the correct answer
for this dataset.** The twelve repositories are libraries: they define no routes the
index will accept (their only `app.get(…)` calls live under `examples/`, which the index
excludes along with tests) and they contain no `fetch`/`axios` call sites at all.

```
routes indexed      0
http client calls   0
files scanned      27
```

A cross-repository HTTP relation additionally requires the call site to NAME its callee
(a literal host, a base identifier, an env var or a config field). That shape is normal
in internal microservice code and essentially absent from public library ecosystems,
where a client's base URL is `this.config.host`. **No public multi-repository dataset was
found in which two separate GitHub repositories form a client/server pair this layer can
read.** That is recorded as a limitation of the live evidence, not papered over: the
`http_call` resolver's correctness rests on the authored twelve-repository fixture
(§11) and on the route survey below, not on live external ground truth.

### Route survey — four real Express applications

Since the ecosystem has no routes, four real Express applications were indexed through
the same production path (`ws-ycvs3tf7`) and the route index scored against a
hand-counted endpoint list:

| application | endpoints really served | engine emits route nodes | indexed at the correct path |
| --- | ---: | ---: | ---: |
| bradtraversy/devconnector_2.0 | 22 | 21 | **21** |
| hagopj13/node-express-boilerplate | 14 | 9 | 0 |
| gothinkster/node-express-realworld-example-app | 20 | 20 | 1 |
| typicode/json-server | 9 | 0 | 0 |
| **total** | **65** | **50** | **22** |

```
route path precision  1.000   (22 of 22 published paths are the real served path)
route recall          0.338   (22 of 65 endpoints reachable)
mounts seen 7, followed 6 (85.7%), routes composed under a prefix 21
```

Verified by hand against `devconnector_2.0/server.js`:
`app.use('/api/posts', require('./routes/api/posts'))` at line 17 plus
`router.get('/:id', …)` at `routes/api/posts.js:59` → indexed as `GET /api/posts/:id`.
Before this round it was indexed as `GET /:id`.

---

## 9. Mount prefix — reproduced, fixed, and what remains

**Reproduced.** Probing the production engine with the five route shapes showed exactly
the failure the tech-debt note predicted, and also showed the way out: the engine already
emits `app.use("/api", …)` as a `route` node named `USE /api`, with its own file and
line. Phase 2B discarded those because `USE` is not an HTTP method.

**Fixed, without touching the parser.** The mount node's source line is read to learn
which router was mounted, the argument is resolved through that file's own imports or
requires, and the prefix chain is composed. Each `app.use(…)` in the chain is emitted as
its own `http_route_mount` evidence entry, so a composed path is as checkable as a
declared one. `route-mounting.e2e.test.ts` scores it against declared truth through the
production engine:

| shape | example | result |
| --- | --- | --- |
| direct | `app.get("/health")` | supported |
| single mount | `app.use("/api", ordersRouter)` | supported |
| nested mount | `app.use("/v1", api)` → `api.use("/users", …)` | supported |
| same-file mount | `app.use("/billing", billing)` | supported |
| dynamic mount | `app.use(PREFIX, router)` | **unsupported** — the engine emits no node |

```
http_call vs declared ground truth:  TP=4  FP=0  FN=0  unsupported_miss=1
Precision 1.000   Recall 1.000 (over supported shapes)
```

**The second finding was the more important one.** The live survey showed that of 50
handlers the engine reports across four real applications, only 22 are served at the path
they declare. `/register` is really `/v1/auth/register`. Indexing the declared path
invites a client that calls it to match a route the service does not have — a false
positive, in the one direction this layer must not err. So a handler on a Router with no
readable mount is no longer indexed at all; a handler on an app (`const app = express()`)
is a root and keeps its path. That cost ~42% of real endpoints and bought route-path
precision of 1.000, reported as `stats.route_unmounted_count` so the cost is visible.

**Remaining limits, quantified rather than described:**

- 15 of 65 real endpoints are invisible to the ENGINE, not to this layer:
  `router.route('/').get().post()` produces no node, an app built inside a function
  produces no node, and a handler inside `if (production)` produces no node. Parser-side.
- 28 of 65 sit on routers mounted through a loop over a data structure
  (`router.use(route.path, route.route)`) or through a chained anonymous
  `Router().use('/api', api)`. Neither prefix is readable statically.
- The engine only emits route nodes for receivers literally named `app` or `router`;
  `server.get(…)`, `apiRouter.get(…)` and `fastify.get(…)` produce nothing.

None of this blocks Phase 2C: every one is a recall limit on `http_call`, and Phase 2C is
about whether two verified relations may be composed — a question about the edges that
DO exist.

---

## 10. Negative cases

Live, over the measured workspace and the control (`phase2b-live-eval.mjs`): **7/7**.

| case | result |
| --- | --- |
| every relation carries its type's required evidence | PASS — 0 without |
| no symbol-level edge without a package-name match | PASS — 0 found |
| no `http_call` on path agreement alone | PASS — 0 found |
| every package edge quotes a `package.json` | PASS — 0 from other files |
| confidence equals the sum of its own signals | PASS |
| every edge in the control workspace is quoted from a manifest | PASS — 1 of 1 |
| the control workspace stays at or below its ceiling | PASS — 1 found, manually confirmed real |

Authored, in-repo (`relation-acceptance.e2e.test.ts`), all still passing: two repositories
both exporting `parse` → no edge; two services both serving `GET /users/:id` → no edge; a
client calling `${BASE_URL}/users/1` that names no service → no edge; `@acme/common-sdk`
mentioned in a comment → no edge; an ambiguous symbol → repository-level edge with the
symbol left unresolved rather than guessed.

---

## 11. Authored ground truth (unchanged, reported separately)

`MemoryKnowledge/src/relations/relation-acceptance.e2e.test.ts` — twelve repositories
written to disk and indexed by the production engine:

```
Precision = 1.000   Recall = 1.000   F1 = 1.000
package_dependency 8    import_dependency 8    http_call 4
false positives 0       negative cases 6/6
```

The service fixtures changed this round: they declared a router and exported it with
nothing mounting it, which is not what a runnable service looks like and is exactly the
shape the live survey proved untrustworthy. Each now has the `src/server.ts` a real
service has. Ground truth is unchanged.

---

## 12. Provenance

Every evidence entry of every live relation was re-fetched from GitHub at the indexed
commit and its snippet had to be findable on the stated line:

```
evidence entries checked  114
matched the real source   114
unverifiable                0
mismatched                  0
```

Structural integrity: no self-edge, no endpoint outside the workspace, no evidence
attributed to a third repository, and every `confidence` equal to the sum of its listed
signal weights.

---

## 13. Idempotency

Three consecutive rebuilds of the twelve-repository workspace:

```
57 / 57 / 57 relations       identical relation ids
stale marked   0 / 0 / 0     duplicate ids  0
```

---

## 14. Lifecycle — 19/19 live checks

| behaviour | result |
| --- | --- |
| unbinding a Repository removes the edges that touch it | PASS — `removed_count` 2, and 0 survive even with `include_stale` |
| edges not touching it are untouched | PASS |
| re-binding restores the identical relation ids | PASS — 6 of 6 |
| the other Workspace is unaffected | PASS |
| `code-graph/sync` needs no re-binding | PASS |
| re-indexing does not churn relation ids | PASS |
| re-indexing marks nothing stale | PASS |

This was a **defect fixed this round**. Unbinding a Repository left its relations in the
store as `verified`, still returned by search and still drawn in the graph view, because
the staleness rule requires both endpoints to have been READ and a non-member is never
read. Membership is now enforced separately from staleness: "this index would not open"
is uncertainty; "this repository is no longer in this Workspace" is a fact the caller just
asserted. Deleting is safe because relation ids are deterministic — re-bind, rebuild, and
the identical rows come back, which the test asserts directly.

---

## 15. Partial failure

Induced for real: a Workspace's CodeGraph was deleted through the production
`code-graph/delete` path while relations referencing it existed.

```
healthy rebuild      2 relations, partial=false
index deleted        relations produced 0, partial=true, failures=1
                     stale marked 0, removed 0
still queryable      2 of 2
```

One unreadable index cannot empty a Workspace's graph, and nothing is marked stale on the
strength of a missing index.

> The first attempt at this test deleted the wrong graph: `code-graph/create` deduplicates
> by (team, repo_url, branch), so asking for "a second copy of escape-html" returned the
> graph the evaluation workspace was already bound to. The dataset was restored through
> the production path and the probe now uses a repository the dataset does not contain,
> refuses to run if its graph id appears in the dataset, and resets its own workspace.

---

## 16. Workspace isolation

```
Workspace A  57 relations (12 repositories)
Workspace B   6 relations (4 of the SAME repositories)
shared relation ids                         0
A's query returning any of B's relations    0
B's query returning any of A's relations    0
every relation in B between B's members     yes
another tenant reading B                    404
another tenant rebuilding B                 404
```

The workspace id is part of the relation-id hash, so the same repository pair genuinely
gets a different identity in each Workspace; and a guessed relation id is not a capability
— the store takes `service_id` as the first parameter of every read and write.

---

## 17. Agent tool validation

`/v3/tools/list` for the Workspace advertises: `list_repositories`, `search_wikis`,
`search_code`, `code_callers`, `code_callees`, `find_cross_repository_relations`.

`/v3/tools/call → find_cross_repository_relations`, five real calls:

| call | returned | scope |
| --- | ---: | --- |
| no filter | 57 | workspace |
| `relation_type: package_dependency` | 26 | workspace |
| `relation_type: import_dependency` | 31 | workspace |
| `relation_type: http_call` | 0 | — |
| `repository_id` filter | 27 | workspace |

`metadata.scope = "workspace"` on every relation evidence item, and code evidence keeps
`scope: "repository"`. The tool description states that only verified static relations are
returned and explicitly disclaims multi-hop chains and impact analysis; a test now pins
that it never claims a "full call graph" or a "complete dependency graph".

Repository-level graph view: 12 repositories, 51 crossing edges.

---

## 18. MCP decision — **Option A: SUPPORTED**

MCP stdio is a supported entry point and is now at parity with the HTTP agent surface.
`workspace_wiki_search` already made MCP a Workspace surface; the rest had simply been
forgotten, and nobody could tell that from the outside.

Added: `workspace_code_search`, `workspace_code_callers`, `workspace_code_callees`,
`workspace_find_cross_repository_relations` — each a thin forward to the SAME HTTP route
`/v3/tools/call` uses, so there is no second implementation of retrieval or of relation
discovery to keep in step. The `workspace_` prefix is load-bearing: `code_callers` is one
code graph (`scope: repository`), `workspace_code_callers` is every repository in a
Workspace answered independently (still `scope: repository`), and only
`workspace_find_cross_repository_relations` returns edges that cross a boundary
(`scope: workspace`).

Two defects had to be fixed for the surface to work at all:

1. the HTTP client never sent `x-tdai-service-id`, which every `/v3/workspace/*` route
   requires — so the existing Workspace tools answered 400. It now comes from
   `KNOWLEDGE_SERVICE_ID`: server config, never a tool argument, because an agent that
   picks its own tenant per call is picking whose data to read;
2. the entry point compared `import.meta.url` against a hand-built
   `file://${process.argv[1]}`. `import.meta.url` percent-encodes, so on any path with a
   space or a non-ASCII character the server started and connected nothing.

Validated live over stdio against the running Hub: 18 tools listed, six `workspace_` ones
present, `workspace_find_cross_repository_relations` returning relations with
`metadata.scope: "workspace"`, `workspace_code_search` returning `scope: "repository"`.

---

## 19. Performance

Live, on the deployed Hub, median of three rebuilds each:

| repositories | median total | load | index | discover | verify | persist | per repository |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5 | 14 ms | 0 | 5 | 0 | 0 | 3 | 2.8 ms |
| 10 | 15 ms | 0 | 4 | 1 | 0 | 9 | 1.5 ms |
| 12 | 19 ms | 1 | 10 | 1 | 0 | 15 | 1.583 ms |

Per-repository cost **falls** as the workspace grows (×0.57 from 5 to 12), which is the
signature of index lookups rather than an all-pairs scan. Index sizes at 12 repositories:
12 manifests, 0 exported symbols (CommonJS), 0 routes, 0 client calls, 27 files scanned,
57 candidates, 57 verified.

The authored benchmark (`relation-performance.e2e.test.ts`) independently measures
5 / 10 / 20 fixture repositories and asserts the same property.

---

## 20. Regression

| suite | result |
| --- | --- |
| MemoryKnowledge `npx tsc --noEmit` | clean |
| MemoryKnowledge `npm test` | **463 passed / 9 skipped** (28 files passed, 1 skipped) |
| MemoryKnowledge `npm run build` | clean, 13 files |
| MemoryCore `npm test` / `npm run build` | **37 passed** / clean |
| MemoryPanel `npx tsc --noEmit` / `npm test` / `npm run build` | clean / **29 passed** / clean |
| MemoryProxy `npx tsc --noEmit` / `npm test` | clean / **30 passed** |
| `deploy/dockerhub/publish.sh memory-hub` | image built from the freeze commit, secret spot-check passed |
| Phase 2A live code retrieval (`ws-86dpprsj`, 10 repositories) | Recall@1 **1.000**, Recall@3 **1.000**, evidence hit **100%**, routing fallback 8.3%, partial failure 0% — identical to the recorded Phase 2A baseline |
| Phase 1 live wiki retrieval (`ws-9ygkwtcy`, 22 repositories, real ingest + real LLM rerank) | Recall@1 **0.833**, Recall@3 **1.000**, evidence from the expected repository **100%**, routing fallback 0%, partial failure 0%; routed `tools/call` opened 2/22 repositories against an exhaustive baseline of 22/22 — matching the recorded Phase 1 baseline |

The 9 skipped tests are pre-existing (they were 9 before this round as well).

Both live regressions were run against the freeze bundle after the relations changes, and
both reproduce their recorded baselines exactly. `search_wikis`, `search_code`,
`code_callers` and `code_callees` all still answer, and `/v3/tools/list` still advertises
them alongside `find_cross_repository_relations`.

---

## 21. Technical debt

### P0 — none

No correctness or security issue was left open.

### P1

1. **`http_call` has no live external validation.** Its rules are proven on an authored
   fixture indexed by the production engine and on the mount ground-truth suite, not on
   third-party repositories, because no public dataset of two repositories forming a
   readable client/server pair was found. Any Phase 2C work that leans on `http_call`
   edges should treat their live behaviour as unmeasured.
2. **Route recall is 0.338 on real applications.** 15/65 endpoints are invisible to the
   engine and 28/65 sit behind mounts no static reader can resolve. Precision is 1.000, so
   this is a coverage limit rather than a correctness one.
3. **Symbol-level import targets are unavailable for CommonJS.** The engine does not mark
   `module.exports` as an export, so every CJS import relation is repository-level. All 31
   live relations are in this state.

### P2

4. **Destructured requires are invisible.** `const { a } = require('x')` produces no node.
5. **Replacing a Repository's CodeGraph asset churns relation ids.** The id includes the
   code-graph id, so delete + re-create (as opposed to `sync`) mints new ids and marks the
   old rows stale. `sync` is stable and is the normal path; observed once during this
   round's probe accident.
6. **A package edge asserts a name-level dependency, not a satisfied version range.**
   `express` depends on `send ~0.19.0` while the workspace's `send` publishes 1.x; the
   edge is still correct as a dependency statement, but a consumer must not read it as
   "this version is what ships".
7. **Only npm manifests are read.** Maven, Gradle, Cargo, go.mod and pip produce no
   candidates at all — never a wrong one.

---

## 22. Freeze decision

### READY FOR PHASE 2C

The criteria, against evidence:

| criterion | evidence |
| --- | --- |
| Candidate / VerifiedRelation still strictly separated | unchanged; `verify()` is the only promotion path |
| every workspace relation has source evidence | 114/114 evidence entries re-read from GitHub |
| same-name symbol produces no relation | authored negative cases 6/6; live: no symbol-level edge without a package match |
| same route path produces no relation | required-signal check enforced before arithmetic; live: 0 `http_call` without `service_target_identified` |
| provenance correct | 0 mismatches, 0 third-repository attributions |
| Workspace isolation correct | 0 shared ids, 0 leaks, cross-tenant read and rebuild both 404 |
| real deployed Hub ran the rebuild | yes, on the freeze-commit bundle |
| ≥ 10 real related repositories | 12 |
| external package GT actually computed | 26 edges fetched from GitHub |
| package precision / recall reported | 1.000 / 1.000 / F1 1.000 |
| import relations sampled and verified | 31 of 31 |
| HTTP relations sampled and verified | **0 exist live** — validated instead on the authored fixture and the mount ground truth, and recorded as P1 debt |
| `/v3/tools/call` relation tool works | 5 filtered calls, all `scope: workspace` |
| rebuild idempotent | 3 runs, identical ids, 0 stale, 0 duplicates |
| Repository add / remove correct | fixed this round; 19/19 lifecycle checks |
| CodeGraph rebuild correct | `sync` → same ids, nothing stale |
| partial failure does not destroy the graph | induced for real; 2 of 2 relations survived |
| mount-prefix problem fixed or quantified | fixed for literal mounts; the remainder quantified at 15 engine-invisible + 28 unreadable-mount endpoints |
| MCP gap resolved | Option A, implemented and validated live |
| Phase 1 / Phase 2A regression green | Phase 2A live identical to baseline; full suites green |
| no P0 issue | none |

**Precision is what Phase 2C needs, and precision is where this lands.** On live external
ground truth the package layer is 1.000/1.000. On real applications the route index
publishes only paths that are really served (1.000) at the cost of recall (0.338). Every
live relation's evidence was re-read from a source outside the machine that produced it.
The one edge found in a workspace assumed to have none turned out to be real.

The gaps that remain are recall gaps and one unmeasured relation type, both recorded
above. Multi-hop composition — Phase 2C's actual subject — is a question about the edges
that exist, and those edges are trustworthy.

### What is NOT claimed

No cross-repository call graph. No multi-hop traversal. No impact analysis. No runtime
dependency. `http_call`'s live behaviour is unmeasured. The relation layer answers one
hop, and `workspace-relation-graph.ts` says so in its own comment.

---

## 23. Machine-readable result

`scripts/acceptance/phase2b-live-result.json` — commit, timestamp, package metrics, import
and HTTP validation, provenance counts, rebuild and idempotency, negative cases, agent
tools, lifecycle, performance rows and the route survey with its hand-counted ground
truth. Reproduce with the four commands in `scripts/acceptance/README.md`.


---

## 24. Phase 2C entry point — design only, nothing implemented

# Phase 2C — Cross-Repository Path Semantics and Relation Composition

Deliberately not called "Impact Analysis". The question Phase 2C has to answer first is
not "what does a change reach" but **"may these two verified relations be joined at
all?"** — because connectivity in a graph is not implication:

```
A --package_dependency--> B --http_call--> C
```

says A ships B's code and B talks to C at runtime. It does NOT say a change in A can
reach C. Traversal that ignores this turns a graph with precision 1.000 into a set of
paths with no precision at all, because a two-hop path is only as sound as the WEAKEST
composition rule it used, and Phase 2B never wrote one.

What Phase 2C should settle, in order:

1. **Direction.** Each type's arrow already means something different: `package_dependency`
   is "declares a dependency on", `import_dependency` is "reads a symbol from", `http_call`
   is "sends a request to". Composition rules have to be stated per ORDERED PAIR of types,
   not per graph.
2. **Semantics per type.** Build-time versus runtime; whether the edge implies code
   inclusion; whether it survives a version boundary (a package edge asserts a NAME-level
   dependency, not a satisfied version range — see P2 debt #6).
3. **Allowed and forbidden sequences.** Some joins are sound
   (`import_dependency` ∘ `import_dependency` within one build), some are not
   (`package_dependency` ∘ `http_call` crosses from build time to runtime), and some are
   sound only under a stated assumption. The forbidden list matters more than the allowed
   one and should be written first.
4. **Path evidence.** A composed path's evidence is the concatenation of its edges'
   evidence plus the composition rule that licensed each join. A path a reader cannot
   re-derive is not an answer, by the same standard Phase 2B applied to single edges.
5. **Path confidence.** Not a product of edge confidences by default — that would make a
   long chain of certainties look uncertain and a short chain of guesses look strong. The
   rule needs to be chosen deliberately and be explainable by hand, as `computeConfidence`
   is today.

Only after those exist does traversal become implementable, and only after traversal is
trustworthy does **Cross-Repository Impact Analysis** become a legitimate Phase 2D.

Two pieces of evidence from this round that Phase 2C should carry forward:

- `http_call` has no live external measurement (P1 #1). A composition rule that leans on
  HTTP edges is resting on a type validated only against authored code.
- Route recall is 0.338 on real applications (P1 #2). Any path through an HTTP edge is
  drawn from a deliberately incomplete set of endpoints, so absence of a path is not
  evidence of absence of a dependency, and Phase 2C's answers must say so.

Nothing in this round implements any of the above. The layer still ends exactly where it
did: verified relations → workspace relation graph → one-hop query.
