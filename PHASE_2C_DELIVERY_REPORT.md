# Phase 2C — Cross-Repository Path Semantics and Relation Composition

Branch: `feat/workspace-relation-paths-phase2c`
Base: `0f97f9f` — the final Phase 2B freeze commit.

Phase 2B answered **"are these two repositories related, and on what evidence?"**.
Phase 2C answers the strictly harder question it deliberately stopped in front of:

> When may two verified relations be **joined**, and what does the join mean?

The answer is not "whenever the graph is connected". Connectivity is not implication, and
a traversal that ignores that turns a relation graph with precision 1.000 into a set of
paths with no precision at all.

---

## 1. Baseline

`db02d45` is the last Phase 2B commit that touched production code. Everything after it —
`07ed2c5`, `51a3fba`, `e49da0f`, `29ce520`, `3e0a3bb`, `0f97f9f` — is the Phase 2B.5
validation report, the machine-readable result artifact and README wording. The final
freeze commit is therefore **`0f97f9f`**, and this branch is cut from it so it carries the
documentation as well as the code.

What Phase 2C inherited, and did not touch:

```text
package_dependency   P = R = F1 = 1.000 over 26 live edges checked against GitHub manifests
import_dependency    31/31 live relations re-read by hand, 0 false positives
http_call            route precision 1.000, route recall 0.338, no live external validation
provenance           114/114 evidence entries re-read from outside the Hub
```

No resolver, no confidence rule, no evidence shape, no store schema and no relation
semantics changed in this phase. `PHASE_2B` was not reopened, and no blocker was found
that would have required it.

---

## 2. Architecture

```text
                    VerifiedCrossRepositoryRelation      ← Phase 2B, unchanged
                                  │
                                  ▼
                          buildAdjacency                 one edge per (source, target, type)
                                  │
                    ┌─────────────┴─────────────┐
                    ▼                           ▼
        evaluateEndpointCompatibility     composition rules
        repository / file / symbol        per ORDERED PAIR of relation types
                    └─────────────┬─────────────┘
                                  ▼
                        WorkspacePathFinder              bounded, cycle-free traversal
                                  │
                                  ▼
                        VerifiedWorkspacePath            semantic + evidence + warnings
                                  │
                    ┌─────────────┴─────────────┐
                    ▼                           ▼
        POST /v3/workspace/relations/paths   find_cross_repository_paths
                                              workspace_find_cross_repository_paths (MCP)
```

New module: `MemoryKnowledge/src/relations/path/`

```text
path/
  types.ts                     domain model, semantics lattice, warnings, coverage
  composition.ts               THE matrix — every ordered pair of relation types
  endpoint-compatibility.ts    how firmly two edges actually meet
  path-id.ts                   identity built from LOGICAL edges, not relation ids
  path-finder.ts               adjacency + bounded traversal + folding
  path-ranking.ts              deterministic ordering
  path-search.ts               workspace scoping + coverage metadata
  index.ts                     barrel
  __fixtures__/path-system.ts  34 repositories, exhaustive per-query ground truth
```

Boundaries held, as required:

- `WorkspaceRelationStore` — read through its existing public `query()`; no schema change,
  no new column, no new table.
- `CrossRepositoryRelationManager` — untouched.
- `CodeRetriever` / `RepositoryRetriever` — untouched. The path layer **never opens a
  CodeGraph**; its entire input is verified relations.
- No second graph store. `WorkspacePathGraphStore` does not exist and was never needed.
- `workspace-relation-graph.ts` still answers exactly one hop; its module comment, which
  said the composition rule did not exist yet, now points at the rule.

---

## 3. Relation semantic matrix

Established in `PHASE_2C_STAGE_A_AUDIT.md` **before any code**, by reading the resolvers
and indexes that produce the relations — not the type names, and not the Phase 2B prose.

| Relation | Direction | Source meaning | Target meaning | Runtime? | Transitive? |
| --- | --- | --- | --- | ---: | ---: |
| `package_dependency` | dependency declarer → package provider | *this repository's manifest contains a dependency key* | *this repository's manifest declares that package name* | **no** — install/build-time declaration | **yes**, at repository granularity; name-level, not version-satisfying |
| `import_dependency` | importing **file** → provider repository (→ symbol when unique) | *this file contains an `import`/`require` naming a package the target publishes* | *this repository publishes that package* (+ the single matching export, when resolved) | **no** — static source reference | **repository-level only** |
| `http_call` | client call site → served route | *a `fetch`/`axios` call site whose URL was reconstructed and whose target is independently named* | *the target serves this method at this **served** path* | **potentially** — a request that would be issued **if the call site executes** | **not automatically** |

Direction is **uniform**: every arrow runs from depender/caller to provider/servee. No
composition rule ever has to reverse an edge.

Three facts from the audit changed the design, and each would have produced a
plausible-looking bug if assumed instead of checked:

1. **`import_dependency.source` carries no symbol** — only a file. Symbol-level import
   chaining was never possible: not because the symbols disagree, but because one side has
   none.
2. **`http_call.target.symbol` is a ROUTE LABEL** (`"GET /users/:id"`), not a code symbol.
   A generic "do the symbols match" check would compare a route label with a function name
   and occasionally return true for reasons that mean nothing.
3. **File paths are code-graph-relative.** A repository may bind more than one code graph;
   two graphs of one repository share a repository id and not a file space, so any file
   comparison requires the same `codeGraphId` first.

---

## 4. Path domain model — GraphPath vs SemanticPath

The three concepts the phase brief demanded be kept apart, and where each lives:

| concept | in this build | why |
| --- | --- | --- |
| **GraphPath** | a chain that composes to `graph_connectivity` | the edges connect; nothing stronger is claimed. A real answer, not a failure |
| **SemanticPath** | a chain that composes to `static_dependency` or `request_flow` | a composition rule licensed a specific meaning |
| **ImpactPath** | **not implemented, and no code path approximates it** | change propagation is Phase 2D; see §22 |

