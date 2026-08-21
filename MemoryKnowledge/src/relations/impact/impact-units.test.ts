/**
 * The rules that decide whether a change may travel an edge — one at a time.
 *
 * The acceptance suite measures the engine end to end on a graph. This file pins the
 * pieces, and it exists mostly for the negatives: `supports()` returning `false` is the
 * mechanism that separates impact analysis from reachability, and a mechanism nobody tests
 * directly is a mechanism that quietly stops working.
 */

import { describe, it, expect } from "vitest";

import type { VerifiedCrossRepositoryRelation } from "../types.js";
import {
  CHANGE_TYPES,
  PHASE_2D_CHANGE_TYPES,
  isChangeType,
  isImplementedChangeType,
  validateChangeDescriptor,
  type ChangeDescriptor,
} from "./types.js";
import {
  CHANGE_SPECIFICITY,
  HOP_PENALTY,
  HttpImpactRule,
  ImportImpactRule,
  PackageImpactRule,
  RULE_CONFIDENCE,
  defaultImpactRules,
  impactPropagationMatrix,
  routePathsEqual,
} from "./propagation-rules.js";
import { buildPropagationAdjacency, foldConfidence } from "./impact-engine.js";
import { changeIdentity, impactId, isImpactId } from "./impact-id.js";

// ═══════════════════════════════════════════════════════════════════════
//  Builders
// ═══════════════════════════════════════════════════════════════════════

const CHANGED = "repo-provider";
const CONSUMER = "repo-consumer";

function change(over: Partial<ChangeDescriptor> = {}): ChangeDescriptor {
  return {
    workspaceId: "ws-1",
    repositoryId: CHANGED,
    changeType: "symbol_removed",
    symbol: "verify",
    ...over,
  } as ChangeDescriptor;
}

/** A relation whose SOURCE depends on the changed repository — the propagatable shape. */
function relation(over: Partial<VerifiedCrossRepositoryRelation> = {}): VerifiedCrossRepositoryRelation {
  return {
    relationId: "rel-1",
    workspaceId: "ws-1",
    type: "import_dependency",
    source: { repositoryId: CONSUMER, codeGraphId: "cg-consumer", file: "src/app.ts", line: 3 },
    target: { repositoryId: CHANGED, codeGraphId: "cg-provider", symbol: "verify", file: "src/verify.ts" },
    evidence: [
      {
        kind: "import_statement",
        repositoryId: CONSUMER,
        codeGraphId: "cg-consumer",
        file: "src/app.ts",
        line: 3,
        snippet: 'import { verify } from "@acme/auth"',
        metadata: { specifier: "@acme/auth", package_name: "@acme/auth" },
      },
      {
        kind: "exported_symbol_definition",
        repositoryId: CHANGED,
        codeGraphId: "cg-provider",
        file: "src/verify.ts",
        metadata: { symbol: "verify", imported_name: "verify" },
      },
    ],
    confidence: 1,
    signals: [],
    resolver: "import-resolver",
    status: "verified",
    createdAt: 0,
    updatedAt: 0,
    lastVerifiedAt: 0,
    ...over,
  };
}

function packageRelation(): VerifiedCrossRepositoryRelation {
  return relation({
    type: "package_dependency",
    source: { repositoryId: CONSUMER, codeGraphId: "cg-consumer" },
    target: { repositoryId: CHANGED, codeGraphId: "cg-provider" },
    evidence: [
      {
        kind: "package_manifest_dependency",
        repositoryId: CONSUMER,
        codeGraphId: "cg-consumer",
        file: "package.json",
        metadata: { dependency_name: "@acme/auth", dependency_section: "dependencies", version_range: "^1.0.0" },
      },
      {
        kind: "package_manifest_name",
        repositoryId: CHANGED,
        codeGraphId: "cg-provider",
        file: "package.json",
        metadata: { package_name: "@acme/auth" },
      },
    ],
  });
}

