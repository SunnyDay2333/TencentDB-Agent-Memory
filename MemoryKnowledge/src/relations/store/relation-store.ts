/**
 * WorkspaceCrossRepositoryRelationStore — persistence for verified cross-repository
 * relations.
 *
 * Three things this store deliberately is NOT:
 *
 *   - It is not part of `RepositoryProfile`. A profile is a routing document; putting
 *     relations in it would make the router's input grow with graph size and would
 *     couple "which repositories should I search" to "how are they wired together",
 *     which are different questions with different lifetimes.
 *   - It does not write into a per-repository CodeGraph. Those databases belong to the
 *     engine; a Workspace-scoped edge has no meaning inside one of them and would be
 *     destroyed by the next re-index.
 *   - It is not a copy of the graphs. Only edges that CROSS a repository boundary are
 *     stored. Internal edges stay where they already are.
 *
 * Tenancy follows the same rule as every other store in this service: `serviceId` is
 * the FIRST parameter of every read and write, id-only lookups included, so a foreign
 * tenant resolves to null/0 rather than leaking a row.
 */

import { eq, and, inArray, or, desc, sql, type SQL } from "drizzle-orm";

import type { Db } from "../../db/client.js";
import { knowledgeWorkspaceRelation } from "../../db/schema.js";
import type {
  CrossRepositoryRelationType,
  RelationEndpoint,
  RelationEvidence,
  RelationSignal,
  RelationStatus,
  VerifiedCrossRepositoryRelation,
} from "../types.js";
import { isCrossRepositoryRelationType } from "../types.js";

/** Filters a relation query may narrow by. Every one is optional and ANDed. */
export interface RelationQuery {
  workspaceId: string;
  /** Match relations where this repository is the source OR the target. */
  repositoryId?: string;
  /** Match only relations where this repository is the source. */
  sourceRepositoryId?: string;
  /** Match only relations where this repository is the target. */
  targetRepositoryId?: string;
  relationTypes?: CrossRepositoryRelationType[];
  /** Match either endpoint's symbol / qualified name, exactly. */
  symbol?: string;
  /** Defaults to `["verified"]` — a stale relation is not an answer. */
  statuses?: RelationStatus[];
  minConfidence?: number;
  limit?: number;
  offset?: number;
}

/** The subset of a stored relation a rebuild reasons about, without loading evidence. */
export interface StoredRelationRef {
  relationId: string;
  sourceRepositoryId: string;
  targetRepositoryId: string;
  relationType: string;
  status: RelationStatus;
  createdAt: number;
}

export interface RelationStoreCounts {
  total: number;
  byType: Record<string, number>;
}

export interface IWorkspaceRelationStore {
  upsertMany(serviceId: string, relations: VerifiedCrossRepositoryRelation[]): number;
  query(serviceId: string, query: RelationQuery): VerifiedCrossRepositoryRelation[];
  countByType(serviceId: string, workspaceId: string): RelationStoreCounts;
  getById(serviceId: string, relationId: string): VerifiedCrossRepositoryRelation | null;
  markStale(serviceId: string, workspaceId: string, relationIds: string[], at: number): number;
  deleteByIds(serviceId: string, relationIds: string[]): number;
  deleteWorkspace(serviceId: string, workspaceId: string): number;
  /**
   * Every relation in a workspace, reduced to what a rebuild needs: the id, both
   * repositories, the status and the original discovery time. Drives stale detection and
   * lets a rebuild report an honest `createdAt` for a relation it did not discover today.
   */
  listIds(serviceId: string, workspaceId: string): StoredRelationRef[];
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
/** Guard against a caller passing thousands of ids into one `IN (...)`. */
const ID_CHUNK = 400;

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    // A malformed blob means the row is unreadable, not that the process should die.
    return [];
  }
}

function readStatus(raw: string): RelationStatus {
  return raw === "stale" ? "stale" : "verified";
}

