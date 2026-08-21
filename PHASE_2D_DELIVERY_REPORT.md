# Phase 2D — Cross-Repository Impact Semantics and Change Propagation

Branch: `feat/workspace-impact-analysis-phase2d`
Base: `f8137b5` — the final Phase 2C branch freeze.

Phase 2B answered **"are these two repositories related, and on what evidence?"**.
Phase 2C answered **"when may two relations be joined, and what does the join mean?"**.
Phase 2D answers the one they both deliberately stopped in front of:

> Given a **specific** change, which repositories may it propagate to, through which
> relation semantics, and on what evidence?

The answer is not "everything the graph reaches". A traversal that ignores that turns a
relation graph with precision 1.000 and a path layer with precision 1.000 into a list of
repositories that need to change, most of which do not.

```text
reachable  ≠  affected
```

---

## 1. Baseline

`100c9a9` is the last Phase 2C commit that touched production code; `4088e44` and `f8137b5`
are the honest-metrics fix and the freeze documentation. This branch is cut from `f8137b5`
so it carries the documentation as well as the code.

What Phase 2D inherited, and did not touch:

```text
package_dependency   P = R = F1 = 1.000 over 26 live edges checked against GitHub manifests
import_dependency    31/31 live relations re-read by hand, 0 false positives
http_call            route precision 1.000, route recall 0.338, no live external validation
paths                authored 19/19, live 547/547, both P = R = F1 = 1.000, 0 semantic upgrades
```

No resolver, no confidence rule, no evidence shape, no store schema, no relation semantics
and no composition rule changed in this phase. `PHASE_2C` was not reopened, and no blocker
was found that would have required it.

---

## 2. Architecture

```text
                    VerifiedCrossRepositoryRelation      ← Phase 2B, unchanged
                                  │
                    ┌─────────────┴─────────────┐
                    ▼                           ▼
            WorkspacePathFinder         buildPropagationAdjacency
            (Phase 2C, forward)         REVERSED: keyed by relation.target
                    │                           │
                    │                           ▼
                    │                   ChangeDescriptor        typed, validated per type
                    │                           │
                    │                           ▼
                    │                   ImpactPropagationRule[] one per relation type
                    │                     ├── ImportImpactRule   symbols, packages, files
                    │                     ├── PackageImpactRule  packages ONLY
                    │                     └── HttpImpactRule     routes, server → client
                    │                           │
                    │                           ▼
                    │                   ImpactPropagationEngine  bounded, cycle-free,
                    │                                            direct-seeded
                    ▼                           ▼
          VerifiedWorkspacePath           ImpactResult
                    │                           │
                    ▼                           ▼
      find_cross_repository_paths   analyze_cross_repository_impact
```

`src/relations/impact/` is a separate module from `src/relations/path/` and nothing was
added to `path-finder.ts`. The two layers answer different questions and the separation is
load-bearing, not tidiness — see §7.

---

## 3. The ChangeType model

A change must have a type. That is the whole entry condition, and the reason is not
ceremony: "something in B changed" can only be answered by walking every edge out of B,
which is reachability wearing a costume.

| implemented | requires | answered by |
| --- | --- | --- |
| `symbol_removed` | `symbol` | `import_dependency` only |
| `symbol_signature_changed` | `symbol` | `import_dependency` only |
| `package_api_changed` | — | `package_dependency`, `import_dependency` |
| `http_endpoint_removed` | `http_method` + `http_path` | `http_call` only |
| `http_endpoint_changed` | `http_method` + `http_path` | `http_call` only |
| `http_contract_changed` | `http_method` + `http_path` | `http_call` only, always degraded |
| `file_changed` | `file` | `import_dependency` only, always degraded |

Two are **modelled and not implemented**, each for a stated reason rather than for lack of
time:

- **`package_version_changed`** — the evidence carries the consumer's declared
  `version_range` and the provider's `package_version`, but nothing in this system
  evaluates semver satisfaction. Phase 2C already warns `package_version_not_verified` on
  every package edge for exactly this. Propagating it would mean answering "does A's range
  admit B's new version?" by guessing.
- **`repository_changed`** — the untyped input this phase exists to refuse.