`WorkspacePathSemantic` is a lattice, weakest first:

```text
graph_connectivity          bottom — the meet of anything that disagrees
   ├── static_dependency    every hop is a build-time / source-level reference
   └── request_flow         a single verified http_call edge
```

`static_dependency` and `request_flow` are **incomparable siblings**: a chain that is
partly a build-time inclusion and partly a runtime request is neither, so their meet is
connectivity. Being a meet is what makes the fold order-independent and **monotone** —
adding a hop can only ever weaken a path's meaning.

`MULTI_HOP_REQUEST_FLOW_IMPLEMENTED = false` is a constant in `types.ts`, and the
acceptance suite asserts against it rather than against a sentence in this document.

`VerifiedWorkspacePath` carries: `pathId`, `source`/`target`, `edges[]`, `joins[]`, `hops`,
`semantic`, **`granularity`**, `confidence`, `confidenceBasis`, `evidenceCount`,
`incompleteStaticGraph: true`, `warnings[]` and a deterministic `explanation[]`.

**Granularity is `repository` for every composed path, without exception.** No join this
phase can verify establishes that a particular symbol in A reaches a particular symbol in
C. A one-edge path applies no composition rule, so it keeps the granularity Phase 2B
verified for that relation — and `http_call` reports `file` rather than `symbol`, because
its target "symbol" is a route label. A composed path's endpoints are stripped of file and
symbol entirely, so nothing in the payload can be read as a symbol-level claim.

---

## 5. Composition matrix

Generated from the rules, not re-typed. `compositionMatrix()` renders it, and a test pins
it, so this table cannot drift from the code.

| left | right | rule | semantic | factor |
| --- | --- | --- | --- | ---: |
| `package_dependency` | `package_dependency` | `static∘static` | `static_dependency` | 1.00 |
| `package_dependency` | `import_dependency` | `static∘static` | `static_dependency` | 0.95 |
| `import_dependency` | `package_dependency` | `static∘static` | `static_dependency` | 0.95 |
| `import_dependency` | `import_dependency` | `static∘static` | `static_dependency` | 0.95 |
| `package_dependency` | `http_call` | `static∘request` | **`graph_connectivity`** | 0.70 |
| `import_dependency` | `http_call` | `static∘request` | **`graph_connectivity`** | 0.70 |
| `http_call` | `package_dependency` | `request∘static` | **`graph_connectivity`** | 0.70 |
| `http_call` | `import_dependency` | `request∘static` | **`graph_connectivity`** | 0.70 |
| `http_call` | `http_call` | `request∘request` | **`graph_connectivity`** | 0.60 |

Plus `unknown∘*` (factor 0.50) for a relation type this build models but does not
discover — `rpc_call`, `grpc_call`, `event_relation`, `schema_relation`. A row of one of
those can only come from a newer build; joining it under a guessed meaning is exactly the
failure this layer exists to prevent, so it degrades to connectivity and stays there.

The refusals, argued:

**`static ∘ request`.** `A --package--> B --http--> C` says A ships B's code AND B sends
requests to C. It is not a static dependency of A on C — nothing of C's code enters A's
build — and it is not a request flow from A to C, because A is not the party issuing the
request. There is no operation that turns two different kinds of claim into one.

**`request ∘ request` — the most dangerous rule in the phase.** Joining it would need the
first route's handler to reach the second call site: an **intra-repository control-flow
fact that no relation records**. Edge 1's target names a route (file, line, label); edge
2's source names a call site (file, line, enclosing symbol). Even when both are in the same
file, that is co-location in one module, not control flow — a module can serve `GET /a`
and, from an unrelated function, call C. The fact that would license `request_flow` lives
inside B's CodeGraph, and this layer consumes relations. So it refuses, at **every**
endpoint strength, and says why in the warning rather than silently returning a weaker
label.

`package ∘ package` is the only join that costs nothing: both halves are manifest
declarations and npm's closure is transitive by definition, so the join adds no assumption.
Every other static join needs the middle repository to actually ship the file carrying the
second reference — an `import_dependency` does not require the importing repository's own
manifest to declare the package — so it pays a small, fixed cost.

The rules live behind an interface in one file (`composition.ts`) rather than in traversal
control flow. A rule scattered through a `switch` is a rule nobody can enumerate, test in
isolation, or disagree with. **Traversal owns no semantics at all.**

---

## 6. Endpoint compatibility

`left.target.repositoryId === right.source.repositoryId` is the **minimum** condition, not
the answer. In a workspace where B is a shared library it holds for every pair of edges
that touch B — which is the same-repository bridge trap:

```text
A --import--> B::symbolX          B::file2 --import--> C
```

Both edges touch B. `symbolX` and `file2` may have nothing to do with each other.

The evaluator reports the strength it can actually prove:

| strength | condition | means |
| --- | --- | --- |
| `symbol` | both endpoints hold a real CODE symbol, same code graph, equal | only reachable for `import_dependency → http_call`: A imports X from B, and X is the enclosing symbol of B's call to C |
| `file` | both endpoints name the same file of the same code graph | the module providing the left edge's target is the module carrying the right edge's source. **Module-level co-location, not a call** |
| `repository` | nothing finer was checkable, **or** it was checkable and disagreed | the two are distinguished, and priced differently |

The pricing rule: a join is **not** penalised for being repository-level when nothing finer
could ever have been checked. `package_dependency` can never name a file on either side,
and every live `import_dependency` target is repository-level because the engine does not
mark CommonJS `module.exports` as an export — charging those would punish an edge for a
granularity its evidence type cannot express, and would make the common case on real code
look weak. What **is** charged (×0.95) is a join where both ends named a file, in the same
code graph, and the files disagreed: there the finer evidence was available and it did not
corroborate the join.

Even a `symbol`-strength join on `import ∘ http` stays `graph_connectivity`. The strength
changes the price and the ranking; it never changes the meaning.

---

## 7. Traversal

`WorkspacePathFinder`, in `path-finder.ts`. It walks, it bounds, it detects cycles, and it
asks `composition.ts` every question of meaning.

