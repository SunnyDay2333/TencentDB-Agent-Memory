/**
 * PackageDependencyResolver — repository A declares a dependency on a package that
 * repository B publishes.
 *
 *     A/package.json  "dependencies": { "@company/auth-sdk": "^1.0.0" }
 *     B/package.json  "name": "@company/auth-sdk"
 *     ────────────────────────────────────────────────────────────────
 *     A ──PACKAGE_DEPENDENCY──▶ B
 *
 * The strongest relation this layer can produce, because neither side is inferred: both
 * are declarations, quoted verbatim with a file and a line. Nothing about symbols,
 * paths or similarity is involved.
 *
 * Endpoints are REPOSITORY-LEVEL on both sides. A manifest dependency says the two
 * repositories are wired together; it says nothing about which symbol is used. That is
 * `import_dependency`'s job, and conflating the two would put a symbol on an edge whose
 * evidence never mentioned one.
 */

import type {
  CrossRepositoryRelationResolver,
  RelationDiscoveryContext,
} from "../context.js";
import type { PackageIndex, ProvidedPackage, DependencyKind } from "../indexes/package-index.js";
import { providersOf } from "../indexes/package-index.js";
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

export const PACKAGE_RESOLVER_NAME = "package-resolver";

/**
 * Signal weights.
 *
 * `manifest_dependency_exact` alone clears the verification floor, and that is
 * intentional — an exact package-name match between two manifests IS the evidence. The
 * two smaller signals record how the dependency is declared so a consumer can tell a
 * shipped dependency from a build-time one, without changing whether it verifies.
 */
const WEIGHTS = {
  /** Dependency key equals the target's declared package name, character for character. */
  manifestDependencyExact: 0.8,
  /** Declared in `dependencies` — it ships, rather than being build-time only. */
  runtimeDependency: 0.15,
  /** A concrete version range rather than `*`. */
  versionRangePinned: 0.05,
} as const;

/** Sections whose dependency ships with the package. */
const RUNTIME_SECTIONS = new Set<DependencyKind>(["dependencies", "peerDependencies"]);

function repositoryEndpoint(repositoryId: string, codeGraphId: string): RelationEndpoint {
  return { repositoryId, codeGraphId };
}

export class PackageDependencyResolver implements CrossRepositoryRelationResolver {
  readonly type = "package_dependency" as const;
  readonly name = PACKAGE_RESOLVER_NAME;

  constructor(private readonly index: PackageIndex) {}

  async discover(context: RelationDiscoveryContext): Promise<RelationCandidate[]> {
    const candidates: RelationCandidate[] = [];

    for (const [repositoryId, declared] of this.index.dependenciesByRepository) {
      for (const dependency of declared) {
        const providers = providersOf(this.index, dependency.packageName, repositoryId);

        const source = repositoryEndpoint(repositoryId, dependency.codeGraphId);
        const base = {
          workspaceId: context.workspaceId,
          sourceRepositoryId: repositoryId,
          sourceCodeGraphId: dependency.codeGraphId,
          sourceNode: source,
          proposedType: this.type,
          resolver: this.name,
        };

        if (providers.length === 0) {
          // The overwhelmingly common case: an ordinary third-party dependency. Not
          // reported as a candidate at all — a workspace of ten repositories declares
          // hundreds of these and none of them is interesting.
          continue;
        }

        if (providers.length > 1) {
          // Two repositories publishing the same package name is a workspace
          // configuration problem, not a relation. Recorded so a rebuild can report it
          // rather than silently picking one.
          candidates.push({
            candidateId: candidateRelationId({
              workspaceId: context.workspaceId,
              type: this.type,
              source,
              discriminator: dependency.packageName,
            }),
            ...base,
            signals: [],
            confidence: 0,
            evidence: [],
            rejection: {
              reason: "ambiguous_target",
              detail: `${providers.length} repositories declare the package name "${dependency.packageName}"`,
              candidateRepositoryIds: providers.map((p) => p.repositoryId),
            },
          });
          continue;
        }

        const provider = providers[0];
        const target = repositoryEndpoint(provider.repositoryId, provider.codeGraphId);
        const signals = signalsFor(dependency.kind, dependency.versionRange);

        candidates.push({
          candidateId: candidateRelationId({
            workspaceId: context.workspaceId,
            type: this.type,
            source,
            target,
            discriminator: dependency.packageName,
          }),
          ...base,
          targetRepositoryId: provider.repositoryId,
          targetCodeGraphId: provider.codeGraphId,
          targetNode: target,
          signals,
          confidence: computeConfidence(signals),
          evidence: evidenceFor(dependency, provider),
        });
      }
    }

    return candidates;
  }

  /**
   * Verification here is a re-check, not a second investigation: discovery already had
   * both manifests in hand. It exists so the promotion rule lives in exactly one place
   * for every resolver, and so the required-signal check is explicit rather than
   * implied by discovery's control flow.
   */
  async verify(
    candidate: RelationCandidate,
    context: RelationDiscoveryContext,
  ): Promise<VerifiedCrossRepositoryRelation | null> {
    if (candidate.rejection) return null;
    if (!candidate.targetNode || !candidate.sourceNode) return null;
    if (candidate.sourceRepositoryId === candidate.targetRepositoryId) return null;

    // The one signal that is not optional. Without it there is no relation, whatever
    // the other weights add up to.
    const hasExactMatch = candidate.signals.some((s) => s.type === "manifest_dependency_exact");
    if (!hasExactMatch) return null;

    const confidence = computeConfidence(candidate.signals);
    if (confidence < VERIFY_MIN_CONFIDENCE) return null;
    if (candidate.evidence.length === 0) return null;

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

function signalsFor(kind: DependencyKind, versionRange: string): RelationSignal[] {
  const signals: RelationSignal[] = [
    {
      type: "manifest_dependency_exact",
      weight: WEIGHTS.manifestDependencyExact,
      description: "a dependency key in the source manifest equals the target package's declared name",
    },
  ];
  if (RUNTIME_SECTIONS.has(kind)) {
    signals.push({
      type: "runtime_dependency",
      weight: WEIGHTS.runtimeDependency,
      description: `declared in "${kind}" — the dependency ships rather than being build-time only`,
    });
  }
  if (versionRange && versionRange !== "*" && versionRange !== "latest") {
    signals.push({
      type: "version_range_pinned",
      weight: WEIGHTS.versionRangePinned,
      description: `version range "${versionRange}"`,
    });
  }
  return signals;
}

function evidenceFor(
  dependency: {
    repositoryId: string;
    codeGraphId: string;
    packageName: string;
    versionRange: string;
    kind: DependencyKind;
    manifestPath: string;
    line?: number;
    snippet?: string;
  },
  provider: ProvidedPackage,
): RelationEvidence[] {
  return [
    {
      kind: "package_manifest_dependency",
      repositoryId: dependency.repositoryId,
      codeGraphId: dependency.codeGraphId,
      file: dependency.manifestPath,
      ...(dependency.line !== undefined ? { line: dependency.line } : {}),
      ...(dependency.snippet !== undefined ? { snippet: dependency.snippet } : {}),
      metadata: {
        dependency_name: dependency.packageName,
        dependency_section: dependency.kind,
        version_range: dependency.versionRange,
      },
    },
    {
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
    },
  ];
}
