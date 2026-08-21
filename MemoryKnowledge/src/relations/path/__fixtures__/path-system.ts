/**
 * A multi-repository relation graph with KNOWN cross-repository PATH semantics — the
 * Phase 2C acceptance dataset.
 *
 * Phase 2B's fixture declares which EDGES exist. That is the right ground truth for
 * "are these two repositories related?" and the wrong one for "may these two relations
 * be joined, and what does the join mean?" — the question this phase answers. So this
 * fixture declares relations as data and, on top of them, the complete expected answer
 * to a set of path queries. Ground truth is per QUERY and exhaustive: a query's
 * `expected` list is every path that must come back, so an extra path is a false
 * positive rather than a bonus.
 *
 * The graph is built out of seven deliberate shapes:
 *
 *   spine        webapp -> auth-sdk -> common-sdk -> logging-sdk, all package edges —
 *                the clean transitive static dependency
 *   imports      api-gateway -> auth-sdk -> common-sdk, where the two import edges meet
 *                in ONE file of auth-sdk. The strongest join this phase can verify
 *   bridge       bridge-client -> bridge-lib -> bridge-target, where the two edges touch
 *                DIFFERENT files of bridge-lib. Repository-level connectivity only:
 *                the trap that a naive "same repository, therefore same thing" check
 *                walks straight into
 *   mixed        shop-web --package--> cart-sdk --http--> pricing-service. Real, and
 *                neither a static dependency nor a request flow
 *   http chain   edge-proxy --http--> orders-api --http--> invoice-api, with both edges
 *                touching the SAME file of orders-api — so even a file-level join must
 *                not be read as control flow
 *   cycle        cycle-a -> cycle-b -> cycle-c -> cycle-a
 *   islands      island-one -> island-two, and island-alone with no edge at all
 *   fan          fan-hub -> 12 leaves -> fan-sink, for path explosion
 *
 * Every relation carries a `why` a reviewer can disagree with, and every expected path
 * carries one too. That is the point: ground truth you cannot argue with is ground
 * truth nobody checked.
 */

import type {
  CrossRepositoryRelationType,
  RelationEndpoint,
  VerifiedCrossRepositoryRelation,
} from "../../types.js";
import type { WorkspacePathGranularity, WorkspacePathSemantic } from "../types.js";

// ═══════════════════════════════════════════════════════════════════════
//  Relations
// ═══════════════════════════════════════════════════════════════════════

export interface FixtureRelation {
  /** Repository key, not id — ids are minted per test run. */
  source: string;
  target: string;
  type: CrossRepositoryRelationType;
  confidence: number;

  sourceFile?: string;
  /** Only `http_call` names an enclosing code symbol on its source side. */
  sourceSymbol?: string;
  targetFile?: string;
  /** A code symbol for `import_dependency`; a ROUTE LABEL for `http_call`. */
  targetSymbol?: string;
  targetQualifiedName?: string;

  why: string;
}

const FAN_LEAVES = Array.from({ length: 12 }, (_, i) => `fan-leaf-${String(i).padStart(2, "0")}`);

