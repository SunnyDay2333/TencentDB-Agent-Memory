/**
 * Impact identity.
 *
 * Same reasoning as `path-id.ts`, with one addition: an impact is not only a chain, it is
 * a chain **plus the change that travelled it**. Two different changes can propagate along
 * exactly the same relations and be different answers — `symbol_removed` on `verify` and
 * `symbol_removed` on `sign` reach the same repository over the same import edges, and
 * conflating them would let a cache serve one for the other.
 *
 * So the canonical string is:
 *
 *     workspace ¦ level ¦ change identity ¦ propagation chain
 *
 * where the propagation chain uses LOGICAL step identities
 * (`fromRepository>toRepository:relationType`) rather than relation ids, so it survives the
 * relation-id churn a CodeGraph recreation causes (Phase 2B.5 P2 #5), and where the chain
 * is written in PROPAGATION order — the reverse of the stored arrows.
 *
 * `level` is in the hash because a chain that degraded from `direct` to `potential` is a
 * different answer about the same repositories, and an id that ignored it would carry a
 * stale claim forward.
 *
 * WHAT IS DELIBERATELY NOT IN THE HASH: relation ids, code-graph ids, files, lines,
 * confidence, evidence and the free-text `description`. Those live in the returned result
 * where they are always current, and none of them makes the impact *this* impact.
 * `description` in particular is never parsed anywhere in this layer, so letting it change
 * the id would mean two identical analyses differing because someone reworded a comment.
 *
 * The stability limit, same as a path id: stable across relation re-materialisation, and
 * NOT a durable handle. Impacts are derived per query and never stored, so an id cannot be
 * used to re-fetch one.
 */

import { createHash } from "node:crypto";

import type { ChangeDescriptor, ImpactLevel, ImpactStep } from "./types.js";

/** NUL, as in `relation-id.ts` and `path-id.ts`: it cannot occur in an id or a type name. */
const SEPARATOR = "\u0000";

export const IMPACT_ID_PREFIX = "wimpact-";
const HASH_LEN = 16;

/** `A>B:import_dependency` — one hop's identity, in propagation order. */
export function logicalStepKey(step: {
  from: { repositoryId: string };
  to: { repositoryId: string };
  relationType: string;
}): string {
  return `${step.from.repositoryId}>${step.to.repositoryId}:${step.relationType}`;
}

/**
 * The part of a change that makes it a distinct question.
 *
 * Only the fields the propagation rules actually match on. Adding `description` here would
 * be a bug, not extra rigour.
 */
export function changeIdentity(change: ChangeDescriptor): string {
  return [
    change.repositoryId,
    change.changeType,
    change.qualifiedName ?? change.symbol ?? "",
    change.httpMethod ?? "",
    change.httpPath ?? "",
    change.packageName ?? "",
    change.file ?? "",
  ].join(SEPARATOR);
}

export function impactId(input: {
  workspaceId: string;
  change: ChangeDescriptor;
  steps: ImpactStep[];
  level: ImpactLevel;
}): string {
  const canonical = [
    input.workspaceId,
    input.level,
    changeIdentity(input.change),
    // The first `from` and the last `to` are implied by the chain, but naming them keeps
    // the canonical string readable in a debugger and costs nothing.
    input.steps[0]?.from.repositoryId ?? "",
    input.steps[input.steps.length - 1]?.to.repositoryId ?? "",
    ...input.steps.map(logicalStepKey),
  ].join(SEPARATOR);
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return IMPACT_ID_PREFIX + digest.slice(0, HASH_LEN);
}

export function isImpactId(id: string): boolean {
  return new RegExp(`^${IMPACT_ID_PREFIX}[0-9a-f]{${HASH_LEN}}$`).test(id);
}