**An edge is a (source, target, type) group, not a single relation.** A workspace routinely
holds several relations that say the same thing at the granularity a path speaks at — seven
import statements in seven files of A, all naming B's package. Enumerating every
combination would multiply otherwise-identical paths by seven and add no information. The
group is represented by its highest-confidence member (ties broken by relation id, so the
choice is deterministic) and **every** member's id is listed on the edge, so nothing is
hidden. The live workspace collapses 57 relations into 51 edges.

**Cycle rule, stated once:** a path may not visit the same **repository** twice. The
visited key is the repository id because that is the granularity a path speaks at, and it
makes termination structural rather than dependent on the hop bound — `A → B → A → B`
cannot be built at all.

**Bounds** — every one has a default and a hard maximum, and a request may only *lower* the
effective value:

| bound | default | hard maximum |
| --- | ---: | ---: |
| `max_hops` | 3 | 5 |
| `max_paths` | 25 | 200 |
| `max_expansions` | 10 000 | 50 000 |
| `timeout_ms` | 1 500 | 5 000 |

`max_paths` bounds what is **returned**; `max_expansions` and `timeout_ms` bound the work.
Stopping traversal the moment `max_paths` complete paths existed would make the answer
depend on depth-first visit order — a caller asking for the 5 best paths would get the
first 5 the walk happened to build. So every complete path is offered to a ranked buffer of
size `max_paths` and the weakest is evicted, with `paths_truncated` reporting that more
existed. A test builds 40 leaves whose strongest three are **last** in traversal order and
asserts all three come back.

Hitting any bound is reported (`paths_truncated`, `expansions_truncated`, `timeout`). A
truncated answer never presents itself as complete.

---

## 8. Path confidence

```text
confidence = min(edge confidences) × Π(join composition factors)
```

Bounded above by the weakest edge, reduced by every join, monotone non-increasing in hops,
and rounded to two decimals like `computeConfidence`.

**Not** the product of edge confidences: three independent 0.9 edges are not a 0.73 claim,
and that rule would make a long chain of certainties look like a guess while a short chain
of weak edges looked strong. **Not** an average either — an average lets a strong edge cover
for a weak one, which is exactly backwards for a chain. The minimum is the honest bound,
and what genuinely degrades with length is the confidence that the **joins** mean what they
appear to; that is precisely what the composition factors price.

Every path publishes `confidenceBasis` with both terms and the literal formula, so the
arithmetic is reproducible by hand. The live evaluation re-derives it for all 547 returned
paths and asserts equality — 0 mismatches.

A note the Stage A audit forced into this section: **edge confidence never distinguishes a
verified relation from an unverified one** — required-signal membership does, and every
type's required signals already clear the 0.7 floor. So path confidence is a ranking
signal, not independent evidence of soundness. That is why it is bounded above and never
raised.

---

## 9. Coverage semantics

The most important thing this layer publishes is not the paths. It is `coverage`, returned
on **every** answer, found or not:

```json
{
  "incomplete_static_graph": true,
  "relation_coverage": {
    "package_dependency": "strong",
    "import_dependency": "strong",
    "http_call": "partial",
    "rpc_call": "unmeasured", "grpc_call": "unmeasured",
    "event_relation": "unmeasured", "schema_relation": "unmeasured"
  },
  "no_path_meaning": "No verified path was found in the currently indexed static relation graph. This is not evidence that no dependency exists: the graph is high-precision and deliberately incomplete.",
  "notes": [ "http_call route recall measured at 0.338 …", … ]
}
```

The levels are measured, not asserted: `strong` from the Phase 2B.5 external ground truth,
`partial` from the 0.338 route recall on four real Express applications, `unmeasured` for
the types nothing indexes.

`found: false` means **"no verified path in the currently indexed static relation graph"**
and never "no dependency exists". An Agent that forwards a bare `found: false` to a person
turns a coverage limit into a factual claim about the code, which is this layer's worst
failure mode — so the sentence travels with the answer rather than living in a document.

Per-path `warnings[]` is a closed set a consumer can branch on: `repository_granularity`,
`graph_connectivity_only`, `mixed_static_and_runtime`, `join_files_differ`,
`join_repository_level_only`, `http_edge_partial_coverage`, `package_version_not_verified`.

---

## 10. API

```text
POST /v3/workspace/relations/paths          workspace_id, from_repository_id,
                                            to_repository_id?, relation_types?, semantics?,
                                            max_hops?, max_paths?/limit?,
                                            min_confidence?/max_expansions?/timeout_ms?  ← INTERNAL
                                            debug?                                       ← OPERATOR ONLY
POST /v3/workspace/relations/paths/bounds    the server-side limits, readable rather than
                                             discoverable by being clamped
```

Both documented in `openapi.yaml`; the contract test now pins **24** workspace endpoints
(was 22) and additionally asserts that the path operation states its three semantics, says
`NOT IMPLEMENTED`, disclaims change-impact analysis and blast radius, quotes 0.338, and
carries the "NOT evidence that no dependency exists" sentence. It also asserts that
`/relations/graph`'s description now points at `/relations/paths` instead of leaving the
stale "no rule for this yet" behind.

No existing route was reshaped for Phase 2C.

Three query shapes are supported, as required: **source → target**, **source expansion**
(omit `to_repository_id`), and **relation-type constrained**. A `semantics` filter is also
available and prunes soundly during traversal — the meet is monotone, so once a branch has
fallen to `graph_connectivity` no extension can restore anything stronger.

---

## 11. Agent tool

**One** new tool: `find_cross_repository_paths` (`from_repository_id`, `to_repository_id?`,
`relation_types?`, `semantics?`, `max_hops?`, `limit?`).

Its description states the three semantics and their differences, says multi-hop
`request_flow` is not supported and why, says explicitly that it performs no impact
analysis and proves no execution, and tells the reader that `found: false` is a statement
about the indexed graph rather than about the code.