Both parse (so a stored or future value is readable) and both are rejected at the API
boundary with a message naming the implemented set.

**A field that has no meaning for its type is a 400, not an ignored field.** Sending
`symbol` with `http_endpoint_removed` is a caller bug or a wrong mental model; silently
dropping it answers a question they did not ask and looks correct until it matters.

---

## 4. Impact Propagation Matrix

Derived in `PHASE_2D_STAGE_A_AUDIT.md` from the evidence the resolvers actually emit, and
**rendered from the rules themselves** on `/workspace/impact/bounds` — so the table and the
code cannot drift apart.

| Change | Relation | Stored direction | Propagation direction | Allowed | Level |
| --- | --- | --- | --- | :--- | --- |
| `symbol_removed` | `import_dependency` *(symbol-resolved)* | importer → provider | provider → importer | **yes** | `direct` |
| `symbol_removed` | `import_dependency` *(unresolved)* | importer → provider | provider → importer | **yes** | `potential` |
| `symbol_removed` | `package_dependency` | consumer → provider | — | **no** | — |
| `symbol_removed` | `http_call` | client → server | — | **no** | — |
| `symbol_signature_changed` | *as above* | | | **yes / yes / no / no** | |
| `package_api_changed` | `package_dependency` | consumer → provider | provider → consumer | **yes** | `direct` |
| `package_api_changed` | `import_dependency` | importer → provider | provider → importer | **yes** | `direct` |
| `package_api_changed` | `http_call` | | — | **no** | — |
| `http_endpoint_removed` | `http_call` | client → server | server → client | **yes** | `direct` |
| `http_endpoint_changed` | `http_call` | client → server | server → client | **yes** | `direct` |
| `http_contract_changed` | `http_call` | client → server | server → client | **yes, degraded** | `potential` |
| `http_endpoint_*` | static edges | | — | **no** | — |
| `file_changed` | `import_dependency` *(names that file)* | importer → provider | provider → importer | **yes, degraded** | `potential` |
| `file_changed` | any edge naming no such file | | — | **no** | — |
| *any* | `http_call`, client → server | | | **never** | — |

### The row that matters most

```text
symbol_removed  ×  package_dependency  →  NOT PROPAGATED
```

Every wrong version of this phase makes that row `potential`. It is seductive: A does depend
on B's package, and B did lose a symbol. It is wrong because A **also** has an
`import_dependency` edge to B, and that edge knows which symbols A actually imports.
Answering from the package edge reports A no matter which symbol changed.

The rule it generalises to, enforced in `supports()` rather than left to judgement inside
`evaluate()`:

> **A change is answered at its own granularity by the finest edge that can name it. A
> coarser edge does not get to answer a finer question.**

There is no fallback path from a fine question to a coarse edge, because that fallback *is*
the reachability engine.

---

## 5. Direct impact rules

`ImportImpactRule` — the only rule that may answer a symbol question, because
`import_dependency` is emitted **once per imported binding** and carries the export it
resolved to. Symbol match is an equality check against real evidence, not an inference. When
no binding resolved (default / namespace / side-effect import, or an unattributed re-export
barrel) the relation is repository-level and the answer degrades to `potential` with
`import_symbol_unresolved`.

`PackageImpactRule` — answers package-scoped questions and nothing else. Both endpoints come
from `repositoryEndpoint()`: no file, no line, no symbol, ever.

`HttpImpactRule` — server → client only. `target.qualifiedName` is already
`` `${method} ${servedPath}` ``, so a removal is an equality check, with `served_path` /
`raw_path` / `normalized_path` as secondary keys. Parameter names are not part of a route's
identity, so `/users/:id` and `/users/:userId` match; everything else is literal.

**There is no forward propagation over `http_call` and no code path that could produce
one.** A change at the client cannot reach the server: `http_client_call` records the method
and the reconstructed path and nothing about body or headers, so "A changed its request
shape" is not a statement this system can evaluate. `supports()` requires the changed
repository to be the relation's *target*, which makes the reverse structurally unreachable.

---

## 6. Transitive rules

Transitive impact requires **all four**:

