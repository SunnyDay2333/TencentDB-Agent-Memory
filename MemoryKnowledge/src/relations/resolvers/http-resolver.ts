/**
 * HttpRelationResolver — a call site in repository A reaches a route served by
 * repository B.
 *
 *     A/src/server.ts  axios.get(`${USER_SERVICE}/users/${id}`)
 *     B                GET /users/:id        (route node, from the engine)
 *     ──────────────────────────────────────────────────────────
 *     A::handleLogin ──HTTP_CALL──▶ B::GET /users/:id
 *
 * This is the weakest of the three relation types and it is gated accordingly, because
 * its client half is reconstructed from text rather than read from the graph.
 *
 * THREE signals are required, all of them, with no confidence trade-off available:
 *
 *   http_client_call          a real call site was found
 *   http_route_definition     the target repository really serves that method and path
 *   service_target_identified something in the call NAMES the target repository
 *
 * The third is the one that matters. Without it, this is the forbidden inference:
 *
 *     Repo A: GET /users/:id      Repo B: GET /users/:id      → two services, no relation
 *
 * Path and method agreement is necessary and nowhere near sufficient; in a workspace
 * with two user services it is satisfied by both of them. A candidate that reaches a
 * route but cannot name its owner is recorded with `insufficient_evidence` and never
 * verified — which is a real answer, not a failure.
 *
 * Known limitation, recorded rather than papered over: path matching is EXACT on the
 * normalised path. A server that mounts its router under a prefix (`app.use("/api",
 * router)`) reports the unprefixed path, so a client calling `/api/users/1` will not
 * match. That produces false negatives, never false positives, which is the direction
 * this layer errs in on purpose.
 */

import type {
  CodeGraphHandle,
  CrossRepositoryRelationResolver,
  RelationDiscoveryContext,
} from "../context.js";
import type { HttpClientCall, HttpClientIndex } from "../indexes/http-client-index.js";
import type { PackageIndex } from "../indexes/package-index.js";
import { packageNameFromSpecifier, providersOf } from "../indexes/package-index.js";
import type { RouteEndpoint, RouteIndex } from "../indexes/route-index.js";
import { routesMatching } from "../indexes/route-index.js";
import { moduleReferences } from "../module-reference.js";
import { candidateRelationId, relationId } from "../relation-id.js";
import {
  buildRepositoryIdentity,
  matchIdentity,
  type IdentityMatch,
  type RepositoryIdentity,
} from "../service-identity.js";
import {
  computeConfidence,
  VERIFY_MIN_CONFIDENCE,
  type RelationCandidate,
  type RelationEndpoint,
  type RelationEvidence,
  type RelationSignal,
  type VerifiedCrossRepositoryRelation,
} from "../types.js";

export const HTTP_RESOLVER_NAME = "http-resolver";

/**
 * Signal weights.
 *
 * The three required signals sum to 0.85, clearing the floor. The optional two record
 * corroboration that makes an already-verified relation stronger, and — critically —
 * cannot rescue a candidate that is missing a required signal, because `verify` checks
 * membership before it checks the total.
 */
const WEIGHTS = {
  /** A call site was found and its URL parsed into a path. */
  httpClientCall: 0.2,
  /** The target serves this exact method and normalised path. */
  httpRouteDefinition: 0.35,
  /** A host, base identifier, env var or config field names the target repository. */
  serviceTargetIdentified: 0.3,
  /** The method was written in the call rather than assumed to be GET. */
  httpMethodExplicit: 0.1,
  /** Exactly one repository in the workspace serves this method and path. */
  uniqueRouteOwner: 0.05,
  /** The calling file's repository also imports a package the target publishes. */
  clientPackageImport: 0.1,
} as const;

const REQUIRED_SIGNALS = [
  "http_client_call",
  "http_route_definition",
  "service_target_identified",
] as const;

