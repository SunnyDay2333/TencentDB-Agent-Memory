/**
 * Turning a Workspace's bindings into readable code graphs.
 *
 * The one thing this file is really about is PARTIAL FAILURE. A workspace holds ten
 * repositories; on any given rebuild one of them may be re-indexing, its asset may have
 * been deleted, or its index may not open. None of those is a reason to fail the
 * rebuild, and — more importantly — none of them is evidence that the relations of that
 * repository have gone away.
 *
 * So a graph that cannot be read is recorded as a failure and its repository is EXCLUDED
 * from the discovery context entirely. Resolvers then see a smaller workspace and simply
 * produce fewer candidates; they never see a repository with no imports and conclude the
 * imports were removed. The staleness pass afterwards uses the same failure list to
 * decide which relations it is entitled to have an opinion about.
 */

import { readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

import { createLogger } from "../logger.js";
import type { CodeGraphInstance, CodeGraphNode, CodeGraphNodeKind } from "../engines/code/index.js";
import { getNodesOfKind, listIndexedFiles, getProjectRoot } from "../engines/code/index.js";
import type { CodeGraphRow, IKnowledgeStore } from "../store/types.js";
import type { RepositoryWithAssets } from "../store/workspace-service.js";
import type { CodeGraphHandle, RelationRepository } from "./context.js";

const log = createLogger("relation-graph-loader");

/** Same contract as the retrieval layer's loader: null means "not readable right now". */
export type LoadCodeGraphFn = (row: CodeGraphRow) => Promise<CodeGraphInstance | null>;

/** Why a repository's graph contributed nothing. Mirrors the code-retrieval vocabulary. */
export type GraphLoadFailureReason = "not_found" | "not_ready" | "unavailable" | "error";

export interface GraphLoadFailure {
  repository_id: string;
  repository_name: string;
  asset_id: string;
  reason: GraphLoadFailureReason;
  message?: string;
  status?: string;
}

export interface LoadedWorkspaceGraphs {
  /** Only repositories with at least one readable graph. */
  repositories: RelationRepository[];
  graphsByCodeGraphId: Map<string, CodeGraphHandle>;
  failures: GraphLoadFailure[];
  /** Repositories that contributed at least one readable graph. Drives stale detection. */
  coveredRepositoryIds: Set<string>;
  /** Repositories bound to a code graph that could NOT be read. */
  failedRepositoryIds: Set<string>;
  bindingCount: number;
}

/** Ceiling on nodes taken per (graph, kind). */
const MAX_NODES_PER_KIND = 50_000;
/** Ceiling on indexed files listed per graph. */
const MAX_FILES = 50_000;
/** Ceiling on a single file read by the client scanner. */
const MAX_FILE_BYTES = 512 * 1024;
/** Ceiling on a manifest read. A package.json past this is not a package.json. */
const MAX_MANIFEST_BYTES = 1024 * 1024;

/** Manifest basenames `readManifest` will open. Nothing outside this list is read. */
const MANIFEST_ALLOWLIST = new Set(["package.json"]);

/**
 * Reject anything that escapes the checkout.
 *
 * Paths come from the index and from a fixed allowlist, so this is defence in depth
 * rather than the primary control — but a path-traversal check on a filesystem read is
 * not something to leave to the caller's good behaviour.
 */
function safeJoin(projectRoot: string, relativePath: string): string | null {
  if (!relativePath || relativePath.startsWith("/") || relativePath.includes("\0")) return null;
  const root = resolve(projectRoot);
  const full = resolve(root, relativePath);
  if (full !== root && !full.startsWith(root + sep)) return null;
  return full;
}

function readCapped(path: string, maxBytes: number): string | null {
  try {
    if (statSync(path).size > maxBytes) return null;
    return readFileSync(path, "utf-8");
  } catch {
    // Missing, unreadable, or a directory. All mean "nothing to contribute".
    return null;
  }
}

/**
 * Wrap one open CodeGraph as a `CodeGraphHandle`.
 *
 * Node enumerations are memoised per kind: the import resolver, the symbol index and
 * the client scanner all ask for overlapping kinds, and enumerating a large graph three
 * times for the same answer is pure waste. The memo lives for one rebuild.
 */
export function createGraphHandle(input: {
  instance: CodeGraphInstance;
  repositoryId: string;
  repositoryName: string;
  row: CodeGraphRow;
}): CodeGraphHandle {
  const projectRoot = getProjectRoot(input.instance);
  const nodeCache = new Map<CodeGraphNodeKind, CodeGraphNode[]>();
  let files: string[] | null = null;
  let indexedSet: Set<string> | null = null;

  return {
    repositoryId: input.repositoryId,
    repositoryName: input.repositoryName,
    codeGraphId: input.row.code_graph_id,
    repoName: input.row.repo_name || "",
    repoUrl: input.row.repo_url || "",

    nodesOfKind(kind) {
      const cached = nodeCache.get(kind);
      if (cached) return cached;
      let nodes: CodeGraphNode[] = [];
      try {
        nodes = getNodesOfKind(input.instance, kind, MAX_NODES_PER_KIND);
      } catch (err) {
        // A kind this engine build does not know about must not abort a rebuild.
        log.warn(
          `nodesOfKind(${kind}) failed for ${input.row.code_graph_id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      nodeCache.set(kind, nodes);
      return nodes;
    },

    indexedFiles() {
      if (files) return files;
      try {
        files = listIndexedFiles(input.instance, MAX_FILES);
      } catch {
        files = [];
      }
      return files;
    },

    readIndexedFile(relativePath) {
      if (!indexedSet) indexedSet = new Set(this.indexedFiles());
      // The gate that keeps this from being an arbitrary file read: only files the
      // engine already chose to index can be opened.
      if (!indexedSet.has(relativePath)) return null;
      const full = safeJoin(projectRoot, relativePath);
      if (!full) return null;
      return readCapped(full, MAX_FILE_BYTES);
    },

    readManifest(relativePath) {
      const basename = relativePath.split("/").pop() ?? "";
      if (!MANIFEST_ALLOWLIST.has(basename)) return null;
      const full = safeJoin(projectRoot, relativePath);
      if (!full) return null;
      return readCapped(full, MAX_MANIFEST_BYTES);
    },
  };
}

/**
 * Resolve a workspace's repositories into readable graphs.
 *
 * A repository binding several graphs contributes all of them; a repository binding a
 * wiki and no graph is simply absent from `repositories`, and is NOT a failure — a
 * documentation-only repository has no code relations to find.
 */
export async function loadWorkspaceGraphs(input: {
  serviceId: string;
  repositories: RepositoryWithAssets[];
  assetStore: IKnowledgeStore;
  loadCodeGraph: LoadCodeGraphFn;
}): Promise<LoadedWorkspaceGraphs> {
  const failures: GraphLoadFailure[] = [];
  const graphsByCodeGraphId = new Map<string, CodeGraphHandle>();
  const coveredRepositoryIds = new Set<string>();
  const failedRepositoryIds = new Set<string>();
  const repositories: RelationRepository[] = [];
  let bindingCount = 0;

  for (const entry of input.repositories) {
    const repositoryId = entry.repository.repository_id;
    const handles: CodeGraphHandle[] = [];

    for (const asset of entry.assets) {
      if (asset.asset_type !== "code_graph") continue;
      bindingCount++;

      const base = {
        repository_id: repositoryId,
        repository_name: entry.repository.name,
        asset_id: asset.asset_id,
      };

      // Service-scoped: a graph deleted or owned elsewhere resolves to null.
      const row = input.assetStore.getCodeGraphById(input.serviceId, asset.asset_id);
      if (!row) {
        failures.push({ ...base, reason: "not_found" });
        failedRepositoryIds.add(repositoryId);
        continue;
      }
      if (row.status !== "ready") {
        failures.push({ ...base, reason: "not_ready", status: row.status });
        failedRepositoryIds.add(repositoryId);
        continue;
      }

      let instance: CodeGraphInstance | null = null;
      try {
        instance = await input.loadCodeGraph(row);
      } catch (err) {
        failures.push({
          ...base,
          reason: "error",
          message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        });
        failedRepositoryIds.add(repositoryId);
        continue;
      }
      if (!instance) {
        failures.push({ ...base, reason: "unavailable", message: "code graph index is not loaded" });
        failedRepositoryIds.add(repositoryId);
        continue;
      }

      const handle = createGraphHandle({
        instance,
        repositoryId,
        repositoryName: entry.repository.name,
        row,
      });
      handles.push(handle);
      graphsByCodeGraphId.set(row.code_graph_id, handle);
    }

    if (handles.length === 0) continue;
    coveredRepositoryIds.add(repositoryId);
    repositories.push({ repository: entry.repository, graphs: handles });
  }

  return {
    repositories,
    graphsByCodeGraphId,
    failures,
    coveredRepositoryIds,
    failedRepositoryIds,
    bindingCount,
  };
}
