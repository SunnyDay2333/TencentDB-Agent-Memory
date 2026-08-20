# Phase 2C / Stage A — Relation semantics audit

Written before any Phase 2C code. Every row below was read off the **resolvers and
indexes that produce the relations**, not off the type names or the Phase 2B prose.
Where the audit contradicts an intuition the name suggests, the code wins and the
contradiction is called out.

Baseline: `0f97f9f` — the final Phase 2B freeze commit. `db02d45` is the last commit
that touched production code; `07ed2c5`, `51a3fba`, `e49da0f`, `29ce520`, `3e0a3bb` and
`0f97f9f` are the 2B.5 validation report, the result artifact and README wording. The
Phase 2C branch is cut from `0f97f9f` so it carries the documentation too.

Sources read:

```text
MemoryKnowledge/src/relations/resolvers/{package,import,http}-resolver.ts
MemoryKnowledge/src/relations/indexes/{package,symbol,route,http-client}-index.ts
MemoryKnowledge/src/relations/types.ts
MemoryKnowledge/src/relations/relation-id.ts
MemoryKnowledge/src/relations/workspace-relation-graph.ts
PHASE_2B_STAGE_A_AUDIT.md
PHASE_2B_DELIVERY_REPORT.md
PHASE_2B5_LIVE_VALIDATION_REPORT.md
scripts/acceptance/phase2b-live-result.json
```

---

## 1. RelationSemanticMatrix

| Relation | Direction | Source meaning | Target meaning | Runtime? | Transitive? |
| --- | --- | --- | --- | --- | --- |
| `package_dependency` | dependency declarer → package provider | *this repository's manifest contains a dependency key* | *this repository's manifest declares that package name* | **no** — install/build-time declaration | **yes, at repository granularity** — npm's dependency closure is transitive. Name-level only, not version-satisfying |
| `import_dependency` | importing **file** → provider repository (→ provider symbol when unique) | *this file contains an `import` / `require` naming a package the target publishes* | *this repository publishes that package* (+ *this is the single export matching the imported binding*, when resolved) | **no** — static source reference, resolved at module load | **repository-level only.** Two import edges sharing a middle repository do not chain at file or symbol granularity |
| `http_call` | client call site → served route | *a `fetch`/`axios` call site whose URL was reconstructed and whose target repository is independently named by the call* | *the target repository serves this method at this **served** path* | **potentially** — the only type whose meaning is a request. Still a static call site: it proves the request would be issued **if the call site executes**, never that it executed | **not automatically.** Chaining requires an intra-repository control-flow fact (does the route handler reach the next call site?) that no relation records |

Direction is **uniform across all three types**: the arrow always runs from the
depender / caller to the provider / servee. No composition rule ever has to reverse an
edge, and "A → B → C" is always nose-to-tail.

---

## 2. Endpoint granularity, as actually emitted

This is the table the composition layer is built on. It was read from the endpoint
literals in each resolver, not from `RelationEndpoint`'s optional fields.

| Relation | `source` fields filled | `target` fields filled |
| --- | --- | --- |
| `package_dependency` | `repositoryId`, `codeGraphId` — **never** file, line or symbol (`repositoryEndpoint()`) | `repositoryId`, `codeGraphId` — same |
| `import_dependency` | `repositoryId`, `codeGraphId`, `file`, `line`, `endLine` — **never a symbol** | *symbol-resolved:* `repositoryId`, `codeGraphId`, `symbol`, `qualifiedName?`, `file`, `line`, `endLine`. *unresolved:* `repositoryId`, `codeGraphId` **only** |
| `http_call` | `repositoryId`, `codeGraphId`, `symbol?`, `qualifiedName?`, `file`, `line` | `repositoryId`, `codeGraphId`, `symbol`, `qualifiedName`, `file`, `line?` |

Three consequences that decide Phase 2C's rules:

**(a) `import_dependency.source` carries no symbol.** The importing *file* is recorded;
the importing *function* is not. So `left.target.symbol === right.source.symbol` can
**never** hold for `import ∘ import` — not because the symbols disagree, but because the
right-hand side has no symbol at all. Any design that expected symbol-level import
chaining was wrong about the data before it was wrong about the semantics.

**(b) `http_call.target.symbol` is a route label, not a code symbol.** The resolver sets
`symbol: route.label` (`"GET /users/:id"`) and `qualifiedName: "${method} ${servedPath}"`.
A generic "do the symbols match" check would compare a route label against a function
name — a category error that looks like a working feature. Endpoint compatibility must
be *type-aware* about which side of which relation holds a real code symbol:

```text
                       source.symbol            target.symbol
package_dependency     —                        —
import_dependency      —                        code symbol (when resolved)
http_call              code symbol (enclosing)  ROUTE LABEL
```

The only ordered pair where a genuine code-symbol identity can be tested is
`import_dependency` → `http_call`: A imports symbol X from B, and X is the enclosing
symbol of B's outbound call to C.

**(c) File-level joins are testable, symbol-level ones almost never are.** `left.target.file`
exists for a resolved `import_dependency` (the file that *defines* the export) and for
`http_call` (the file that *declares* the route). `right.source.file` exists for
`import_dependency` (the *importing* file) and `http_call` (the *calling* file).
So `left.target.file === right.source.file` is checkable for
`{import, http} × {import, http}` — and it is the strongest evidence Phase 2C can
actually obtain about a join. It proves **module-level co-location**: the very module
that provides A's symbol is the module that references C. It does **not** prove a call.

File paths are graph-relative, so a file comparison is only meaningful when
`left.target.codeGraphId === right.source.codeGraphId`. A repository may bind more than
one code graph; two graphs of one repository share a repository id and not a file space.

---

## 3. What "confidence" on an edge already means

`computeConfidence` is a clamped sum of hand-set signal weights, rounded to two
decimals. It is not a probability and not calibrated. Every live relation therefore sits
at one of a handful of discrete values:

| Relation | Signals that can be present | Reachable confidences |
| --- | --- | --- |
| `package_dependency` | `manifest_dependency_exact` 0.8 (required) + `runtime_dependency` 0.15 + `version_range_pinned` 0.05 | 0.80 – 1.00 |
| `import_dependency` | `import_statement` 0.55 + `package_provided_in_workspace` 0.20 (both required) + `manifest_dependency_backed` 0.15 + `exported_symbol_unique` 0.10 | 0.75 – 1.00 |
| `http_call` | `http_client_call` 0.2 + `http_route_definition` 0.35 + `service_target_identified` 0.3 (all three required) + `http_method_explicit` 0.1 + `unique_route_owner` 0.05 + `client_package_import` 0.1 | 0.85 – 1.00 |

The floor is `VERIFY_MIN_CONFIDENCE = 0.7` and every type's required signals already
clear it, so **confidence never distinguishes a verified edge from an unverified one** —
required-signal membership does. A path confidence rule may therefore use edge
confidence to *rank*, but must not treat a high value as independent evidence of
soundness. This is why Phase 2C's path confidence is bounded above by the weakest edge
and then reduced by composition, never raised.

---

## 4. Coverage, per type, from the live run

From `scripts/acceptance/phase2b-live-result.json` (12 real repositories, `ws-h61u4o2u`):