export class HttpRelationResolver implements CrossRepositoryRelationResolver {
  readonly type = "http_call" as const;
  readonly name = HTTP_RESOLVER_NAME;

  constructor(
    private readonly routeIndex: RouteIndex,
    private readonly clientIndex: HttpClientIndex,
    private readonly packageIndex: PackageIndex,
  ) {}

  async discover(context: RelationDiscoveryContext): Promise<RelationCandidate[]> {
    const identities = this.buildIdentities(context);
    const candidates: RelationCandidate[] = [];

    for (const [callerRepositoryId, calls] of this.clientIndex.byRepository) {
      // Packages the calling repository depends on that a workspace repository
      // publishes — a client SDK is corroboration that A talks to B.
      const sdkTargets = this.sdkTargetsFor(context, callerRepositoryId);

      for (const call of calls) {
        const routes = routesMatching(
          this.routeIndex,
          call.method,
          call.normalizedPath,
          callerRepositoryId,
        );
        if (routes.length === 0) continue;

        const candidate = this.candidateFor(context, identities, sdkTargets, call, routes);
        if (candidate) candidates.push(candidate);
      }
    }

    return candidates;
  }

  /** Identity token sets for every repository, built once per discovery run. */
  private buildIdentities(context: RelationDiscoveryContext): Map<string, RepositoryIdentity> {
    const out = new Map<string, RepositoryIdentity>();
    for (const repo of context.repositories) {
      const repositoryId = repo.repository.repository_id;
      const packageNames = (this.packageIndex.providedByRepository.get(repositoryId) ?? []).map(
        (p) => p.packageName,
      );
      out.set(
        repositoryId,
        buildRepositoryIdentity({
          repositoryId,
          repositoryName: repo.repository.name,
          repoNames: repo.graphs.map((g: CodeGraphHandle) => g.repoName).filter(Boolean),
          packageNames,
        }),
      );
    }
    return out;
  }

  /** Repositories the caller depends on by package — a weak corroborating signal. */
  private sdkTargetsFor(context: RelationDiscoveryContext, callerRepositoryId: string): Set<string> {
    const out = new Set<string>();
    const declared = this.packageIndex.dependenciesByRepository.get(callerRepositoryId) ?? [];
    for (const dependency of declared) {
      for (const provider of providersOf(this.packageIndex, dependency.packageName, callerRepositoryId)) {
        out.add(provider.repositoryId);
      }
    }
    // Imports count too — a repository can use a sibling package without declaring it.
    for (const repo of context.repositories) {
      if (repo.repository.repository_id !== callerRepositoryId) continue;
      for (const handle of repo.graphs) {
        for (const reference of moduleReferences(handle)) {
          const packageName = packageNameFromSpecifier(reference.specifier);
          if (!packageName) continue;
          for (const provider of providersOf(this.packageIndex, packageName, callerRepositoryId)) {
            out.add(provider.repositoryId);
          }
        }
      }
    }
    return out;
  }

