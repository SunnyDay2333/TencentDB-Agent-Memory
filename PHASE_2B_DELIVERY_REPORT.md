# Phase 2B — Cross-Repository Relation Discovery and Workspace Graph

Branch: `feat/workspace-cross-repo-relations-phase2b`
Base: `52ccb92` (Phase 2A freeze, after Phase 2A.5 live Hub validation)

Phase 2A answered **"where is the code?"**. Phase 2B starts answering **"why, and on what
evidence, are these repositories related?"** — and, just as importantly, refuses to answer
when the evidence does not support one.

---

## 1. Architecture

```text
                            Workspace
                                │
             ┌──────────────────┼──────────────────┐
             ↓                  ↓                  ↓
          Repo A             Repo B             Repo C
             │                  │                  │
           CG-A               CG-B               CG-C          ← untouched, still the engine's
             │                  │                  │
             └──────────┬───────┴──────────┬───────┘
                        ↓                  ↓
              graph-loader.ts        (failures isolated here)
                        │
        ┌───────────────┼───────────────┬───────────────┐
        ↓               ↓               ↓               ↓
   PackageIndex    SymbolIndex     RouteIndex     HttpClientIndex
        │               │               │               │
        └───────┬───────┴───────┬───────┴───────┬───────┘
                ↓               ↓               ↓
        PackageDependency   ImportRelation   HttpRelation
           Resolver           Resolver         Resolver
                │               │               │
                └───────────────┼───────────────┘
                                ↓
                          verify()                  ← the ONLY promotion path
                                ↓
              WorkspaceCrossRepositoryRelationStore  ← crossing edges only
                                ↓
                    WorkspaceRelationGraph
                                ↓
                     find_cross_repository_relations
```

New module: `MemoryKnowledge/src/relations/`

```text
relations/
  types.ts                    domain model, confidence rule, verification floor
  relation-id.ts              deterministic ids
  context.ts                  what a resolver may see + the resolver contract
  import-statement.ts         ES import binding parser
  service-identity.ts         which repository a client call names
  graph-loader.ts             CodeGraph → handle, partial-failure isolation
  relation-manager.ts         one rebuild, start to finish
  relation-search.ts          read side + KnowledgeEvidence rendering
  workspace-relation-graph.ts repository-level overview
  indexes/{package,symbol,route,http-client}-index.ts
  resolvers/{package,import,http}-resolver.ts
  store/relation-store.ts
  __fixtures__/multi-repo-system.ts
```

Boundaries held, as required:

- `RepositoryProfile` gained nothing — it is still a routing document of names, tags and
  wiki page titles.
- `RepositoryRetriever` gained no relation logic.
- `CodeRetriever.queryOneGraph` still queries one graph and still stamps
  `scope: "repository"`.
- Per-repository CodeGraph databases are read-only to this layer; no workspace edge is
  written into one.
- The relation store is a separate table with its own tenancy.
- **No change to the CodeGraph engine was needed.** The Stage A audit
  (`PHASE_2B_STAGE_A_AUDIT.md`) established that everything required is reachable through
  the existing public API plus the checkout the graph was built from.

---

## 2. Relation model

| Type | Meaning |
| --- | --- |
| `RelationCandidate` | "these two MIGHT be related, here is why" — cheap, allowed to be wrong |
| `VerifiedCrossRepositoryRelation` | "these two ARE related, here is the code" — a claim the service makes |
| `RelationEndpoint` | repository + code graph, then optionally file, then optionally symbol |
| `RelationEvidence` | kind + repository + file + line + **verbatim snippet** |
| `RelationSignal` | one observable fact, with a constant weight |

The endpoint deliberately gets *more* specific only as evidence allows. Refusing to fill
`symbol` is a meaningful answer: it says the dependency is real and its landing symbol is
not determined.