| condition | why |
| --- | --- |
| hop 1 was `direct` | a `potential` seed means "we could not name what this edge carries"; chaining an unnamed thing to another is how a two-hop query returns the whole workspace |
| every hop is static | a mixed chain composes to `graph_connectivity` under Phase 2C's matrix, which licenses nothing |
| the chain has not already crossed a runtime edge | checking only the incoming edge is not enough — see below |
| no repository is revisited | cycle |

**The chain-staticness bug, recorded because it was real.** The first implementation checked
only whether the *incoming* edge was static. On
`shop-web --package--> cart-sdk --http--> pricing-service`, removing `GET /price` reaches
`cart-sdk` over the HTTP edge, and hop 2's edge is a perfectly static package dependency — so
the guard passed and `shop-web` was reported. It was caught by the acceptance scenario
written for exactly that shape, and the frontier now carries `chainAllStatic`.

**What survives a hop.** After `C::foo` is removed and B is directly impacted, nothing in
this system knows whether B's own public surface changed. So the change is **re-expressed**
at every hop past the first, deliberately coarser: the symbol, route, file and package name
are dropped, and what remains is "the package this repository publishes may have changed".
That is npm's own guarantee — A's build closure contains C's code — and it is repository-
granular by construction. Level is `transitive`, and its conclusion sentence says in words
that it does **not** establish that the target uses the changed code.

---

## 7. Relation direction vs impact direction

Direction is uniform across all three relation types: the arrow always runs
depender/caller → provider/servee. Impact runs the other way, without exception.

```text
stored     A --package_dependency--> B      "A declares B's package"
impact     B ~~> A
```

`VerifiedWorkspacePath.edges` is ordered depender → provider. **The impact engine builds its
own reversed adjacency and never reads a path's edge order as a propagation order.** Reusing
it would have produced an engine that propagates changes *downstream* — backwards, and still
plausible-looking in a demo. What is reused from Phase 2C is the composition verdict and the
evidence; never the direction.

Measured live, on the real Express graph and against GitHub manifests: for every repository
with providers inside the workspace, a change in it reached its **consumers** and reached a
**provider zero times** — 4/4 repositories, 0 wrong-way propagations, and 0 step-direction
mismatches across every impact returned in the whole run.

---

## 8. Confidence

```text
impact_confidence = min(edge confidences)
                  × rule_confidence        per-rule constant, ≤ 1
                  × change_specificity     how exactly the change was named
                  × hop_penalty^(hops-1)   0.6, strictly decreasing
```

`change_specificity` is a declared constant per match quality, not a tuned weight:

| match | specificity |
| --- | --- |
| symbol matched on a symbol-resolved import | 1.00 |
| route matched by method + served path | 1.00 |
| package name matched on a manifest edge | 0.90 |
| import edge with no resolved symbol | 0.60 |
| contract change with no schema evidence | 0.50 |
| file matched on a symbol-bearing file | 0.50 |

**Impact confidence falls faster than path confidence, and that gap is asserted rather than
asserted-in-prose.** `static ∘ static` composes at factor 1.0, so a 3-hop *path* keeps
confidence 1.000; a 3-hop *impact* falls to 0.36. Each hop adds a use-the-changed-thing
assumption the path never made.

`confidence_basis` publishes every term plus the literal formula, so the arithmetic is
reproducible by hand. Re-derived independently for every impact in the live run: **0
mismatches**, and no impact anywhere exceeds its weakest edge.

---

## 9. Evidence

Every step carries the traversed relation's evidence verbatim from Phase 2B — never
summarised, never regenerated. Live: **0 evidence problems**, every step's relation
re-fetchable by id, every returned chain free of repeated repositories.

Every impact carries a deterministic, template-built explanation: one opening sentence, one
per step, one conclusion. Never LLM-authored. The conclusion states the level in words that
cannot be over-read:

```text
auth-sdk::verify was removed.
gateway imports verify from @acme/auth-sdk of auth-sdk.
Therefore gateway is directly affected: the evidence above names verify itself.
```

