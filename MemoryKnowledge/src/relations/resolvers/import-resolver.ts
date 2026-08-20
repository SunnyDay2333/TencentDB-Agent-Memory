/**
 * ImportRelationResolver — a source file in repository A imports a package that
 * repository B publishes.
 *
 *     A/src/auth.ts   import { verify } from "@company/auth-sdk"
 *     B/package.json  "name": "@company/auth-sdk"
 *     B/src/verify.ts export function verify(…)
 *     ─────────────────────────────────────────────────────────
 *     A::src/auth.ts ──IMPORT_DEPENDENCY──▶ B::verify
 *
 * Where `package_dependency` says the two repositories are wired together,
 * this says WHERE in A that wiring is used, and — when the evidence allows it —
 * WHICH symbol in B it lands on.
 *
 * The two rules that keep it honest:
 *
 *   1. The target repository comes from the PACKAGE NAME, never from a symbol name.
 *      `verify` alone would match half the workspace; `@company/auth-sdk` matches
 *      exactly one manifest or the candidate is dropped as ambiguous.
 *
 *   2. The target symbol is only attached when the target repository exports exactly
 *      one thing by that name. Two candidates means the evidence does not determine a
 *      symbol, so the edge stays at repository level. Guessing here would be the
 *      classic same-name false edge, arrived at by a longer route.
 *
 * A default import (`import sdk from "…"`) or a namespace import (`import * as sdk`)
 * names no export, so it always produces a repository-level edge. That is the accurate
 * answer, not a limitation to be worked around. A CommonJS `var sdk = require("…")` is
 * the same shape and is read the same way — see `module-reference.ts` for why both
 * spellings had to be supported before this resolver found anything on real code.
 */

import type { CodeGraphHandle, CrossRepositoryRelationResolver, RelationDiscoveryContext } from "../context.js";
import type { PackageIndex, ProvidedPackage } from "../indexes/package-index.js";
import { packageNameFromSpecifier, providersOf } from "../indexes/package-index.js";
import type { ExportedSymbol, WorkspaceSymbolIndex } from "../indexes/symbol-index.js";
import { exportedSymbols, isTestFile, uniqueExportedSymbol } from "../indexes/symbol-index.js";
import { moduleReferences, type ModuleReference } from "../module-reference.js";
import { candidateRelationId, relationId } from "../relation-id.js";
import {
  computeConfidence,
  VERIFY_MIN_CONFIDENCE,
  type RelationCandidate,
  type RelationEndpoint,
  type RelationEvidence,
  type RelationSignal,
  type VerifiedCrossRepositoryRelation,
} from "../types.js";

export const IMPORT_RESOLVER_NAME = "import-resolver";

/**
 * Signal weights.
 *
 * The two required signals together reach 0.75, above the verification floor: a real
 * import statement naming a package that exactly one repository in the workspace
 * publishes is sufficient evidence on its own. Manifest backing and a uniquely resolved
 * symbol are corroboration that raises confidence, not preconditions.
 */
const WEIGHTS = {
  /** An `import` node exists whose specifier resolves to a package name. */
  importStatement: 0.55,
  /** Exactly one repository in this workspace publishes that package name. */
  packageProvidedInWorkspace: 0.2,
  /** The source repository's own manifest also declares the dependency. */
  manifestDependencyBacked: 0.15,
  /** The imported binding resolves to exactly one exported symbol in the target. */
  exportedSymbolUnique: 0.1,
} as const;

const REQUIRED_SIGNALS = ["import_statement", "package_provided_in_workspace"] as const;

/** Truncate a statement for evidence: enough to read, not enough to be a payload. */
const SNIPPET_MAX = 240;

function snippetOf(reference: ModuleReference): string {
  const raw = reference.statement.replace(/\s+/g, " ").trim();
  return raw.length > SNIPPET_MAX ? `${raw.slice(0, SNIPPET_MAX)}…` : raw;
}

export class ImportRelationResolver implements CrossRepositoryRelationResolver {
  readonly type = "import_dependency" as const;
  readonly name = IMPORT_RESOLVER_NAME;

  constructor(
    private readonly packageIndex: PackageIndex,
    private readonly symbolIndex: WorkspaceSymbolIndex,
  ) {}

  async discover(context: RelationDiscoveryContext): Promise<RelationCandidate[]> {
    const candidates: RelationCandidate[] = [];

    for (const repo of context.repositories) {
      const repositoryId = repo.repository.repository_id;
      // Which packages this repository's own manifests declare — the corroborating
      // signal. A Set because only membership matters.
      const declared = new Set(
        (this.packageIndex.dependenciesByRepository.get(repositoryId) ?? []).map(
          (d) => d.packageName,
        ),
      );

      for (const handle of repo.graphs) {
        for (const reference of moduleReferences(handle)) {
          candidates.push(...this.candidatesForImport(context, handle, reference, declared));
        }
      }
    }

    return candidates;
  }