**Not** forwarded from the Agent surface: `debug` (the rejected-composition log is an
operator's view of the rules, not an answer), and `min_confidence` / `max_expansions` /
`timeout_ms` — knobs that would let a caller silently reshape what "no path" means between
two identical questions. A test calls the tool with all four set and asserts none took
effect.

The tool is gated on path composition actually being wired: without it, `tools/list` does
not advertise it and `tools/call` answers 503 rather than pretending.

Deliberately **not** added, even though the traversal that would back them now exists:
`workspace_impact`, `analyze_change_impact`, `blast_radius`.

---

## 12. MCP

`workspace_find_cross_repository_paths`, forwarding to the same
`/v3/workspace/relations/paths` route the HTTP tool calls. Seven `workspace_` tools now, 19
in total.

A test reads `src/mcp/tools.ts` and `src/mcp/server.ts` as text and asserts neither
contains `composeRelations`, `WorkspacePathFinder`, `buildAdjacency` or `meetSemantic` —
the thin-forward guarantee is checked, not merely intended.

Validated live over real JSON-RPC framing against a real child process
(`scripts/acceptance/phase2c-mcp-check.mjs`): 19 tools listed, the path tool present with
`required: [workspace_id, from_repository_id]`, `max_hops.maximum = 5`, both enums matching
the server's, and five calls (target, expansion, type-filtered, semantic-filtered, and a
deliberately empty reverse direction) all returning `scope: "workspace"`, coverage on every
one, and no `rejected_compositions` leak.

---

## 13. Authored ground truth

`src/relations/path/__fixtures__/path-system.ts` — **34 repositories**, 39 declared
relations, built out of seven deliberate shapes:

| shape | what it is for |
| --- | --- |
| spine | `webapp → auth-sdk → common-sdk → logging-sdk`, all package edges — the clean transitive case |
| imports | `api-gateway → auth-sdk → common-sdk`, the two import edges meeting in **one file** of auth-sdk |
| bridge | `bridge-client → bridge-lib → bridge-target`, the two edges touching **different files** of bridge-lib |
| mixed | `shop-web --package--> cart-sdk --http--> pricing-service` |
| http chain | `edge-proxy --http--> orders-api --http--> invoice-api`, both edges in the **same file** of orders-api |
| cycle | `cycle-a → cycle-b → cycle-c → cycle-a` |
| islands + fan | a disconnected component, a repository with no edge at all, and a 12-leaf hub for explosion |

Ground truth is declared **per query and exhaustively**: a query's `expected` list is every
path that must come back, so an extra path is a false positive rather than a bonus. 15
scored queries, **19 declared paths**, every relation and every expected path carrying a
`why` a reviewer can disagree with.

A second suite, `path-pipeline.e2e.test.ts`, runs the same composition over relations the
**real Phase 2B pipeline** discovers by indexing the twelve-repository Phase 2B fixture with
the production engine. It exists for one reason: it is the only place real `http_call` edges
reach the path layer, because the live Hub workspace contains none.

---

## 14. Path metrics

Scored on `(ordered chain of logical edges, semantic)`. Two layers, never mixed:

| layer | dataset | result |
| --- | --- | --- |
| **Authored GT** | 34 repositories, 15 exhaustive queries | **19/19**, P = R = F1 = **1.000**, FP 0, FN 0 |
| **Live** | Express ecosystem, 12 real repositories, 57 real relations, 284 queries | **547/547**, P = R = F1 = **1.000**, FP 0, FN 0 |

Per semantic:

```text
                     authored                      live
static_dependency    P=1.000 R=1.000 TP=16         P=1.000 R=1.000 TP=547
graph_connectivity   P=1.000 R=1.000 TP=2          P=null  R=null  TP=0   measurable=false
request_flow         P=1.000 R=1.000 TP=1          P=null  R=null  TP=0   measurable=false
```

**`request_flow` live: NOT MEASURABLE.** The live workspace holds **zero** `http_call`
relations, so no `request_flow` path can exist in it. This is recorded as unmeasured rather
than reported as 1.000 over an empty set, and rather than manufacturing an HTTP dataset to
make the row look complete. It is measured on the authored fixture and on the real Phase 2B
pipeline instead.

**The artifact used to disagree with that paragraph, and now does not.** The prose above was
right from the first draft; `phase2c-live-result.json` was not. It recorded

```json
"request_flow": { "tp": 0, "fp": 0, "fn": 0, "precision": 1, "recall": 1, "f1": 1 }
```

because the arithmetic defaulted an undefined ratio to 1 — `tp + fp === 0 ? 1 : …`. Nothing
was wrong with the composition rules; the reporting was wrong, and it was wrong in the
direction that flatters. A reader who trusted the machine-readable file over the prose would
have concluded that the hardest semantic in the phase had been measured live and found
flawless. It had not been measured at all. `graph_connectivity` carried the same false 1.000
for the same reason.

The rule now, in the generators and pinned by test: **an empty dataset is not a perfect
measured result.** Precision is undefined when nothing was predicted; recall is undefined
when there is no ground truth; an undefined ratio is written as `null`, never as 1, and the
category says so about itself:

```json
"request_flow": {
  "measurable": false, "tp": 0, "fp": 0, "fn": 0,
  "precision": null, "recall": null, "f1": null,
  "reason": "No live request_flow ground-truth instances exist in this workspace: it holds
             0 http_call relations, so no request_flow path can exist here. Measured on the
             authored fixture and on relations the real Phase 2B pipeline discovers instead.",
  "measured_instead_in": ["path-acceptance.e2e.test.ts", "path-pipeline.e2e.test.ts"]
}
```

Note what did **not** change. `tp + fp === 0` and `tp + fn === 0` are different conditions
and are now treated differently: a category that predicted nothing while ground truth existed
gets `precision: null` but a real `recall: 0`, and a category that returned paths where none
were expected gets a real `precision: 0` but `recall: null`. Each keeps the number that
punishes it and drops only the one that has no denominator. Every measured figure in this
report — authored 19/19, live 547/547 static — is untouched, because every one of them has
ground truth behind it.