```text
The public API of the package common-sdk publishes changed.
auth-sdk declares a dependency on the package "@acme/common-sdk" of common-sdk.
gateway imports @acme/auth-sdk of auth-sdk.
Therefore gateway is transitively affected across 2 hops: its build closure contains
the changed code. This does NOT establish that gateway uses it.
```

---

## 10. Coverage and no-impact semantics

Every Phase 2C limit is inherited verbatim; impact narrows none of them. Every response
carries `coverage`, found or not, including `analysis_limits` stating what this analysis is
not.

**There is no `safe` field, no `unaffected` list and no `impacted: false`** — anywhere in the
model, the API, the Agent tool, the MCP schema or the OpenAPI document. A false *safe* is the
one error in this layer that gets someone hurt: a person reads it and ships. The cheapest way
to guarantee it never happens is to give the schema nowhere to put it. The only outcomes are
`found: true` and `found: false`, and the latter means:

> No verified impact was found in the currently indexed static relation graph. This is not
> evidence that the change is safe: the graph is high-precision and deliberately incomplete,
> and this analysis is static, not runtime.

Asserted structurally, not stylistically: the acceptance suite serialises every empty
response and requires that the word *safe* appears **only** inside the coverage block and
only in a sentence that denies safety. Confirmed live: `no_safe_field_anywhere: true`.

---

## 11. API

```text
POST /v3/workspace/impact/analyze     propagate a typed change
POST /v3/workspace/impact/bounds      bounds + the propagation matrix
```

```json
{
  "workspace_id": "ws-h61u4o2u",
  "repository_id": "repo-2o9i9sm0",
  "change_type": "package_api_changed",
  "max_hops": 3
}
```

Every bound is clamped server-side; the route only forwards, so a caller may lower a limit
and can never raise one past its maximum: `max_hops` 3/5, `max_results` 50/500,
`max_expansions` 20 000/100 000, `timeout_ms` 1 500/5 000.

`/impact/bounds` publishes the matrix rendered from the rules, so an integrator can read
which questions this build refuses instead of discovering them one 400 at a time.

---

## 12. Agent tool

`analyze_cross_repository_impact`. The description states `reachable ≠ affected`, names the
seven implemented change types, explains that impact runs against the stored arrow, defines
all three levels as propagation status rather than severity, and says that `found=false` is
never a safety claim.

Deliberately **not** exposed to the Agent: `debug` (the propagations the rules declined — a
diagnostic about why the engine said no, which an Agent would read as a list of maybes),
`min_confidence`, `max_expansions` and `timeout_ms`. An Agent that could set those could
silently reshape what "no impact" means between two identical questions, and "no impact" is
the one answer here that must never be cheap to manufacture. Asserted by giving the tool the
knobs and checking the answer is byte-identical.

---

## 13. MCP

`workspace_analyze_cross_repository_impact`, a thin forward to
`/workspace/impact/analyze`. **No propagation rule, no traversal and no confidence arithmetic
exists anywhere in `src/mcp/`.** The workspace tool count goes 7 → 8.

The description explicitly separates it from the two tools it is most likely to be confused
with: `workspace_find_cross_repository_paths` says the code is connected; this says a
specific change may travel that connection; `code_impact` is the CodeGraph engine's
single-repository query and is unrelated to this layer.

---

## 14. Authored ground truth

19 repositories, 17 relations, **24 scenarios** with exhaustive per-scenario ground truth —
of which **8 must return nothing**. A scenario's `expected` list is every impact that must
come back, so an extra one is a false positive rather than a bonus.

Eight shapes, each chosen for a way an impact engine goes wrong:

```text
symbol fan    auth-sdk exports verify and sign; gateway imports only verify, reporting only
              sign, telemetry namespace-imports. All three ALSO hold a package_dependency —
              so an engine that answers the symbol question from the package edge fails
unresolved    telemetry's namespace import: potential, never direct, and may not extend
internal      src/internal/rotate.ts, imported by nobody. Must reach NOTHING
static spine  gateway → auth-sdk → common-sdk → logging-sdk, for transitive
http pair     two clients, two endpoints of one server, one behind a mount prefix
mixed chain   shop-web --package--> cart-sdk --http--> pricing-service. Must STOP at cart-sdk
downstream    svc-a → svc-b → svc-c. A change in svc-b must never reach svc-c
cycle         cycle-a → cycle-b → cycle-c → cycle-a
```