  private candidatesForImport(
    context: RelationDiscoveryContext,
    handle: CodeGraphHandle,
    reference: ModuleReference,
    declaredPackages: Set<string>,
  ): RelationCandidate[] {
    const packageName = packageNameFromSpecifier(reference.specifier);
    // Relative and builtin specifiers are internal to the repository by construction.
    if (!packageName) return [];

    const providers = providersOf(this.packageIndex, packageName, handle.repositoryId);
    // No repository in this workspace publishes it — an ordinary third-party import.
    if (providers.length === 0) return [];

    const source: RelationEndpoint = {
      repositoryId: handle.repositoryId,
      codeGraphId: handle.codeGraphId,
      file: reference.file,
      ...(reference.line !== undefined ? { line: reference.line } : {}),
      ...(reference.endLine !== undefined ? { endLine: reference.endLine } : {}),
    };

    const base = {
      workspaceId: context.workspaceId,
      sourceRepositoryId: handle.repositoryId,
      sourceCodeGraphId: handle.codeGraphId,
      sourceNode: source,
      proposedType: this.type,
      resolver: this.name,
    };

    if (providers.length > 1) {
      return [
        {
          candidateId: candidateRelationId({
            workspaceId: context.workspaceId,
            type: this.type,
            source,
            discriminator: packageName,
          }),
          ...base,
          signals: [],
          confidence: 0,
          evidence: [],
          rejection: {
            reason: "ambiguous_target",
            detail: `${providers.length} repositories publish "${packageName}"`,
            candidateRepositoryIds: providers.map((p) => p.repositoryId),
          },
        },
      ];
    }

    const provider = providers[0];
    const importEvidence = this.importEvidence(handle, reference, packageName);
    const manifestBacked = declaredPackages.has(packageName);

    const out: RelationCandidate[] = [];

    // ── Symbol-level: one candidate per binding that resolves uniquely ──
    for (const binding of reference.named) {
      const symbol = uniqueExportedSymbol(this.symbolIndex, provider.repositoryId, binding.imported);
      if (!symbol) continue;

      const target: RelationEndpoint = {
        repositoryId: symbol.repositoryId,
        codeGraphId: symbol.codeGraphId,
        symbol: symbol.name,
        ...(symbol.qualifiedName !== undefined ? { qualifiedName: symbol.qualifiedName } : {}),
        file: symbol.file,
        ...(symbol.line !== undefined ? { line: symbol.line } : {}),
        ...(symbol.endLine !== undefined ? { endLine: symbol.endLine } : {}),
      };
      const signals = this.signals({ manifestBacked, symbolResolved: true, packageName, binding: binding.imported });

      out.push({
        candidateId: candidateRelationId({
          workspaceId: context.workspaceId,
          type: this.type,
          source,
          target,
          discriminator: binding.imported,
        }),
        ...base,
        targetRepositoryId: provider.repositoryId,
        targetCodeGraphId: provider.codeGraphId,
        targetNode: target,
        signals,
        confidence: computeConfidence(signals),
        evidence: [
          ...importEvidence,
          this.symbolEvidence(symbol, binding.imported),
          this.manifestEvidence(provider),
        ],
      });
    }

    // ── Repository-level fallback ──
    // Emitted when NO binding resolved to a symbol: a default import, a namespace
    // import, a side-effect import, or named bindings the target does not export by
    // that name (a re-export barrel the engine did not attribute). The dependency is
    // still real and still evidenced; only its landing symbol is undetermined.
    if (out.length === 0) {
      const target: RelationEndpoint = {
        repositoryId: provider.repositoryId,
        codeGraphId: provider.codeGraphId,
      };
      const signals = this.signals({ manifestBacked, symbolResolved: false, packageName });

      // Why no symbol is attached, recorded on the evidence rather than dropped. An
      // answer that is vaguer than the one next to it should say why it is vaguer.
      const unresolvedForm = describeUnresolved(reference, (name) =>
        exportedSymbols(this.symbolIndex, provider.repositoryId, name).length,
      );
      const evidence = [...importEvidence, this.manifestEvidence(provider)];
      evidence[0] = {
        ...evidence[0],
        metadata: { ...evidence[0].metadata, symbol_target: unresolvedForm },
      };

      out.push({
        candidateId: candidateRelationId({
          workspaceId: context.workspaceId,
          type: this.type,
          source,
          target,
          discriminator: packageName,
        }),
        ...base,
        targetRepositoryId: provider.repositoryId,
        targetCodeGraphId: provider.codeGraphId,
        targetNode: target,
        signals,
        confidence: computeConfidence(signals),
        evidence,
      });
    }

    return out;
  }

  private signals(input: {
    manifestBacked: boolean;
    symbolResolved: boolean;
    packageName: string;
    binding?: string;
  }): RelationSignal[] {
    const signals: RelationSignal[] = [
      {
        type: "import_statement",
        weight: WEIGHTS.importStatement,
        description: `an import statement names "${input.packageName}"`,
      },
      {
        type: "package_provided_in_workspace",
        weight: WEIGHTS.packageProvidedInWorkspace,
        description: `exactly one repository in this workspace publishes "${input.packageName}"`,
      },
    ];
    if (input.manifestBacked) {
      signals.push({
        type: "manifest_dependency_backed",
        weight: WEIGHTS.manifestDependencyBacked,
        description: "the importing repository's own manifest declares the dependency",
      });
    }
    if (input.symbolResolved && input.binding) {
      signals.push({
        type: "exported_symbol_unique",
        weight: WEIGHTS.exportedSymbolUnique,
        description: `the target exports exactly one symbol named "${input.binding}"`,
      });
    }
    return signals;
  }