function httpRelation(): VerifiedCrossRepositoryRelation {
  return relation({
    type: "http_call",
    source: { repositoryId: CONSUMER, codeGraphId: "cg-consumer", file: "src/api.ts", line: 9, symbol: "fetchUser" },
    target: {
      repositoryId: CHANGED,
      codeGraphId: "cg-provider",
      symbol: "GET /users/:id",
      qualifiedName: "GET /users/:id",
      file: "src/routes.ts",
    },
    evidence: [
      {
        kind: "http_client_call",
        repositoryId: CONSUMER,
        codeGraphId: "cg-consumer",
        file: "src/api.ts",
        line: 9,
        metadata: { method: "GET", normalized_path: "/users/:id" },
      },
      {
        kind: "http_route_definition",
        repositoryId: CHANGED,
        codeGraphId: "cg-provider",
        file: "src/routes.ts",
        metadata: { method: "GET", raw_path: "/users/:id", served_path: "/users/:id", normalized_path: "/users/:id" },
      },
    ],
    confidence: 0.9,
  });
}

// ═══════════════════════════════════════════════════════════════════════
//  Change types and validation
// ═══════════════════════════════════════════════════════════════════════

describe("change types", () => {
  it("models more than it implements, on purpose", () => {
    expect(CHANGE_TYPES.length).toBeGreaterThan(PHASE_2D_CHANGE_TYPES.length);
    for (const t of PHASE_2D_CHANGE_TYPES) expect(isChangeType(t)).toBe(true);
    // The two exclusions, each for a stated reason rather than for lack of time.
    expect(isChangeType("package_version_changed")).toBe(true);
    expect(isImplementedChangeType("package_version_changed")).toBe(false);
    expect(isChangeType("repository_changed")).toBe(true);
    expect(isImplementedChangeType("repository_changed")).toBe(false);
  });
});