| layer | dataset | result |
| --- | --- | --- |
| **Authored GT** | 19 repositories, 24 scenarios, 29 declared impacts | **29/29**, P = R = F1 = **1.000**, 0 false impacts, 0 false safe, 0 level upgrades |
| **Live** | Express ecosystem, 12 real repositories, 57 real relations, 12 queries | **31/31**, P = R = F1 = **1.000**, 0 false impacts, 0 false safe |

Per level:

```text
                     authored                      live
direct               P=1.000 R=1.000 TP=15         P=1.000 R=1.000 TP=26
transitive           P=1.000 R=1.000 TP=8          P=1.000 R=1.000 TP=5
potential            P=1.000 R=1.000 TP=6          P=null  R=null  TP=0   measurable=false
http impact          (covered by the http pair)    P=null  R=null  TP=0   measurable=false
```

---

## 15. Live validation

**The oracle is outside the Hub.** For each of the twelve repositories, `package.json` is
fetched from `raw.githubusercontent.com` at the exact commit the Hub indexed, and the
dependency graph derived from those manifests:

```text
A depends on B   ⟺   a dependency key in A's manifest equals B's manifest "name"
```

Reverse it and you have, by definition, the repositories a change to B's package API may
reach. **12 manifests, 26 dependency edges, not one byte read from the relation store.**

```text
workspace=ws-h61u4o2u repositories=12 relations=57 (26 package + 31 import)
ground truth: 12 manifests from GitHub, 26 dependency edges
queries=12  symbol-level imports live=0

overall        P=1.000 R=1.000 F1=1.000 TP=31 FP=0 FN=0
direct         P=1.000 R=1.000 F1=1.000 TP=26 FP=0 FN=0
transitive     P=1.000 R=1.000 F1=1.000 TP=5  FP=0 FN=0
potential      NOT MEASURABLE
http_impact    NOT MEASURABLE

false impacts 0   false safe 0   direction problems 0   confidence problems 0
evidence problems 0   explanation problems 0   coverage problems 0
```

**Workspace isolation**, 5 checks, all passing: a repository of a peer workspace refused as a
change origin (404), the two workspaces answering independently for a repository both hold,
impact ids not reused across workspaces, a repository of no workspace refused, and another
tenant refused entirely.

**Refusals**, 5 checks, all passing: an untyped change, an unknown change type, a missing
required field, a field with no meaning for its type, and `package_version_changed` — each a
400 naming the problem.

**No-impact case**, live and real: `file_changed` on a file no relation names returns
`found: false` with the full sentence attached and no safety claim anywhere in the payload.

### Symbol-level impact: NOT MEASURABLE positively, live

The live Express estate is CommonJS, so **zero** `import_dependency` relations resolve to a
single exported symbol — a direct consequence of the Phase 2C finding that every import
target on real CommonJS code is repository-level. There is therefore no live repository whose
import edge names a symbol to remove, and symbol-level precision cannot be measured
positively here. It is measured on the authored fixture.

What the live dataset *can* prove is the negative, which is the property the phase exists to
protect: over six repositories, a symbol change produced **0 direct impacts**, **0 impacts
through a package edge**, and never leaked to a package-only consumer. Recorded as
`symbol_level.positive_measurable: false` with the reason, rather than as a ratio over an
empty set.

### HTTP impact: NOT MEASURABLE, live

The live workspace holds **zero** `http_call` relations, so no route change can propagate in
it. Recorded as `measurable: false` with a reason and a pointer to where it *is* measured —
never as 1.000 over an empty set. This is the rule established in the Phase 2C housekeeping
round, applied from the start here.

---

## 16. Negative cases

Every one is a scored scenario, not a smoke test.

