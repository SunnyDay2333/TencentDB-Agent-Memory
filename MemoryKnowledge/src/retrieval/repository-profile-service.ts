/**
 * RepositoryProfileService — the only writer of the repository routing profile.
 *
 * Refresh points (design §6). Every one of them is a metadata change that can alter
 * where a query should be routed:
 *
 *   - repository created
 *   - repository metadata updated (name / description / tags / urls / branch)
 *   - wiki (or code-graph) bound
 *   - wiki unbound
 *   - explicit refresh          ← the escape hatch, exposed as an API endpoint
 *
 * Wiki ingest is NOT a refresh point today: ingest completion lives inside WikiService's
 * worker and does not know which repositories bind that wiki. Rather than reach across
 * that boundary, this service exposes `refreshForWiki(serviceId, wikiId)`, which finds
 * every repository binding that wiki and refreshes each one. A future ingest callback
 * only has to call that one method — the automatic path is already an interface, it
 * just has no caller yet. Until then, an operator calls the explicit refresh endpoint.
 *
 * Refresh is BEST-EFFORT by design: it must never fail a create/bind/update. A stale
 * profile degrades routing slightly; a failed bind loses user intent.
 */

import { createLogger } from "../logger.js";
import type { IWorkspaceStore, IKnowledgeStore } from "../store/types.js";
import type { RepositoryProfileConfig } from "./config.js";
import { buildRepositoryProfile, type RepositoryProfile } from "./repository-profile.js";
import type { IRepositoryProfileStore } from "./repository-profile-store.js";

const log = createLogger("repository-profile");

/**
 * Page titles for one wiki. Injected (rather than importing the engine) so profile
 * generation is testable without an index on disk, and so a wiki that is not `ready`
 * simply contributes no hints instead of throwing.
 */
export type WikiPageTitlesFn = (
  serviceId: string,
  teamId: string,
  wikiId: string,
) => string[] | Promise<string[]>;

export interface RepositoryProfileServiceOptions {
  workspaceStore: IWorkspaceStore;
  assetStore: IKnowledgeStore;
  profileStore: IRepositoryProfileStore;
  config: RepositoryProfileConfig;
  /** Omitted → profiles carry no page hints (names/tags/description still route). */
  wikiPageTitles?: WikiPageTitlesFn;
  /** Injected in tests so `updatedAt` is deterministic. */
  now?: () => number;
}

export class RepositoryProfileService {
  private readonly workspaceStore: IWorkspaceStore;
  private readonly assetStore: IKnowledgeStore;
  private readonly profileStore: IRepositoryProfileStore;
  private readonly config: RepositoryProfileConfig;
  private readonly wikiPageTitles?: WikiPageTitlesFn;
  private readonly now: () => number;