`path-metric-schema.test.ts` guards both halves: the arithmetic, on all four boundary cases,
and the checked-in artifact, by re-deriving every ratio it publishes from its own TP / FP / FN
and requiring a `reason` on anything unmeasurable. A hand-edited JSON fails it as surely as a
generator regression does.

**False semantic upgrades: 0 / 0.** Counted separately in both layers, because a raw
precision figure would hide the one error that matters most — a `graph_connectivity` chain
sold as `static_dependency` or `request_flow`.

The live oracle deserves its own sentence. Paths have no external ground truth: nobody
publishes "the set of two-hop dependency paths in the Express ecosystem". So
`phase2c-live-eval.mjs` contains an **independent re-implementation** of the composition
rules and the traversal, written from this report rather than from the source, sharing no
code with `src/relations/path/`. It reads only the relation list the API returns. The two
implementations agree on every path of **every ordered pair** of twelve repositories at 2
and 3 hops, plus expansion from every repository, plus type-constrained queries — 284
queries, nothing sampled.

Precision is what matters here and precision is where this lands. An edge false positive
is amplified by every hop that passes through it: at single-edge precision 0.95 a three-hop
path is roughly 0.86 correct before any composition assumption is priced. Refusing an
uncertain composition is cheaper than explaining a confident wrong one.

---

## 15. Negative composition

Four authored cases, each its own test, plus the live sweep:

| case | expected | result |
| --- | --- | --- |
| `package ∘ http` is never a request flow **or** a static dependency | `graph_connectivity` | pass |
| `http ∘ http` is never a request flow, **even when both edges name one file** | `graph_connectivity` | pass |
| a static chain is never a request flow | `static_dependency` | pass |
| the same-repository bridge never produces a symbol-level claim | `granularity: "repository"`, `linkStrength ≠ symbol`, `join_files_differ` warning, both files quoted in `linkReason` | pass |

Additionally asserted across the whole authored dataset and the whole live sweep: **no
composed path ever carries `request_flow`**. Where it appears, `hops === 1` and the edge is
`http_call`.

On the real Phase 2B pipeline, every chain of two or more hops that touches an `http_call`
edge is `graph_connectivity` and carries `http_edge_partial_coverage` — checked over every
path from every repository of the twelve-repository fixture, with the count of such chains
asserted non-zero so the test cannot pass vacuously.

The unit suite additionally pins the two traps that look like features:

- a route label is never compared against a code symbol — even when a client call's
  enclosing symbol is literally named `GET /users/:id`;
- two code graphs of one repository never have their files compared.

---

## 16. Cycles and explosion

**Cycles.** Authored: a query across a cycle returns exactly one path (the closing edge
would revisit the source), an expansion from inside a cycle at `max_hops: 5` returns
exactly the two reachable repositories and terminates, and no returned path repeats a
repository. Live: the Express graph is **acyclic** — measured by the eval script's own
cycle detector, not assumed — so `cycles_skipped: 0` there means "no cycle existed", and
the artifact says so rather than letting it read as "cycles were handled". The live run
proves termination: `max_hops: 99` clamped to 5, longest path returned 3, no timeout, no
expansion truncation, 0 paths repeating a repository.

**Explosion.** A 12-leaf hub with a shared sink offers 24 paths; asked for 10, the service
returns 10, reports `paths_found: 24` and `paths_truncated: true`, and the ten returned are
the best-ranked rather than the first walked. The performance suite pushes a 35-repository,
1000-relation estate into the expansion bound and asserts it stops **and says so**.

---

## 17. Live Hub validation

Environment: the Phase 2B.5 deployment — `tencentdb-agent-memory-local/memory-hub`,
`:8125` / `:8424`, tenant `service_id = default`, `team_id = team-xkfhl4anh3`, SQLite at
`/data/knowledge/knowledge.db`. The Phase 2C bundle was built with the project's own
`npm run build` and deployed into the running Hub; the md5 was verified inside the container
(`82198033a7a52add67e1cff6b2100290`) and the Hub restarted before any measurement.

Workspace: `ws-h61u4o2u` — the Phase 2B.5 twelve-repository Express ecosystem, 57 verified
relations (26 `package_dependency`, 31 `import_dependency`), collapsing to 51 path edges.

```text
queries          284   (every ordered pair × 2 and 3 hops, expansion from all 12, type-filtered)
paths returned   547
no-path answers  210
overall          P = R = F1 = 1.000   TP 547   FP 0   FN 0
false semantic upgrades   0
evidence problems         0
granularity problems      0
coverage problems         0
cycle problems            0
traversal        mean 12.1 edges expanded, max 101; mean < 0.1 ms, max 1 ms
hop bound        asked 99 → enforced 5; longest returned 3
```

A real three-hop path, every hop quotable from a real `package.json` line:

```text
express → serve-static → send → encodeurl        static_dependency, confidence 1.00

  express/package.json:60      "serve-static": "~1.16.2",
  serve-static/package.json:16 "send": "^1.2.0"
  send/package.json:24         "encodeurl": "^2.0.0",

  joins: static∘static (repository), static∘static (repository)
  warnings: repository_granularity, join_repository_level_only, package_version_not_verified
  "Therefore express and encodeurl are connected by a 3-hop static dependency path, at
   repository granularity — this does not say which symbol of encodeurl is reached."
```

**No-path case**, live and real: `serve-static → express` at 3 hops returns `found: false`
over a graph with 51 edges and 36 edges expanded — the traversal ran, so this is "no path",
not "no graph" — with `incomplete_static_graph: true` and the full sentence attached.

**Workspace isolation**, six checks, all passing. The interesting one is not a repository
belonging to neither workspace; it is `repo-bplo6t8o` (`send`), which belongs to **both**
`ws-h61u4o2u` and `ws-457vk7qv`:

```text
ws-457vk7qv composes only its own relations for a repository both workspaces hold
  → 6 relation ids used, 0 outside ws-457vk7qv, 0 belonging to ws-h61u4o2u
the two workspaces answer differently for the same repository
  → ws-457vk7qv: 6 paths / 3 targets;  ws-h61u4o2u: 14 paths / 7 targets
an identical chain gets a different path id in each workspace   → 0 shared ids
a repository of ws-86dpprsj that ws-h61u4o2u does not hold      → 404
another tenant cannot compose paths in this workspace           → 404
a repository of no workspace at all                             → 404
```

**Agent path**: `tools/list` advertises `find_cross_repository_paths`; four filtered
`tools/call` invocations all return `scope: "workspace"`, coverage present, no debug leak.

**MCP stdio**: 19 tools, 7 `workspace_` tools, schema and enums matching the server, five
calls green including a deliberately empty one.

**The container image, and how the figures above were produced.** The first Phase 2C live
run could not use a canonical image: two builds failed because the buildkit builder could not
reach `deb.debian.org` (`apt-get update` exit 100 at ~1.5 kB/s, while the host reached the
same mirror at 288 kB/s). Those figures came from the Phase 2C bundle hot-patched into the
running Hub container and md5-verified in place, and the artifact said so.

**That debt is now closed.** The network recovered — `apt-get update` inside the same
buildkit builder now completes in 4 s at 3.7 MB/s — and the image was rebuilt from source
through the normal recipe, deployed, and re-measured:

```text
recipe    deploy/panel-knowledge-combined/publish.sh   (PUSH=0, LOAD_PLATFORM=linux/arm64)
image     tencentdb-agent-memory-local/memory-hub:2.0.1-beta.2-phase2c
id        sha256:f35573797bd91d1d028b85c3f0c0e36b00036d8e7648459f4fc99e864097be13
arch      arm64
hot patch none — src/relations/path/ is compiled into dist/server.mjs and dist/mcp/server.mjs
```

Every live number in this report was then re-recorded against that image, and every one of
them reproduced:

| smoke test | result on the canonical image |
| --- | --- |
| relation path API | 284 queries, 547 paths, **P = R = F1 = 1.000**, 0 false semantic upgrades, 0 evidence / cycle / granularity / coverage problems |
| workspace isolation | 6/6, including the shared repository and both 404 refusals |
| `tools/list` + `tools/call` | path tool advertised; 4 filtered calls, all `scope: workspace`, no debug leak |
| MCP stdio path tool | 19 tools, 7 `workspace_` tools, 5 calls green, coverage on every one |
| Phase 2B live regression | **18/18** against the recorded artifact |
| Phase 2A live regression | Recall@1 1.000, Recall@3 1.000, evidence hit 100% — identical |
| Phase 1 live regression | Recall@1 0.833, Recall@3 1.000, routed `tools/call` opened 2/22 — identical |

The image is local-only and deliberately not pushed; the tag it replaced is preserved as
`…:2.0.1-beta.2-local-prephase2c`, and the hot-patched container was snapshotted to
`…:2.0.1-beta.2-hotpatch-p2c-rescue` before the swap, so the pre-rebuild state is still
reproducible. The deployed tag, id, architecture and `hot_patched: false` are recorded in the
`deployment` block of `phase2c-live-result.json`.

---

## 18. Performance

Path composition, authored estates (`path-performance.e2e.test.ts`):

```text
repos  relations  edges  expanded   paths   adjacency  traversal    total  bounded-out
    5         20     20        64      64         6ms        1ms      7ms        false
   10         90     90       834     834         0ms        6ms      6ms        false
   20        380    380      8474    8474         1ms       24ms     25ms        false
   35       1000   1000     10000    10000         1ms       27ms     28ms         true
```

Repository count is raised with the relation target because a 20-repository DAG saturates
at 380 crossing edges — asking for 1000 out of 20 repositories would silently measure 380
twice and call it growth. The densest row is where the expansion bound earns its keep: it
stops, and it reports that it stopped.

Live, on the deployed Hub over 284 real queries: **mean 12.1 edges expanded, max 101; mean
latency below 0.1 ms, max 1 ms**. Adjacency is rebuilt per query and that is the design —
`buildAdjacency` over 57 relations is sub-millisecond, and the alternative (a cached graph)
would trade that for an invalidation problem on every rebuild, unbind and re-index.

A repeated identical query returns identical path ids and costs the same: nothing is
memoised, so nothing can go stale.

---

## 19. Regression

### Test suites

| suite | result |
| --- | --- |
| MemoryKnowledge `npx tsc --noEmit` | clean |
| MemoryKnowledge `npm test` | **583 passed / 9 skipped** (34 files passed, 1 skipped); the six `src/relations/path/` suites contribute 114 of them |
| MemoryKnowledge `npm run build` | clean, 13 files |
| MemoryCore `npm test` / `npm run build` | **37 passed** / clean |
| MemoryPanel `npx tsc --noEmit` / `npm test` / `npm run build` | clean / **29 passed** / clean |
| MemoryProxy `npx tsc --noEmit` / `npm test` | clean / **30 passed** |

The 9 skips are the pre-existing live-LLM reranker tests, which need a provider key.

The count rose from 567 to 583 in the final housekeeping round: `path-metric-schema.test.ts`
adds 16 tests over the metric schema and the checked-in artifact. No existing test was
weakened to accommodate it — `path-acceptance.e2e.test.ts` gained assertions instead, so that
a semantic silently losing its authored ground truth now fails rather than printing 1.000.

Three existing tests were updated because the surface genuinely changed: the OpenAPI path
list (22 → 24 workspace endpoints), the workspace tool list (6 → 7 tools) and the MCP
workspace tool count (6 → 7).

### Live