| case | expected | result |
| --- | --- | --- |
| B exports `foo`/`sign`, A imports `foo`, `sign` changes | A **not** impacted | pass |
| a symbol nobody imports changes | only the namespace importer, as `potential` | pass |
| a symbol change over a package-only dependency | **nothing** | pass |
| a symbol change over an `http_call` edge | **nothing** | pass |
| an internal file no edge names changes | **nothing** | pass |
| a route change over a static edge | **nothing** | pass |
| the same path under a different method | **nothing** | pass |
| an endpoint nobody calls | **nothing** | pass |
| `package_api_changed` naming a different package | **nothing** | pass |
| a change in svc-b reaching svc-c (its provider) | **never** | pass |
| a runtime edge extended into a static one | stops at the client | pass |
| a cycle | terminates, no repeated repository | pass |

**Level upgrades: 0.** Counted separately from ordinary false impacts, because a repository
returned as `direct` when the evidence only supports `potential` is the failure this phase
exists to prevent, and a raw precision number hides it. The direct analogue of Phase 2C's
false semantic upgrade.

---

## 17. False impact analysis

```text
false_impact_count  0   authored (29 declared over 24 scenarios)
                    0   live (31 impacts over 12 queries)
false_safe_count    0   authored
                    0   live
level_upgrades      0   authored
```

`false_safe` is recorded as a count and **never surfaced as a safety claim**. The distinction
matters: a false impact costs someone an unnecessary change; a false safe would cost them an
outage. That asymmetry is why there is no `safe` verdict in the API at all — the system
declines to make the claim whose failure mode is worse, rather than making it carefully.

---

## 18. Performance

```text
label            repos  relations  expanded  impacts  maxHop  bounded   ms
10 repos           10         16        14        6       3    false    6
20 repos           20         64        84       12       3    false    0
35 repos           35        196       399       21       3    false    3
1000 relations    110       1000      1110       30       3    false    5
```

Layered DAGs, fully connected between adjacent layers, with the change seeded at the deepest
layer so impact fans out across the whole estate — the shape that separates a bounded engine
from one that only looked bounded.

Bounds are **reported, never silently applied**: truncating results sets
`results_truncated`, hitting the expansion cap sets `expansions_truncated`, and both set
`bounded_out`. A silently truncated impact list reads exactly like a short one, and "these
four are affected" and "these four of an unknown number are affected" are different
sentences.

One result per impacted repository at its strongest level, however many chains reach it —
asserted on a 7×7 estate where 49 distinct chains reach each node.

Live, over the deployed Hub: **mean 5.8 ms, max 15 ms, mean 9.0 edges expanded.**

---

## 19. Regression

### Test suites

| suite | result |
| --- | --- |
| MemoryKnowledge `npx tsc --noEmit` | clean |
| MemoryKnowledge `npm test` | **689 passed / 9 skipped** (38 files passed, 1 skipped); the four new `src/relations/impact/` suites contribute 106 |
| MemoryKnowledge `npm run build` | clean, 13 files |
| MemoryCore `npm test` | **37 passed** |
| MemoryPanel `npm test` | **29 passed** |
| MemoryProxy `npm test` | **30 passed** |

The 9 skips are the pre-existing live-LLM reranker tests, which need a provider key. Three
existing tests were updated because the surface genuinely changed: the workspace tool list
(7 → 8), the MCP workspace tool count (7 → 8) and the OpenAPI path list (24 → 26).

### Live, all against the canonical Phase 2D image

| phase | measured | result |
| --- | --- | --- |
| **Phase 2C** | path composition, 284 queries over every ordered pair at 2 and 3 hops | **547/547**, P = R = F1 = 1.000, 0 semantic upgrades, isolation 6/6 — identical to the recorded baseline |
| **Phase 2B** | relation counts by type, repository graph, three idempotent rebuilds, every filter | **18/18 checks passed** |
| **Phase 2A** | live cross-repository code retrieval, `ws-86dpprsj` | Recall@1 **1.000**, Recall@3 **1.000**, evidence hit **100%**, routing fallback 8.3% — identical |
| **Phase 1** | live wiki retrieval, `ws-9ygkwtcy`, real ingest + real LLM rerank | Recall@1 **0.833**, Recall@3 **1.000**, evidence from expected repository **100%**, routed `tools/call` opened 2/22 — identical |

---

## 20. Deployment

