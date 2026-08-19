/**
 * Persistence for RepositoryProfile: one readable row plus one FTS5 row per repository.
 *
 * Why two tables. `knowledge_repository_profile` is the source of truth an operator can
 * read and a test can assert against; `knowledge_repository_profile_fts` is a
 * write-only-by-this-module lexical index whose rows are always rebuilt from it. Keeping
 * them separate means a corrupt or schema-changed FTS index can be dropped and rebuilt
 * without touching profile data.
 *
 * Text is pre-tokenised with the wiki engine's `tokenize()` before it reaches FTS5, which
 * is what makes routing and wiki search agree on CJK bigrams, stop words and mixed
 * CJK/Latin tokens. There is exactly one tokenizer in this service; this module does not
 * add a second one.
 */

import { eq, and, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { knowledgeRepositoryProfile } from "../db/schema.js";
import { tokenize } from "../engines/wiki/index.js";
import {
  profileFieldTexts,
  type ProfileMatchField,
  type RepositoryProfile,
} from "./repository-profile.js";

/** One scored row out of the lexical index. */
export interface ProfileLexicalHit {
  repositoryId: string;
  /** Positive, larger = more relevant (raw bm25 is negated). */
  score: number;
}

export interface IRepositoryProfileStore {
  /** Insert or replace a profile and its lexical row. */
  upsert(profile: RepositoryProfile): void;
  get(serviceId: string, repositoryId: string): RepositoryProfile | null;
  /** Profiles for a set of repositories, service-scoped. Order follows `repositoryIds`. */
  getMany(serviceId: string, repositoryIds: string[]): RepositoryProfile[];
  /**
   * Drop a profile and its lexical row. Service-scoped: a caller can never delete
   * another tenant's profile by guessing a repository id. Safe to call for an
   * unknown id.
   */
  remove(serviceId: string, repositoryId: string): void;

  /**
   * Repository ids that already have a profile, across all tenants.
   *
   * Restart-time maintenance only: the backfill needs to know what is MISSING, and
   * asking once beats one existence query per repository. Ids are opaque and globally
   * unique, so returning them un-scoped leaks nothing an id holder does not already have.
   */
  listProfiledRepositoryIds(): Set<string>;
  /**
   * Lexical search restricted to `repositoryIds` (a Workspace's membership) AND to one
   * tenant. Returns at most `limit` hits, best first. An empty/unmatched query returns [].
   *
   * The `serviceId` filter is defence in depth: callers already pass ids that came out of
   * a service-scoped workspace expansion, but the FTS table carries no tenant column of
   * its own, so scoping is enforced here rather than trusted from above.
   */
  search(params: {
    serviceId: string;
    repositoryIds: string[];
    query: string;
    limit: number;
  }): ProfileLexicalHit[];
}

/**
 * bm25 column weights. Repository identity is the strongest routing signal, then the
 * curated tags, then the human description; wiki names and page titles are the broadest
 * and noisiest, so they rank lowest while still being able to carry a query on their own.
 */
const FTS_WEIGHTS: Record<ProfileMatchField, number> = {
  name: 8,
  tags: 5,
  description: 3,
  wiki: 1,
};

/** FTS5 `MATCH` expression: every query token, prefix-matched, OR-joined. */
export function buildMatchExpression(query: string): string | null {
  const tokens = tokenize(query);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" OR ");
}

function serialize(values: string[]): string {
  return JSON.stringify(values);
}