| phase | measured | result |
| --- | --- | --- |
| **Phase 2B** | relation counts by type, repository graph, three idempotent rebuilds, every `find_cross_repository_relations` filter — all against the recorded `phase2b-live-result.json` | **18/18 checks passed**; 57 relations (26 + 31), 12 nodes / 51 edges, identical ids across three rebuilds, 0 stale, 0 duplicates |
| **Phase 2A** | live cross-repository code retrieval, `ws-86dpprsj`, 10 repositories | Recall@1 **1.000**, Recall@3 **1.000**, evidence hit **100%**, routing fallback 8.3%, partial 0% — identical to the recorded baseline |
| **Phase 1** | live wiki retrieval, `ws-9ygkwtcy`, 22 repositories, real ingest + real LLM rerank | Recall@1 **0.833**, Recall@3 **1.000**, evidence from the expected repository **100%**, routing fallback 0%, partial 0%; routed `tools/call` opened 2/22 against an exhaustive baseline of 22/22 — matching the recorded baseline |

All three reproduce their recorded numbers exactly — first under the hot-patched Phase 2C
bundle, and again under the canonical rebuilt image (§17). The Phase 2C live run itself was
re-recorded on the canonical image with identical results: 12 repositories, 57 relations, 51
edges, 284 queries, 547 paths, 210 no-path answers, 6/6 isolation, 0 problems of any kind.

---

## 20. Technical debt

### P0 — none

No correctness or security issue was left open.

### P1

1. **`request_flow` has no live measurement, and neither does any composition rule
   involving HTTP.** The live workspace holds zero `http_call` relations. Everything about
   HTTP composition is proven on the authored fixture and on relations the real Phase 2B
   pipeline discovers from the authored twelve-repository fixture — never on third-party
   code. Inherited from Phase 2B.5 P1 #1 and unchanged by this phase.
2. **Every live path is `static_dependency`.** The live dataset exercises exactly one of
   the three semantics end to end. The other two are authored-only. A dataset with a real
   cross-repository client/server pair would fix both this and #1 at once.
3. **The live graph is acyclic**, so cycle handling is measured on the authored fixture.
   The live run proves only that the traversal terminates and returns no path that repeats
   a repository.

### P2

4. ~~**The container image was not rebuilt from the Phase 2C commit.**~~ **Closed.** The
   builder's network recovered, the image was rebuilt from source through
   `deploy/panel-knowledge-combined/publish.sh`, deployed, and every live figure in this
   report re-measured against it — all reproduced. See §17. What remains is not debt but a
   note: the image is local-only (`…:2.0.1-beta.2-phase2c`, arm64) and has not been pushed to
   a registry, so "reproducible" currently means "rebuildable from this recipe", not
   "pullable by digest".
5. **`pathId` is stable across relation re-materialisation, and is not a durable handle.**
   Paths are derived per query and never stored, so an id cannot be used to re-fetch one.
   It is built from logical edge identities (`repoA>repoB:type`) plus the workspace and the
   semantic — so it survives the relation-id churn of Phase 2B.5 P2 #5, and it changes if a
   composition rule is revised, which is deliberate.
6. **An edge is a (source, target, type) group.** Its `evidence` is the highest-confidence
   member's, with every member's id listed. Expanding an edge to all of its underlying
   relations is a second call to `find_cross_repository_relations`.
7. **`composition_rejections` is structurally 0 today.** Adjacency guarantees the two
   endpoints share a repository, so no rule can currently refuse a join outright. The
   counter exists so a future refusing rule is visible rather than silent, and the debug log
   is wired to it.
8. **Type-filter pruning is per-edge, not per-path.** `relation_types` excludes edges before
   traversal, which is correct but means a caller cannot ask for "paths that contain at
   least one import edge". Not needed yet; a DSL was explicitly out of scope.

---

## 21. Freeze decision

### What "frozen" names

Four different commits have a claim on the word, and Phase 2B.5 showed what happens when a
report writes a single unqualified `commit`: a reader cannot tell which tree to build, which
tree was measured, and which tree merely carries the paperwork. So each is named for what it
is, and only the first one is a code freeze.

| freeze | commit | what it means |
| --- | --- | --- |
| **Production code freeze** | `100c9a9` | the last commit that changed production path code (`MemoryKnowledge/src/relations/path/`, the route, the tool). Build this to get the behaviour every number in this report describes. Nothing after it alters an answer. |
| **Validation artifact source** | `aea764d` | the tree the live run was executed against. Test files, acceptance scripts and this report differ from `100c9a9`; production source does not, and the artifact records `production_code_clean: true` to say so. |
| **Artifact commit** | `4088e44` | the commit that carries the regenerated `phase2c-live-result.json`. The artifact itself records `artifact_commit: null`, because a file cannot name the commit that will contain it. |
| **Final Phase 2C branch freeze** | the tip of `feat/workspace-relation-paths-phase2c` — the commit carrying this document | the end of the phase, paperwork included. No production code changed after `100c9a9`. |

The distinction is not bookkeeping. `100c9a9` is what a Phase 2D branch should be cut from
if it wants the code; the branch tip is what it should be cut from if it wants the code **and**
the evidence. They differ by several commits and by no behaviour.

The last row is defined by branch position rather than by a hash on purpose, and it is the
same reason `artifact_commit` is `null`: a document cannot contain its own commit id without
either being rewritten afterwards — which changes the id again — or guessing. Resolve it with
`git rev-parse feat/workspace-relation-paths-phase2c`. Everything a reader needs to *build* or
*reproduce* is a real hash in the two rows above it.

### READY FOR NEXT PHASE