`RelationRejection` records *why* a candidate did not become a relation
(`ambiguous_target`, `insufficient_evidence`, `no_target_in_workspace`,
`symbol_unresolved`, `self_reference`), and those counts are reported per type in the
rebuild stats — so "found nothing" and "refused to guess" are distinguishable.

---

## 3. Relation types

**Implemented and discovered:**

| Type | Evidence required | Endpoint granularity |
| --- | --- | --- |
| `package_dependency` | A's `package.json` dependency key == B's `package.json` `name` | repository → repository |
| `import_dependency` | an `import` statement in A naming a package B publishes; symbol attached only when B exports exactly one thing by that name | file → repository, or file → symbol |
| `http_call` | a `fetch`/`axios.<method>` call in A hitting a `route` node in B, **and** the call site naming B | symbol → route |

**Modelled but NOT discovered:** `rpc_call`, `grpc_call`, `event_relation`,
`schema_relation`. The engine stores no IDL, no string literals and no broker topics;
producing these would mean guessing. They exist in the union so a row written by a later
build still parses, and `PHASE_2B_RELATION_TYPES` — what the API advertises — excludes
them.

**Scope, stated plainly:** npm / `package.json` only. Maven, Gradle, Cargo, go.mod and
pip produce no candidates — never a wrong one.

---

## 4. Resolver design

Each relation type is one resolver behind one interface (`discover` proposes, `verify`
confirms). There is no `CrossRepositoryRelationService` holding all the rules; the manager
owns sequencing and failure isolation and owns no relation logic at all.

### PackageDependencyResolver

Reads manifests from the checkout (`cg.getProjectRoot()`), including workspace-member
manifests when the root declares `workspaces`. Two declarations that name each other is
not an inference, which is why this is the first type implemented. Ambiguity — two
repositories publishing the same package name — is recorded as `ambiguous_target`, never
resolved by picking one.

### ImportRelationResolver

The target repository comes from the **package name**, never from a symbol name.
`verify` alone would match half a workspace; `@company/auth-sdk` matches one manifest or
the candidate is dropped. The symbol is attached only when the target exports exactly one
thing by that name; a default import, a namespace import or an ambiguous binding produces
a repository-level edge with the reason recorded on the evidence.

### HttpRelationResolver

The server half is free — the engine already emits `route` nodes (`"GET /users/:id"`,
verified for express and nestjs). The client half does not exist in the graph at all, so
this layer scans for it, over **only the files the graph already indexed**, restricted to
JS/TS and to `fetch(...)` / `axios.<method>(...)`.

Three signals are required with **no confidence trade-off available**:
`http_client_call` + `http_route_definition` + `service_target_identified`. The third is
the one that matters — without it this is exactly the forbidden inference, and a candidate
that reaches a route but cannot name its owner is recorded as `insufficient_evidence`.

---

## 5. Indexes

| Index | Key | Built from | Purpose |
| --- | --- | --- | --- |
| `PackageIndex` | package name → providers; repository → declared dependencies | manifests on disk | the only thing that resolves a target repository |
| `WorkspaceSymbolIndex` | `(repositoryId, symbolName)` → exported symbols | `getNodesByKind` + `isExported`, test files excluded | candidate **resolution**, never candidate generation |
| `RouteIndex` | `METHOD normalizedPath` → route endpoints | `route` nodes | the server half of an HTTP relation |
| `HttpClientIndex` | repository → call sites | source scan over indexed files | the client half |

The symbol index is **in memory, per rebuild, and not persisted**. A stored symbol index
is a second source of truth that goes stale the moment a CodeGraph is re-indexed;
rebuilding it costs one enumeration per graph and can never disagree with the graph it
came from. It is also, explicitly, never allowed to propose a target — it is consulted
only *after* a package has already established which repository the target is.

All four exist to make discovery linear. Section 12 measures that it is.

---

## 6. Persistence and lifecycle

