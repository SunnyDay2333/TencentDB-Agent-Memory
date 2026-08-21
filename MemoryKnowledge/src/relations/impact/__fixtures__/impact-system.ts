/**
 * A multi-repository relation graph with KNOWN change→impact ground truth — the Phase 2D
 * acceptance dataset.
 *
 * Phase 2B's fixture declares which EDGES exist. Phase 2C's declares which PATHS exist and
 * what they mean. Neither is the right ground truth here, because the question this phase
 * answers is not about the graph at all:
 *
 *     given THIS change, which repositories may it reach, and at what level?
 *
 * So this fixture declares relations as data and, on top of them, a set of SCENARIOS: one
 * typed change plus the complete set of impacts it must produce. Ground truth is per
 * scenario and **exhaustive** — an impact that is not in `expected` is a false positive
 * rather than a bonus, and a scenario with an empty `expected` is a real, scored case.
 *
 * The graph is built out of eight shapes, each chosen for a way an impact engine goes
 * wrong:
 *
 *   symbol fan    auth-sdk exports `verify` and `sign`; gateway imports only `verify`,
 *                 reporting imports only `sign`. Removing `verify` must reach gateway and
 *                 must NOT reach reporting. This is the case that separates impact
 *                 analysis from reachability, and every repository here also has a
 *                 package_dependency on auth-sdk — so an engine that answers the symbol
 *                 question from the package edge fails it
 *   unresolved    telemetry namespace-imports auth-sdk. Real edge, unnamed surface:
 *                 `potential`, never `direct`, and it may not extend
 *   internal      auth-sdk's src/internal/rotate.ts is imported by nobody. A change there
 *                 must reach NOTHING
 *   static spine  gateway -> auth-sdk -> common-sdk, all static. A change in common-sdk
 *                 reaches auth-sdk directly and gateway transitively
 *   http pair     web-client -> users-api GET /users/:id, orders-worker -> users-api
 *                 POST /orders. Removing one endpoint must reach exactly one client
 *   mixed chain   shop-web --package--> cart-sdk --http--> pricing-service. A change in
 *                 pricing-service reaches cart-sdk and must STOP: extending a runtime edge
 *                 into a static one composes to graph_connectivity, which licenses nothing
 *   downstream    svc-b depends on svc-c. A change in svc-b must never reach svc-c —
 *                 impact runs against the arrow, and this is the case where an engine that
 *                 reused a path's edge order propagates the wrong way and looks fine
 *   cycle         cycle-a -> cycle-b -> cycle-c -> cycle-a, all package edges
 *
 * Every relation carries a `why`, and every expected impact carries one too. Ground truth
 * you cannot argue with is ground truth nobody checked.
 */

import type {
  CrossRepositoryRelationType,
  RelationEndpoint,
  RelationEvidence,
  VerifiedCrossRepositoryRelation,
} from "../../types.js";
import type { ChangeDescriptor, ImpactGranularity, ImpactLevel } from "../types.js";

// ═══════════════════════════════════════════════════════════════════════
//  Repositories
// ═══════════════════════════════════════════════════════════════════════

/** Repository key → the npm package name it publishes, where it publishes one. */
export const FIXTURE_PACKAGES: Record<string, string> = {
  "auth-sdk": "@acme/auth-sdk",
  "common-sdk": "@acme/common-sdk",
  "logging-sdk": "@acme/logging-sdk",
  "cart-sdk": "@acme/cart-sdk",
  "svc-b": "@acme/svc-b",
  "svc-c": "@acme/svc-c",
  "cycle-a": "@acme/cycle-a",
  "cycle-b": "@acme/cycle-b",
  "cycle-c": "@acme/cycle-c",
};

export const FIXTURE_REPOSITORIES = [
  // symbol fan + static spine
  "auth-sdk",
  "gateway",
  "reporting",
  "telemetry",
  "common-sdk",
  "logging-sdk",
  // http pair
  "users-api",
  "web-client",
  "orders-worker",
  // mixed chain
  "shop-web",
  "cart-sdk",
  "pricing-service",
  // downstream trap
  "svc-a",
  "svc-b",
  "svc-c",
  // cycle
  "cycle-a",
  "cycle-b",
  "cycle-c",
  // island: in the workspace, in no relation at all
  "island-alone",
] as const;

// ═══════════════════════════════════════════════════════════════════════
//  Relations
// ═══════════════════════════════════════════════════════════════════════

export interface FixtureRelation {
  source: string;
  target: string;
  type: CrossRepositoryRelationType;
  confidence: number;

  /** The importing file / call site. */
  sourceFile?: string;
  /** Only `http_call` names an enclosing code symbol on its source side. */
  sourceSymbol?: string;