| criterion | evidence |
| --- | --- |
| GraphPath and SemanticPath separated | three semantics, a lattice, `graph_connectivity` produced as a real answer for every mixed chain |
| composition matrix explicit | `composition.ts`, one rule per ordered pair, rendered by `compositionMatrix()` and pinned by test |
| endpoint compatibility beyond repository ID | symbol / file / repository, type-aware about route labels, code-graph-aware about files |
| static dependency paths compose correctly | authored 19/19, live 547/547, both P = R = F1 = 1.000 |
| mixed relations not misinterpreted | `static ∘ request` and `request ∘ static` → connectivity, tested both directions |
| HTTP paths never become runtime flow without evidence | `request ∘ request` → connectivity at **every** endpoint strength; `MULTI_HOP_REQUEST_FLOW_IMPLEMENTED = false` asserted |
| cycles handled | authored cycle-through, cycle-expansion, no-repeat-repository; live termination at `max_hops 99 → 5` |
| traversal bounded | four bounds, each with a hard maximum; truncation always reported |
| path evidence complete | every edge quotable; live check re-derives every edge's relation by id — 0 problems over 547 paths |
| path confidence deterministic | `min(edge) × Π(factors)`, re-derived by hand for all 547 live paths, 0 mismatches |
| no-path ≠ no dependency | `no_path_meaning` on every answer, verified present on all 284 live queries |
| incomplete-graph metadata exposed | `coverage` on every response, coverage levels measured not asserted |
| workspace isolation green | 6 live checks, including a repository two workspaces share |
| HTTP tool works | `tools/list` + 4 filtered `tools/call`, all `scope: workspace` |
| MCP tool works | 19 tools over real stdio JSON-RPC, 5 calls, thin-forward asserted by source scan |
| ≥ 10 repository acceptance | 34 authored, 12 live, 12 through the real Phase 2B pipeline |
| semantic path precision measured | authored and live, per semantic, with false semantic upgrades counted separately: **0 / 0** |
| Phase 1 regression green | live, identical to baseline |
| Phase 2A regression green | live, identical to baseline |
| Phase 2B regression green | live, 18/18 against the recorded artifact |
| no P0 issue | none |
| built from a canonical image | rebuilt from source, deployed, and every live figure re-measured against it — see §17 |
| every reported metric measurable or declared unmeasurable | `measurable` + `reason` on every category; no undefined ratio reported as 1.000 |

**What is NOT claimed.** No impact analysis. No change propagation. No blast radius. No
runtime tracing or data-flow analysis. No proof that any code executed. No multi-hop
request flow. No complete dependency graph — the relation graph is high-precision and
deliberately incomplete, and every answer says so. `request_flow` and every HTTP
composition rule are unmeasured on third-party code.

---

## 22. Next phase entry point — designed, NOT implemented

# Phase 2D — Cross-Repository Impact Semantics and Change Propagation

Phase 2C settled when two relations may be joined. Phase 2D has to settle something
harder, and the trap is right at the entrance:

```text
reachable  ≠  impacted
```

`webapp → auth-sdk → common-sdk → logging-sdk` is a verified static dependency path. It
does **not** follow that a change in `logging-sdk` reaches `webapp`. The path is
repository-level, so it says nothing about which symbol of `logging-sdk` is used, whether
the changed symbol is on the used surface at all, or whether the version `webapp` actually
resolves is the one that changed.

The shape, and what each step needs first:

```text
VerifiedWorkspacePath
        ↓   direction of propagation — the path's arrow points from depender to provider,
        │   and impact travels the OTHER way. That inversion is the first real decision
        ↓
Change Propagation Rules        per change type: signature, behaviour, removal, addition,
        │                       version bump. A removal propagates where an addition does not
        ↓
Impact Candidate                cheap, allowed to be wrong — the Phase 2B split, reused
        ↓   verification: does the downstream repository actually USE the changed symbol?
        │   That question needs the per-repository CodeGraph, which the path layer
        ↓   deliberately never opens
Evidence-backed Impact
```

Five things Phase 2D must define before any traversal code, in this order:

1. **Directionality.** Impact runs against the dependency arrow. Every rule must be stated
   for the reversed edge, and the reversal is not free: `A --http--> B` reversed says "a
   change in B's route may affect A's caller", which is a different claim from the forward
   one and has a different confidence.
2. **Change type.** A signature change, a behaviour change, a removal and a version bump
   propagate differently along the same edge. One `impact` verb over one graph would
   collapse four different questions into one wrong answer.
3. **Dependency semantics per type.** A `package_dependency` says A ships B's code — a
   removal in B is a build break. An `import_dependency` says WHERE in A that happens. An
   `http_call` says a runtime contract, where a removed route is a 404 rather than a
   compile error. These are not the same kind of impact and must not share a scale.
4. **Confidence decay.** Impact confidence must fall faster than path confidence, because
   each hop adds a use-the-changed-thing assumption that the path never made. It must never
   be the path confidence reused.
5. **Coverage limitation.** Route recall is 0.338 and every import target on real CommonJS
   code is repository-level. An impact answer that does not carry that is an answer a
   person will act on and should not.

Guardrails carried forward, non-negotiable:

- **`reachable == impacted` is forbidden.** Reachability is the candidate-generation step
  and nothing more — the same rule that kept name equality out of Phase 2B.
- A repository-level path can only ever produce a **repository-level impact candidate**.
  Symbol-level impact needs the CodeGraph, and that is a different layer with a different
  cost.
- No `workspace_impact`, `analyze_change_impact` or `blast_radius` tool ships until the
  five definitions above exist and have negative cases — the forbidden list written first,
  as in Phase 2C.

Nothing in this round implements any of it. The layer ends exactly where it says it does:
verified relations → composition rules → bounded traversal → evidence-backed paths.

---

## 23. Machine-readable result

`scripts/acceptance/phase2c-live-result.json` — timestamp, **commit provenance** (code /
validated-source / artifact, plus branch and `production_code_clean`), the **deployment**
block naming the Hub image the numbers came from and whether it was hot-patched, live and
authored path metrics per semantic **with `measurable` and a `reason` wherever the dataset
could not measure a category**, false semantic upgrades, traversal statistics, hop bound,
cycle capability of the live graph, no-path case, workspace isolation checks, evidence
integrity, agent tools, MCP results, worked two- and three-hop examples with full evidence,
sample paths, and the Phase 1 / 2A / 2B live regression numbers.

No metric in it is a placeholder. A category with no ground truth carries `null` and says
why; a category with ground truth carries a ratio its own TP / FP / FN reproduce, and
`path-metric-schema.test.ts` checks that on every entry.

Reproduce with the commands in `scripts/acceptance/README.md` §5.