Table `knowledge_workspace_relation`, workspace-scoped, `service_id` first on every read
and write. Relations belong to the **Workspace**: the same two Repositories can sit in two
Workspaces and a relation found in one is not a fact about the other.

**Relation id is a deterministic hash** of (workspace, type, both endpoints). Line numbers
are deliberately excluded — an import moving from line 4 to line 5 is the same dependency,
and hashing the line would mint a new relation on every unrelated edit above it. Lines
live in `evidence`, which is rewritten wholesale on every rebuild.

Consequences, all verified by test:

- rebuild **upserts** rather than duplicating;
- `created_at` survives, so "discovered when first seen" stays true;
- a relation that stops being produced is identifiable by absence, with no diff table;
- a second rebuild on an unchanged workspace moves only timestamps.

Lifecycle is **explicit rebuild** (`POST /v3/workspace/relations/rebuild`). Wiring it into
CodeGraph sync would couple the engine's lifecycle to the Workspace relation layer for a
job that should not fire on every incremental index.

Statuses are `verified` and `stale`. There is no third state: a relation whose repository
could not be read is simply not re-evaluated. Stale rows are kept rather than deleted —
"the gateway used to depend on this SDK" is a real answer to a human — and are hidden from
every default query, and unreachable from the Agent tool at all.

---

## 7. Workspace graph

`WorkspaceRelationGraph` stores **only crossing edges**. It does not copy graph nodes: a
mirrored workspace graph would be a second, always-slightly-wrong copy of what the engine
owns, invalidated by every re-index. A query composes the local graph with the crossing
edges at read time.

`POST /v3/workspace/relations/graph` returns repository nodes with in/out degree, edges
grouped by type, and the repositories with no crossing edge at all.

**No traversal depth, on purpose.** One edge is a fact; a chain of edges of different
types and confidences is an inference with no defined composition rule yet.
`neighbours()` answers exactly one hop.

---

## 8. API and Agent tools

```text
POST /v3/workspace/relations/rebuild    workspace_id, relation_types?, skip_stale?
POST /v3/workspace/relations/search     workspace_id, query?, repository_id?, symbol?,
                                        relation_type(s)?, min_confidence?, limit?,
                                        offset?, include_stale?   ← operator only
POST /v3/workspace/relations/graph      workspace_id
```

All three documented in `openapi.yaml` with a `CrossRepositoryRelationType` schema; the
contract test now pins 22 workspace endpoints.

**One** Agent tool: `find_cross_repository_relations` (`query?`, `repository_id?`,
`symbol?`, `relation_type?`, `limit?`). It is read-only — rebuild is a control-plane
action and is not in the whitelist — and `include_stale` is not forwarded.

`KnowledgeEvidence` gained `source_type: "cross_repository_relation"` and
`CrossRepositoryRelationEvidenceMetadata` with `scope: "workspace"`. Only a verified
relation ever reaches that renderer, so the scope is sound by construction. Code evidence
keeps `scope: "repository"` unchanged, and the two together let an Agent tell which
results may be composed across repositories and which may not.

`ranking_score` carries the relation's own confidence and `ranking_source` is `fallback`
with `rerank_score: null` — no LLM ranked anything, and the number can be re-derived by
summing the listed signals.

---

## 9. Ground-truth dataset

`src/relations/__fixtures__/multi-repo-system.ts` — twelve repositories forming a small
company's estate, with **21 declared ground-truth edges** across all three types, and six
**negative cases** built to defeat a specific wrong shortcut:

| Trap | Expected |
| --- | --- |
| `legacy-parser` and `report-parser` both export `parse`, `tokenize`, `Options` | no edge, both directions |
| `analytics-service` serves `GET /users/:id` exactly like `auth-service` | no edge |
| `standalone-cli` calls `GET /users/:id` through a `BASE_URL` naming no service | no edge to either owner |
| `mirror-service` mentions `@acme/common-sdk` in a comment | no edge |

Ground truth is declared as data with a `why` field per edge, so a reviewer can disagree
with the list rather than with the test.