```text
recipe    deploy/panel-knowledge-combined/publish.sh   (PUSH=0, LOAD_PLATFORM=linux/arm64)
image     tencentdb-agent-memory-local/memory-hub:2.0.1-beta.2-phase2d
id        sha256:7403912f4b46c13777bea1ba18b875cd74c1087049e6a10222434ebff072bcd8
arch      arm64
hot patch none — the impact layer is compiled into dist/server.mjs and dist/mcp/server.mjs
```

Built from source through the normal recipe and deployed before any live figure in this
report was recorded. The previous images are preserved (`…-phase2c`,
`…-local-prephase2c`, `…-hotpatch-p2c-rescue`), so every earlier state is still reproducible.
The image is local-only and deliberately not pushed.

---

## 21. Technical debt

### P0 — none

No correctness or security issue was left open.

### P1

1. **Symbol-level impact has no positive live measurement.** The live estate is CommonJS, so
   zero import relations resolve to a symbol. Positive symbol precision is proven on the
   authored fixture and on the real Phase 2B pipeline; live, only the negative is proven. A
   TypeScript or ESM workspace with named exports would fix this and nothing else needs to
   change to measure it.
2. **HTTP impact has no live measurement.** Inherited unchanged from Phase 2B.5 P1 #1 and
   Phase 2C P1 #1: the live workspace holds zero `http_call` relations. A dataset with a real
   cross-repository client/server pair would fix this, symbol-level impact and Phase 2C's
   `request_flow` gap at once.
3. **`potential` has no live ground truth.** The manifest oracle defines direct and
   transitive impact exactly and has no notion of an unnamed used surface, so the live run
   scores `potential` as unmeasurable rather than inventing an expectation for it.

### P2

4. **`package_version_changed` is modelled and not implemented.** Semver satisfaction is
   never evaluated anywhere in this system. Implementing it means either adding a resolver
   that reads lockfiles or accepting a range-vs-version comparison that ignores transitive
   resolution — a decision, not an omission.
5. **`http_contract_changed` can never be better than `potential`.** No request-body,
   response-body, status-code or content-type fact exists in any Phase 2B evidence kind.
   Schema evidence is a relation-layer change, not an impact-layer one.
6. **`impactId` is stable across relation re-materialisation and is not a durable handle.**
   Impacts are derived per query and never stored, so an id cannot be used to re-fetch one.
   Built from the change identity plus logical step identities, so it survives the relation-id
   churn of Phase 2B.5 P2 #5 and changes if a propagation rule is revised.
7. **A `potential` first hop never extends.** This is deliberate and correct, but it means a
   namespace-importing repository is a propagation dead end — a workspace whose consumers all
   use namespace imports would see no transitive impact at all. Visible in the level counts
   rather than hidden.
8. **The impact adjacency is rebuilt per query**, like the path layer's. Sub-millisecond at
   1000 edges; the alternative trades that for an invalidation problem on every rebuild.

---

## 22. Freeze decision

### What "frozen" names

| freeze | commit | what it means |
| --- | --- | --- |
| **Production code freeze** | `5a2dbf2` | the commit that introduced `src/relations/impact/` and wired the API, tool and MCP surfaces. Build this to get the behaviour every number in this report describes. |
| **Validation artifact source** | `5a2dbf2` | the tree the live run was executed against. `production_code_clean: true`. |
| **Artifact commit** | the commit carrying `scripts/acceptance/phase2d-live-result.json` | the artifact records `artifact_commit: null`, because a file cannot name the commit that will contain it. |
| **Final Phase 2D branch freeze** | the tip of `feat/workspace-impact-analysis-phase2d` — the commit carrying this document | resolve with `git rev-parse feat/workspace-impact-analysis-phase2d`. |

### READY FOR NEXT PHASE