  /** For `import_dependency`: the file the exported symbol lives in. */
  targetFile?: string;
  /** A code symbol for `import_dependency`; a ROUTE LABEL for `http_call`. */
  targetSymbol?: string;
  /** `import_dependency`: `file::symbol`. `http_call`: `METHOD servedPath`. */
  targetQualifiedName?: string;

  /** `import_dependency`: how the binding was spelled at the call site. */
  importedAs?: string;
  /** `import_dependency`: emitted when NO binding resolved. Mutually exclusive with targetSymbol. */
  unresolvedForm?: string;

  /** `http_call`: the method and paths, as the resolver would record them. */
  httpMethod?: string;
  httpServedPath?: string;
  httpRawPath?: string;
  httpMountPrefix?: string;

  why: string;
}

export const FIXTURE_RELATIONS: FixtureRelation[] = [
  // ── Symbol fan: three consumers of auth-sdk that use different parts of it ──
  {
    source: "gateway",
    target: "auth-sdk",
    type: "import_dependency",
    confidence: 1.0,
    sourceFile: "src/middleware/auth.ts",
    targetFile: "src/verify.ts",
    targetSymbol: "verify",
    targetQualifiedName: "src/verify.ts::verify",
    importedAs: "verify",
    why: "gateway's auth middleware imports { verify } from @acme/auth-sdk, and auth-sdk exports exactly one `verify`",
  },
  {
    source: "reporting",
    target: "auth-sdk",
    type: "import_dependency",
    confidence: 1.0,
    sourceFile: "src/report.ts",
    targetFile: "src/sign.ts",
    targetSymbol: "sign",
    targetQualifiedName: "src/sign.ts::sign",
    importedAs: "sign",
    why: "reporting imports { sign } — a DIFFERENT export of the same repository. Removing `verify` must not reach it",
  },
  {
    source: "telemetry",
    target: "auth-sdk",
    type: "import_dependency",
    confidence: 0.9,
    sourceFile: "src/probe.ts",
    unresolvedForm: "namespace import * as auth",
    why: "telemetry does `import * as auth from '@acme/auth-sdk'` — the dependency is real, the used surface is not determined",
  },
  // The package edges that make the symbol fan a real test. Every consumer above ALSO
  // declares auth-sdk in its manifest, exactly as a real workspace would. An engine that
  // answers `symbol_removed` from a package edge reports all three and fails.
  {
    source: "gateway",
    target: "auth-sdk",
    type: "package_dependency",
    confidence: 1.0,
    why: "gateway's manifest declares @acme/auth-sdk",
  },
  {
    source: "reporting",
    target: "auth-sdk",
    type: "package_dependency",
    confidence: 1.0,
    why: "reporting's manifest declares @acme/auth-sdk",
  },
  {
    source: "telemetry",
    target: "auth-sdk",
    type: "package_dependency",
    confidence: 1.0,
    why: "telemetry's manifest declares @acme/auth-sdk",
  },

  // ── Static spine: auth-sdk -> common-sdk -> logging-sdk ──
  {
    source: "auth-sdk",
    target: "common-sdk",
    type: "package_dependency",
    confidence: 1.0,
    why: "auth-sdk's manifest declares @acme/common-sdk",
  },
  {
    source: "common-sdk",
    target: "logging-sdk",
    type: "package_dependency",
    confidence: 1.0,
    why: "common-sdk's manifest declares @acme/logging-sdk",
  },

  // ── HTTP pair: two clients, two endpoints of one server ──
  {
    source: "web-client",
    target: "users-api",
    type: "http_call",
    confidence: 0.9,
    sourceFile: "src/api/users.ts",
    sourceSymbol: "fetchUser",
    targetFile: "src/routes/users.ts",
    targetSymbol: "GET /users/:id",
    targetQualifiedName: "GET /users/:id",
    httpMethod: "GET",
    httpServedPath: "/users/:id",
    httpRawPath: "/users/:id",
    why: "web-client's fetchUser issues GET /users/:id, which users-api serves",
  },
  {
    source: "orders-worker",
    target: "users-api",
    type: "http_call",
    confidence: 0.9,
    sourceFile: "src/jobs/place.ts",
    sourceSymbol: "placeOrder",
    targetFile: "src/routes/orders.ts",
    targetSymbol: "POST /api/orders",
    targetQualifiedName: "POST /api/orders",
    httpMethod: "POST",
    httpServedPath: "/api/orders",
    httpRawPath: "/orders",
    httpMountPrefix: "/api",
    why: "orders-worker issues POST /api/orders — a DIFFERENT endpoint of the same server, and one behind a mount prefix",
  },

  // ── Mixed chain: static into runtime. Must not compose ──
  {
    source: "shop-web",
    target: "cart-sdk",
    type: "package_dependency",
    confidence: 1.0,
    why: "shop-web's manifest declares @acme/cart-sdk",
  },
  {
    source: "cart-sdk",
    target: "pricing-service",
    type: "http_call",
    confidence: 0.85,
    sourceFile: "src/price.ts",
    sourceSymbol: "quote",
    targetFile: "src/routes/price.ts",
    targetSymbol: "GET /price",
    targetQualifiedName: "GET /price",
    httpMethod: "GET",
    httpServedPath: "/price",
    httpRawPath: "/price",
    why: "cart-sdk's quote() calls GET /price on pricing-service",
  },

  // ── Downstream trap: svc-a -> svc-b -> svc-c ──
  {
    source: "svc-a",
    target: "svc-b",
    type: "package_dependency",
    confidence: 1.0,
    why: "svc-a's manifest declares @acme/svc-b",
  },
  {
    source: "svc-b",
    target: "svc-c",
    type: "package_dependency",
    confidence: 1.0,
    why: "svc-b's manifest declares @acme/svc-c — so a change IN svc-b must never reach svc-c",
  },

  // ── Cycle ──
  {
    source: "cycle-a",
    target: "cycle-b",
    type: "package_dependency",
    confidence: 1.0,
    why: "cycle-a declares @acme/cycle-b",
  },
  {
    source: "cycle-b",
    target: "cycle-c",
    type: "package_dependency",
    confidence: 1.0,
    why: "cycle-b declares @acme/cycle-c",
  },
  {
    source: "cycle-c",
    target: "cycle-a",
    type: "package_dependency",
    confidence: 1.0,
    why: "cycle-c declares @acme/cycle-a, closing the cycle",
  },
];

