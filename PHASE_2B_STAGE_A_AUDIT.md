# Phase 2B / Stage A — CodeGraph capability audit

Written before any Phase 2B code. Everything below was verified by indexing a
three-repository fixture (`@company/auth-sdk`, `@company/gateway`,
`@company/user-service`) with the **production** `indexProject` from
`src/engines/code/bridge.ts` and dumping what the engine actually returned —
not read off the type declarations.

Engine: `@colbymchenry/codegraph@^1.2.0` (platform package `codegraph-darwin-arm64`).

---

## 1. CrossRepositoryRelationSourceMatrix

| Information | In CodeGraph today | Usable in Phase 2B | How it is reached |
| --- | ---: | ---: | --- |
| exported symbol | yes | yes | `Node.isExported === true` on `function` / `class` / `method` / … nodes |
| qualified name | yes (weak) | yes | `Node.qualifiedName`; on TS/JS it equals the bare name for top-level symbols |
| symbol type | yes | yes | `Node.kind` — 22 kinds incl. `import`, `export`, `route`, `module`, `component` |
| file path + line range | yes | yes | `Node.filePath` / `startLine` / `endLine` (repository-relative) |
| signature | yes | yes | `Node.signature` |
| **import module specifier** | **yes** | **yes** | `getNodesByKind("import")` → `Node.name` is the raw specifier (`"@company/auth-sdk"`) |
| **import statement text** | **yes** | **yes** | that node's `Node.signature` is the verbatim statement (`import { verifyToken } from "@company/auth-sdk";`) |
| imported binding names | no (not as a field) | yes, by parsing | recoverable from the `signature` text; the engine only turns bindings into internal `references` edges |
| **HTTP route (server side)** | **yes** | **yes** | `getNodesByKind("route")` → `Node.name` is `"GET /users/:id"`, `qualifiedName` is `file::GET:/users/:id`. Confirmed for **express** and **nestjs** decorators |
| route → handler pairing | partial | not needed in 2B | `getRoutingManifest()` exists but returns `null` below 3 routes |
| caller / callee | yes | not used by 2B | `getCallers` / `getCallees` — repository-local, already exposed by Phase 2A |
| **package manifest (`package.json`)** | **no** | **yes, off disk** | the engine indexes source only (`getFiles()` listed no `package.json`), but the checkout stays at `cg.getProjectRoot()` |
| string literals | **no** | no | nothing stores them; `axios.get(\`${USER_SERVICE}/users/${id}\`)` produced **zero** nodes and zero edges |
| HTTP client call sites | **no** | only via our own scan | same gap as above |
| decorators | field exists, empty here | no | `Node.decorators` was `undefined` on the NestJS controller; the framework resolver had already turned the decorators into `route` nodes instead |
| detected frameworks | yes | yes (weak signal) | `getDetectedFrameworks()` returned `["express"]` and `["nestjs"]` |
| cross-file `imports` edges | yes | no | `EDGE_KINDS` has `imports`, but the resolver only links **inside one repository**; an external specifier stays unresolved by design |

### Raw evidence from the probe

```text
gateway   nodesByKind: {constant: 2, file: 1, import: 3, route: 2}
  import  name="@company/auth-sdk"  signature='import { verifyToken } from "@company/auth-sdk";'  src/server.ts:2
  route   name="GET /gateway/health"   qualifiedName="src/server.ts::GET:/gateway/health"
  route   name="POST /gateway/login"   qualifiedName="src/server.ts::POST:/gateway/login"
  detectedFrameworks: ["express"]

user-service  nodesByKind: {class: 1, file: 1, import: 1, method: 2, route: 2}
  route   name="GET /users/:id"   qualifiedName="src/users.controller.ts::GET:/users/:id"
  route   name="POST /users"      qualifiedName="src/users.controller.ts::POST:/users"
  detectedFrameworks: ["nestjs"]

auth-sdk  nodesByKind: {file: 3, function: 2}
  function verifyToken  isExported=true  src/verify.ts:2
  function signToken    isExported=true  src/sign.ts:1
```

The `axios.get(...)` call in `gateway/src/server.ts` produced **no** node and
**no** edge. That single observation decides the shape of the HTTP resolver.

---

## 2. What each Phase 2B relation type needs, and whether it is affordable

### `package_dependency` — affordable, no engine change

Needs a manifest, which the graph does not hold. But `CodeGraph.getProjectRoot()`
returns the checkout that `CodeGraphService` created at
`{dataRoot}/{service_id}/{team_id}/{cg-id}/` and **keeps** (incremental sync
re-reads it). So the manifest is read from that directory.

Cost: a bounded filesystem read. Not a parser change. **In scope.**

### `import_dependency` — affordable, no engine change

`import` nodes already carry the exact specifier and the exact statement text.
Everything needed is a `getNodesByKind("import")` call plus a specifier→package
mapping built from the manifests above. **In scope.**

Symbol-level targeting needs the imported binding names, which are only in the
statement text. Parsing `import { a, b as c } from "x"` is a small, testable
function — not a parser rewrite. **In scope, with the rule that an ambiguous or
unresolvable binding downgrades to a repository-level target rather than
guessing.**

### `http_call` — half affordable

Server side is free: `route` nodes give method + path for express, nestjs and
every other framework resolver the engine ships.

Client side does not exist in the graph at all, and putting it there would be a
**major parser change** (string-literal capture + template-literal
reconstruction + call-argument attribution across 40 languages). Phase 2B does
**not** do that.

Instead the client side is scanned by this layer, over **only the files the
graph already knows** (`cg.getFiles()`), so it inherits the engine's ignore
rules and never walks an arbitrary tree. Scope is deliberately narrow:
`fetch(...)` and `axios.<method>(...)` in JS/TS. Everything else is out.

**In scope, narrowed.** Recorded as tech debt: a native client-call extractor
belongs in the engine, not here.

### `rpc_call` / `grpc_call` — deferred

Needs `.proto`/IDL parsing and service-name resolution. No data in the graph, no
cheap scan. **Out of Phase 2B scope** — recorded, not attempted.

### `event_relation` / `schema_relation` — deferred

Same reason. **Out of scope.**

---

## 3. Decisions this audit forces

1. **No CodeGraph engine change in Phase 2B.** Everything is reachable through
   the existing public API plus the checkout directory.
2. The relation layer needs a handle that exposes **both** the graph queries and
   `projectRoot`. `CodeGraphInstance` already has both fields.
3. `isExported === true` is the best available proxy for "this symbol is part of
   the package's public surface". It over-approximates: a symbol exported from an
   internal module is flagged too. Ambiguity is therefore resolved by *refusing*
   to pick, never by guessing.
4. HTTP relations can never be verified on `method + path` alone, because the
   client side is reconstructed by a regex and the path is the weakest part of
   it. A separate target-identifying signal is mandatory.
