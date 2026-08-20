/**
 * Path identity.
 *
 * A path id must survive things that legitimately change without changing the path.
 * The obvious implementation — hash the list of relation ids — does not, because a
 * relation id contains the code-graph id and replacing a Repository's CodeGraph asset
 * mints new relation ids for every edge that touches it (Phase 2B.5, P2 debt #5). Under
 * that scheme a workspace could re-index and every path id in every cached answer would
 * change, while nothing about the dependencies had.
 *
 * So the id is built from LOGICAL edge identities instead:
 *
 *     sourceRepositoryId > targetRepositoryId : relationType
 *
 * which is exactly the granularity a path speaks at. Two rebuilds that find the same
 * dependencies produce the same path ids even if every underlying relation id changed,
 * and a path through a different repository or a different relation type is a different
 * path.
 *
 * `semantic` is in the hash because a chain whose meaning changed is not the same
 * answer, even over identical repositories — if a composition rule is revised, the id
 * changes with it rather than silently carrying a stale meaning.
 *
 * WHAT IS DELIBERATELY NOT IN THE HASH: relation ids, code-graph ids, files, lines,
 * confidence and evidence. Those live in the returned path, where they are always
 * current, and none of them is part of what makes the path *this* path.
 *
 * The stability limit, stated plainly and repeated in the delivery report: the id is
 * stable across relation re-materialisation, and it is NOT a durable handle. Paths are
 * derived per query and are not stored, so an id cannot be used to re-fetch one.
 */

import { createHash } from "node:crypto";

import type { CrossRepositoryRelationType } from "../types.js";
import type { WorkspacePathSemantic } from "./types.js";

/** NUL, as in `relation-id.ts`: it cannot occur in an id or a type name. */
const SEPARATOR = "\u0000";

export const PATH_ID_PREFIX = "wpath-";
const HASH_LEN = 16;

export interface LogicalPathEdge {
  sourceRepositoryId: string;
  targetRepositoryId: string;
  relationType: CrossRepositoryRelationType;
}

/** `A>B:import_dependency` — the identity of one edge at path granularity. */
export function logicalEdgeKey(edge: LogicalPathEdge): string {
  return `${edge.sourceRepositoryId}>${edge.targetRepositoryId}:${edge.relationType}`;
}

export function workspacePathId(input: {
  workspaceId: string;
  semantic: WorkspacePathSemantic;
  edges: LogicalPathEdge[];
}): string {
  const canonical = [
    input.workspaceId,
    input.semantic,
    // The first source and the last target are implied by the chain, but naming them
    // explicitly keeps the canonical string readable in a debugger and costs nothing.
    input.edges[0]?.sourceRepositoryId ?? "",
    input.edges[input.edges.length - 1]?.targetRepositoryId ?? "",
    ...input.edges.map(logicalEdgeKey),
  ].join(SEPARATOR);
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return PATH_ID_PREFIX + digest.slice(0, HASH_LEN);
}

export function isWorkspacePathId(id: string): boolean {
  return new RegExp(`^${PATH_ID_PREFIX}[0-9a-f]{${HASH_LEN}}$`).test(id);
}