// ═══════════════════════════════════════════════════════════════════════
//  Ground truth
// ═══════════════════════════════════════════════════════════════════════

/** One expected impact. `repository` is a fixture KEY, not an id. */
export interface ExpectedImpact {
  repository: string;
  level: ImpactLevel;
  granularity?: ImpactGranularity;
  hops?: number;
  why: string;
}

/**
 * One scored scenario: a typed change, and EVERY impact it must produce.
 *
 * `expected: []` is a first-class case, not a placeholder. Half the value of this dataset
 * is in the scenarios that must return nothing.
 */
export interface ImpactScenario {
  name: string;
  /** What a reviewer should check this case is really testing. */
  rationale: string;
  change: Omit<ChangeDescriptor, "workspaceId" | "repositoryId"> & { repository: string };
  maxHops?: number;
  expected: ExpectedImpact[];
}

export const IMPACT_SCENARIOS: ImpactScenario[] = [
  // ═══ Symbol removal — the core positive and the core negative ═══
  {
    name: "removing auth-sdk::verify reaches only the repository that imports verify",
    rationale:
      "gateway, reporting and telemetry all depend on auth-sdk. Only gateway imports `verify`. " +
      "An engine that answers from the package edge returns all three; an engine that answers " +
      "from the import edge returns gateway direct and telemetry potential, and never reporting.",
    change: { repository: "auth-sdk", changeType: "symbol_removed", symbol: "verify" },
    expected: [
      {
        repository: "gateway",
        level: "direct",
        granularity: "symbol",
        hops: 1,
        why: "gateway's import edge names verify itself",
      },
      {
        repository: "telemetry",
        level: "potential",
        granularity: "repository",
        hops: 1,
        why: "telemetry namespace-imports the package; whether it reaches verify is undetermined",
      },
    ],
  },
  {
    name: "removing auth-sdk::sign reaches reporting and not gateway",
    rationale: "The mirror image of the case above, so a rule that hardcodes one symbol fails.",
    change: { repository: "auth-sdk", changeType: "symbol_removed", symbol: "sign" },
    expected: [
      { repository: "reporting", level: "direct", granularity: "symbol", hops: 1, why: "reporting imports sign" },
      {
        repository: "telemetry",
        level: "potential",
        granularity: "repository",
        hops: 1,
        why: "namespace import, surface undetermined",
      },
    ],
  },
  {
    name: "removing a symbol nobody imports reaches nothing",
    rationale:
      "auth-sdk exports `rotate` from an internal module that no relation names. Three " +
      "repositories depend on auth-sdk and none of them may be reported — except telemetry, " +
      "whose namespace import genuinely cannot rule it out.",
    change: { repository: "auth-sdk", changeType: "symbol_removed", symbol: "rotate" },
    expected: [
      {
        repository: "telemetry",
        level: "potential",
        granularity: "repository",
        hops: 1,
        why: "the namespace import may or may not reach rotate; the evidence does not say",
      },
    ],
  },
  {
    name: "a signature change behaves exactly like a removal for matching",
    rationale: "Different change type, same matching rule. Confirms the type is carried, not ignored.",
    change: { repository: "auth-sdk", changeType: "symbol_signature_changed", symbol: "verify" },
    expected: [
      { repository: "gateway", level: "direct", granularity: "symbol", hops: 1, why: "gateway imports verify" },
      { repository: "telemetry", level: "potential", granularity: "repository", hops: 1, why: "namespace import" },
    ],
  },
  {
    name: "a symbol change in a repository nothing depends on reaches nothing",
    rationale: "island-alone is a workspace member with no relations at all.",
    change: { repository: "island-alone", changeType: "symbol_removed", symbol: "anything" },
    expected: [],
  },

  // ═══ Package API — the coarser question, answered by the coarser edge ═══
  {
    name: "an auth-sdk package API change reaches every consumer directly",
    rationale:
      "Now the change IS package-scoped, so the package and import edges are both entitled to " +
      "answer. All three consumers are direct, and the spine carries it transitively to nobody " +
      "upstream (auth-sdk is the origin).",
    change: { repository: "auth-sdk", changeType: "package_api_changed" },
    expected: [
      { repository: "gateway", level: "direct", granularity: "repository", hops: 1, why: "imports and declares @acme/auth-sdk" },
      { repository: "reporting", level: "direct", granularity: "repository", hops: 1, why: "imports and declares @acme/auth-sdk" },
      { repository: "telemetry", level: "direct", granularity: "repository", hops: 1, why: "imports and declares @acme/auth-sdk" },
    ],
  },
  {
    name: "a common-sdk package API change reaches auth-sdk directly and its consumers transitively",
    rationale:
      "The transitive case. auth-sdk depends on common-sdk directly; gateway, reporting and " +
      "telemetry depend on auth-sdk, so common-sdk is in their build closure. Every one of " +
      "those is `transitive`, never `direct`.",
    change: { repository: "common-sdk", changeType: "package_api_changed" },
    expected: [
      { repository: "auth-sdk", level: "direct", granularity: "repository", hops: 1, why: "auth-sdk declares @acme/common-sdk" },
      { repository: "gateway", level: "transitive", granularity: "repository", hops: 2, why: "gateway -> auth-sdk -> common-sdk" },
      { repository: "reporting", level: "transitive", granularity: "repository", hops: 2, why: "reporting -> auth-sdk -> common-sdk" },
      { repository: "telemetry", level: "transitive", granularity: "repository", hops: 2, why: "telemetry -> auth-sdk -> common-sdk" },
    ],
  },
  {
    name: "a logging-sdk package API change reaches three hops and stops at max_hops",
    rationale:
      "logging-sdk -> common-sdk -> auth-sdk -> {gateway, reporting, telemetry} is 3 hops. " +
      "At the default bound all of them are reachable; the test pins that the third hop is " +
      "still transitive and that confidence has fallen, not risen.",
    change: { repository: "logging-sdk", changeType: "package_api_changed" },
    expected: [
      { repository: "common-sdk", level: "direct", granularity: "repository", hops: 1, why: "common-sdk declares @acme/logging-sdk" },
      { repository: "auth-sdk", level: "transitive", granularity: "repository", hops: 2, why: "auth-sdk -> common-sdk -> logging-sdk" },
      { repository: "gateway", level: "transitive", granularity: "repository", hops: 3, why: "three static hops" },
      { repository: "reporting", level: "transitive", granularity: "repository", hops: 3, why: "three static hops" },
      { repository: "telemetry", level: "transitive", granularity: "repository", hops: 3, why: "three static hops" },
    ],
  },
  {
    name: "max_hops 1 keeps only the direct answers",
    rationale: "The bound is a bound, not a suggestion. Same change as above, one hop.",
    change: { repository: "logging-sdk", changeType: "package_api_changed" },
    maxHops: 1,
    expected: [
      { repository: "common-sdk", level: "direct", granularity: "repository", hops: 1, why: "the only 1-hop answer" },
    ],
  },
  {
    name: "a package API change named for a different package reaches nothing",
    rationale:
      "package_name narrows the match. Naming a package auth-sdk does not publish must " +
      "produce nothing, rather than being ignored and matching everything.",
    change: { repository: "auth-sdk", changeType: "package_api_changed", packageName: "@acme/unrelated" },
    expected: [],
  },

  // ═══ Direction — impact runs against the arrow ═══
  {
    name: "a change in svc-b reaches its consumer and never its provider",
    rationale:
      "svc-a depends on svc-b, and svc-b depends on svc-c. A change in svc-b must reach svc-a " +
      "and must NOT reach svc-c. An engine that reused a Phase 2C path's edge order propagates " +
      "the wrong way and would return svc-c here.",
    change: { repository: "svc-b", changeType: "package_api_changed" },
    expected: [
      { repository: "svc-a", level: "direct", granularity: "repository", hops: 1, why: "svc-a declares @acme/svc-b" },
    ],
  },

  // ═══ Internal change — the file case ═══
  {
    name: "a change to an internal file no edge names reaches nothing",
    rationale:
      "src/internal/rotate.ts is not the home of any imported symbol. Three repositories " +
      "depend on auth-sdk and none of them may be reported. This is the §28 internal-change case.",
    change: { repository: "auth-sdk", changeType: "file_changed", file: "src/internal/rotate.ts" },
    expected: [],
  },
  {
    name: "a change to a file that hosts an imported symbol is potential, never direct",
    rationale:
      "src/verify.ts defines the symbol gateway imports. The file changed; whether verify's " +
      "contract changed with it is not observable, so the honest answer is `potential`.",
    change: { repository: "auth-sdk", changeType: "file_changed", file: "src/verify.ts" },
    expected: [
      {
        repository: "gateway",
        level: "potential",
        granularity: "file",
        hops: 1,
        why: "gateway imports the symbol defined in that file; whether its contract moved is unknown",
      },
    ],
  },

  // ═══ HTTP ═══
  {
    name: "removing GET /users/:id reaches its caller and not the other client",
    rationale:
      "Two clients call two different endpoints of the same server. Matching must be on method " +
      "AND path, not on the server repository.",
    change: {
      repository: "users-api",
      changeType: "http_endpoint_removed",
      httpMethod: "GET",
      httpPath: "/users/:id",
    },
    expected: [
      { repository: "web-client", level: "direct", granularity: "symbol", hops: 1, why: "web-client calls exactly that endpoint" },
    ],
  },
  {
    name: "removing POST /api/orders matches the mounted served path",
    rationale:
      "The route is declared as /orders and served at /api/orders behind a mount. A caller who " +
      "supplies the served path must match; the other client must not.",
    change: {
      repository: "users-api",
      changeType: "http_endpoint_removed",
      httpMethod: "POST",
      httpPath: "/api/orders",
    },
    expected: [
      { repository: "orders-worker", level: "direct", granularity: "symbol", hops: 1, why: "orders-worker calls POST /api/orders" },
    ],
  },
  {
    name: "the same path under a different method reaches nothing",
    rationale: "A route that differs only in method is a different endpoint.",
    change: {
      repository: "users-api",
      changeType: "http_endpoint_removed",
      httpMethod: "DELETE",
      httpPath: "/users/:id",
    },
    expected: [],
  },
  {
    name: "an endpoint nobody calls reaches nothing",
    rationale: "users-api serves other routes; only the called ones can propagate.",
    change: {
      repository: "users-api",
      changeType: "http_endpoint_removed",
      httpMethod: "GET",
      httpPath: "/health",
    },
    expected: [],
  },
  {
    name: "a parameter renamed in the path still matches",
    rationale:
      "/users/:id and /users/:userId are the same endpoint. A caller reading the path off the " +
      "client rather than the server must not get a false negative.",
    change: {
      repository: "users-api",
      changeType: "http_endpoint_removed",
      httpMethod: "GET",
      httpPath: "/users/:userId",
    },
    expected: [
      { repository: "web-client", level: "direct", granularity: "symbol", hops: 1, why: "parameter names are not part of route identity" },
    ],
  },
  {
    name: "a contract change is potential, never direct",
    rationale:
      "The endpoint still exists and its shape changed. No request or response schema is " +
      "indexed anywhere in this system, so compatibility cannot be evaluated and the level " +
      "must degrade.",
    change: {
      repository: "users-api",
      changeType: "http_contract_changed",
      httpMethod: "GET",
      httpPath: "/users/:id",
    },
    expected: [
      { repository: "web-client", level: "potential", granularity: "symbol", hops: 1, why: "no schema evidence exists" },
    ],
  },
  {
    name: "an endpoint change reaches the caller and stops at the runtime boundary",
    rationale:
      "shop-web --package--> cart-sdk --http--> pricing-service. Removing GET /price reaches " +
      "cart-sdk and must NOT continue to shop-web: extending a runtime edge into a static one " +
      "composes to graph_connectivity, which licenses no impact.",
    change: {
      repository: "pricing-service",
      changeType: "http_endpoint_removed",
      httpMethod: "GET",
      httpPath: "/price",
    },
    expected: [
      { repository: "cart-sdk", level: "direct", granularity: "symbol", hops: 1, why: "cart-sdk calls GET /price" },
    ],
  },

  // ═══ Cycles and bounds ═══
  {
    name: "a cycle terminates and never revisits a repository",
    rationale:
      "cycle-a -> cycle-b -> cycle-c -> cycle-a. A change in cycle-c reaches cycle-b directly " +
      "and cycle-a transitively, and the traversal must stop rather than looping back to cycle-c.",
    change: { repository: "cycle-c", changeType: "package_api_changed" },
    expected: [
      { repository: "cycle-b", level: "direct", granularity: "repository", hops: 1, why: "cycle-b declares @acme/cycle-c" },
      { repository: "cycle-a", level: "transitive", granularity: "repository", hops: 2, why: "cycle-a -> cycle-b -> cycle-c" },
    ],
  },

  // ═══ Ambiguity and refusal ═══
  {
    name: "a symbol change never travels a package-only dependency",
    rationale:
      "shop-web declares cart-sdk and imports nothing from it in this fixture. A symbol removal " +
      "in cart-sdk has no import edge to match, so it must reach nothing at all — the package " +
      "edge is not allowed to answer.",
    change: { repository: "cart-sdk", changeType: "symbol_removed", symbol: "quote" },
    expected: [],
  },
  {
    name: "a symbol change does not travel an http edge",
    rationale:
      "A route label is not a code symbol. Removing a symbol from pricing-service must not " +
      "reach cart-sdk through the http_call edge.",
    change: { repository: "pricing-service", changeType: "symbol_removed", symbol: "quotePrice" },
    expected: [],
  },
  {
    name: "an http endpoint change does not travel a static edge",
    rationale:
      "auth-sdk serves no route in this graph and its consumers hold only static edges. A route " +
      "change must reach nothing rather than falling back to the package dependency.",
    change: {
      repository: "auth-sdk",
      changeType: "http_endpoint_removed",
      httpMethod: "GET",
      httpPath: "/verify",
    },
    expected: [],
  },
];