function parseList(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export class SqliteRepositoryProfileStore implements IRepositoryProfileStore {
  constructor(private readonly db: Db) {}

  /** The raw better-sqlite3 handle — FTS5 is not expressible through Drizzle. */
  private get raw(): import("better-sqlite3").Database {
    return (this.db as unknown as { $client: import("better-sqlite3").Database }).$client;
  }

  upsert(profile: RepositoryProfile): void {
    const values = {
      repositoryId: profile.repositoryId,
      serviceId: profile.serviceId,
      teamId: profile.teamId,
      name: profile.name,
      description: profile.description ?? null,
      tagsJson: serialize(profile.tags),
      repositoryUrl: profile.repositoryUrl ?? null,
      defaultBranch: profile.defaultBranch ?? null,
      wikiTitlesJson: serialize(profile.wikiTitles),
      wikiPageHintsJson: serialize(profile.wikiPageHints),
      searchText: profile.searchText,
      updatedAt: profile.updatedAt,
    };
    this.db
      .insert(knowledgeRepositoryProfile)
      .values(values)
      .onConflictDoUpdate({ target: knowledgeRepositoryProfile.repositoryId, set: values })
      .run();

    // FTS5 has no upsert: delete then insert, in one transaction with the row above's
    // effect already applied, so the index can never keep a stale duplicate.
    const texts = profileFieldTexts(profile);
    const tx = this.raw.transaction(() => {
      this.raw
        .prepare("DELETE FROM knowledge_repository_profile_fts WHERE repository_id = ?")
        .run(profile.repositoryId);
      this.raw
        .prepare(
          `INSERT INTO knowledge_repository_profile_fts
             (repository_id, name_tok, description_tok, tags_tok, wiki_tok)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          profile.repositoryId,
          tokenize(texts.name).join(" "),
          tokenize(texts.description).join(" "),
          tokenize(texts.tags).join(" "),
          tokenize(texts.wiki).join(" "),
        );
    });
    tx();
  }

  listProfiledRepositoryIds(): Set<string> {
    return new Set(
      this.db
        .select({ repositoryId: knowledgeRepositoryProfile.repositoryId })
        .from(knowledgeRepositoryProfile)
        .all()
        .map((r) => r.repositoryId),
    );
  }

  get(serviceId: string, repositoryId: string): RepositoryProfile | null {
    const row = this.db
      .select()
      .from(knowledgeRepositoryProfile)
      .where(
        and(
          eq(knowledgeRepositoryProfile.repositoryId, repositoryId),
          eq(knowledgeRepositoryProfile.serviceId, serviceId),
        ),
      )
      .get();
    return row ? mapProfile(row) : null;
  }

  getMany(serviceId: string, repositoryIds: string[]): RepositoryProfile[] {
    if (repositoryIds.length === 0) return [];
    const rows = this.db
      .select()
      .from(knowledgeRepositoryProfile)
      .where(
        and(
          eq(knowledgeRepositoryProfile.serviceId, serviceId),
          inArray(knowledgeRepositoryProfile.repositoryId, repositoryIds),
        ),
      )
      .all();
    const byId = new Map(rows.map((r) => [r.repositoryId, mapProfile(r)]));
    return repositoryIds.map((id) => byId.get(id)).filter((p): p is RepositoryProfile => !!p);
  }

  remove(serviceId: string, repositoryId: string): void {
    const result = this.db
      .delete(knowledgeRepositoryProfile)
      .where(
        and(
          eq(knowledgeRepositoryProfile.repositoryId, repositoryId),
          eq(knowledgeRepositoryProfile.serviceId, serviceId),
        ),
      )
      .run();
    // The FTS row carries no service_id of its own, so it is only cleared when the
    // service-scoped delete above actually matched. Otherwise a foreign tenant could
    // blank another tenant's routing index by guessing an id.
    if (result.changes > 0) {
      this.raw
        .prepare("DELETE FROM knowledge_repository_profile_fts WHERE repository_id = ?")
        .run(repositoryId);
    }
  }

  /**
   * Scope-then-match: the `repository_id IN (…)` predicate restricts the MATCH result to
   * one Workspace's membership. Scoping inside SQL (rather than filtering in JS) is what
   * keeps `limit` meaningful — otherwise the top-N could be entirely other workspaces'
   * repositories and this workspace would look like it had no match at all.
   */
  search(params: {
    serviceId: string;
    repositoryIds: string[];
    query: string;
    limit: number;
  }): ProfileLexicalHit[] {
    if (params.repositoryIds.length === 0 || params.limit <= 0) return [];
    const expr = buildMatchExpression(params.query);
    if (!expr) return [];

    // The join to `knowledge_repository_profile` is what applies the tenant filter: the
    // FTS table has no service_id of its own, so a profile row is the only place the
    // owning service is recorded.
    const placeholders = params.repositoryIds.map(() => "?").join(",");
    const rows = this.raw
      .prepare(
        `SELECT f.repository_id AS repository_id,
                bm25(knowledge_repository_profile_fts, 0.0, ${FTS_WEIGHTS.name}, ${FTS_WEIGHTS.description}, ${FTS_WEIGHTS.tags}, ${FTS_WEIGHTS.wiki}) AS score
           FROM knowledge_repository_profile_fts f
           JOIN knowledge_repository_profile p ON p.repository_id = f.repository_id
          WHERE knowledge_repository_profile_fts MATCH ?
            AND p.service_id = ?
            AND f.repository_id IN (${placeholders})
          ORDER BY score
          LIMIT ?`,
      )
      .all(expr, params.serviceId, ...params.repositoryIds, params.limit) as Array<{
      repository_id: string;
      score: number;
    }>;

    // bm25() is "more negative = more relevant"; flip it so callers can treat a higher
    // routing score as a better match without having to remember the sign convention.
    return rows.map((r) => ({ repositoryId: r.repository_id, score: -r.score }));
  }
}

function mapProfile(r: typeof knowledgeRepositoryProfile.$inferSelect): RepositoryProfile {
  return {
    repositoryId: r.repositoryId,
    serviceId: r.serviceId,
    teamId: r.teamId,
    name: r.name,
    ...(r.description ? { description: r.description } : {}),
    tags: parseList(r.tagsJson),
    ...(r.repositoryUrl ? { repositoryUrl: r.repositoryUrl } : {}),
    ...(r.defaultBranch ? { defaultBranch: r.defaultBranch } : {}),
    wikiTitles: parseList(r.wikiTitlesJson),
    wikiPageHints: parseList(r.wikiPageHintsJson),
    searchText: r.searchText,
    updatedAt: r.updatedAt,
  };
}