| criterion | evidence |
| --- | --- |
| ChangeType explicit | 7 implemented, 2 modelled-and-rejected by name, per-type required and forbidden fields validated |
| relation direction separated from impact direction | own reversed adjacency; 0 wrong-way propagations over 4 live repositories with providers; 0 step-direction mismatches |
| every relation type has an explicit propagation rule | one class each, matrix rendered from the rules and published on `/impact/bounds` |
| direct impact correctness green | authored 15/15, live 26/26, both P = R = F1 = 1.000 |
| transitive impact ≠ reachability | requires a `direct` seed, an all-static chain and Phase 2C's `static_dependency` verdict; the `shop-web` case proves the chain guard |
| symbol changes do not spread wrongly | `symbol_removed × package_dependency` refused in `supports()`; live: 0 direct, 0 through a package edge |
| HTTP endpoint impact matches precisely | method + served path, mount prefixes resolved, parameter names not part of identity |
| internal changes do not cross repositories | `file_changed` on an unnamed file reaches nothing, authored and live |
| confidence deterministic | formula published per impact, re-derived by hand for every live impact — 0 mismatches, never exceeds the weakest edge, never rises with hops |
| evidence complete | every step quotable and re-fetchable by id; 0 evidence problems live |
| no-impact semantics honest | `no_impact_meaning` on every answer; no `safe` field anywhere; asserted structurally |
| incomplete-graph metadata preserved | `coverage` on every response, Phase 2C's levels inherited verbatim |
| cycles bounded | authored cycle case; live termination at `max_hops 99 → 5`; no returned chain repeats a repository |
| Agent tool works | `tools/list` + `tools/call`, operator knobs unreachable, no debug leak |
| MCP works | 8 workspace tools, thin forward asserted by source scan |
| ≥ 10 repository acceptance | 19 authored, 12 live |
| Impact P/R/F1 measured | authored and live, per level, with false impacts and level upgrades counted separately: **0 / 0** |
| false-positive impact tests green | 12 negative cases, 8 of them scored scenarios that must return nothing |
| Phase 1–2C regression green | all four live, all identical to baseline |
| no P0 issue | none |

**What is NOT claimed.** No proof that any code executed. No runtime tracing. No data-flow
analysis. No blast-radius scoring. No severity. No safety verdict, ever. No multi-hop request
flow. No symbol-level transitive impact. No complete dependency graph — the relation graph is
high-precision and deliberately incomplete, and every answer says so.

---

## 23. Final-project readiness

### READY FOR FINAL INTEGRATION

The four capabilities compose into one chain that a person can follow end to end, and each
link states its own limits:

```text
Phase 1    which repositories know about this?              wiki retrieval, routed
Phase 2A   where is this code?                              code retrieval, routed
Phase 2B   are these two repositories related, and how?     verified relations + evidence
Phase 2C   how does A reach C, and what does that mean?     composition rules + semantics
Phase 2D   if THIS changes, what may it reach?              propagation rules + evidence
```

What makes this integrable rather than merely finished:

- **Every layer refuses in the same shape.** `found: false` plus a sentence about the index,
  never about the code. A consumer that handles one handles all.
- **Every number is measured or declared unmeasurable.** The rule from the Phase 2C
  housekeeping round is applied throughout: `measurable: false` with `null` ratios and a
  reason, never 1.000 over an empty set.
- **Every surface is thin.** The MCP layer forwards; the Agent layer forwards with a narrower
  parameter set; all logic is in one place per capability.
- **Nothing derived is stored.** Relations persist; paths and impacts are derived per query,
  so rebuild, unbind and sync need no invalidation anywhere.

Three things a final integration should carry forward as known limits rather than discover:
HTTP coverage is partial (route recall 0.338) and has no live validation at any layer; the
live estate is CommonJS, so symbol-level claims are proven on authored fixtures; and no layer
ever asserts safety.

---

## 24. Machine-readable result

`scripts/acceptance/phase2d-live-result.json` — timestamp, commit provenance (code /
validated-source / artifact, plus branch and `production_code_clean`), the deployment block
naming the Hub image, live and authored impact metrics per level **with `measurable` and a
`reason` wherever the dataset could not measure a category**, false impacts and false safe
counts, the GitHub-manifest ground truth with every source URL, symbol-level measurability
and its negative checks, direction checks, workspace isolation, refusals, the no-impact case,
evidence/confidence/explanation integrity, bounds and the propagation matrix, traversal
statistics, the Agent surface, and the Phase 1 / 2A / 2B / 2C live regression numbers.

Reproduce with the commands in `scripts/acceptance/README.md` §6.