// ═══════════════════════════════════════════════════════════════════════
//  Materialisation
// ═══════════════════════════════════════════════════════════════════════

const codeGraphIdFor = (key: string) => `cg-${key}`;

function endpointFor(
  repositoryId: string,
  codeGraphId: string,
  extra: Partial<RelationEndpoint>,
): RelationEndpoint {
  return { repositoryId, codeGraphId, ...extra };
}

/**
 * Evidence shaped exactly as the real resolvers emit it.
 *
 * This matters more here than in the Phase 2C fixture, because the impact rules READ the
 * evidence metadata — `package_name`, `dependency_name`, `served_path`, `imported_name`. A
 * fixture with plausible-looking but differently-keyed metadata would test the rules against
 * a world that does not exist.
 */
function evidenceFor(
  fixture: FixtureRelation,
  sourceRepositoryId: string,
  targetRepositoryId: string,
): RelationEvidence[] {
  const sourceGraph = codeGraphIdFor(fixture.source);
  const targetGraph = codeGraphIdFor(fixture.target);
  const providedPackage = FIXTURE_PACKAGES[fixture.target];

  if (fixture.type === "package_dependency") {
    return [
      {
        kind: "package_manifest_dependency",
        repositoryId: sourceRepositoryId,
        codeGraphId: sourceGraph,
        file: "package.json",
        line: 12,
        snippet: `"${providedPackage}": "^1.0.0"`,
        metadata: {
          dependency_name: providedPackage,
          dependency_section: "dependencies",
          version_range: "^1.0.0",
        },
      },
      {
        kind: "package_manifest_name",
        repositoryId: targetRepositoryId,
        codeGraphId: targetGraph,
        file: "package.json",
        line: 2,
        snippet: `"name": "${providedPackage}"`,
        metadata: { package_name: providedPackage, package_version: "1.0.0" },
      },
    ];
  }

  if (fixture.type === "import_dependency") {
    const statement: RelationEvidence = {
      kind: "import_statement",
      repositoryId: sourceRepositoryId,
      codeGraphId: sourceGraph,
      file: fixture.sourceFile!,
      line: 3,
      snippet: fixture.targetSymbol
        ? `import { ${fixture.importedAs ?? fixture.targetSymbol} } from "${providedPackage}"`
        : `import * as auth from "${providedPackage}"`,
      metadata: {
        specifier: providedPackage,
        package_name: providedPackage,
        reference_form: "esm_import",
        statement_verbatim: true,
        in_test_file: false,
        ...(fixture.unresolvedForm ? { symbol_target: fixture.unresolvedForm } : {}),
      },
    };
    const manifest: RelationEvidence = {
      kind: "package_manifest_name",
      repositoryId: targetRepositoryId,
      codeGraphId: targetGraph,
      file: "package.json",
      line: 2,
      snippet: `"name": "${providedPackage}"`,
      metadata: { package_name: providedPackage, package_version: "1.0.0" },
    };
    if (!fixture.targetSymbol) return [statement, manifest];
    return [
      statement,
      {
        kind: "exported_symbol_definition",
        repositoryId: targetRepositoryId,
        codeGraphId: targetGraph,
        file: fixture.targetFile!,
        line: 8,
        snippet: `${fixture.targetSymbol}(token: string): boolean`,
        metadata: {
          symbol: fixture.targetSymbol,
          symbol_kind: "function",
          imported_name: fixture.importedAs ?? fixture.targetSymbol,
          ...(fixture.targetQualifiedName ? { qualified_name: fixture.targetQualifiedName } : {}),
        },
      },
      manifest,
    ];
  }

  // http_call
  return [
    {
      kind: "http_client_call",
      repositoryId: sourceRepositoryId,
      codeGraphId: sourceGraph,
      file: fixture.sourceFile!,
      line: 21,
      snippet: `await fetch(\`\${BASE}${fixture.httpServedPath}\`)`,
      metadata: {
        client: "fetch",
        method: fixture.httpMethod,
        method_explicit: true,
        url_expression: `\`\${BASE}${fixture.httpServedPath}\``,
        normalized_path: fixture.httpServedPath,
        base_expressions: ["BASE"],
        ...(fixture.sourceSymbol ? { caller_symbol: fixture.sourceSymbol } : {}),
        target_identified_by: "BASE",
        target_identity_spelling: fixture.target,
      },
    },
    {
      kind: "http_route_definition",
      repositoryId: targetRepositoryId,
      codeGraphId: targetGraph,
      file: fixture.targetFile!,
      line: 14,
      snippet: fixture.targetSymbol!,
      metadata: {
        method: fixture.httpMethod,
        raw_path: fixture.httpRawPath,
        served_path: fixture.httpServedPath,
        ...(fixture.httpMountPrefix ? { mount_prefix: fixture.httpMountPrefix } : {}),
        normalized_path: fixture.httpServedPath,
      },
    },
  ];
}

