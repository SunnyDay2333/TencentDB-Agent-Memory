/**
 * WorkspaceRelationGraph — the crossing edges, and nothing else.
 *
 *     CG-A            CG-B            CG-C
 *     internal        internal        internal      ← stay in the engine, untouched
 *       │               │               │
 *       └───────────────┼───────────────┘
 *                       ▼
 *              WorkspaceRelationGraph
 *                 A::x → B::y
 *                 B::z → C::w                       ← only this lives here
 *
 * The temptation this file exists to refuse is copying nodes. A workspace graph that
 * mirrored every symbol of every repository would be a second, always-slightly-wrong
 * copy of data the engine already owns, and it would have to be invalidated on every
 * re-index. Instead only the edges that no per-repository graph could possibly hold —
 * the ones that cross a boundary — are stored, and a query composes them with the local
 * graphs at read time.
 *
 * What this is NOT, and what Phase 2B does not ship: multi-hop traversal. A single edge
 * is a fact. A chain of edges is an inference, and one this layer has not yet earned the
 * right to make — the edges have different types, different confidences and different
 * meanings, so "A depends on B, B calls C, therefore A reaches C" is not sound without a
 * composition rule that does not exist yet. `neighbours()` deliberately answers one hop.
 */

import type {
  CrossRepositoryRelationType,
  VerifiedCrossRepositoryRelation,
} from "./types.js";

/** One repository as a node of the relation graph. */
export interface RelationGraphNode {
  repository_id: string;
  repository_name: string;
  /** Edges leaving this repository. */
  out_degree: number;
  /** Edges arriving at this repository. */
  in_degree: number;
}

/** One crossing edge, collapsed to the repository level for the overview. */
export interface RelationGraphEdge {
  source_repository_id: string;
  target_repository_id: string;
  type: CrossRepositoryRelationType;
  /** How many individual relations of this type connect the pair. */
  relation_count: number;
  /** Highest confidence among them. */
  max_confidence: number;
  /** Ids of the underlying relations, so every edge can be expanded to its evidence. */
  relation_ids: string[];
}

export interface WorkspaceRelationGraphView {
  workspace_id: string;
  nodes: RelationGraphNode[];
  edges: RelationGraphEdge[];
  /** Repositories in the workspace with no crossing edge at all. */
  isolated_repository_ids: string[];
  relation_count: number;
}

/**
 * Collapse relations into a repository-level overview.
 *
 * `nameFor` is passed in rather than looked up so this module stays pure: it turns
 * relations into a graph and touches no store.
 */
export function buildRelationGraphView(input: {
  workspaceId: string;
  relations: VerifiedCrossRepositoryRelation[];
  /** Every repository in the workspace, so isolated ones can be reported. */
  repositories: Array<{ repository_id: string; name: string }>;
}): WorkspaceRelationGraphView {
  const nameById = new Map(input.repositories.map((r) => [r.repository_id, r.name]));
  const nodes = new Map<string, RelationGraphNode>();
  const edges = new Map<string, RelationGraphEdge>();

  const node = (repositoryId: string): RelationGraphNode => {
    let existing = nodes.get(repositoryId);
    if (!existing) {
      existing = {
        repository_id: repositoryId,
        repository_name: nameById.get(repositoryId) ?? repositoryId,
        out_degree: 0,
        in_degree: 0,
      };
      nodes.set(repositoryId, existing);
    }
    return existing;
  };

  for (const relation of input.relations) {
    const sourceId = relation.source.repositoryId;
    const targetId = relation.target.repositoryId;
    node(sourceId).out_degree++;
    node(targetId).in_degree++;

    const key = `${sourceId}>${targetId}:${relation.type}`;
    const edge = edges.get(key);
    if (edge) {
      edge.relation_count++;
      edge.max_confidence = Math.max(edge.max_confidence, relation.confidence);
      edge.relation_ids.push(relation.relationId);
    } else {
      edges.set(key, {
        source_repository_id: sourceId,
        target_repository_id: targetId,
        type: relation.type,
        relation_count: 1,
        max_confidence: relation.confidence,
        relation_ids: [relation.relationId],
      });
    }
  }

  const connected = new Set(nodes.keys());
  const isolated = input.repositories
    .map((r) => r.repository_id)
    .filter((id) => !connected.has(id));

  // Deterministic ordering, so two identical rebuilds render identically.
  const sortedEdges = [...edges.values()].sort(
    (a, b) =>
      b.relation_count - a.relation_count ||
      a.source_repository_id.localeCompare(b.source_repository_id) ||
      a.target_repository_id.localeCompare(b.target_repository_id) ||
      a.type.localeCompare(b.type),
  );
  for (const edge of sortedEdges) edge.relation_ids.sort();

  return {
    workspace_id: input.workspaceId,
    nodes: [...nodes.values()].sort((a, b) => a.repository_id.localeCompare(b.repository_id)),
    edges: sortedEdges,
    isolated_repository_ids: isolated,
    relation_count: input.relations.length,
  };
}

/**
 * One hop from a repository, in either direction.
 *
 * Exactly one hop. See the module comment for why there is no `depth` parameter: adding
 * one would let a caller compose edges whose composition has no defined meaning yet.
 */
export function neighbours(
  relations: VerifiedCrossRepositoryRelation[],
  repositoryId: string,
): {
  outgoing: VerifiedCrossRepositoryRelation[];
  incoming: VerifiedCrossRepositoryRelation[];
} {
  return {
    outgoing: relations.filter((r) => r.source.repositoryId === repositoryId),
    incoming: relations.filter((r) => r.target.repositoryId === repositoryId),
  };
}
