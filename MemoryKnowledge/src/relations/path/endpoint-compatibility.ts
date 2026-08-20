/**
 * EndpointCompatibilityEvaluator — may two adjacent relations meet at all, and how
 * closely?
 *
 * `left.target.repositoryId === right.source.repositoryId` is the MINIMUM condition, not
 * the answer. It says the two edges pass through the same repository; it says nothing
 * about whether they pass through the same part of it. A workspace where B is a shared
 * utility library will satisfy it for every pair of edges that touch B, which is exactly
 * the "same repository bridge" trap:
 *
 *     A --import--> B::symbolX          B::file2 --import--> C
 *
 * Both edges touch B. `symbolX` and `file2` may have nothing to do with each other.
 * The join is real at repository granularity and is NOT evidence of a symbol-level
 * chain, so this module reports the strength it can actually prove and lets the
 * composition rules decide what that strength licenses.
 *
 * Two traps this module exists to avoid, both established in the Stage A audit:
 *
 *   1. `http_call.target.symbol` is a ROUTE LABEL (`"GET /users/:id"`), not a code
 *      symbol. A generic `left.target.symbol === right.source.symbol` check would
 *      compare a route label with a function name and occasionally return true for
 *      reasons that mean nothing. Symbol comparison is therefore type-aware.
 *   2. File paths are code-graph-relative. A repository may bind more than one code
 *      graph, and two graphs of one repository share a repository id but not a file
 *      space. Any file or symbol comparison requires the same `codeGraphId` first.
 */

import type { CrossRepositoryRelationType, RelationEndpoint, VerifiedCrossRepositoryRelation } from "../types.js";
import type { EndpointLinkStrength } from "./types.js";

/**
 * Whether an endpoint's `symbol` field holds a real code symbol, for each (type, side).
 *
 * Read off the resolvers, not guessed:
 *   package_dependency  neither side carries a symbol at all
 *   import_dependency   source is a FILE (no symbol); target is a code symbol when the
 *                       binding resolved uniquely
 *   http_call           source is the enclosing code symbol of the call site; target is
 *                       a route label
 */
const TARGET_SYMBOL_IS_CODE_SYMBOL: Record<CrossRepositoryRelationType, boolean> = {
  package_dependency: false,
  import_dependency: true,
  http_call: false,
  rpc_call: false,
  grpc_call: false,
  event_relation: false,
  schema_relation: false,
};

const SOURCE_SYMBOL_IS_CODE_SYMBOL: Record<CrossRepositoryRelationType, boolean> = {
  package_dependency: false,
  import_dependency: false,
  http_call: true,
  rpc_call: false,
  grpc_call: false,
  event_relation: false,
  schema_relation: false,
};

/**
 * Does this relation type's TARGET endpoint hold a real code symbol?
 *
 * Exported because the path layer needs the same knowledge when it decides a
 * single-edge path's granularity, and two copies of this table would eventually
 * disagree. `http_call` answers false: its target symbol is a route label.
 */
export function targetSymbolIsCodeSymbol(type: CrossRepositoryRelationType): boolean {
  return TARGET_SYMBOL_IS_CODE_SYMBOL[type] ?? false;
}

/** Does this relation type's SOURCE endpoint hold a real code symbol? */
export function sourceSymbolIsCodeSymbol(type: CrossRepositoryRelationType): boolean {
  return SOURCE_SYMBOL_IS_CODE_SYMBOL[type] ?? false;
}

export interface EndpointCompatibility {
  /** False when the edges do not even meet at a repository. No join is possible. */
  compatible: boolean;

  strength: EndpointLinkStrength;

  /**
   * True when BOTH endpoints named a file in the same code graph and the files were
   * different — a genuinely weaker join than one where nothing finer was checkable,
   * because here the evidence was available and it did not agree.
   */
  filesDiffered: boolean;

  /** True when a file or symbol comparison was structurally impossible. */
  finerCheckUnavailable: boolean;