  private candidateFor(
    context: RelationDiscoveryContext,
    identities: Map<string, RepositoryIdentity>,
    sdkTargets: Set<string>,
    call: HttpClientCall,
    routes: RouteEndpoint[],
  ): RelationCandidate | null {
    const source: RelationEndpoint = {
      repositoryId: call.repositoryId,
      codeGraphId: call.codeGraphId,
      ...(call.callerSymbol !== undefined ? { symbol: call.callerSymbol } : {}),
      ...(call.callerQualifiedName !== undefined ? { qualifiedName: call.callerQualifiedName } : {}),
      file: call.file,
      line: call.line,
    };

    const base = {
      workspaceId: context.workspaceId,
      sourceRepositoryId: call.repositoryId,
      sourceCodeGraphId: call.codeGraphId,
      sourceNode: source,
      proposedType: this.type,
      resolver: this.name,
    };
    const discriminator = `${call.method} ${call.normalizedPath} ${call.file}:${call.line}`;

    // ── Which of the matching route owners does the call actually name? ──
    const clues = [...call.baseExpressions, ...(call.literalHost ? [call.literalHost] : [])];
    const owners = [...new Set(routes.map((r) => r.repositoryId))];
    const identified: Array<{ repositoryId: string; match: IdentityMatch }> = [];
    for (const repositoryId of owners) {
      const identity = identities.get(repositoryId);
      if (!identity) continue;
      const match = matchIdentity(identity, clues);
      if (match) identified.push({ repositoryId, match });
    }

    if (identified.length === 0) {
      // The exact case §15 forbids: the path and method line up with one or more
      // services and nothing says which. Recorded so a rebuild can report how often it
      // happens, never promoted.
      return {
        candidateId: candidateRelationId({
          workspaceId: context.workspaceId,
          type: this.type,
          source,
          discriminator,
        }),
        ...base,
        signals: [],
        confidence: 0,
        evidence: [],
        rejection: {
          reason: "insufficient_evidence",
          detail:
            owners.length > 1
              ? `${owners.length} repositories serve ${call.method} ${call.normalizedPath} and the call names none of them`
              : `no host, base identifier or config field in the call names the repository serving ${call.method} ${call.normalizedPath}`,
          candidateRepositoryIds: owners,
        },
      };
    }

    if (identified.length > 1) {
      return {
        candidateId: candidateRelationId({
          workspaceId: context.workspaceId,
          type: this.type,
          source,
          discriminator,
        }),
        ...base,
        signals: [],
        confidence: 0,
        evidence: [],
        rejection: {
          reason: "ambiguous_target",
          detail: `the call names ${identified.length} repositories that all serve ${call.method} ${call.normalizedPath}`,
          candidateRepositoryIds: identified.map((i) => i.repositoryId),
        },
      };
    }

    const chosen = identified[0];
    const route = routes.find((r) => r.repositoryId === chosen.repositoryId)!;
    const target: RelationEndpoint = {
      repositoryId: route.repositoryId,
      codeGraphId: route.codeGraphId,
      symbol: route.label,
      // The endpoint as SERVED, not as declared. A handler written `/users/:id` inside a
      // router mounted at `/api` is reached at `/api/users/:id`, and that is the thing
      // the caller actually talked to; `rawPath` stays on the evidence for a reader
      // opening the handler file.
      qualifiedName: `${route.method} ${route.servedPath}`,
      file: route.file,
      ...(route.line !== undefined ? { line: route.line } : {}),
    };

    const signals = this.signals({
      methodExplicit: call.methodExplicit,
      uniqueOwner: owners.length === 1,
      sdkBacked: sdkTargets.has(route.repositoryId),
      match: chosen.match,
      route,
    });

    return {
      candidateId: candidateRelationId({
        workspaceId: context.workspaceId,
        type: this.type,
        source,
        target,
        discriminator,
      }),
      ...base,
      targetRepositoryId: route.repositoryId,
      targetCodeGraphId: route.codeGraphId,
      targetNode: target,
      signals,
      confidence: computeConfidence(signals),
      evidence: this.evidence(call, route, chosen.match),
    };
  }