The **live** dataset is the Express ecosystem (`scripts/acceptance/phase2b-dataset.mjs`):
twelve real repositories that genuinely depend on each other, with 24 expected package
edges read off the npm registry rather than off the tool's output.

---

## 10. Metrics

Edge-level, scored at `(source, target, type)` — duplicate predictions of one edge collapse
to one, so a workspace that imports a lot cannot inflate precision.

```text
repositories=12 covered=12 graphs=12 manifests=12 symbols=12 routes=10 clientCalls=5
candidates=21 verified=20 rejected=1 partial=false

type                 candidates  verified  rejected
package_dependency            8         8         0
import_dependency             8         8         0
http_call                     5         4         1

overall              P=1.000 R=1.000 F1=1.000 TP=20 FP=0 FN=0
package_dependency   P=1.000 R=1.000 F1=1.000 TP=8 FP=0 FN=0
import_dependency    P=1.000 R=1.000 F1=1.000 TP=8 FP=0 FN=0
http_call            P=1.000 R=1.000 F1=1.000 TP=4 FP=0 FN=0
```

**False positive rate: 0/20.** The acceptance test asserts `spurious == []` — any false
edge fails the build, because a missing edge is a gap and a wrong edge is a lie.

The single rejected `http_call` candidate is `standalone-cli` → `/users/:id`, correctly
refused as `insufficient_evidence`.

**Read this number honestly.** The fixture is authored, so P/R/F1 = 1.000 measures "the
resolvers do what the design says on cases we constructed" — the negative cases and the
live run carry more weight than the ratio does. The live evaluation measures recall
against externally declared npm ground truth for exactly this reason.

---

## 11. Negative tests

Each of the six negative cases is its own test, named after the trap it defeats, and the
isolated-repositories assertion independently confirms that `legacy-parser`,
`report-parser`, `analytics-service`, `standalone-cli` and `mirror-service` end up with
**no crossing edge at all**.

Unit-level, `relation-units.test.ts` (36 tests) pins the individual rules that say no:

- `USER_SERVICE_URL` identifies `user-service` but **not** `user-profile-service`;
- a repository whose name is entirely generic (`api`) has an empty token set and can
  never be identified;
- `BASE_URL` and `process.env.API_URL` identify nothing;
- an in-path interpolation (`/users/${userServiceId}`) is a value, never a service clue;
- an unparseable import form yields no bindings, so the edge degrades to repository level
  rather than pointing at a guessed symbol;
- the two required import signals sum to exactly the verification floor, and the two
  available HTTP signals without a named target sum below it.

---

## 12. Performance

Twenty synthetic services where every one exports `handle` — so a name-equality
implementation would propose N² edges — indexed for real:

```text
repos  relations  candidates    total   load  index  discover  verify  persist   per-repo
    5         14          17      8ms    0ms    2ms       1ms     0ms      3ms  1.60ms
   10         34          42     11ms    1ms    1ms       1ms     0ms      7ms  1.10ms
   20         74          92     17ms    1ms    3ms       1ms     0ms     11ms  0.85ms
```

Per-repository cost **falls** as the workspace grows (1.60 → 1.10 → 0.85 ms) — index
lookups amortising over a growing fixed cost. Relations grow linearly (14 → 34 → 74).
The test asserts per-repository cost at N=20 stays under 4× the N=5 baseline, which an
O(N² × nodes) implementation would blow through.

Every index is capped: 50k nodes per kind, 50k files listed, 20k symbols per graph, 64
manifests per graph, 3k files scanned, 2k client calls, 512KB per source file, 1MB per
manifest. `stats.index_truncated` reports when a cap was hit, so a missing relation can be
explained rather than puzzled at.

---

## 13. Failure handling