export const FIXTURE_RELATIONS: FixtureRelation[] = [
  // ── The static spine: three manifest declarations in a row ──
  {
    source: "webapp",
    target: "auth-sdk",
    type: "package_dependency",
    confidence: 1.0,
    why: "webapp's manifest declares @acme/auth-sdk, which auth-sdk publishes",
  },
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
    confidence: 0.95,
    why: "common-sdk's manifest declares @acme/logging-sdk, without a pinned range",
  },

  // ── An import chain whose two edges meet in ONE file of auth-sdk ──
  {
    source: "api-gateway",
    target: "auth-sdk",
    type: "import_dependency",
    confidence: 1.0,
    sourceFile: "src/routes.js",
    targetFile: "src/verify.js",
    targetSymbol: "verifyToken",
    why: "api-gateway/src/routes.js imports verifyToken, which auth-sdk defines in src/verify.js",
  },
  {
    source: "auth-sdk",
    target: "common-sdk",
    type: "import_dependency",
    confidence: 0.9,
    sourceFile: "src/verify.js",
    why:
      "auth-sdk/src/verify.js — the very file that defines verifyToken — imports @acme/common-sdk; " +
      "CommonJS, so no symbol resolves and the target stays repository-level",
  },

  // ── The same-repository bridge trap: two edges, one repository, two unrelated files ──
  {
    source: "bridge-client",
    target: "bridge-lib",
    type: "import_dependency",
    confidence: 1.0,
    sourceFile: "src/one.js",
    targetFile: "src/exported.js",
    targetSymbol: "doThing",
    why: "bridge-client imports doThing, defined in bridge-lib/src/exported.js",
  },
  {
    source: "bridge-lib",
    target: "bridge-target",
    type: "import_dependency",
    confidence: 0.9,
    sourceFile: "src/unrelated.js",
    why:
      "a DIFFERENT file of bridge-lib imports bridge-target. Nothing connects src/exported.js " +
      "to src/unrelated.js, so the join holds between repositories and nowhere finer",
  },

  // ── Build-time inclusion followed by a runtime request ──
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
    confidence: 0.9,
    sourceFile: "src/pricing-client.js",
    sourceSymbol: "quote",
    targetFile: "src/routes.js",
    targetSymbol: "GET /prices/:sku",
    targetQualifiedName: "GET /prices/:sku",
    why: "cart-sdk::quote calls a route pricing-service serves, and the call names the service",
  },

  // ── Two HTTP hops that touch the SAME file of orders-api ──
  {
    source: "edge-proxy",
    target: "orders-api",
    type: "http_call",
    confidence: 0.95,
    sourceFile: "src/client.js",
    sourceSymbol: "forward",
    targetFile: "src/routes.js",
    targetSymbol: "GET /orders/:id",
    targetQualifiedName: "GET /orders/:id",
    why: "edge-proxy::forward calls GET /orders/:id, served by orders-api/src/routes.js",
  },
  {
    source: "orders-api",
    target: "invoice-api",
    type: "http_call",
    confidence: 0.9,
    sourceFile: "src/routes.js",
    sourceSymbol: "fetchInvoice",
    targetFile: "src/routes.js",
    targetSymbol: "GET /invoices/:id",
    targetQualifiedName: "GET /invoices/:id",
    why:
      "orders-api/src/routes.js also contains an outbound call to invoice-api. Same FILE as the " +
      "route above, and still no evidence that the GET /orders/:id handler reaches it",
  },

  // ── A cycle ──
  { source: "cycle-a", target: "cycle-b", type: "package_dependency", confidence: 0.9, why: "cycle leg 1" },
  { source: "cycle-b", target: "cycle-c", type: "package_dependency", confidence: 0.9, why: "cycle leg 2" },
  { source: "cycle-c", target: "cycle-a", type: "package_dependency", confidence: 0.9, why: "cycle leg 3, closing it" },

  // ── A second, disconnected component ──
  {
    source: "island-one",
    target: "island-two",
    type: "package_dependency",
    confidence: 0.9,
    why: "a component with no edge to or from the rest of the workspace",
  },

  // ── Fan-out, for path explosion ──
  ...FAN_LEAVES.map((leaf) => ({
    source: "fan-hub",
    target: leaf,
    type: "package_dependency" as const,
    confidence: 0.9,
    why: `fan-hub declares ${leaf}`,
  })),
  ...FAN_LEAVES.map((leaf) => ({
    source: leaf,
    target: "fan-sink",
    type: "package_dependency" as const,
    confidence: 0.9,
    why: `${leaf} declares fan-sink`,
  })),
];

/** Every repository the fixture needs, including the one with no edge at all. */
export const FIXTURE_REPOSITORIES: string[] = [
  ...new Set([
    ...FIXTURE_RELATIONS.flatMap((r) => [r.source, r.target]),
    // Present, bound, and connected to nothing. A workspace member with no crossing
    // edge must produce no path rather than an error.
    "island-alone",
  ]),
].sort();

// ═══════════════════════════════════════════════════════════════════════
//  Ground truth
// ═══════════════════════════════════════════════════════════════════════

/** One expected path, named by the repository keys and types it passes through. */
export interface GroundTruthPath {
  /** Ordered logical edges: `sourceKey>targetKey:relation_type`. */
  chain: string[];
  semantic: WorkspacePathSemantic;
  hops: number;
  granularity: WorkspacePathGranularity;
  why: string;
}

/**
 * One scored query, with the COMPLETE set of paths it must return.
 *
 * Exhaustive on purpose: a path that is not in `expected` is a false positive. That is
 * the only way a composition rule that is too permissive shows up as a number rather
 * than as a reviewer's unease.
 */
