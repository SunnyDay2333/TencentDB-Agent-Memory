# Phase 2D / Stage A — Impact semantics audit

Written before any Phase 2D code. Every row below was derived from **the evidence the
Phase 2B resolvers actually emit** and from the Phase 2C composition rules, not from the
relation type names and not from the phase brief's examples. Where a plausible-sounding
propagation turns out to be unsupported by the stored evidence, it is written down as
forbidden rather than quietly implemented as "potential".

Baseline: `f8137b5` — the final Phase 2C branch freeze. Production code freeze `100c9a9`.

Sources read:

```text
MemoryKnowledge/src/relations/types.ts
MemoryKnowledge/src/relations/resolvers/{package,import,http}-resolver.ts
MemoryKnowledge/src/relations/path/{types,composition,endpoint-compatibility,path-search,path-finder}.ts
PHASE_2C_STAGE_A_AUDIT.md
PHASE_2C_DELIVERY_REPORT.md
scripts/acceptance/phase2c-live-result.json
```

---

## 1. The first principle, restated as a data question

> **reachable ≠ affected**

Phase 2C already refuses to turn connectivity into implication. Phase 2D has to refuse
something harder, because the tempting mistake here is not "the graph is connected" but
**"the graph is connected and something changed over there"**. The discipline that
prevents it is a single question asked of every candidate propagation:

> Does the evidence on this edge name the thing that changed?

If it does, the impact is *direct*. If the edge is real but names only a coarser thing
than the change (a package where the change is a symbol; a repository where the change is
a file), the honest answer is *potential* — or, where the coarser thing cannot even be
narrowed, **no propagation at all**. An edge that names nothing relevant to the change is
not weak evidence of impact. It is evidence of nothing.

This is why the matrix in §4 has a **not propagated** column with real entries in it. A
rule set where every (change, relation) pair produces *something* is a reachability
engine wearing a costume.

---

## 2. Relation direction vs impact direction

Direction is uniform across all three implemented relation types — the arrow always runs
**depender / caller → provider / servee** (confirmed in the Phase 2C audit §1 and
re-checked against every resolver). That single fact decides the whole adjacency:

```text
stored     A --package_dependency--> B      "A declares B's package"
           A --import_dependency--> B       "A's file imports B's symbol"
           A --http_call--> B               "A's call site requests B's route"

impact     B ~~> A                          for every one of them
```

Impact travels **against** the stored arrow, without exception, for the implemented
change types. That is not a coincidence of the vocabulary — it follows from what each
edge's evidence records. The consumer-side evidence (`package_manifest_dependency`,
`import_statement`, `http_client_call`) is a record of *A depending on something of B's*.
A change to that something is therefore a change to A's inputs.

**The reverse is not symmetric, and §15 of the brief is right to single it out.** A change
inside A's call site does not propagate to B, because no evidence on the edge records
anything about B's inputs. `http_client_call` metadata carries `method`,
`normalized_path`, `url_expression`, `base_expressions` — the *shape of the request A
issues* is recorded only to the extent of its method and path, and nothing at all about
its body or headers. So:

| change at the client A | may B be impacted? | why |
| --- | --- | --- |
| caller function refactored | **no** | nothing on the edge records what the handler consumes |
| request body / headers changed | **no** | no schema evidence exists anywhere in Phase 2B |
| A stops calling the route | **no** | that is a change to the *edge*, not to B |

Forward propagation over `http_call` is **not implemented in Phase 2D** and the engine
must not have a code path that could produce it. It is not "unsupported for now" in the
sense of a missing feature; it is unsupported in the sense that the data required to
support it does not exist in this system.

**Consequence for Phase 2C reuse.** `VerifiedWorkspacePath.edges` is ordered
depender → provider. Impact order is the reverse of that. The impact engine therefore
builds its **own** reverse adjacency (`impact-engine.ts`) and never reads a
`WorkspacePath`'s edge order as a propagation order. What it reuses from Phase 2C is the
*composition semantics* (may these two edges be joined, and what does the join mean) and
the evidence, never the direction.

---

## 3. What each edge's evidence can actually name

Read off the endpoint literals and the `metadata` objects the resolvers construct. This
is the table every rule in §4 is derived from.