A repository whose graph cannot be read is reported in `failures[]` with a reason
(`not_found` / `not_ready` / `unavailable` / `error`), `stats.partial` goes true, and the
repository is **excluded from the discovery context entirely** — resolvers see a smaller
workspace rather than a repository that appears to have no imports.

The staleness rule, stated once in `relation-manager.ts` and enforced there:

> A relation may be marked stale ONLY if BOTH of its repositories were successfully read
> during this rebuild and the relation was not re-produced.

A type-filtered rebuild additionally never stales the types it skipped. One unreadable
index can never empty a workspace's graph, and a test builds exactly that scenario:
every graph unloadable, existing relation preserved, `stale_marked_count == 0`.

A repository binding no code graph is **not** a failure — a documentation-only repository
has no code relations to find.

One resolver throwing does not lose the others' work; `verify` returning null is the
normal outcome for weak evidence and is counted, not logged as an error.

---

## 14. Security / tenancy

- `service_id` is the first parameter of every store read and write, id-only lookups
  included; a foreign tenant gets null/0, and the route layer turns that into 404 with a
  generic body so existence cannot be probed.
- `team_id` is denormalised onto the row from the owning Workspace.
- Relations are **Workspace-local**. A Repository in two Workspaces has independent
  relation sets — verified by test.
- A resolver receives only `RelationDiscoveryContext` and therefore *cannot* produce an
  edge into another workspace: it never learns one exists.
- `readIndexedFile` opens only files the engine already indexed, `readManifest` only
  basenames on an allowlist, and both reject any path escaping the checkout. Neither is a
  general file-read primitive.
- The Agent tool cannot rebuild and cannot reach stale relations.

---

## 15. Regression

```text
MemoryKnowledge  27 files passed, 1 skipped   447 passed, 9 skipped
MemoryProxy       3 files passed               30 passed
tsc --noEmit      clean
```

The 9 skips are the pre-existing live-LLM reranker tests, which need a provider key.

Explicitly re-run and green:

- Phase 1 wiki acceptance — `workspace-acceptance.e2e.test.ts`
- Phase 2A code acceptance — `code-acceptance.e2e.test.ts`
- Phase 2A.5 routing reuse — `routing-reuse.test.ts`
- OpenAPI contract, workspace store/service/isolation, tools routes, server wiring

Two existing tests were updated because the surface genuinely changed: the OpenAPI path
list (19 → 22 workspace endpoints) and the workspace tool list (5 → 6 tools). One
MemoryProxy assertion was rewritten to check the new, sharper claim — that the two scopes
are kept apart — instead of the old blanket "no cross-repository edges exist".

---

## 16. Tech debt

**P1**

- *HTTP client extraction lives in this layer, not in the engine.* A native client-call
  extractor (string literals + template reconstruction + call-argument attribution) belongs
  in CodeGraph. Until then the client half is JS/TS-only and regex-driven.
- *Mount-prefix false negatives.* Path matching is exact on the normalised path. An
  express app doing `app.use("/api", router)` reports the unprefixed route, so a client
  calling `/api/users/1` will not match. Produces false negatives, never false positives.
- *`isExported` over-approximates the public surface.* A symbol exported from an internal
  module looks the same as one exported from the entry point. Mitigated by refusing to
  pick when ambiguous, not by guessing.

**P2**

- npm only. Maven/Gradle/Cargo/go.mod/pip parse to nothing.
- `export { X } from "./y"` re-export barrels produce no `import` node in the engine, so a
  re-export chain can leave a symbol unresolved and degrade the edge to repository level.
- The MCP stdio server (`src/mcp/tools.ts`) still advertises only the two Phase-1
  workspace tools; the code tools were not added there in Phase 2A either. Either add all
  four or document the HTTP tools endpoint as the Agent path.
- Relation search free-text filtering happens in memory over a 1000-row scan window. Fine
  at workspace scale; would want an index if a workspace ever holds tens of thousands.

**P0: none.**

---

## 17. Phase 2C entry point — designed, NOT implemented