  constructor(opts: RepositoryProfileServiceOptions) {
    this.workspaceStore = opts.workspaceStore;
    this.assetStore = opts.assetStore;
    this.profileStore = opts.profileStore;
    this.config = opts.config;
    this.wikiPageTitles = opts.wikiPageTitles;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Rebuild one repository's profile from current metadata + bindings.
   * Returns null when the repository does not resolve in this service (deleted, or
   * another tenant's) — that is not an error, just nothing to profile.
   */
  async refresh(serviceId: string, repositoryId: string): Promise<RepositoryProfile | null> {
    const repository = this.workspaceStore.getRepositoryById(serviceId, repositoryId);
    if (!repository) {
      // A deleted repository must not keep routing traffic to itself. The removal is
      // service-scoped, so "not resolvable in THIS service" cannot be used to delete
      // another tenant's profile by guessing an id.
      this.profileStore.remove(serviceId, repositoryId);
      return null;
    }

    const bindings = this.workspaceStore.listRepositoryAssets(repositoryId, "wiki");
    const wikiNames: string[] = [];
    const wikiPageTitles: string[] = [];

    for (const binding of bindings) {
      const wiki = this.assetStore.getWikiById(serviceId, binding.asset_id);
      if (!wiki) continue; // Binding to a deleted wiki contributes nothing.
      wikiNames.push(wiki.name);
      if (!this.wikiPageTitles || wiki.status !== "ready") continue;
      // Page-title harvesting is the one part that touches the filesystem, so it gets
      // its own error boundary: a broken wiki index degrades the profile's hints, it
      // does not fail the refresh.
      try {
        wikiPageTitles.push(...(await this.wikiPageTitles(serviceId, wiki.team_id, wiki.wiki_id)));
      } catch (err) {
        log.warn(
          `page titles unavailable for ${wiki.wiki_id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (wikiPageTitles.length >= this.config.maxPageHints) break;
    }

    const profile = buildRepositoryProfile(
      {
        repositoryId: repository.repository_id,
        serviceId: repository.service_id,
        teamId: repository.team_id,
        name: repository.name,
        description: repository.description,
        tags: repository.tags,
        repositoryUrls: repository.repository_urls,
        defaultBranch: repository.default_branch,
        wikiNames,
        wikiPageTitles,
        now: this.now(),
      },
      this.config,
    );
    this.profileStore.upsert(profile);
    return profile;
  }

  /**
   * Refresh without letting a failure escape. Used from the CRUD/binding paths, where
   * the caller's operation has already succeeded and must not be rolled back because a
   * routing index could not be updated.
   */
  refreshQuietly(serviceId: string, repositoryId: string): void {
    void this.refresh(serviceId, repositoryId).catch((err: unknown) => {
      log.warn(
        `profile refresh failed for ${repositoryId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /**
   * Refresh every repository that binds `wikiId`. This is the hook a wiki
   * ingest/update callback should call: one wiki can be bound by many repositories, and
   * all of their profiles go stale together when its pages change.
   */
  async refreshForWiki(serviceId: string, wikiId: string): Promise<number> {
    const repositoryIds = this.workspaceStore.listRepositoriesByAsset(serviceId, "wiki", wikiId);
    let refreshed = 0;
    for (const repositoryId of repositoryIds) {
      if (await this.refresh(serviceId, repositoryId)) refreshed++;
    }
    return refreshed;
  }

  /**
   * Build profiles for repositories that have none.
   *
   * Why this exists: creating the profile tables does not populate them. A database that
   * predates the routing feature has repositories but no profiles, and a repository with
   * no profile can never win a lexical match — so EVERY query on its workspace silently
   * degrades to the deterministic fallback. The degradation is honestly reported in
   * `stats.routing_fallback`, but nothing repairs it, so a deployment would sit in
   * permanent fallback until someone hand-refreshed each repository.
   *
   * Runs at startup, in the background, alongside the existing wiki / code-graph restore
   * work. Idempotent by construction: it only touches repositories with no profile, so a
   * second run after a complete first run does nothing. Best-effort per repository — one
   * broken repository must not stop the rest of the backfill.
   */
  async backfillMissingProfiles(): Promise<{ scanned: number; built: number; failed: number }> {
    const refs = this.workspaceStore.listAllRepositoryRefs();
    const profiled = this.profileStore.listProfiledRepositoryIds();
    const missing = refs.filter((ref) => !profiled.has(ref.repository_id));

    let built = 0;
    let failed = 0;
    for (const ref of missing) {
      try {
        if (await this.refresh(ref.service_id, ref.repository_id)) built++;
      } catch (err) {
        failed++;
        log.warn(
          `profile backfill failed for ${ref.repository_id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (missing.length > 0) {
      log.info(
        `profile backfill: ${built} built, ${failed} failed, ${refs.length} repositories scanned`,
      );
    }
    return { scanned: refs.length, built, failed };
  }

  /** Drop a repository's profile. Called when the repository itself is deleted. */
  remove(serviceId: string, repositoryId: string): void {
    this.profileStore.remove(serviceId, repositoryId);
  }
}