function endpointFrom(fields: {
  repositoryId: string;
  codeGraphId: string;
  symbol: string | null;
  qualifiedName: string | null;
  file: string | null;
  line: number | null;
  endLine: number | null;
}): RelationEndpoint {
  return {
    repositoryId: fields.repositoryId,
    codeGraphId: fields.codeGraphId,
    ...(fields.symbol !== null ? { symbol: fields.symbol } : {}),
    ...(fields.qualifiedName !== null ? { qualifiedName: fields.qualifiedName } : {}),
    ...(fields.file !== null ? { file: fields.file } : {}),
    ...(fields.line !== null ? { line: fields.line } : {}),
    ...(fields.endLine !== null ? { endLine: fields.endLine } : {}),
  };
}

type Row = typeof knowledgeWorkspaceRelation.$inferSelect;

function mapRow(row: Row): VerifiedCrossRepositoryRelation | null {
  // A relation type this build does not know is skipped rather than surfaced: it can
  // only come from a newer build writing the same database, and guessing its semantics
  // would be worse than omitting it.
  if (!isCrossRepositoryRelationType(row.relationType)) return null;
  return {
    relationId: row.relationId,
    workspaceId: row.workspaceId,
    type: row.relationType,
    source: endpointFrom({
      repositoryId: row.sourceRepositoryId,
      codeGraphId: row.sourceCodeGraphId,
      symbol: row.sourceSymbol,
      qualifiedName: row.sourceQualifiedName,
      file: row.sourceFile,
      line: row.sourceLine,
      endLine: row.sourceEndLine,
    }),
    target: endpointFrom({
      repositoryId: row.targetRepositoryId,
      codeGraphId: row.targetCodeGraphId,
      symbol: row.targetSymbol,
      qualifiedName: row.targetQualifiedName,
      file: row.targetFile,
      line: row.targetLine,
      endLine: row.targetEndLine,
    }),
    evidence: parseJsonArray<RelationEvidence>(row.evidenceJson),
    signals: parseJsonArray<RelationSignal>(row.signalsJson),
    confidence: row.confidence,
    resolver: row.resolver,
    status: readStatus(row.status),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastVerifiedAt: row.lastVerifiedAt,
  };
}

export class SqliteWorkspaceRelationStore implements IWorkspaceRelationStore {
  constructor(
    private readonly db: Db,
    /** Resolves a Workspace's tenant. Injected so the store never joins other tables. */
    private readonly teamIdFor: (serviceId: string, workspaceId: string) => string | null,
  ) {}

  /**
   * Insert or refresh, keyed by the deterministic `relationId`.
   *
   * `created_at` is preserved on conflict — the relation was discovered when it was
   * first seen, not when it was last re-confirmed — while everything that can change
   * (evidence lines, confidence, signals, status) is overwritten. That is what makes a
   * rebuild idempotent: run it twice on an unchanged workspace and only
   * `updated_at` / `last_verified_at` move.
   */
  upsertMany(serviceId: string, relations: VerifiedCrossRepositoryRelation[]): number {
    if (relations.length === 0) return 0;

    let written = 0;
    this.db.transaction((tx) => {
      for (const relation of relations) {
        const teamId = this.teamIdFor(serviceId, relation.workspaceId);
        // A relation for a workspace this tenant cannot see is dropped, not thrown:
        // the caller is a rebuild loop and one bad entry must not abort the batch.
        if (teamId === null) continue;

        tx.insert(knowledgeWorkspaceRelation)
          .values({
            relationId: relation.relationId,
            workspaceId: relation.workspaceId,
            serviceId,
            teamId,
            relationType: relation.type,
            sourceRepositoryId: relation.source.repositoryId,
            sourceCodeGraphId: relation.source.codeGraphId,
            sourceSymbol: relation.source.symbol ?? null,
            sourceQualifiedName: relation.source.qualifiedName ?? null,
            sourceFile: relation.source.file ?? null,
            sourceLine: relation.source.line ?? null,
            sourceEndLine: relation.source.endLine ?? null,
            targetRepositoryId: relation.target.repositoryId,
            targetCodeGraphId: relation.target.codeGraphId,
            targetSymbol: relation.target.symbol ?? null,
            targetQualifiedName: relation.target.qualifiedName ?? null,
            targetFile: relation.target.file ?? null,
            targetLine: relation.target.line ?? null,
            targetEndLine: relation.target.endLine ?? null,
            confidence: relation.confidence,
            resolver: relation.resolver,
            status: relation.status,
            signalsJson: JSON.stringify(relation.signals),
            evidenceJson: JSON.stringify(relation.evidence),
            createdAt: relation.createdAt,
            updatedAt: relation.updatedAt,
            lastVerifiedAt: relation.lastVerifiedAt,
          })
          .onConflictDoUpdate({
            target: knowledgeWorkspaceRelation.relationId,
            set: {
              relationType: relation.type,
              sourceSymbol: relation.source.symbol ?? null,
              sourceQualifiedName: relation.source.qualifiedName ?? null,
              sourceFile: relation.source.file ?? null,
              sourceLine: relation.source.line ?? null,
              sourceEndLine: relation.source.endLine ?? null,
              targetSymbol: relation.target.symbol ?? null,
              targetQualifiedName: relation.target.qualifiedName ?? null,
              targetFile: relation.target.file ?? null,
              targetLine: relation.target.line ?? null,
              targetEndLine: relation.target.endLine ?? null,
              confidence: relation.confidence,
              resolver: relation.resolver,
              status: relation.status,
              signalsJson: JSON.stringify(relation.signals),
              evidenceJson: JSON.stringify(relation.evidence),
              updatedAt: relation.updatedAt,
              lastVerifiedAt: relation.lastVerifiedAt,
            },
          })
          .run();
        written++;
      }
    });
    return written;
  }