export function buildFixtureRelations(input: {
  workspaceId: string;
  repositoryIdByKey: Map<string, string>;
  relationIdFor: (r: {
    type: CrossRepositoryRelationType;
    source: RelationEndpoint;
    target: RelationEndpoint;
  }) => string;
  now?: number;
}): VerifiedCrossRepositoryRelation[] {
  const now = input.now ?? 1_700_000_000_000;

  return FIXTURE_RELATIONS.map((fixture) => {
    const sourceRepositoryId = input.repositoryIdByKey.get(fixture.source)!;
    const targetRepositoryId = input.repositoryIdByKey.get(fixture.target)!;

    const source = endpointFor(sourceRepositoryId, codeGraphIdFor(fixture.source), {
      ...(fixture.sourceFile !== undefined ? { file: fixture.sourceFile, line: 3 } : {}),
      ...(fixture.sourceSymbol !== undefined ? { symbol: fixture.sourceSymbol } : {}),
    });
    const target = endpointFor(targetRepositoryId, codeGraphIdFor(fixture.target), {
      ...(fixture.targetFile !== undefined ? { file: fixture.targetFile, line: 8 } : {}),
      ...(fixture.targetSymbol !== undefined ? { symbol: fixture.targetSymbol } : {}),
      ...(fixture.targetQualifiedName !== undefined
        ? { qualifiedName: fixture.targetQualifiedName }
        : {}),
    });

    return {
      relationId: input.relationIdFor({ type: fixture.type, source, target }),
      workspaceId: input.workspaceId,
      type: fixture.type,
      source,
      target,
      evidence: evidenceFor(fixture, sourceRepositoryId, targetRepositoryId),
      signals: [{ type: "fixture_declared", weight: fixture.confidence, description: fixture.why }],
      confidence: fixture.confidence,
      resolver: `${fixture.type.split("_")[0]}-resolver`,
      status: "verified",
      createdAt: now,
      updatedAt: now,
      lastVerifiedAt: now,
    };
  });
}

