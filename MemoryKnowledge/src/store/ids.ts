/**
 * Knowledge asset global ID generation.
 *
 * Contract (see knowledge-api.yaml):
 *   - LLM-Wiki             → `wiki-` + 8 chars [0-9a-z]
 *   - Code-Graph           → `cg-`   + 8 chars [0-9a-z]
 *   - Workspace            → `ws-`   + 8 chars [0-9a-z]
 *   - WorkspaceRepository  → `repo-` + 8 chars [0-9a-z]
 *
 * `ws-` / `repo-` replaced the prototype's `ws-` / `repo-`; the DB migration in
 * `db/client.ts` rewrites stored ids, so no code path accepts the old prefixes.
 *
 * Globally unique, immutable; 8-char base36 ≈ 36^8 ≈ 2.8e12 space.
 * Random collision handled by PK constraint + retry on insert.
 *
 * Every prefix stays inside `isValidIdSegment`'s whitelist (`A-Za-z0-9_-`) so the
 * ids remain safe path segments and safe `knowledge_id` route params.
 */

import { randomInt } from "node:crypto";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const RANDOM_LEN = 8;

export const WIKI_ID_PREFIX = "wiki-";
export const CODE_GRAPH_ID_PREFIX = "cg-";
export const WORKSPACE_ID_PREFIX = "ws-";
export const WORKSPACE_REPOSITORY_ID_PREFIX = "repo-";

/** Generate 8-char unbiased random base36 string. */
function randomSuffix(len = RANDOM_LEN): string {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += ALPHABET[randomInt(ALPHABET.length)];
  }
  return out;
}

export function genWikiId(): string {
  return WIKI_ID_PREFIX + randomSuffix();
}

export function genCodeGraphId(): string {
  return CODE_GRAPH_ID_PREFIX + randomSuffix();
}

export function genWorkspaceId(): string {
  return WORKSPACE_ID_PREFIX + randomSuffix();
}

export function genWorkspaceRepositoryId(): string {
  return WORKSPACE_REPOSITORY_ID_PREFIX + randomSuffix();
}

export function isWikiId(id: string): boolean {
  return new RegExp(`^${WIKI_ID_PREFIX}[0-9a-z]{${RANDOM_LEN}}$`).test(id);
}

export function isCodeGraphId(id: string): boolean {
  return new RegExp(`^${CODE_GRAPH_ID_PREFIX}[0-9a-z]{${RANDOM_LEN}}$`).test(id);
}

export function isWorkspaceId(id: string): boolean {
  return new RegExp(`^${WORKSPACE_ID_PREFIX}[0-9a-z]{${RANDOM_LEN}}$`).test(id);
}

export function isWorkspaceRepositoryId(id: string): boolean {
  return new RegExp(`^${WORKSPACE_REPOSITORY_ID_PREFIX}[0-9a-z]{${RANDOM_LEN}}$`).test(id);
}