export interface GroundTruthQuery {
  name: string;
  from: string;
  to?: string;
  maxHops: number;
  relationTypes?: CrossRepositoryRelationType[];
  expected: GroundTruthPath[];
  why: string;
}

const chain = (...edges: string[]): string[] => edges;

export const GROUND_TRUTH_QUERIES: GroundTruthQuery[] = [
  {
    name: "three-hop static spine",
    from: "webapp",
    to: "logging-sdk",
    maxHops: 3,
    why: "the clean case: every hop is a build-time or source-level reference",
    expected: [
      {
        chain: chain(
          "webapp>auth-sdk:package_dependency",
          "auth-sdk>common-sdk:package_dependency",
          "common-sdk>logging-sdk:package_dependency",
        ),
        semantic: "static_dependency",
        hops: 3,
        granularity: "repository",
        why: "three manifest declarations in a row — npm's dependency closure is transitive",
      },
      {
        chain: chain(
          "webapp>auth-sdk:package_dependency",
          "auth-sdk>common-sdk:import_dependency",
          "common-sdk>logging-sdk:package_dependency",
        ),
        semantic: "static_dependency",
        hops: 3,
        granularity: "repository",
        why: "the middle hop is a source import rather than a manifest entry; still build-time",
      },
    ],
  },
  {
    name: "two-hop static, both middle edges",
    from: "webapp",
    to: "common-sdk",
    maxHops: 3,
    why: "auth-sdk reaches common-sdk by BOTH a package edge and an import edge — two paths, not one",
    expected: [
      {
        chain: chain("webapp>auth-sdk:package_dependency", "auth-sdk>common-sdk:package_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "package then package",
      },
      {
        chain: chain("webapp>auth-sdk:package_dependency", "auth-sdk>common-sdk:import_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "package then import — a distinct fact about the same pair of repositories",
      },
    ],
  },
  {
    name: "import chain meeting in one file",
    from: "api-gateway",
    to: "common-sdk",
    maxHops: 2,
    why: "the strongest join available: the file that defines the imported symbol is the file that imports on",
    expected: [
      {
        chain: chain("api-gateway>auth-sdk:import_dependency", "auth-sdk>common-sdk:import_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "import then import, joined at file level — and STILL only a repository-level claim",
      },
      {
        chain: chain("api-gateway>auth-sdk:import_dependency", "auth-sdk>common-sdk:package_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "import then package",
      },
    ],
  },
  {
    name: "same-repository bridge",
    from: "bridge-client",
    to: "bridge-target",
    maxHops: 2,
    why:
      "both edges touch bridge-lib and NOTHING connects the two files. Repository-level " +
      "connectivity is the whole of what may be claimed",
    expected: [
      {
        chain: chain("bridge-client>bridge-lib:import_dependency", "bridge-lib>bridge-target:import_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "the static closure does reach bridge-target; which symbol does is not determined",
      },
    ],
  },
  {
    name: "build-time inclusion then runtime request",
    from: "shop-web",
    to: "pricing-service",
    maxHops: 2,
    why: "shop-web ships cart-sdk's code and cart-sdk calls pricing-service. Neither claim composes into the other",
    expected: [
      {
        chain: chain("shop-web>cart-sdk:package_dependency", "cart-sdk>pricing-service:http_call"),
        semantic: "graph_connectivity",
        hops: 2,
        granularity: "repository",
        why: "connectivity, and connectivity is a real answer here — not a failure to find one",
      },
    ],
  },
  {
    name: "two HTTP hops in one file",
    from: "edge-proxy",
    to: "invoice-api",
    maxHops: 2,
    why:
      "the most dangerous join in the phase: a file-level match between a route and an " +
      "outbound call is co-location, not control flow",
    expected: [
      {
        chain: chain("edge-proxy>orders-api:http_call", "orders-api>invoice-api:http_call"),
        semantic: "graph_connectivity",
        hops: 2,
        granularity: "repository",
        why: "no evidence that the GET /orders/:id handler reaches the invoice call",
      },
    ],
  },
  {
    name: "a single HTTP edge",
    from: "edge-proxy",
    to: "orders-api",
    maxHops: 1,
    why: "one verified edge, no composition — so it means exactly what Phase 2B verified it to mean",
    expected: [
      {
        chain: chain("edge-proxy>orders-api:http_call"),
        semantic: "request_flow",
        hops: 1,
        granularity: "file",
        why: "the call site issues this request when it executes",
      },
    ],
  },
  {
    name: "across a cycle",
    from: "cycle-a",
    to: "cycle-c",
    maxHops: 5,
    why: "the closing edge would revisit cycle-a, so exactly one path exists",
    expected: [
      {
        chain: chain("cycle-a>cycle-b:package_dependency", "cycle-b>cycle-c:package_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "package then package",
      },
    ],
  },
  {
    name: "expansion out of a cycle",
    from: "cycle-a",
    maxHops: 5,
    why: "a repository may not be visited twice, so the expansion is finite even at the hop limit",
    expected: [
      {
        chain: chain("cycle-a>cycle-b:package_dependency"),
        semantic: "static_dependency",
        hops: 1,
        granularity: "repository",
        why: "one hop",
      },
      {
        chain: chain("cycle-a>cycle-b:package_dependency", "cycle-b>cycle-c:package_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "two hops; a third would return to cycle-a",
      },
    ],
  },
  {
    name: "expansion across the spine",
    from: "webapp",
    maxHops: 3,
    why: "every reachable repository, by every distinct chain of types",
    expected: [
      {
        chain: chain("webapp>auth-sdk:package_dependency"),
        semantic: "static_dependency",
        hops: 1,
        granularity: "repository",
        why: "direct",
      },
      {
        chain: chain("webapp>auth-sdk:package_dependency", "auth-sdk>common-sdk:package_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "via the package edge",
      },
      {
        chain: chain("webapp>auth-sdk:package_dependency", "auth-sdk>common-sdk:import_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "via the import edge",
      },
      {
        chain: chain(
          "webapp>auth-sdk:package_dependency",
          "auth-sdk>common-sdk:package_dependency",
          "common-sdk>logging-sdk:package_dependency",
        ),
        semantic: "static_dependency",
        hops: 3,
        granularity: "repository",
        why: "the full spine",
      },
      {
        chain: chain(
          "webapp>auth-sdk:package_dependency",
          "auth-sdk>common-sdk:import_dependency",
          "common-sdk>logging-sdk:package_dependency",
        ),
        semantic: "static_dependency",
        hops: 3,
        granularity: "repository",
        why: "the spine, through the import edge",
      },
    ],
  },
  {
    name: "relation-type filter keeps a path",
    from: "api-gateway",
    to: "common-sdk",
    maxHops: 2,
    relationTypes: ["import_dependency"],
    why: "restricting to imports removes the package alternative and keeps the import chain",
    expected: [
      {
        chain: chain("api-gateway>auth-sdk:import_dependency", "auth-sdk>common-sdk:import_dependency"),
        semantic: "static_dependency",
        hops: 2,
        granularity: "repository",
        why: "the only remaining chain",
      },
    ],
  },
  {
    name: "relation-type filter removes every path",
    from: "api-gateway",
    to: "common-sdk",
    maxHops: 2,
    relationTypes: ["package_dependency"],
    why: "api-gateway declares no manifest dependency at all, so the filter empties the graph under it",
    expected: [],
  },
  {
    name: "another component is not reachable",
    from: "webapp",
    to: "island-two",
    maxHops: 5,
    why: "a disconnected component. `found: false` here is a coverage statement, not a claim about the code",
    expected: [],
  },
  {
    name: "and not reachable in reverse either",
    from: "island-one",
    to: "webapp",
    maxHops: 5,
    why: "direction matters: every relation type points from depender to provider",
    expected: [],
  },
  {
    name: "a repository with no crossing edge",
    from: "island-alone",
    maxHops: 5,
    why: "a bound workspace member with no relation at all must answer, not fail",
    expected: [],
  },
];

/**
 * Semantics that must NEVER appear for a pair, whatever else does.
 *
 * Scored separately from the query set because these are the failures that matter most:
 * a missing path is a gap, a path labelled `request_flow` that is not one is a lie an
 * Agent will act on.
 */
export interface NegativeCompositionCase {
  name: string;
  from: string;
  to: string;
  maxHops: number;
  forbiddenSemantics: WorkspacePathSemantic[];
  why: string;
}

export const NEGATIVE_COMPOSITION_CASES: NegativeCompositionCase[] = [
  {
    name: "package then http is never a request flow",
    from: "shop-web",
    to: "pricing-service",
    maxHops: 2,
    forbiddenSemantics: ["request_flow", "static_dependency"],
    why: "shop-web does not issue the request, and pricing-service's code does not enter shop-web's build",
  },
  {
    name: "http then http is never a request flow",
    from: "edge-proxy",
    to: "invoice-api",
    maxHops: 2,
    forbiddenSemantics: ["request_flow", "static_dependency"],
    why: "no evidence links the first route's handler to the second call site",
  },
  {
    name: "a static chain is never a request flow",
    from: "webapp",
    to: "logging-sdk",
    maxHops: 3,
    forbiddenSemantics: ["request_flow"],
    why: "nothing in a chain of manifest declarations issues a request",
  },
  {
    name: "the same-repository bridge is never a request flow",
    from: "bridge-client",
    to: "bridge-target",
    maxHops: 2,
    forbiddenSemantics: ["request_flow"],
    why:
      "checked further in the acceptance test: granularity must be repository and the join's " +
      "link strength must not be symbol",
  },
];

// ═══════════════════════════════════════════════════════════════════════
//  Building real relations from the declarations
// ═══════════════════════════════════════════════════════════════════════

export const codeGraphIdFor = (key: string): string => `cg-${key}`;

function endpointFor(
  repositoryId: string,
  codeGraphId: string,
  parts: { file?: string; symbol?: string; qualifiedName?: string; line?: number },
): RelationEndpoint {
  return {
    repositoryId,
    codeGraphId,
    ...(parts.symbol !== undefined ? { symbol: parts.symbol } : {}),
    ...(parts.qualifiedName !== undefined ? { qualifiedName: parts.qualifiedName } : {}),
    ...(parts.file !== undefined ? { file: parts.file } : {}),
    ...(parts.line !== undefined ? { line: parts.line } : {}),
  };
}

/**
 * Evidence shaped like the real resolvers produce, so explanations render from metadata
 * rather than from fallbacks and `evidenceCount` is a real number.
 */
function evidenceFor(
  fixture: FixtureRelation,
  sourceRepositoryId: string,
  targetRepositoryId: string,
): VerifiedCrossRepositoryRelation["evidence"] {
  const sourceGraph = codeGraphIdFor(fixture.source);
  const targetGraph = codeGraphIdFor(fixture.target);
  const packageName = `@acme/${fixture.target}`;

  if (fixture.type === "package_dependency") {
    return [
      {
        kind: "package_manifest_dependency",
        repositoryId: sourceRepositoryId,
        codeGraphId: sourceGraph,
        file: "package.json",
        line: 7,
        snippet: `"${packageName}": "^1.0.0"`,
        metadata: { dependency_name: packageName, dependency_section: "dependencies" },
      },
      {
        kind: "package_manifest_name",
        repositoryId: targetRepositoryId,
        codeGraphId: targetGraph,
        file: "package.json",
        line: 2,
        snippet: `"name": "${packageName}"`,
        metadata: { package_name: packageName },
      },
    ];
  }

  if (fixture.type === "import_dependency") {
    return [
      {
        kind: "import_statement",
        repositoryId: sourceRepositoryId,
        codeGraphId: sourceGraph,
        file: fixture.sourceFile ?? "src/index.js",
        line: 2,
        snippet: fixture.targetSymbol
          ? `const { ${fixture.targetSymbol} } = require("${packageName}");`
          : `require("${packageName}");`,
        metadata: { specifier: packageName, package_name: packageName, reference_form: "commonjs_require" },
      },
      {
        kind: "package_manifest_name",
        repositoryId: targetRepositoryId,
        codeGraphId: targetGraph,
        file: "package.json",
        line: 2,
        snippet: `"name": "${packageName}"`,
        metadata: { package_name: packageName },
      },
    ];
  }

  return [
    {
      kind: "http_client_call",
      repositoryId: sourceRepositoryId,
      codeGraphId: sourceGraph,
      file: fixture.sourceFile ?? "src/client.js",
      line: 12,
      snippet: `await axios.get(BASE + "/x")`,
      metadata: { client: "axios", method: fixture.targetSymbol?.split(" ")[0] ?? "GET" },
    },
    {
      kind: "http_route_definition",
      repositoryId: targetRepositoryId,
      codeGraphId: targetGraph,
      file: fixture.targetFile ?? "src/routes.js",
      line: 4,
      snippet: fixture.targetSymbol ?? "GET /",
      metadata: { served_path: fixture.targetQualifiedName ?? fixture.targetSymbol },
    },
  ];
}

/**
 * Turn the declarations into stored-shaped relations.
 *
 * `relationIdFor` is injected rather than derived here so the acceptance test can use
 * the production `relationId()` and prove the path layer works on ids the real pipeline
 * mints.
 */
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
      ...(fixture.sourceFile !== undefined ? { file: fixture.sourceFile, line: 12 } : {}),
      ...(fixture.sourceSymbol !== undefined ? { symbol: fixture.sourceSymbol } : {}),
    });
    const target = endpointFor(targetRepositoryId, codeGraphIdFor(fixture.target), {
      ...(fixture.targetFile !== undefined ? { file: fixture.targetFile, line: 4 } : {}),
      ...(fixture.targetSymbol !== undefined ? { symbol: fixture.targetSymbol } : {}),
      ...(fixture.targetQualifiedName !== undefined ? { qualifiedName: fixture.targetQualifiedName } : {}),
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

export interface PathScore {
  /**
   * Whether this category had ANY instance — expected or returned — in the dataset.
   *
   * `false` means the dataset cannot say anything about it. An empty dataset is not a
   * perfect result, so the three ratios below are `null` rather than 1 when they are
   * undefined, and a reader who wants a number has to notice they did not get one.
   */
  measurable: boolean;
  tp: number;
  fp: number;
  fn: number;
  /** `null` when nothing was predicted — precision over an empty prediction set is undefined. */
  precision: number | null;
  /** `null` when there is no ground truth — recall over an empty expected set is undefined. */
  recall: number | null;
  /** `null` when either input to it is `null`. */
  f1: number | null;
  /** Predicted paths whose chain was expected but whose semantic is STRONGER. */
  falseSemanticUpgrades: string[];
  spurious: string[];
  missing: string[];
}

/**
 * Turn counts into ratios, refusing to invent one the counts cannot support.
 *
 * `tp + fp === 0` means nothing was predicted, so precision has no value — not 1.
 * `tp + fn === 0` means there was nothing to find, so recall has no value — not 1.
 * Defaulting either to 1 reports "measured, and flawless" for a category that was never
 * measured at all, which is the way an acceptance artifact lies without stating a
 * falsehood. Shared by the per-query scorer and by the accumulator that sums them.
 */
export function derivePathRatios(counts: { tp: number; fp: number; fn: number }): {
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

const SPECIFICITY: Record<WorkspacePathSemantic, number> = {
  graph_connectivity: 0,
  static_dependency: 1,
  request_flow: 1,
};

/** `chain|semantic` — the identity a predicted path is scored on. */
export function pathKey(chain: string[], semantic: WorkspacePathSemantic): string {
  return `${chain.join(" -> ")}|${semantic}`;
}

/**
 * Score predictions against an exhaustive expected set.
 *
 * A false semantic upgrade — the same chain returned with a stronger meaning than the
 * ground truth allows — is counted as a false positive AND listed separately, because
 * it is the failure this phase exists to prevent and a raw precision number hides it
 * among ordinary extra paths.
 */
export function scorePaths(
  expected: GroundTruthPath[],
  predicted: Array<{ chain: string[]; semantic: WorkspacePathSemantic }>,
): PathScore {
  const expectedKeys = new Set(expected.map((e) => pathKey(e.chain, e.semantic)));
  const expectedByChain = new Map(expected.map((e) => [e.chain.join(" -> "), e.semantic]));

  const predictedKeys = new Set(predicted.map((p) => pathKey(p.chain, p.semantic)));

  const falseSemanticUpgrades: string[] = [];
  const spurious: string[] = [];

  for (const p of predicted) {
    const key = pathKey(p.chain, p.semantic);
    if (expectedKeys.has(key)) continue;
    spurious.push(key);
    const expectedSemantic = expectedByChain.get(p.chain.join(" -> "));
    if (expectedSemantic && SPECIFICITY[p.semantic] > SPECIFICITY[expectedSemantic]) {
      falseSemanticUpgrades.push(`${key} (expected ${expectedSemantic})`);
    }
  }

  const missing = [...expectedKeys].filter((k) => !predictedKeys.has(k));

  const tp = [...predictedKeys].filter((k) => expectedKeys.has(k)).length;
  const fp = spurious.length;
  const fn = missing.length;

  return {
    ...derivePathRatios({ tp, fp, fn }),
    tp,
    fp,
    fn,
    falseSemanticUpgrades,
    spurious,
    missing,
  };
}