| Relation | `source` names | `target` names | evidence kinds | evidence metadata that identifies *what could change* |
| --- | --- | --- | --- | --- |
| `package_dependency` | repository only | repository only | `package_manifest_dependency`, `package_manifest_name` | `dependency_name`, `dependency_section`, `version_range` (consumer side); `package_name`, `package_version` (provider side) |
| `import_dependency` *(symbol-resolved)* | repository + **file** + line | repository + **`symbol`** + `qualifiedName?` + file + line | `import_statement`, `exported_symbol_definition`, `package_manifest_name` | `package_name`, `specifier`, `reference_form`, `in_test_file`; `symbol`, `symbol_kind`, `imported_name`, `qualified_name` |
| `import_dependency` *(unresolved)* | repository + file + line | **repository only** | `import_statement` (+ `symbol_target` explaining why), `package_manifest_name` | `package_name`, `specifier`, `symbol_target` |
| `http_call` | repository + `symbol?` (caller) + file + line | repository + `symbol` (route label) + **`qualifiedName` = `"METHOD servedPath"`** + file + line | `http_client_call`, `http_route_definition`, `http_route_mount[]` | `method`, `method_explicit`, `normalized_path`, `url_expression` (client); `method`, `raw_path`, `served_path`, `mount_prefix?`, `normalized_path` (route) |

Four consequences decide everything downstream:

**(a) `package_dependency` cannot name a symbol — ever.** Both endpoints come from
`repositoryEndpoint()`. The evidence names a *package*. Asking a package edge whether
`B::foo` was removed is asking a question it has no vocabulary for; the only truthful
reply is "this edge does not know", which is **not** the same as "possibly yes".

**(b) `import_dependency` exists in two shapes and they answer differently.** One
relation is emitted **per imported binding** that resolves to a unique export, carrying
that export's `symbol`. Where no binding resolved (default import, namespace import,
side-effect import, unattributed re-export barrel) a single repository-level relation is
emitted instead, with `symbol_target` recording why. The first shape can answer a
symbol-scoped question exactly; the second can only say "some unnamed part of B's surface
is used here".

**(c) `http_call.target.qualifiedName` is already the exact key a route change needs.**
It is built as `` `${route.method} ${route.servedPath}` `` — method plus the *served*
(mount-resolved) path. A `http_endpoint_removed` change carrying method + path can be
matched against it by equality, with `normalized_path` and `raw_path` in the evidence
metadata as secondary keys for a caller who supplies the unprefixed spelling.

**(d) No schema evidence exists anywhere.** There is no request-body, response-body,
status-code or content-type fact in any evidence kind. Every change type whose meaning is
"the contract changed but the endpoint still exists" is therefore **structurally
incapable** of producing a direct impact in this build, and must degrade to *potential*.

---

## 4. Impact Propagation Matrix

The deliverable of this stage. `Stored direction` is the arrow as persisted;
`Propagation direction` is the direction impact travels. **Allowed** is the verdict, and
where it is `no` the reason is the absence of naming evidence, not caution.