  query(serviceId: string, query: RelationQuery): VerifiedCrossRepositoryRelation[] {
    const statuses = query.statuses ?? ["verified"];
    const conditions: SQL[] = [
      eq(knowledgeWorkspaceRelation.serviceId, serviceId),
      eq(knowledgeWorkspaceRelation.workspaceId, query.workspaceId),
      inArray(knowledgeWorkspaceRelation.status, statuses),
    ];

    if (query.repositoryId) {
      const either = or(
        eq(knowledgeWorkspaceRelation.sourceRepositoryId, query.repositoryId),
        eq(knowledgeWorkspaceRelation.targetRepositoryId, query.repositoryId),
      );
      if (either) conditions.push(either);
    }
    if (query.sourceRepositoryId) {
      conditions.push(eq(knowledgeWorkspaceRelation.sourceRepositoryId, query.sourceRepositoryId));
    }
    if (query.targetRepositoryId) {
      conditions.push(eq(knowledgeWorkspaceRelation.targetRepositoryId, query.targetRepositoryId));
    }
    if (query.relationTypes && query.relationTypes.length > 0) {
      conditions.push(inArray(knowledgeWorkspaceRelation.relationType, query.relationTypes));
    }
    if (query.symbol) {
      // Exact match on either end. Substring matching belongs in the search layer,
      // which can rank; a store that quietly widens a filter is a correctness bug.
      const anyEnd = or(
        eq(knowledgeWorkspaceRelation.sourceSymbol, query.symbol),
        eq(knowledgeWorkspaceRelation.targetSymbol, query.symbol),
        eq(knowledgeWorkspaceRelation.sourceQualifiedName, query.symbol),
        eq(knowledgeWorkspaceRelation.targetQualifiedName, query.symbol),
      );
      if (anyEnd) conditions.push(anyEnd);
    }
    if (query.minConfidence !== undefined) {
      conditions.push(sql`${knowledgeWorkspaceRelation.confidence} >= ${query.minConfidence}`);
    }

    const limit = Math.max(1, Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
    const offset = Math.max(0, query.offset ?? 0);

    const rows = this.db
      .select()
      .from(knowledgeWorkspaceRelation)
      .where(and(...conditions))
      // Confidence first so the strongest evidence leads; relation_id breaks ties so
      // two identical runs return the same order.
      .orderBy(desc(knowledgeWorkspaceRelation.confidence), knowledgeWorkspaceRelation.relationId)
      .limit(limit)
      .offset(offset)
      .all();

    return rows.map(mapRow).filter((r): r is VerifiedCrossRepositoryRelation => r !== null);
  }

  countByType(serviceId: string, workspaceId: string): RelationStoreCounts {
    const rows = this.db
      .select({
        relationType: knowledgeWorkspaceRelation.relationType,
        n: sql<number>`count(*)`,
      })
      .from(knowledgeWorkspaceRelation)
      .where(
        and(
          eq(knowledgeWorkspaceRelation.serviceId, serviceId),
          eq(knowledgeWorkspaceRelation.workspaceId, workspaceId),
          eq(knowledgeWorkspaceRelation.status, "verified"),
        ),
      )
      .groupBy(knowledgeWorkspaceRelation.relationType)
      .all();

    const byType: Record<string, number> = {};
    let total = 0;
    for (const row of rows) {
      byType[row.relationType] = row.n;
      total += row.n;
    }
    return { total, byType };
  }

  getById(serviceId: string, relationId: string): VerifiedCrossRepositoryRelation | null {
    const row = this.db
      .select()
      .from(knowledgeWorkspaceRelation)
      .where(
        and(
          eq(knowledgeWorkspaceRelation.serviceId, serviceId),
          eq(knowledgeWorkspaceRelation.relationId, relationId),
        ),
      )
      .get();
    return row ? mapRow(row) : null;
  }

  listIds(serviceId: string, workspaceId: string): StoredRelationRef[] {
    return this.db
      .select({
        relationId: knowledgeWorkspaceRelation.relationId,
        sourceRepositoryId: knowledgeWorkspaceRelation.sourceRepositoryId,
        targetRepositoryId: knowledgeWorkspaceRelation.targetRepositoryId,
        relationType: knowledgeWorkspaceRelation.relationType,
        status: knowledgeWorkspaceRelation.status,
        createdAt: knowledgeWorkspaceRelation.createdAt,
      })
      .from(knowledgeWorkspaceRelation)
      .where(
        and(
          eq(knowledgeWorkspaceRelation.serviceId, serviceId),
          eq(knowledgeWorkspaceRelation.workspaceId, workspaceId),
        ),
      )
      .all()
      .map((r) => ({ ...r, status: readStatus(r.status) }));
  }

  /**
   * Mark relations stale rather than deleting them.
   *
   * A relation whose evidence disappeared is still useful history — "the gateway used
   * to depend on this SDK" is a real answer to a human, and deleting the row silently
   * would make a rebuild look like it found nothing rather than like something changed.
   * Queries default to `verified` only, so a stale row never reaches an Agent unless it
   * is asked for explicitly.
   */
  markStale(serviceId: string, workspaceId: string, relationIds: string[], at: number): number {
    if (relationIds.length === 0) return 0;
    let updated = 0;
    this.db.transaction((tx) => {
      for (let i = 0; i < relationIds.length; i += ID_CHUNK) {
        const chunk = relationIds.slice(i, i + ID_CHUNK);
        const res = tx
          .update(knowledgeWorkspaceRelation)
          .set({ status: "stale", updatedAt: at })
          .where(
            and(
              eq(knowledgeWorkspaceRelation.serviceId, serviceId),
              eq(knowledgeWorkspaceRelation.workspaceId, workspaceId),
              inArray(knowledgeWorkspaceRelation.relationId, chunk),
            ),
          )
          .run();
        updated += res.changes ?? 0;
      }
    });
    return updated;
  }

  deleteByIds(serviceId: string, relationIds: string[]): number {
    if (relationIds.length === 0) return 0;
    let deleted = 0;
    this.db.transaction((tx) => {
      for (let i = 0; i < relationIds.length; i += ID_CHUNK) {
        const chunk = relationIds.slice(i, i + ID_CHUNK);
        const res = tx
          .delete(knowledgeWorkspaceRelation)
          .where(
            and(
              eq(knowledgeWorkspaceRelation.serviceId, serviceId),
              inArray(knowledgeWorkspaceRelation.relationId, chunk),
            ),
          )
          .run();
        deleted += res.changes ?? 0;
      }
    });
    return deleted;
  }

  /** Called when a Workspace is deleted. Relations do not outlive their Workspace. */
  deleteWorkspace(serviceId: string, workspaceId: string): number {
    const res = this.db
      .delete(knowledgeWorkspaceRelation)
      .where(
        and(
          eq(knowledgeWorkspaceRelation.serviceId, serviceId),
          eq(knowledgeWorkspaceRelation.workspaceId, workspaceId),
        ),
      )
      .run();
    return res.changes ?? 0;
  }
}