// ═══════════════════════════════════════════════════════════════════════
//  Scoring
// ═══════════════════════════════════════════════════════════════════════

export interface ImpactScore {
  /**
   * Whether this category had ANY instance — expected or returned — in the dataset.
   * `false` means the dataset cannot say anything about it, and the three ratios below are
   * `null` rather than 1. Established in the Phase 2C housekeeping round: an empty dataset
   * is not a perfect measured result.
   */
  measurable: boolean;
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  /**
   * Impacts returned that ground truth says do not exist. Counted separately from `fp`
   * even though the numbers coincide, because THIS is the number the phase is judged on:
   * a false impact is someone told to change code that does not need changing.
   */
  falseImpacts: string[];
  /**
   * Expected impacts the engine did not return — "the system wrongly implied no impact".
   * Never reported as a safety claim; see `impact-service.ts`.
   */
  falseSafe: string[];
  /** Returned at a STRONGER level than ground truth allows, e.g. potential sold as direct. */
  levelUpgrades: string[];
}

const LEVEL_RANK: Record<ImpactLevel, number> = { potential: 0, transitive: 1, direct: 2 };

/** `repository|level` — the identity an impact is scored on. */
export function impactKey(repository: string, level: ImpactLevel): string {
  return `${repository}|${level}`;
}

