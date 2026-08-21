/**
 * Impact propagation rules — one class per relation type.
 *
 * Each rule answers one question about one (change, relation) pair:
 *
 *     does the evidence on THIS edge name the thing that changed?
 *
 * If it does → `direct`. If the edge is real but names only something coarser than the
 * change → `potential`. If the edge cannot name that kind of thing at all → the rule does
 * not `supports()` the pair, and the engine never asks.
 *
 * That three-way split is the entire design, and the third branch is the one that matters.
 * A rule set where every (change, relation) pair produces *something* is a reachability
 * engine wearing a costume — so the forbidden combinations from `PHASE_2D_STAGE_A_AUDIT.md`
 * §4 are enforced in `supports()`, where they are structural rather than a judgement call
 * inside `evaluate()`.
 *
 * The single most important line in this file is `PackageImpactRule.supports()` returning
 * `false` for `symbol_removed`. Every wrong version of this phase makes that `potential`,
 * reasoning that A does depend on B's package and B did lose a symbol. It is wrong because
 * A ALSO has an `import_dependency` edge to B, and that edge knows which symbols A actually
 * imports. Answering from the package edge reports A as impacted whichever symbol changed.
 *
 * Generalised, and enforced by the `supports()` boundaries below:
 *
 *     A change is answered at its own granularity by the finest edge that can name it.
 *     A coarser edge does not get to answer a finer question.
 *
 * Every constant here is declared, not tuned. A reader can multiply the numbers in an
 * `ImpactConfidenceBasis` by hand and get the published confidence back.
 */

import type { RelationEvidence, VerifiedCrossRepositoryRelation } from "../types.js";
import type {
  ChangeDescriptor,
  ImpactGranularity,
  ImpactPropagationOutcome,
  ImpactPropagationRule,
  ImpactWarning,
} from "./types.js";

// ═══════════════════════════════════════════════════════════════════════
//  Declared constants
// ═══════════════════════════════════════════════════════════════════════

/**
 * How exactly the change was named by the edge that carried it.
 *
 * Not a probability and not tuned: each value is a statement about what the evidence
 * established, ordered by how much of the question it left open. See the audit §6.
 */
export const CHANGE_SPECIFICITY = {
  /** The edge names exactly the symbol / route that changed. Nothing is left open. */
  exactSymbol: 1.0,
  exactRoute: 1.0,
  /** The package is named; which of its symbols the consumer uses is not. */
  packageName: 0.9,
  /** The repository is named; nothing finer. Default / namespace / side-effect import. */
  unresolvedImport: 0.6,
  /** The endpoint is named; the contract is not observable anywhere in this system. */
  contractWithoutSchema: 0.5,
  /** The file is named; whether the exported contract moved with it is unknown. */
  fileWithoutContract: 0.5,
} as const;

/**
 * Per-rule ceilings, applied on top of the edge's own confidence.
 *
 * These express how much the RULE trusts its own inference, separately from how much
 * Phase 2B trusted the edge. A route match is an equality check on a string the resolver
 * built from the served path, so it is as good as the edge; a package-level inference
 * about an unnamed used surface is not.
 */
export const RULE_CONFIDENCE = {
  importSymbolMatch: 1.0,
  importPackageMatch: 0.95,
  importUnresolved: 0.8,
  importFileMatch: 0.7,
  packageApi: 0.95,
  httpRouteMatch: 1.0,
  httpContract: 0.7,
} as const;

/**
 * Multiplier applied per hop beyond the first.
 *
 * Deliberately below every composition factor in Phase 2C's matrix (whose lowest is 0.60
 * and whose static∘static is 1.0). A 3-hop static PATH keeps confidence 1.0; a 3-hop
 * IMPACT falls to 0.36. That gap is the point — the path is certain that the code is
 * connected, and the impact is not certain that the change travels. Impact confidence must
 * fall faster than path confidence because every hop adds a use-the-changed-thing
 * assumption the path never made.
 */
export const HOP_PENALTY = 0.6;

// ═══════════════════════════════════════════════════════════════════════
//  Shared helpers
// ═══════════════════════════════════════════════════════════════════════