| Change | Relation | Stored direction | Propagation direction | Match requirement | Allowed | Level |
| --- | --- | --- | --- | --- | :--- | --- |
| `symbol_removed` | `import_dependency` *(symbol-resolved)* | importer → provider | provider → importer | `target.symbol === change.symbol`, or `target.qualifiedName === change.qualifiedName` | **yes** | `direct` |
| `symbol_removed` | `import_dependency` *(unresolved)* | importer → provider | provider → importer | target repository matches; edge names no symbol | **yes** | `potential` |
| `symbol_removed` | `package_dependency` | consumer → provider | — | — | **no** — a manifest names a package, never a symbol (§3a) | — |
| `symbol_removed` | `http_call` | client → server | — | — | **no** — a route label is not a code symbol | — |
| `symbol_signature_changed` | *as `symbol_removed`* | | | | **yes / yes / no / no** | `direct` / `potential` |
| `package_api_changed` | `package_dependency` | consumer → provider | provider → consumer | provider repository matches **and** `package_manifest_name.package_name === change.packageName` (when supplied) | **yes** | `direct` |
| `package_api_changed` | `import_dependency` *(either shape)* | importer → provider | provider → importer | `import_statement.package_name === change.packageName` (when supplied) | **yes** | `direct` |
| `package_api_changed` | `http_call` | client → server | — | — | **no** — a package change is not a route change | — |
| `http_endpoint_removed` | `http_call` | client → server | server → client | `target.qualifiedName === "METHOD path"`, or evidence `served_path` / `raw_path` / `normalized_path` matches, **and** method matches | **yes** | `direct` |
| `http_endpoint_changed` | `http_call` | client → server | server → client | *as above* | **yes** | `direct` |
| `http_contract_changed` | `http_call` | client → server | server → client | *as above* | **yes, degraded** — no schema evidence exists (§3d) | `potential` |
| `http_endpoint_*` | `package_dependency`, `import_dependency` | | — | — | **no** — a static edge carries no route | — |
| `file_changed` | `import_dependency` *(symbol-resolved)* | importer → provider | provider → importer | `target.file === change.file` | **yes, degraded** | `potential` |
| `file_changed` | any edge naming no such file | | — | — | **no** — this is the "private internal file" case | — |
| *any* | *any* | | client → server over `http_call` | — | **never** (§2) | — |
| `package_version_changed` | — | | | | **not implemented** — semver satisfaction is unverified (`package_version_not_verified`) | — |
| `repository_changed` | — | | | | **not implemented** — this is the untyped input §5 of the brief forbids | — |

### The row that matters most

```text
symbol_removed  ×  package_dependency  →  NOT PROPAGATED
```

Every wrong version of this phase begins by making that row `potential`. It is seductive:
A does depend on B's package, and B did lose a symbol, so surely A is *potentially*
affected? No — because A also has an `import_dependency` edge to B, and *that* edge knows
which symbols A actually imports. Answering the symbol question from the package edge
would report A as impacted no matter which symbol changed, which is precisely the
false-positive case the acceptance suite exists to catch (brief §28, "Symbol unrelated").

The rule this generalises to, and the one the engine enforces:

> **A change is answered at its own granularity by the finest edge that can name it. A
> coarser edge does not get to answer a finer question.**

Symbol-scoped changes are answered only by `import_dependency`. Package-scoped changes are
answered by `package_dependency` and `import_dependency`. Route-scoped changes are
answered only by `http_call`. There is no fallback path from a fine question to a coarse
edge, because that fallback *is* the reachability engine.

---

## 5. Transitive propagation — what survives a hop

The first hop is a match against evidence. The second hop has no such luxury: after
`C::foo` is removed and `B` is directly impacted, **nothing in this system knows whether
B's own public surface changed as a result**. B may re-export `foo`; B may catch it
internally; B may not build at all. Propagating `symbol_removed` onward as though it were
still a symbol removal *in B* would be inventing a change that no one described.

So the derived change degrades at every hop, and the only degradation that stays
defensible is the one npm's own semantics already guarantee:

> If A depends on B and B depends on C, then **A's build closure contains C's code.**

That is a genuine static-closure claim, it is exactly what Phase 2C's `static_dependency`
semantic already means, and it is repository-granular by construction. Therefore:

| condition | verdict |
| --- | --- |
| every hop is `package_dependency` or `import_dependency` (composed semantic = `static_dependency`) | transitive propagation **allowed**, level `transitive`, repository granularity |
| any hop is `http_call` | **forbidden** — mixed static/runtime composes to `graph_connectivity` (Phase 2C matrix), and `MULTI_HOP_REQUEST_FLOW_IMPLEMENTED === false` |
| hop 1 did not produce a `direct` impact | **forbidden** — see below |
| the chain revisits a repository | **forbidden** — cycle |

**The gate that keeps this from being BFS.** Transitive impact requires hop 1 to have been
`direct`. If the change never matched any edge's evidence at the first hop, there is
nothing to propagate and the traversal stops before it starts. A `potential` first hop
does **not** license a second: potential already means "we could not name what this edge
carries", and chaining an unnamed thing to another unnamed thing is how a two-hop query
returns the whole workspace.

This is the brief's §29 negative test expressed as a rule, and it is why the engine's
adjacency is seeded from *rule matches*, not from *graph neighbours*.

---

## 6. Confidence — the shape it must have