export function emptyImpactScore(): ImpactScore {
  return {
    measurable: false,
    tp: 0,
    fp: 0,
    fn: 0,
    precision: null,
    recall: null,
    f1: null,
    falseImpacts: [],
    falseSafe: [],
    levelUpgrades: [],
  };
}

/**
 * Score predictions against an exhaustive expected set.
 *
 * A LEVEL UPGRADE — the right repository at a stronger level than the evidence allows — is
 * counted as a false positive AND listed separately, because it is the failure this phase
 * exists to prevent and a raw precision number hides it among ordinary extra impacts. It is
 * the direct analogue of Phase 2C's false semantic upgrade.
 */
export function scoreImpacts(
  expected: ExpectedImpact[],
  predicted: Array<{ repository: string; level: ImpactLevel }>,
): ImpactScore {
  const expectedKeys = new Set(expected.map((e) => impactKey(e.repository, e.level)));
  const expectedByRepository = new Map(expected.map((e) => [e.repository, e.level]));
  const predictedKeys = new Set(predicted.map((p) => impactKey(p.repository, p.level)));

  const falseImpacts: string[] = [];
  const levelUpgrades: string[] = [];
  for (const p of predicted) {
    const key = impactKey(p.repository, p.level);
    if (expectedKeys.has(key)) continue;
    falseImpacts.push(key);
    const expectedLevel = expectedByRepository.get(p.repository);
    if (expectedLevel && LEVEL_RANK[p.level] > LEVEL_RANK[expectedLevel]) {
      levelUpgrades.push(`${key} (expected ${expectedLevel})`);
    }
  }
  const falseSafe = [...expectedKeys].filter((k) => !predictedKeys.has(k));

  const tp = [...predictedKeys].filter((k) => expectedKeys.has(k)).length;
  const fp = falseImpacts.length;
  const fn = falseSafe.length;

  return { ...deriveImpactRatios({ tp, fp, fn }), tp, fp, fn, falseImpacts, falseSafe, levelUpgrades };
}