  /** Deterministic sentence quoting the fields that were compared. */
  reason: string;
}

function sameGraph(left: RelationEndpoint, right: RelationEndpoint): boolean {
  return left.codeGraphId === right.codeGraphId;
}

/**
 * Compare the meeting point of two adjacent relations.
 *
 * `left.target` and `right.source` are the two ends being joined: the repository the
 * left edge arrives at and the repository the right edge leaves from.
 */
export function evaluateEndpointCompatibility(
  left: VerifiedCrossRepositoryRelation,
  right: VerifiedCrossRepositoryRelation,
): EndpointCompatibility {
  const l = left.target;
  const r = right.source;

  if (l.repositoryId !== r.repositoryId) {
    return {
      compatible: false,
      strength: "repository",
      filesDiffered: false,
      finerCheckUnavailable: true,
      reason: `the left edge arrives at ${l.repositoryId} and the right edge leaves ${r.repositoryId}`,
    };
  }

  // ── Symbol level ──
  // Only reachable when both sides genuinely hold a code symbol. Today that is exactly
  // `import_dependency → http_call`: A imports symbol X from B, and X is the enclosing
  // symbol of B's outbound call. Anything else falls through by construction.
  const symbolComparable =
    TARGET_SYMBOL_IS_CODE_SYMBOL[left.type] &&
    SOURCE_SYMBOL_IS_CODE_SYMBOL[right.type] &&
    sameGraph(l, r);

  if (symbolComparable) {
    const leftSymbol = l.qualifiedName ?? l.symbol;
    const rightSymbol = r.qualifiedName ?? r.symbol;
    if (leftSymbol && rightSymbol && leftSymbol === rightSymbol) {
      return {
        compatible: true,
        strength: "symbol",
        filesDiffered: false,
        finerCheckUnavailable: false,
        reason: `both edges name the symbol "${leftSymbol}" in ${l.repositoryId}`,
      };
    }
  }

  // ── File level ──
  // The strongest evidence normally obtainable: the module that provides the left
  // edge's target is the module that carries the right edge's source. Module-level
  // co-location — NOT a call, and never described as one.
  const fileComparable = Boolean(l.file) && Boolean(r.file) && sameGraph(l, r);
  if (fileComparable) {
    if (l.file === r.file) {
      return {
        compatible: true,
        strength: "file",
        filesDiffered: false,
        finerCheckUnavailable: false,
        reason: `both edges meet in ${l.repositoryId}/${l.file}`,
      };
    }
    return {
      compatible: true,
      strength: "repository",
      filesDiffered: true,
      finerCheckUnavailable: false,
      reason: `both edges name a file in ${l.repositoryId} and they differ: "${l.file}" vs "${r.file}"`,
    };
  }

  // ── Repository level ──
  // Either the type cannot express a finer endpoint (`package_dependency` never can),
  // or this particular edge did not resolve one (an unresolved CommonJS import target).
  // Both are honest outcomes and neither is a defect: refusing to name a file is a
  // meaningful answer, and it is the common case on real code.
  return {
    compatible: true,
    strength: "repository",
    filesDiffered: false,
    finerCheckUnavailable: true,
    reason: missingSideReason(left.type, right.type, l, r),
  };
}

function missingSideReason(
  leftType: CrossRepositoryRelationType,
  rightType: CrossRepositoryRelationType,
  l: RelationEndpoint,
  r: RelationEndpoint,
): string {
  if (!sameGraph(l, r)) {
    return `both edges meet at ${l.repositoryId} through different code graphs (${l.codeGraphId} vs ${r.codeGraphId}), so files are not comparable`;
  }
  const missing: string[] = [];
  if (!l.file) missing.push(`the ${leftType} edge arriving names no file`);
  if (!r.file) missing.push(`the ${rightType} edge leaving names no file`);
  return `the join is repository-level at ${l.repositoryId}: ${missing.join(" and ")}`;
}