Phase 2C's rule is `min(edge confidences) × Π(join factors)` and it is hand-checkable.
Phase 2D inherits the shape and adds the two things a path never had to model: how
specifically the change was named, and how far it travelled.

```text
impact_confidence = min(edge confidences)
                  × rule_confidence          per-rule constant, ≤ 1
                  × change_specificity       how exactly the change was named
                  × hop_penalty^(hops - 1)   strictly decreasing
```

`change_specificity` is a declared constant per (change type, match quality), not a tuned
weight — the same discipline as `RelationSignal.weight`:

| match | specificity | why |
| --- | --- | --- |
| symbol matched by name on a symbol-resolved import | 1.00 | the edge names exactly the thing that changed |
| route matched by method + served path | 1.00 | same |
| package name matched on a manifest edge | 0.90 | the package is named; the used surface is not |
| import edge with no resolved symbol | 0.60 | the repository is named; nothing finer |
| contract change with no schema evidence | 0.50 | the endpoint is named; the contract is not observable |
| file matched on a symbol-bearing file | 0.50 | the file is named; whether the contract moved is unknown |

**Impact confidence must fall faster than path confidence** (brief §20) because each hop
adds a *use-the-changed-thing* assumption the path never made. `hop_penalty = 0.6`, which
is strictly below every composition factor in Phase 2C's matrix (lowest: 0.60 for
`request∘request`, and static∘static is 1.0 — so a 3-hop static path keeps confidence 1.0
while a 3-hop impact drops to 0.36). That gap is the point: the path is certain, the
impact is not.

---

## 7. Coverage, and why "safe" is not in the vocabulary

Every Phase 2C limit is inherited verbatim; nothing about impact narrows them:

```text
package_dependency   strong      name-level only, version range NOT verified
import_dependency    strong      symbol-level only where a binding resolved uniquely
http_call            partial     route recall 0.338; zero instances in the live workspace
rpc/grpc/event/schema  unmeasured  never discovered
```

`http_call = 0` in the live workspace (`phase2c-live-result.json`) means **HTTP impact
cannot be measured live in this phase either**. It is measured on the authored fixture,
and the live artifact must record `measurable: false` with a reason rather than a ratio —
the rule established in the Phase 2C housekeeping round.

The strongest statement this layer is permitted to make about an empty result:

> No verified impact was found in the currently indexed static relation graph. This is not
> evidence that the change is safe: the graph is high-precision and deliberately
> incomplete, and impact analysis here is static, not runtime.

There is deliberately **no `safe` field, no `unaffected` list and no boolean
`impacted: false`** anywhere in the response model. A false *safe* is the worst error this
layer can make — a person reads it and ships — and the cheapest way to guarantee it never
happens is to give the schema no place to put it. The only two outcomes are
`found: true` and `found: false`, and `found: false` carries the sentence above.

---

## 8. Decisions this audit forces

1. **Impact adjacency is built by the impact engine, reversed, and never read off a
   `WorkspacePath`.** Phase 2C semantics and evidence are reused; its direction is not.
2. **One rule class per relation type**, behind `ImpactPropagationRule`. No switch on
   change type anywhere in the engine — the engine asks `supports()` and collects.
3. **Symbol questions never reach package edges.** Enforced in `supports()`, tested as a
   negative case, and stated in the matrix.
4. **`http_call` propagates server → client only.** No code path exists for the reverse.
5. **Transitive requires a direct first hop, an all-static chain, and Phase 2C's
   `static_dependency` verdict on the composed chain.** Level is always `transitive`, never
   promoted to `direct`.
6. **`http_contract_changed` and `file_changed` can never be `direct`** in this build, for
   want of schema evidence and of any fact linking a file edit to a contract change.
7. **Implemented change types** are `symbol_removed`, `symbol_signature_changed`,
   `package_api_changed`, `http_endpoint_removed`, `http_endpoint_changed`,
   `http_contract_changed`, `file_changed`. `package_version_changed` and
   `repository_changed` are modelled so a stored or future value parses, and are rejected
   at the API boundary with a message naming the implemented set.
8. **No `ImpactStore`.** Impact is derived per query from relations, exactly as paths are,
   so rebuild / unbind / sync need no invalidation.
9. **No `safe` semantics** anywhere in the model, the API or the tool description.