/**
 * Counts to ratios, refusing to invent one the counts cannot support.
 *
 * Identical rule to `derivePathRatios`: precision is undefined when nothing was predicted,
 * recall is undefined when there was nothing to find, and an undefined ratio is `null`
 * rather than 1. Duplicated rather than imported so the impact fixture stays independent of
 * the path fixture — but it is the same rule, and both are pinned by their own tests.
 */
export function deriveImpactRatios(counts: { tp: number; fp: number; fn: number }): {
  measurable: boolean;
  precision: number | null;
  recall: number | null;
  f1: number | null;
} {
  const { tp, fp, fn } = counts;
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const f1 =
    precision === null || recall === null
      ? null
      : precision + recall === 0
        ? 0
        : (2 * precision * recall) / (precision + recall);
  return { measurable: tp + fp + fn > 0, precision, recall, f1 };
}

export function accumulateImpactScore(into: ImpactScore, from: ImpactScore): void {
  into.tp += from.tp;
  into.fp += from.fp;
  into.fn += from.fn;
  into.falseImpacts.push(...from.falseImpacts);
  into.falseSafe.push(...from.falseSafe);
  into.levelUpgrades.push(...from.levelUpgrades);
}

export function finaliseImpactScore(score: ImpactScore): ImpactScore {
  Object.assign(score, deriveImpactRatios(score));
  return score;
}