  private importEvidence(
    handle: CodeGraphHandle,
    reference: ModuleReference,
    packageName: string,
  ): RelationEvidence[] {
    return [
      {
        kind: "import_statement",
        repositoryId: handle.repositoryId,
        codeGraphId: handle.codeGraphId,
        file: reference.file,
        ...(reference.line !== undefined ? { line: reference.line } : {}),
        ...(reference.endLine !== undefined ? { endLine: reference.endLine } : {}),
        snippet: snippetOf(reference),
        metadata: {
          specifier: reference.specifier,
          package_name: packageName,
          // Which spelling was read, and whether the snippet is the file's own text.
          // A reader checking a `commonjs_require` snippet against the source will find
          // the `var` / `const` keyword in front of it; saying so beats surprising them.
          reference_form: reference.form,
          statement_verbatim: reference.statementVerbatim,
          ...(reference.language !== undefined ? { language: reference.language } : {}),
          in_test_file: isTestFile(reference.file),
        },
      },
    ];
  }

  private symbolEvidence(symbol: ExportedSymbol, importedAs: string): RelationEvidence {
    return {
      kind: "exported_symbol_definition",
      repositoryId: symbol.repositoryId,
      codeGraphId: symbol.codeGraphId,
      file: symbol.file,
      ...(symbol.line !== undefined ? { line: symbol.line } : {}),
      ...(symbol.endLine !== undefined ? { endLine: symbol.endLine } : {}),
      snippet: symbol.signature ? `${symbol.name}${symbol.signature}` : symbol.name,
      metadata: {
        symbol: symbol.name,
        symbol_kind: symbol.kind,
        imported_name: importedAs,
        ...(symbol.qualifiedName !== undefined ? { qualified_name: symbol.qualifiedName } : {}),
      },
    };
  }

  private manifestEvidence(provider: ProvidedPackage): RelationEvidence {
    return {
      kind: "package_manifest_name",
      repositoryId: provider.repositoryId,
      codeGraphId: provider.codeGraphId,
      file: provider.manifestPath,
      ...(provider.nameLine !== undefined ? { line: provider.nameLine } : {}),
      ...(provider.snippet !== undefined ? { snippet: provider.snippet } : {}),
      metadata: {
        package_name: provider.packageName,
        ...(provider.version !== undefined ? { package_version: provider.version } : {}),
      },
    };
  }

  async verify(
    candidate: RelationCandidate,
    context: RelationDiscoveryContext,
  ): Promise<VerifiedCrossRepositoryRelation | null> {
    if (candidate.rejection) return null;
    if (!candidate.sourceNode || !candidate.targetNode) return null;
    if (candidate.sourceRepositoryId === candidate.targetRepositoryId) return null;

    const present = new Set(candidate.signals.map((s) => s.type));
    for (const required of REQUIRED_SIGNALS) {
      if (!present.has(required)) return null;
    }

    const confidence = computeConfidence(candidate.signals);
    if (confidence < VERIFY_MIN_CONFIDENCE) return null;
    // Every import relation must be able to show the import statement itself.
    if (!candidate.evidence.some((e) => e.kind === "import_statement")) return null;

    const now = context.now();
    return {
      relationId: relationId({
        workspaceId: context.workspaceId,
        type: this.type,
        source: candidate.sourceNode,
        target: candidate.targetNode,
      }),
      workspaceId: context.workspaceId,
      type: this.type,
      source: candidate.sourceNode,
      target: candidate.targetNode,
      evidence: candidate.evidence,
      signals: candidate.signals,
      confidence,
      resolver: this.name,
      status: "verified",
      createdAt: now,
      updatedAt: now,
      lastVerifiedAt: now,
    };
  }
}

/**
 * Why an import produced no symbol-level target. Diagnostic text, not a decision — the
 * relation is already established at repository level by the time this is called.
 */
function describeUnresolved(
  reference: ModuleReference,
  exportCount: (name: string) => number,
): string {
  if (reference.sideEffectOnly) return "side_effect_import_names_no_symbol";
  if (reference.named.length === 0) {
    if (reference.form === "commonjs_require") return "commonjs_require_names_no_symbol";
    if (reference.hasNamespace) return "namespace_import_names_no_symbol";
    if (reference.hasDefault) return "default_import_names_no_symbol";
    return "no_named_bindings_parsed";
  }
  const ambiguous = reference.named.filter((b) => exportCount(b.imported) > 1).map((b) => b.imported);
  if (ambiguous.length > 0) {
    return `ambiguous_in_target: ${ambiguous.join(", ")}`;
  }
  return `not_exported_by_target: ${reference.named.map((b) => b.imported).join(", ")}`;
}