  private signals(input: {
    methodExplicit: boolean;
    uniqueOwner: boolean;
    sdkBacked: boolean;
    match: IdentityMatch;
    route: RouteEndpoint;
  }): RelationSignal[] {
    const signals: RelationSignal[] = [
      {
        type: "http_client_call",
        weight: WEIGHTS.httpClientCall,
        description: "an outbound HTTP call site was found in the source",
      },
      {
        type: "http_route_definition",
        weight: WEIGHTS.httpRouteDefinition,
        description: input.route.mountPrefix
          ? `the target serves ${input.route.method} ${input.route.servedPath} (${input.route.rawPath} mounted at ${input.route.mountPrefix})`
          : `the target serves ${input.route.method} ${input.route.servedPath}`,
      },
      {
        type: "service_target_identified",
        weight: WEIGHTS.serviceTargetIdentified,
        description: `"${input.match.clue}" names "${input.match.matchedSpelling}" (tokens: ${input.match.tokens.join(", ")})`,
      },
    ];
    if (input.methodExplicit) {
      signals.push({
        type: "http_method_explicit",
        weight: WEIGHTS.httpMethodExplicit,
        description: "the HTTP method is written at the call site rather than assumed",
      });
    }
    if (input.uniqueOwner) {
      signals.push({
        type: "unique_route_owner",
        weight: WEIGHTS.uniqueRouteOwner,
        description: "exactly one repository in this workspace serves that method and path",
      });
    }
    if (input.sdkBacked) {
      signals.push({
        type: "client_package_import",
        weight: WEIGHTS.clientPackageImport,
        description: "the calling repository also depends on a package the target publishes",
      });
    }
    return signals;
  }

  private evidence(
    call: HttpClientCall,
    route: RouteEndpoint,
    match: IdentityMatch,
  ): RelationEvidence[] {
    return [
      {
        kind: "http_client_call",
        repositoryId: call.repositoryId,
        codeGraphId: call.codeGraphId,
        file: call.file,
        line: call.line,
        snippet: call.snippet,
        metadata: {
          client: call.client,
          method: call.method,
          method_explicit: call.methodExplicit,
          url_expression: call.urlExpression,
          normalized_path: call.normalizedPath,
          ...(call.literalHost ? { literal_host: call.literalHost } : {}),
          base_expressions: call.baseExpressions,
          ...(call.callerSymbol ? { caller_symbol: call.callerSymbol } : {}),
          target_identified_by: match.clue,
          target_identity_spelling: match.matchedSpelling,
        },
      },
      {
        kind: "http_route_definition",
        repositoryId: route.repositoryId,
        codeGraphId: route.codeGraphId,
        file: route.file,
        ...(route.line !== undefined ? { line: route.line } : {}),
        snippet: route.label,
        metadata: {
          method: route.method,
          raw_path: route.rawPath,
          served_path: route.servedPath,
          ...(route.mountPrefix ? { mount_prefix: route.mountPrefix } : {}),
          normalized_path: route.normalizedPath,
        },
      },
      // One evidence entry per `app.use(…)` that produced the prefix, so a composed path
      // is as checkable as a declared one: outermost mount first, each with its own file
      // and line.
      ...route.mountChain.map((mount) => ({
        kind: "http_route_mount",
        repositoryId: route.repositoryId,
        codeGraphId: route.codeGraphId,
        file: mount.file,
        ...(mount.line !== undefined ? { line: mount.line } : {}),
        snippet: mount.snippet,
        metadata: { mount_prefix: mount.prefix, mounted_route: `${route.method} ${route.rawPath}` },
      })),
    ];
  }

  async verify(
    candidate: RelationCandidate,
    context: RelationDiscoveryContext,
  ): Promise<VerifiedCrossRepositoryRelation | null> {
    if (candidate.rejection) return null;
    if (!candidate.sourceNode || !candidate.targetNode) return null;
    if (candidate.sourceRepositoryId === candidate.targetRepositoryId) return null;

    // Membership BEFORE arithmetic: no accumulation of optional signals can stand in
    // for a missing required one.
    const present = new Set(candidate.signals.map((s) => s.type));
    for (const required of REQUIRED_SIGNALS) {
      if (!present.has(required)) return null;
    }

    const confidence = computeConfidence(candidate.signals);
    if (confidence < VERIFY_MIN_CONFIDENCE) return null;

    // Both halves must be quotable: the call site and the route definition.
    const hasCall = candidate.evidence.some((e) => e.kind === "http_client_call");
    const hasRoute = candidate.evidence.some((e) => e.kind === "http_route_definition");
    if (!hasCall || !hasRoute) return null;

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