const SYMBOL_CHANGES = new Set(["symbol_removed", "symbol_signature_changed"]);
const ROUTE_CHANGES = new Set([
  "http_endpoint_removed",
  "http_endpoint_changed",
  "http_contract_changed",
]);

/**
 * Is this relation one the change could travel along at all?
 *
 * Impact runs against the stored arrow, so the changed repository must be the relation's
 * TARGET — it is the provider / servee whose surface the source depends on. A relation
 * whose *source* is the changed repository describes that repository depending on
 * something else, which says nothing about what a change inside it does. See the audit §2.
 */
function changeIsAtTarget(
  change: ChangeDescriptor,
  relation: VerifiedCrossRepositoryRelation,
): boolean {
  return relation.target.repositoryId === change.repositoryId;
}

function evidenceOfKind(relation: VerifiedCrossRepositoryRelation, kind: string): RelationEvidence[] {
  return relation.evidence.filter((e) => e.kind === kind);
}

function metaString(evidence: RelationEvidence | undefined, key: string): string | undefined {
  const value = evidence?.metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

/** The package name this relation's provider publishes, from provider-side evidence. */
function providedPackageName(relation: VerifiedCrossRepositoryRelation): string | undefined {
  return metaString(evidenceOfKind(relation, "package_manifest_name")[0], "package_name");
}

/**
 * Compare a caller-supplied symbol against what the edge names.
 *
 * `qualifiedName` is checked first when both sides have one, because it disambiguates two
 * exports of the same short name from different modules. A bare `symbol` match is still
 * accepted — the caller may not know the qualified form, and refusing to answer then would
 * be pedantry rather than rigour.
 */
function symbolMatches(
  change: ChangeDescriptor,
  targetSymbol: string | undefined,
  targetQualified: string | undefined,
): boolean {
  if (change.qualifiedName !== undefined && targetQualified !== undefined) {
    return change.qualifiedName === targetQualified;
  }
  return change.symbol !== undefined && change.symbol === targetSymbol;
}

// ═══════════════════════════════════════════════════════════════════════
//  import_dependency
// ═══════════════════════════════════════════════════════════════════════

/**
 * The only rule that may answer a symbol question.
 *
 * `import_dependency` is emitted once per imported binding that resolves to a unique
 * export, carrying that export's `symbol` on the target endpoint — so "does A use the
 * symbol that changed?" is an equality check against real evidence rather than an
 * inference. Where no binding resolved (default / namespace / side-effect import, or a
 * re-export barrel the engine could not attribute) the relation is repository-level, and
 * the honest answer degrades to `potential`.
 */
export class ImportImpactRule implements ImpactPropagationRule {
  readonly name = "import-impact-rule";
  readonly relationType = "import_dependency" as const;

  supports(change: ChangeDescriptor, relation: VerifiedCrossRepositoryRelation): boolean {
    if (relation.type !== this.relationType) return false;
    if (!changeIsAtTarget(change, relation)) return false;
    // Route changes are not answerable here: an import statement names a module, never an
    // endpoint. Left to HttpImpactRule.
    return (
      SYMBOL_CHANGES.has(change.changeType) ||
      change.changeType === "package_api_changed" ||
      change.changeType === "file_changed"
    );
  }

  evaluate(
    change: ChangeDescriptor,
    relation: VerifiedCrossRepositoryRelation,
  ): ImpactPropagationOutcome {
    const importStatement = evidenceOfKind(relation, "import_statement")[0];
    const specifier = metaString(importStatement, "specifier");
    const edgePackage = metaString(importStatement, "package_name") ?? providedPackageName(relation);
    const targetSymbol = relation.target.symbol;

    if (SYMBOL_CHANGES.has(change.changeType)) {
      return this.evaluateSymbolChange(change, relation, targetSymbol, edgePackage, specifier);
    }
    if (change.changeType === "package_api_changed") {
      return this.evaluatePackageChange(change, edgePackage, specifier);
    }
    return this.evaluateFileChange(change, relation, targetSymbol, edgePackage);
  }

  private evaluateSymbolChange(
    change: ChangeDescriptor,
    relation: VerifiedCrossRepositoryRelation,
    targetSymbol: string | undefined,
    edgePackage: string | undefined,
    specifier: string | undefined,
  ): ImpactPropagationOutcome {
    // ── Symbol-resolved: the strongest claim this phase can make ──
    if (targetSymbol !== undefined) {
      if (!symbolMatches(change, targetSymbol, relation.target.qualifiedName)) {
        // The negative case the whole phase is built around. B exports foo and bar, A
        // imports foo, bar changed: this edge names foo, so it is evidence that A is NOT
        // affected through it — not weak evidence that it might be.
        return {
          kind: "reject",
          reason: "names_a_different_thing",
          detail:
            `the import names "${targetSymbol}"` +
            (relation.target.qualifiedName ? ` (${relation.target.qualifiedName})` : "") +
            `, and the change is to "${change.qualifiedName ?? change.symbol}"`,
        };
      }
      const imported = metaString(
        evidenceOfKind(relation, "exported_symbol_definition")[0],
        "imported_name",
      );
      return {
        kind: "propagate",
        level: "direct",
        granularity: "symbol",
        ruleConfidence: RULE_CONFIDENCE.importSymbolMatch,
        changeSpecificity: CHANGE_SPECIFICITY.exactSymbol,
        matchReason:
          `the import statement at ${locate(relation.source)} binds "${imported ?? targetSymbol}" ` +
          `to the exported symbol "${targetSymbol}"` +
          (specifier ? ` of "${specifier}"` : "") +
          `, which is the symbol that changed`,
        warnings: [],
        explain:
          `imports ${targetSymbol}${edgePackage ? ` from ${edgePackage}` : ""}` +
          (imported && imported !== targetSymbol ? ` (as ${imported})` : ""),
      };
    }

    // ── Unresolved: real edge, unnamed surface ──
    // A default, namespace or side-effect import. The dependency is evidenced; which
    // symbols it lands on is not determined, so the changed symbol may or may not be among
    // them. `potential`, and it may never license a further hop.
    const why = metaString(evidenceOfKind(relation, "import_statement")[0], "symbol_target");
    return {
      kind: "propagate",
      level: "potential",
      granularity: "repository",
      ruleConfidence: RULE_CONFIDENCE.importUnresolved,
      changeSpecificity: CHANGE_SPECIFICITY.unresolvedImport,
      matchReason:
        `the import at ${locate(relation.source)} resolved to no single exported symbol` +
        (why ? ` (${why})` : "") +
        `, so whether it reaches "${change.symbol}" is not determined by the evidence`,
      warnings: ["import_symbol_unresolved", "repository_granularity", "used_surface_unknown"],
      explain: `imports ${specifier ? `"${specifier}"` : "the package"} without naming a symbol`,
    };
  }

  private evaluatePackageChange(
    change: ChangeDescriptor,
    edgePackage: string | undefined,
    specifier: string | undefined,
  ): ImpactPropagationOutcome {
    if (
      change.packageName !== undefined &&
      edgePackage !== undefined &&
      change.packageName !== edgePackage
    ) {
      return {
        kind: "reject",
        reason: "names_a_different_thing",
        detail: `the import names package "${edgePackage}", and the change is to "${change.packageName}"`,
      };
    }
    // The import proves the package is not merely declared but actually referenced in
    // source — a stronger fact than the manifest edge alone, though still silent about
    // which part of the API is used.
    return {
      kind: "propagate",
      level: "direct",
      granularity: "repository",
      ruleConfidence: RULE_CONFIDENCE.importPackageMatch,
      changeSpecificity: CHANGE_SPECIFICITY.packageName,
      matchReason:
        `source code imports ${specifier ? `"${specifier}"` : `package "${edgePackage}"`}, ` +
        `whose public API changed; which part of that API is used is not established`,
      warnings: ["repository_granularity", "used_surface_unknown"],
      explain: `imports ${specifier ?? edgePackage ?? "the package"}`,
    };
  }

  private evaluateFileChange(
    change: ChangeDescriptor,
    relation: VerifiedCrossRepositoryRelation,
    targetSymbol: string | undefined,
    edgePackage: string | undefined,
  ): ImpactPropagationOutcome {
    // A file edit crosses a repository boundary only where an edge names that exact file
    // as the home of a symbol something imports. A file no edge names is internal by
    // observation, not by assumption — and internal changes do not propagate.
    if (relation.target.file === undefined || relation.target.file !== change.file) {
      return {
        kind: "reject",
        reason: "edge_cannot_name_change",
        detail:
          relation.target.file === undefined
            ? `this import names no file in the changed repository, so a change to "${change.file}" cannot be located on it`
            : `the import lands on "${relation.target.file}", not on "${change.file}"`,
      };
    }
    return {
      kind: "propagate",
      level: "potential",
      granularity: "file",
      ruleConfidence: RULE_CONFIDENCE.importFileMatch,
      changeSpecificity: CHANGE_SPECIFICITY.fileWithoutContract,
      matchReason:
        `"${change.file}" defines "${targetSymbol}", which is imported at ${locate(relation.source)}; ` +
        `whether the change altered that symbol's contract is not observable here`,
      warnings: ["file_change_contract_unknown", "used_surface_unknown"],
      explain: `imports ${targetSymbol ?? "a symbol"} defined in ${change.file}${edgePackage ? ` of ${edgePackage}` : ""}`,
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  package_dependency
// ═══════════════════════════════════════════════════════════════════════

/**
 * Answers package-scoped questions, and ONLY package-scoped questions.
 *
 * Both endpoints of a `package_dependency` come from `repositoryEndpoint()` — no file, no
 * line, no symbol, ever. The evidence names a package (`dependency_name` on the consumer
 * side, `package_name` on the provider side) and a declared version range. So this edge
 * can say "A ships B's package" and nothing else.
 *
 * Which is why `supports()` refuses `symbol_removed`, `symbol_signature_changed` and
 * `file_changed`. See the class comment at the top of this file: that refusal is the
 * difference between an impact engine and a graph walk.
 */
export class PackageImpactRule implements ImpactPropagationRule {
  readonly name = "package-impact-rule";
  readonly relationType = "package_dependency" as const;

  supports(change: ChangeDescriptor, relation: VerifiedCrossRepositoryRelation): boolean {
    if (relation.type !== this.relationType) return false;
    if (!changeIsAtTarget(change, relation)) return false;
    // The forbidden rows of the audit §4 matrix, enforced structurally:
    //   symbol_removed / symbol_signature_changed — a manifest names a package, never a symbol
    //   file_changed                              — a manifest names no file of the provider
    //   http_endpoint_*                           — a manifest names no route
    return change.changeType === "package_api_changed";
  }

  evaluate(
    change: ChangeDescriptor,
    relation: VerifiedCrossRepositoryRelation,
  ): ImpactPropagationOutcome {
    const declaration = evidenceOfKind(relation, "package_manifest_dependency")[0];
    const declaredName = metaString(declaration, "dependency_name");
    const provided = providedPackageName(relation);
    const edgePackage = provided ?? declaredName;

    if (
      change.packageName !== undefined &&
      edgePackage !== undefined &&
      change.packageName !== edgePackage
    ) {
      return {
        kind: "reject",
        reason: "names_a_different_thing",
        detail: `this dependency is on "${edgePackage}", and the change is to "${change.packageName}"`,
      };
    }

    const section = metaString(declaration, "dependency_section");
    const range = metaString(declaration, "version_range");
    return {
      kind: "propagate",
      level: "direct",
      granularity: "repository",
      ruleConfidence: RULE_CONFIDENCE.packageApi,
      changeSpecificity: CHANGE_SPECIFICITY.packageName,
      matchReason:
        `${declaration?.file ?? "the manifest"} declares "${edgePackage}"` +
        (range ? ` at ${range}` : "") +
        (section ? ` under ${section}` : "") +
        `, and that package's public API changed; which part of it is used is not established`,
      warnings: ["repository_granularity", "used_surface_unknown", "package_version_not_verified"],
      explain: `declares a dependency on the package "${edgePackage}"`,
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  http_call
// ═══════════════════════════════════════════════════════════════════════

/**
 * Answers route-scoped questions, server → client only.
 *
 * The target endpoint's `qualifiedName` is already exactly the key a route change needs —
 * the resolver builds it as `` `${method} ${servedPath}` `` — so a removal is an equality
 * check, with `served_path` / `raw_path` / `normalized_path` from the route evidence as
 * secondary keys for a caller who supplies the unprefixed spelling.
 *
 * **There is no forward propagation here and no code path that could produce one.** A
 * change inside A's call site does not impact B: nothing on this edge records what B's
 * handler consumes. `http_client_call` carries the method and the reconstructed path, and
 * nothing about body or headers — so "A changed its request shape" is not a statement this
 * system can evaluate, let alone propagate. `supports()` requires the changed repository
 * to be the relation's TARGET, which makes the reverse structurally unreachable.
 */
export class HttpImpactRule implements ImpactPropagationRule {
  readonly name = "http-impact-rule";
  readonly relationType = "http_call" as const;

  supports(change: ChangeDescriptor, relation: VerifiedCrossRepositoryRelation): boolean {
    if (relation.type !== this.relationType) return false;
    // Server → client only. The changed repository must be the one serving the route.
    if (!changeIsAtTarget(change, relation)) return false;
    return ROUTE_CHANGES.has(change.changeType);
  }

  evaluate(
    change: ChangeDescriptor,
    relation: VerifiedCrossRepositoryRelation,
  ): ImpactPropagationOutcome {
    const route = evidenceOfKind(relation, "http_route_definition")[0];
    const routeMethod = metaString(route, "method") ?? relation.target.qualifiedName?.split(" ")[0];
    const served = metaString(route, "served_path");
    const raw = metaString(route, "raw_path");
    const normalized = metaString(route, "normalized_path");

    const method = change.httpMethod!;
    const path = change.httpPath!;

    // Method first: a route that differs only in method is a different endpoint, and
    // saying so is more useful than a generic mismatch.
    if (routeMethod !== undefined && routeMethod.toUpperCase() !== method) {
      return {
        kind: "reject",
        reason: "names_a_different_thing",
        detail: `this call reaches ${routeMethod} ${served ?? raw ?? "?"}, and the change is to ${method} ${path}`,
      };
    }

    const spellings = [
      relation.target.qualifiedName?.slice((routeMethod?.length ?? 0) + 1),
      served,
      raw,
      normalized,
    ].filter((v): v is string => typeof v === "string");

    if (!spellings.some((s) => routePathsEqual(s, path))) {
      return {
        kind: "reject",
        reason: "names_a_different_thing",
        detail:
          `this call reaches ${routeMethod ?? method} ${served ?? raw ?? spellings[0] ?? "?"}, ` +
          `and the change is to ${method} ${path}`,
      };
    }

    // ── Matched. How strong the claim is depends on what changed about it ──
    const callSite = locate(relation.source);
    const caller = relation.source.symbol;

    if (change.changeType === "http_contract_changed") {
      // No request-body, response-body, status-code or content-type fact exists in any
      // Phase 2B evidence kind. So "the endpoint still exists but its contract moved" is
      // structurally unanswerable here, and pretending otherwise would be the single
      // easiest way to ship a confident wrong answer.
      return {
        kind: "propagate",
        level: "potential",
        granularity: "symbol",
        ruleConfidence: RULE_CONFIDENCE.httpContract,
        changeSpecificity: CHANGE_SPECIFICITY.contractWithoutSchema,
        matchReason:
          `the call at ${callSite} issues ${method} ${path}, whose contract changed; ` +
          `no request or response schema is indexed, so compatibility was not evaluated`,
        warnings: ["contract_not_evaluated", "http_edge_partial_coverage"],
        explain: `calls ${method} ${path}${caller ? ` from ${caller}` : ""}`,
      };
    }

    const removed = change.changeType === "http_endpoint_removed";
    return {
      kind: "propagate",
      level: "direct",
      granularity: "symbol",
      ruleConfidence: RULE_CONFIDENCE.httpRouteMatch,
      changeSpecificity: CHANGE_SPECIFICITY.exactRoute,
      matchReason:
        `the call at ${callSite} issues ${method} ${path}, which is the endpoint that was ` +
        (removed ? "removed" : "changed") +
        (served && served !== path ? ` (served as ${served})` : ""),
      warnings: ["http_edge_partial_coverage"],
      explain: `calls ${method} ${path}${caller ? ` from ${caller}` : ""}`,
    };
  }
}

/**
 * Compare two route path spellings.
 *
 * Parameter NAMES are not part of a route's identity — `/users/:id` and `/users/:userId`
 * are the same endpoint, and a caller who read the path off a client rather than off the
 * server should not get a false mismatch. Everything else is compared literally, and a
 * trailing slash is not significant.
 */
export function routePathsEqual(a: string, b: string): boolean {
  const normalize = (p: string) =>
    p
      .replace(/\/+$/, "")
      .split("/")
      .map((seg) => (seg.startsWith(":") ? ":param" : seg.startsWith("{") && seg.endsWith("}") ? ":param" : seg))
      .join("/");
  return normalize(a) === normalize(b);
}

function locate(endpoint: { file?: string; line?: number }): string {
  if (!endpoint.file) return "the call site";
  return endpoint.line !== undefined ? `${endpoint.file}:${endpoint.line}` : endpoint.file;
}

// ═══════════════════════════════════════════════════════════════════════
//  Registry
// ═══════════════════════════════════════════════════════════════════════

/**
 * Every rule, in a fixed order so results are deterministic.
 *
 * One rule per relation type, and the engine never switches on `changeType` — it asks each
 * rule whether it `supports()` the pair. Adding a relation type means adding a class here;
 * it does not mean editing the engine.
 */
export function defaultImpactRules(): ImpactPropagationRule[] {
  return [new ImportImpactRule(), new PackageImpactRule(), new HttpImpactRule()];
}

/**
 * The propagation matrix, rendered from the rules themselves.
 *
 * Pinned by test, and published on the bounds endpoint, so the audit's table cannot drift
 * away from the code that implements it: this is generated by asking every rule about
 * every (change type, relation type) pair rather than transcribed.
 */
export interface ImpactPropagationMatrixEntry {
  changeType: string;
  relationType: string;
  storedDirection: string;
  propagationDirection: string | null;
  allowed: boolean;
  rule: string | null;
}

export function impactPropagationMatrix(
  changeTypes: readonly string[],
  relationTypes: readonly string[],
): ImpactPropagationMatrixEntry[] {
  const rules = defaultImpactRules();
  const out: ImpactPropagationMatrixEntry[] = [];
  for (const changeType of changeTypes) {
    for (const relationType of relationTypes) {
      const rule = rules.find(
        (r) =>
          r.relationType === relationType &&
          r.supports(
            { workspaceId: "ws", repositoryId: "repo", changeType } as ChangeDescriptor,
            probeRelation(relationType),
          ),
      );
      out.push({
        changeType,
        relationType,
        storedDirection: STORED_DIRECTION[relationType] ?? "source → target",
        propagationDirection: rule ? "target → source (against the stored arrow)" : null,
        allowed: Boolean(rule),
        rule: rule?.name ?? null,
      });
    }
  }
  return out;
}

const STORED_DIRECTION: Record<string, string> = {
  package_dependency: "consumer → provider",
  import_dependency: "importer → provider",
  http_call: "client → server",
};

/** A minimal relation whose target is the changed repository, for matrix probing only. */
function probeRelation(relationType: string): VerifiedCrossRepositoryRelation {
  return {
    relationId: "rel-probe",
    workspaceId: "ws",
    type: relationType as VerifiedCrossRepositoryRelation["type"],
    source: { repositoryId: "repo-source", codeGraphId: "cg-source" },
    target: { repositoryId: "repo", codeGraphId: "cg-target" },
    evidence: [],
    confidence: 1,
    signals: [],
    resolver: "probe",
    status: "verified",
    createdAt: 0,
    updatedAt: 0,
    lastVerifiedAt: 0,
  };
}

/** Warnings every impact carries regardless of rule, folded in by the engine. */
export function baseWarningsFor(hops: number): ImpactWarning[] {
  return hops > 1 ? ["repository_granularity", "transitive_use_unproven"] : [];
}

/** Granularity can only get coarser along a chain. Used when folding steps. */
export function coarsestGranularity(values: ImpactGranularity[]): ImpactGranularity {
  if (values.includes("repository")) return "repository";
  if (values.includes("file")) return "file";
  return "symbol";
}
