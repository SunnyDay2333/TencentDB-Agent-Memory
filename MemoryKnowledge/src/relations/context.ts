/**
 * What a resolver is allowed to see, and the contract it implements.
 *
 * A resolver gets a `RelationDiscoveryContext` and nothing else. It has no store, no
 * HTTP client, no LLM and no way to reach a repository outside the workspace it was
 * handed. That is the tenancy guarantee expressed as a type: a resolver *cannot*
 * produce an edge into another workspace, because it never learns that one exists.
 */

import type { CodeGraphNode, CodeGraphNodeKind } from "../engines/code/index.js";
import type { WorkspaceRepositoryRow } from "../store/types.js";
import type { RelationCandidate, VerifiedCrossRepositoryRelation, CrossRepositoryRelationType } from "./types.js";

/**
 * One repository's readable code graph.
 *
 * Deliberately narrower than `CodeGraphInstance`: enumerate nodes, list indexed files,
 * read one of those files. No search, no traversal, no write. A resolver that wanted
 * more would be doing retrieval, which is not this layer's job.
 */
export interface CodeGraphHandle {
  repositoryId: string;
  repositoryName: string;
  codeGraphId: string;
  /** Repository the graph was built from, for evidence attribution. */
  repoName: string;
  repoUrl: string;

  /** Every node of one kind, already capped by the loader. */
  nodesOfKind(kind: CodeGraphNodeKind): CodeGraphNode[];

  /** Repository-relative paths the graph indexed. Capped. */
  indexedFiles(): string[];

  /**
   * Read a file from the checkout.
   *
   * Returns null for anything the graph did not index, anything outside the checkout,
   * and anything over the size cap. The first of those is the important one: it means
   * a resolver can only ever read files the engine already chose to look at, so this
   * can never become an arbitrary-file-read primitive.
   */
  readIndexedFile(relativePath: string): string | null;

  /**
   * Read a manifest that the graph does NOT index — `package.json` and friends.
   *
   * Separate from `readIndexedFile` on purpose: this one bypasses the indexed-files
   * check, so it is restricted to an explicit allowlist of manifest basenames and to
   * paths that stay inside the checkout. Nothing else in this layer may read outside
   * the index.
   */
  readManifest(relativePath: string): string | null;
}

/** A repository in the workspace, with the graphs bound to it. */
export interface RelationRepository {
  repository: WorkspaceRepositoryRow;
  /** Empty when the repository binds no code graph, or none of them could be opened. */
  graphs: CodeGraphHandle[];
}

/**
 * Everything discovery may look at.
 *
 * `repositories` contains only repositories whose graphs LOADED. A repository whose
 * graph failed is absent here and listed in the rebuild report instead — a resolver
 * must never see a half-present repository and conclude a dependency is gone.
 */
export interface RelationDiscoveryContext {
  serviceId: string;
  teamId: string;
  workspaceId: string;

  repositories: RelationRepository[];

  /** `codeGraphId` → handle, for the resolvers that need direct lookup. */
  graphsByCodeGraphId: Map<string, CodeGraphHandle>;

  /** Wall clock, injected so tests are deterministic. */
  now: () => number;
}

/**
 * One relation type, one resolver.
 *
 * `discover` proposes; `verify` confirms. They are separate methods rather than one
 * because they answer different questions and fail differently: discovery is a cheap
 * sweep over indexes and is allowed to be generous, verification is the gate that
 * decides what the service will state as fact and must be stingy.
 *
 * A resolver returning `null` from `verify` is the NORMAL outcome for an ambiguous or
 * under-evidenced candidate. It is not an error and must not be logged as one.
 */
export interface CrossRepositoryRelationResolver {
  readonly type: CrossRepositoryRelationType;
  /** Stable name recorded as `resolver` on every candidate and relation. */
  readonly name: string;

  discover(context: RelationDiscoveryContext): Promise<RelationCandidate[]>;

  verify(
    candidate: RelationCandidate,
    context: RelationDiscoveryContext,
  ): Promise<VerifiedCrossRepositoryRelation | null>;
}
