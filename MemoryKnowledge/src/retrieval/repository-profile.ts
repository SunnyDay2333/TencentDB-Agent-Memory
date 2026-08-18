/**
 * RepositoryProfile — the routing document behind "which repositories should this
 * query be sent to?".
 *
 * Deliberately NOT a second knowledge base. A profile holds identity and topical
 * signals only:
 *
 *     repository name + description + tags
 *   + bound wiki names
 *   + wiki page titles (lightweight metadata)
 *
 * Never wiki page bodies. Copying content in would double the index, double the
 * staleness surface, and turn a router into a worse version of the thing it routes to.
 * Everything is capped by server config so a repository with a 2000-page wiki cannot
 * grow an unbounded profile.
 *
 * Generation is fully deterministic — no LLM. Two identical repositories always
 * produce the same profile, which is what makes routing reproducible and testable.
 */

import type { RepositoryProfileConfig } from "./config.js";

export interface RepositoryProfile {
  repositoryId: string;
  serviceId: string;
  teamId: string;
  name: string;
  description?: string;
  tags: string[];
  repositoryUrl?: string;
  defaultBranch?: string;

  /** Names of the wikis bound to this repository. */
  wikiTitles: string[];
  /** Page titles from those wikis — routing hints, not content. */
  wikiPageHints: string[];

  /** Everything above, flattened for lexical retrieval. Capped. */
  searchText: string;

  updatedAt: number;
}

/** The inputs a profile is built from. All of it is metadata the service already has. */
export interface RepositoryProfileInput {
  repositoryId: string;
  serviceId: string;
  teamId: string;
  name: string;
  description?: string | null;
  tags?: string[];
  repositoryUrls?: string[];
  defaultBranch?: string | null;
  /** Bound wiki names, in binding order. */
  wikiNames?: string[];
  /** Page titles harvested from the bound wikis, in engine order. */
  wikiPageTitles?: string[];
  /** Injected so profile generation is not wall-clock dependent in tests. */
  now?: number;
}

/** Trim, drop empties, de-duplicate case-insensitively, cap. Order is preserved. */
function normalizeList(values: readonly string[] | undefined, max: number): string[] {
  if (!values || max <= 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Build the flat `searchText`.
 *
 * Sections are emitted strongest-signal-first (name, tags, description, wiki names,
 * page titles) so that when the character cap truncates, it truncates the weakest
 * signal. Truncation happens on a section boundary where possible, so the text never
 * ends mid-token in a way that would produce a junk FTS token.
 */
function buildSearchText(parts: readonly string[], maxChars: number): string {
  const out: string[] = [];
  let used = 0;
  for (const part of parts) {
    const piece = part.trim();
    if (!piece) continue;
    const cost = piece.length + (out.length > 0 ? 1 : 0);
    if (used + cost > maxChars) {
      // Room for a partial section? Take it, cut on the last whitespace so the tail
      // is a whole word rather than a fragment.
      const remaining = maxChars - used - (out.length > 0 ? 1 : 0);
      if (remaining > 20) {
        const head = piece.slice(0, remaining);
        const cut = head.lastIndexOf(" ");
        out.push(cut > remaining / 2 ? head.slice(0, cut) : head);
      }
      break;
    }
    out.push(piece);
    used += cost;
  }
  return out.join("\n");
}

/**
 * Build a profile from repository metadata + its bound wikis.
 *
 * `repositoryUrl` collapses the stored URL list to its first entry: the profile needs
 * one canonical location to show, and the full list stays on the repository row.
 */
export function buildRepositoryProfile(
  input: RepositoryProfileInput,
  config: RepositoryProfileConfig,
): RepositoryProfile {
  const tags = normalizeList(input.tags, 50);
  const wikiTitles = normalizeList(input.wikiNames, config.maxWikiTitles);
  const wikiPageHints = normalizeList(input.wikiPageTitles, config.maxPageHints);
  const description = input.description?.trim() || undefined;
  const repositoryUrl = input.repositoryUrls?.find((u) => u.trim())?.trim();
  const defaultBranch = input.defaultBranch?.trim() || undefined;

  const searchText = buildSearchText(
    [
      input.name,
      tags.join(" "),
      description ?? "",
      wikiTitles.join(" "),
      wikiPageHints.join(" "),
    ],
    config.maxSearchTextChars,
  );

  return {
    repositoryId: input.repositoryId,
    serviceId: input.serviceId,
    teamId: input.teamId,
    name: input.name,
    ...(description !== undefined ? { description } : {}),
    tags,
    ...(repositoryUrl !== undefined ? { repositoryUrl } : {}),
    ...(defaultBranch !== undefined ? { defaultBranch } : {}),
    wikiTitles,
    wikiPageHints,
    searchText,
    updatedAt: input.now ?? Date.now(),
  };
}

/** Field names the router can attribute a match to. Ordered strongest-first. */
export const PROFILE_MATCH_FIELDS = ["name", "tags", "description", "wiki"] as const;
export type ProfileMatchField = (typeof PROFILE_MATCH_FIELDS)[number];

/** The four texts the FTS index stores, one per weightable column. */
export function profileFieldTexts(profile: RepositoryProfile): Record<ProfileMatchField, string> {
  return {
    name: profile.name,
    tags: profile.tags.join(" "),
    description: profile.description ?? "",
    wiki: [...profile.wikiTitles, ...profile.wikiPageHints].join(" "),
  };
}