| Relation | Live count | External ground truth | Coverage verdict |
| --- | ---: | --- | --- |
| `package_dependency` | 26 | P = 1.000, R = 1.000, F1 = 1.000 against manifests fetched from GitHub | **strong** |
| `import_dependency` | 31 | 31 / 31 manually re-read, 0 FP; **no external recall measurement** | **strong (precision), unmeasured recall** |
| `http_call` | **0** | route precision 1.000, route recall **0.338**; no live external validation at all (P1 #1) | **partial** |

So the workspace relation graph is, in Phase 2C's own words, a
**high-precision, incomplete, static** relation graph. Two facts follow that the path
layer must expose rather than hide:

1. A path through an `http_call` edge is drawn from an endpoint set that is missing
   roughly two thirds of the endpoints those applications actually serve.
2. **No path found is not evidence that no dependency exists.** It is evidence that no
   path exists *in the currently indexed static relation graph*.

Additionally, all 31 live import relations are repository-level (CommonJS `module.exports`
is not marked as an export by the engine — P1 #3). The composition layer must therefore
work correctly, and honestly, when `left.target` has no file and no symbol — which is the
common case on real code, not the exotic one.

---

## 5. Transitivity verdicts, argued

**`package ∘ package` — transitive.** A's manifest names B; B's manifest names C.
npm's install closure is transitive, so C is in A's dependency closure. The claim is
name-level: it does **not** assert that the resolved version of C under A is the one B
declares (P2 debt #6). Repository granularity is inherent to the type, not a limitation
of this join — neither endpoint can ever be finer.

**`import ∘ import` — transitive at repository granularity only.** A's `file1` imports
symbol X from B; B's `file2` imports C. Nothing in either relation links `file1`'s use of
X to `file2`. Even when `file1 === file2` the evidence shows co-location in one module,
not a call. The sound claim is "A's source closure reaches C", stated at repository
granularity. §14 of the Phase 2C brief is confirmed by the data, not merely by caution.

**`package ∘ import`, `import ∘ package` — transitive at repository granularity.** Both
edges are build-time / source-level; the closure argument holds. Weaker than
`package ∘ package` in one specific way: an `import_dependency` does not require the
importing repository's manifest to declare the package (`manifest_dependency_backed` is
optional corroboration, not a requirement), so a chain through an undeclared import
reaches C through code that may not be part of the published artifact.

**Anything ∘ `http_call`, `http_call` ∘ anything — NOT transitive.** These joins cross
between two different kinds of claim. `A --package--> B --http--> C` says A ships B's
code *and* B talks to C when it runs. It does not say A's build includes C, and it does
not say a request from A reaches C. There is no composition that turns a build-time
inclusion and a runtime request into either one of them.

**`http ∘ http` — NOT transitive on the evidence available.** It would need: the route
handler of edge 1 reaches the call site of edge 2. Edge 1's target names a route
(file, line, label); edge 2's source names a call site (file, line, enclosing symbol).
Even `same file` only says the route and the outbound call are declared in one module.
The intra-repository control-flow fact that would license `request_flow` lives in B's
CodeGraph, and the path layer consumes `VerifiedRelation`s — it does not open code
graphs. Phase 2C therefore refuses, exactly as §15 requires.

---

## 6. Decisions this audit forces

1. **Composition rules are stated per ordered pair of relation types**, never per graph
   and never per direction of travel — because direction is already uniform.
2. **Endpoint compatibility is type-aware.** Comparing `symbol` fields generically would
   compare a route label with a function name. The evaluator must know which side of
   which type holds a real code symbol, and must require the same code graph before
   comparing files.
3. **Repository identity is the minimum join condition, never a sufficient one.** It is
   the only condition available for `package_dependency` on either side, so a join that
   can only ever be repository-level is not penalised for being repository-level; a join
   that *could* have been file-level and is not, is.
4. **Multi-hop `request_flow` is not implementable in Phase 2C** and will be reported as
   `NOT IMPLEMENTED` rather than approximated. A single verified `http_call` edge is a
   request relation and is labelled as one; two of them are not.
5. **Every path's granularity is `repository`** once any composition is applied. The path
   layer may never publish a symbol-level claim it inherited from a single edge.
6. **Paths are derived, never stored.** Relation ids already churn when a CodeGraph asset
   is recreated (P2 debt #5), and a persisted path table would multiply that churn by the
   number of paths through the affected edge. Path identity is therefore built from
   *logical* edge identities — `sourceRepo>targetRepo:type` — which survive relation
   re-materialisation.