describe("validateChangeDescriptor", () => {
  const base = { workspaceId: "ws-1", repositoryId: "repo-1" };

  it("refuses an untyped change and names what to send instead", () => {
    const result = validateChangeDescriptor({ ...base, changeType: "repository_changed" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0].message).toContain("modelled but not implemented");
    expect(result.problems[0].message).toContain("symbol_removed");
  });

  it("refuses an unknown change type", () => {
    const result = validateChangeDescriptor({ ...base, changeType: "everything_changed" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems[0].message).toContain("unknown change_type");
  });

  it("requires the fields a type actually uses", () => {
    const missing = validateChangeDescriptor({ ...base, changeType: "http_endpoint_removed" });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.problems.map((p) => p.field).sort()).toEqual(["http_method", "http_path"]);
    }
    const ok = validateChangeDescriptor({
      ...base,
      changeType: "http_endpoint_removed",
      httpMethod: "get",
      httpPath: "/users/:id",
    });
    expect(ok.ok).toBe(true);
    // Method is normalised rather than rejected for case.
    if (ok.ok) expect(ok.change.httpMethod).toBe("GET");
  });

  it("REJECTS a field that has no meaning for the type rather than ignoring it", () => {
    // Silently dropping `symbol` here would answer a question the caller did not ask, and
    // would look correct right up until it mattered.
    const result = validateChangeDescriptor({
      ...base,
      changeType: "http_endpoint_removed",
      httpMethod: "GET",
      httpPath: "/u",
      symbol: "verify",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems.some((p) => p.field === "symbol")).toBe(true);
      expect(result.problems[0].message).toContain("must be omitted");
    }
  });

  it("validates the http method and path shape", () => {
    const badMethod = validateChangeDescriptor({
      ...base,
      changeType: "http_endpoint_removed",
      httpMethod: "FETCH",
      httpPath: "/u",
    });
    expect(badMethod.ok).toBe(false);
    const badPath = validateChangeDescriptor({
      ...base,
      changeType: "http_endpoint_removed",
      httpMethod: "GET",
      httpPath: "users",
    });
    expect(badPath.ok).toBe(false);
    if (!badPath.ok) expect(badPath.problems[0].message).toContain('must start with "/"');
  });

  it("lets package_api_changed omit the package name", () => {
    // A repository publishes one package in this build, and the provider-side evidence
    // already carries its name. Requiring it would be ceremony.
    const result = validateChangeDescriptor({ ...base, changeType: "package_api_changed" });
    expect(result.ok).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  supports() — the forbidden rows
// ═══════════════════════════════════════════════════════════════════════

describe("PackageImpactRule.supports — the row every wrong implementation gets wrong", () => {
  const rule = new PackageImpactRule();

  it("refuses a symbol question", () => {
    // A manifest names a package, never a symbol. Answering here would report the consumer
    // as impacted no matter WHICH symbol changed, which is the whole false-positive case.
    expect(rule.supports(change({ changeType: "symbol_removed" }), packageRelation())).toBe(false);
    expect(rule.supports(change({ changeType: "symbol_signature_changed" }), packageRelation())).toBe(false);
  });

  it("refuses a file question", () => {
    expect(
      rule.supports(change({ changeType: "file_changed", symbol: undefined, file: "src/x.ts" }), packageRelation()),
    ).toBe(false);
  });

  it("refuses a route question", () => {
    expect(
      rule.supports(
        change({ changeType: "http_endpoint_removed", symbol: undefined, httpMethod: "GET", httpPath: "/u" }),
        packageRelation(),
      ),
    ).toBe(false);
  });

  it("accepts the one question a manifest can answer", () => {
    expect(rule.supports(change({ changeType: "package_api_changed", symbol: undefined }), packageRelation())).toBe(true);
  });

  it("refuses when the changed repository is the DEPENDER rather than the provider", () => {
    // Impact runs against the arrow. A change in the repository that declares the
    // dependency says nothing about the repository it depends on.
    const reversed = packageRelation();
    expect(
      rule.supports(
        change({ changeType: "package_api_changed", symbol: undefined, repositoryId: reversed.source.repositoryId }),
        reversed,
      ),
    ).toBe(false);
  });
});

describe("ImportImpactRule — the only rule that may answer a symbol question", () => {
  const rule = new ImportImpactRule();

  it("propagates directly when the edge names the changed symbol", () => {
    const outcome = rule.evaluate(change(), relation());
    expect(outcome.kind).toBe("propagate");
    if (outcome.kind !== "propagate") return;
    expect(outcome.level).toBe("direct");
    expect(outcome.granularity).toBe("symbol");
    expect(outcome.changeSpecificity).toBe(CHANGE_SPECIFICITY.exactSymbol);
    expect(outcome.matchReason).toContain("verify");
  });

  it("REJECTS when the edge names a different symbol", () => {
    const outcome = rule.evaluate(change({ symbol: "sign" }), relation());
    expect(outcome.kind).toBe("reject");
    if (outcome.kind !== "reject") return;
    expect(outcome.reason).toBe("names_a_different_thing");
    expect(outcome.detail).toContain("verify");
  });

  it("prefers qualifiedName when both sides carry one", () => {
    const withQualified = relation({
      target: { repositoryId: CHANGED, codeGraphId: "cg-provider", symbol: "verify", qualifiedName: "src/a.ts::verify" },
    });
    // Same short name, different module: must not match.
    const outcome = rule.evaluate(change({ symbol: "verify", qualifiedName: "src/b.ts::verify" }), withQualified);
    expect(outcome.kind).toBe("reject");
  });

  it("degrades to potential when the import resolved to no symbol", () => {
    const unresolved = relation({
      target: { repositoryId: CHANGED, codeGraphId: "cg-provider" },
      evidence: [
        {
          kind: "import_statement",
          repositoryId: CONSUMER,
          codeGraphId: "cg-consumer",
          file: "src/app.ts",
          metadata: { specifier: "@acme/auth", package_name: "@acme/auth", symbol_target: "namespace import" },
        },
      ],
    });
    const outcome = rule.evaluate(change(), unresolved);
    expect(outcome.kind).toBe("propagate");
    if (outcome.kind !== "propagate") return;
    expect(outcome.level).toBe("potential");
    expect(outcome.granularity).toBe("repository");
    expect(outcome.warnings).toContain("import_symbol_unresolved");
    expect(outcome.changeSpecificity).toBe(CHANGE_SPECIFICITY.unresolvedImport);
  });

  it("rejects a file change on a file the edge does not name", () => {
    const outcome = rule.evaluate(
      change({ changeType: "file_changed", symbol: undefined, file: "src/internal/rotate.ts" }),
      relation(),
    );
    expect(outcome.kind).toBe("reject");
    if (outcome.kind !== "reject") return;
    expect(outcome.reason).toBe("edge_cannot_name_change");
  });

  it("is potential, never direct, for a file it does name", () => {
    const outcome = rule.evaluate(
      change({ changeType: "file_changed", symbol: undefined, file: "src/verify.ts" }),
      relation(),
    );
    expect(outcome.kind).toBe("propagate");
    if (outcome.kind !== "propagate") return;
    expect(outcome.level).toBe("potential");
    expect(outcome.warnings).toContain("file_change_contract_unknown");
  });
});

describe("HttpImpactRule — server to client only", () => {
  const rule = new HttpImpactRule();

  it("has no forward propagation path at all", () => {
    // A change at the CLIENT cannot reach the server: nothing on this edge records what
    // the handler consumes. Structural, not a policy check inside evaluate().
    const rel = httpRelation();
    for (const changeType of ["http_endpoint_removed", "http_endpoint_changed", "http_contract_changed"] as const) {
      expect(
        rule.supports(
          change({ changeType, symbol: undefined, repositoryId: rel.source.repositoryId, httpMethod: "GET", httpPath: "/users/:id" }),
          rel,
        ),
      ).toBe(false);
    }
  });

  it("matches on method AND path", () => {
    const rel = httpRelation();
    const base = { changeType: "http_endpoint_removed" as const, symbol: undefined, httpPath: "/users/:id" };
    expect(rule.evaluate(change({ ...base, httpMethod: "GET" }), rel).kind).toBe("propagate");
    expect(rule.evaluate(change({ ...base, httpMethod: "DELETE" }), rel).kind).toBe("reject");
    expect(
      rule.evaluate(change({ ...base, httpMethod: "GET", httpPath: "/orders" }), rel).kind,
    ).toBe("reject");
  });

  it("degrades a contract change to potential, because no schema is indexed", () => {
    const outcome = rule.evaluate(
      change({ changeType: "http_contract_changed", symbol: undefined, httpMethod: "GET", httpPath: "/users/:id" }),
      httpRelation(),
    );
    expect(outcome.kind).toBe("propagate");
    if (outcome.kind !== "propagate") return;
    expect(outcome.level).toBe("potential");
    expect(outcome.warnings).toContain("contract_not_evaluated");
    expect(outcome.ruleConfidence).toBe(RULE_CONFIDENCE.httpContract);
  });

  it("refuses a symbol change — a route label is not a code symbol", () => {
    expect(rule.supports(change({ changeType: "symbol_removed" }), httpRelation())).toBe(false);
  });
});

describe("routePathsEqual", () => {
  it("treats parameter names as insignificant and everything else as literal", () => {
    expect(routePathsEqual("/users/:id", "/users/:userId")).toBe(true);
    expect(routePathsEqual("/users/{id}", "/users/:id")).toBe(true);
    expect(routePathsEqual("/users/:id/", "/users/:id")).toBe(true);
    expect(routePathsEqual("/users/:id", "/orders/:id")).toBe(false);
    expect(routePathsEqual("/users/:id", "/users/:id/roles")).toBe(false);
    expect(routePathsEqual("/api/users/:id", "/users/:id")).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  The matrix, rendered from the rules themselves
// ═══════════════════════════════════════════════════════════════════════

describe("impact propagation matrix", () => {
  const matrix = impactPropagationMatrix(PHASE_2D_CHANGE_TYPES, [
    "package_dependency",
    "import_dependency",
    "http_call",
  ]);

  const allowed = (changeType: string, relationType: string) =>
    matrix.find((e) => e.changeType === changeType && e.relationType === relationType)!.allowed;

  it("covers every pair", () => {
    expect(matrix.length).toBe(PHASE_2D_CHANGE_TYPES.length * 3);
  });

  it("matches the audit table, row for row", () => {
    // Symbol questions: import only.
    for (const t of ["symbol_removed", "symbol_signature_changed"]) {
      expect(allowed(t, "import_dependency")).toBe(true);
      expect(allowed(t, "package_dependency")).toBe(false);
      expect(allowed(t, "http_call")).toBe(false);
    }
    // Package questions: both static edges, never http.
    expect(allowed("package_api_changed", "package_dependency")).toBe(true);
    expect(allowed("package_api_changed", "import_dependency")).toBe(true);
    expect(allowed("package_api_changed", "http_call")).toBe(false);
    // Route questions: http only.
    for (const t of ["http_endpoint_removed", "http_endpoint_changed", "http_contract_changed"]) {
      expect(allowed(t, "http_call")).toBe(true);
      expect(allowed(t, "package_dependency")).toBe(false);
      expect(allowed(t, "import_dependency")).toBe(false);
    }
    // File questions: import only.
    expect(allowed("file_changed", "import_dependency")).toBe(true);
    expect(allowed("file_changed", "package_dependency")).toBe(false);
    expect(allowed("file_changed", "http_call")).toBe(false);
  });

  it("always propagates against the stored arrow, and never with it", () => {
    for (const entry of matrix) {
      if (!entry.allowed) {
        expect(entry.propagationDirection).toBeNull();
        continue;
      }
      expect(entry.propagationDirection).toContain("against the stored arrow");
    }
  });

  it("has one rule per relation type and no more", () => {
    const rules = defaultImpactRules();
    expect(rules.length).toBe(3);
    expect(new Set(rules.map((r) => r.relationType)).size).toBe(3);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  Confidence
// ═══════════════════════════════════════════════════════════════════════

describe("impact confidence", () => {
  it("is the product a reader can check by hand", () => {
    expect(
      foldConfidence({ minEdgeConfidence: 1, ruleConfidence: 1, changeSpecificity: 1, hops: 1 }),
    ).toBe(1);
    expect(
      foldConfidence({ minEdgeConfidence: 1, ruleConfidence: 0.95, changeSpecificity: 0.9, hops: 1 }),
    ).toBe(0.86);
  });

  it("falls with every hop and never rises", () => {
    const at = (hops: number) =>
      foldConfidence({ minEdgeConfidence: 1, ruleConfidence: 1, changeSpecificity: 1, hops });
    expect(at(1)).toBe(1);
    expect(at(2)).toBe(HOP_PENALTY);
    expect(at(3)).toBeCloseTo(HOP_PENALTY ** 2, 2);
    for (let h = 2; h <= 5; h += 1) expect(at(h)).toBeLessThan(at(h - 1));
  });

  it("falls faster than a Phase 2C path's confidence would", () => {
    // static∘static composes at factor 1.0, so a 3-hop PATH stays at 1.0. A 3-hop IMPACT
    // must not, because every hop adds a use-the-changed-thing assumption the path never
    // made. This is the gap, asserted rather than asserted-in-prose.
    const pathConfidenceAtThreeHops = 1.0;
    const impactAtThreeHops = foldConfidence({
      minEdgeConfidence: 1,
      ruleConfidence: 1,
      changeSpecificity: 1,
      hops: 3,
    });
    expect(impactAtThreeHops).toBeLessThan(pathConfidenceAtThreeHops);
    expect(HOP_PENALTY).toBeLessThan(0.7);
  });

  it("is never more confident than the weakest edge", () => {
    expect(
      foldConfidence({ minEdgeConfidence: 0.7, ruleConfidence: 1, changeSpecificity: 1, hops: 1 }),
    ).toBe(0.7);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  Adjacency and identity
// ═══════════════════════════════════════════════════════════════════════

describe("propagation adjacency", () => {
  it("is keyed by the relation TARGET — the reversal that makes this an impact engine", () => {
    const adjacency = buildPropagationAdjacency([relation()]);
    expect([...adjacency.keys()]).toEqual([CHANGED]);
    const edge = adjacency.get(CHANGED)![0];
    expect(edge.fromRepositoryId).toBe(CHANGED);
    expect(edge.toRepositoryId).toBe(CONSUMER);
  });

  it("keeps symbol-resolved imports apart, and groups everything else", () => {
    const verify = relation({ relationId: "rel-verify" });
    const sign = relation({
      relationId: "rel-sign",
      target: { repositoryId: CHANGED, codeGraphId: "cg-provider", symbol: "sign", file: "src/sign.ts" },
    });
    // Two package edges saying the same thing collapse; two symbol imports do not.
    const pkgA = packageRelation();
    const pkgB = { ...packageRelation(), relationId: "rel-pkg-2" };

    const adjacency = buildPropagationAdjacency([verify, sign, pkgA, pkgB]);
    const edges = adjacency.get(CHANGED)!;
    expect(edges.filter((e) => e.type === "import_dependency").length).toBe(2);
    const pkg = edges.filter((e) => e.type === "package_dependency");
    expect(pkg.length).toBe(1);
    expect(pkg[0].relationIds.sort()).toEqual(["rel-1", "rel-pkg-2"]);
  });

  it("drops stale relations and self-references", () => {
    const stale = relation({ relationId: "rel-stale", status: "stale" });
    const self = relation({
      relationId: "rel-self",
      source: { repositoryId: CHANGED, codeGraphId: "cg-provider" },
    });
    expect(buildPropagationAdjacency([stale, self]).size).toBe(0);
  });
});

describe("impact identity", () => {
  const steps = [
    { from: { repositoryId: "repo-b" }, to: { repositoryId: "repo-a" }, relationType: "package_dependency" },
  ] as never;

  it("is deterministic and prefixed", () => {
    const id = impactId({ workspaceId: "ws-1", change: change(), steps, level: "direct" });
    expect(isImpactId(id)).toBe(true);
    expect(impactId({ workspaceId: "ws-1", change: change(), steps, level: "direct" })).toBe(id);
  });

  it("distinguishes two changes that travel the same edges", () => {
    const a = impactId({ workspaceId: "ws-1", change: change({ symbol: "verify" }), steps, level: "direct" });
    const b = impactId({ workspaceId: "ws-1", change: change({ symbol: "sign" }), steps, level: "direct" });
    expect(a).not.toBe(b);
  });

  it("distinguishes the same chain at a different level", () => {
    const direct = impactId({ workspaceId: "ws-1", change: change(), steps, level: "direct" });
    const potential = impactId({ workspaceId: "ws-1", change: change(), steps, level: "potential" });
    expect(direct).not.toBe(potential);
  });

  it("is not perturbed by the free-text description", () => {
    // `description` is never parsed by any rule, so two identical analyses must not differ
    // because someone reworded a comment.
    const plain = impactId({ workspaceId: "ws-1", change: change(), steps, level: "direct" });
    const described = impactId({
      workspaceId: "ws-1",
      change: change({ description: "reworded for the changelog" }),
      steps,
      level: "direct",
    });
    expect(described).toBe(plain);
    expect(changeIdentity(change())).toBe(changeIdentity(change({ description: "anything" })));
  });

  it("is workspace-scoped", () => {
    expect(impactId({ workspaceId: "ws-1", change: change(), steps, level: "direct" })).not.toBe(
      impactId({ workspaceId: "ws-2", change: change({ workspaceId: "ws-2" }), steps, level: "direct" }),
    );
  });
});