The three things Phase 2B deliberately stopped short of, and what each needs first:

**Workspace-level traversal.** `neighbours()` already answers one hop. Multi-hop needs a
*composition rule*: what does `package_dependency` followed by `http_call` mean? Until
that is defined, chaining edges of different types and confidences produces a path nobody
can interpret. The rule, not the traversal code, is the work.

**Cross-repository path query.** Needs the composition rule above, plus a confidence
model for a path — almost certainly not the product of edge confidences, since two
independent 0.8 edges do not make a 0.64 path in any useful sense.

**Cross-repository impact.** The most requested and the most dangerous. It needs the two
above *and* a way to say what it does not cover: a `package_dependency` edge says A uses
B, not which of B's symbols A would break on. Shipping `workspace_impact` on top of
repository-level edges would produce an answer an Agent reads as complete and is not.
That is why Phase 2B ships `find_cross_repository_relations` and no impact tool.

The data model is ready for all three: relations are typed, evidenced, confidence-scored,
refreshable and workspace-scoped. What is missing is semantics, not storage.

---

## 18. Freeze criteria

| # | Criterion | Status |
| --- | --- | --- |
| 1 | ≥ 2 verified relation types | 3 — package, import, http |
| 2 | ≥ 1 is package/import | both |
| 3 | Relations carry real source evidence | file + line + verbatim snippet on both sides, asserted per relation |
| 4 | Same-name symbols produce no false edge | 2 negative tests, both directions |
| 5 | Every edge resolves source/target repository | asserted; endpoints must differ |
| 6 | Rebuild is repeatable and idempotent | identical ids, 0 stale, 1 row per relation |
| 7 | Relations refresh after a CodeGraph rebuild | deterministic ids upsert; evidence rewritten |
| 8 | One CodeGraph failure does not destroy the graph | dedicated test: all graphs unloadable, 0 marked stale |
| 9 | ≥ 10 repository workspace runs | 12 (acceptance), 20 (performance), 12 (live) |
| 10 | Explicit relation ground truth | 21 declared edges + 6 negative cases + 24 live npm edges |
| 11 | Precision / Recall / F1 reported | 1.000 / 1.000 / 1.000, overall and per type |
| 12 | Negative cases tested | 6 acceptance + 36 unit-level refusal tests |
| 13 | Phase 1 wiki regression green | yes |
| 14 | Phase 2A code regression green | yes |
| 15 | No P0 security/correctness issue | none |

**Remaining before this can be called validated in production: the live Hub run.**
`scripts/acceptance/phase2b-live-setup.mjs` + `phase2b-live-eval.mjs` are written and
syntax-checked but have not been executed against a running Memory Hub in this session —
that needs a deployed instance and credentials. Everything else above was measured, not
projected.

---

## 19. Superseded by Phase 2B.5

That live run has since happened. See **`PHASE_2B5_LIVE_VALIDATION_REPORT.md`** for the
results and for the four defects it exposed, none of which were visible from the authored
fixture:

- `import_dependency` produced **zero** relations on twelve real repositories, because
  they are CommonJS and the resolver only read ESM `import` nodes;
- route paths ignored router mounts, so `/api/users/:id` was indexed as `/users/:id` —
  and worse, a handler on an unmounted router was published at a path the service does not
  serve, which is a false-positive risk rather than a recall gap;
- relations to a Repository removed from a Workspace stayed `verified` and queryable;
- the MCP stdio surface could not reach any Workspace tool at all (no tenant header), and
  its entry point never started on a path containing a space or a non-ASCII character.

The numbers in §11 above (Precision / Recall / F1 = 1.000) remain correct for the
**authored** fixture and should not be read as live results. The live external figures —
`package_dependency` P = R = F1 = 1.000 over 26 edges derived from GitHub manifests, 31
import relations each re-read from the real source, and 0 `http_call` relations in a
dataset that contains none — are in the Phase 2B.5 report.
