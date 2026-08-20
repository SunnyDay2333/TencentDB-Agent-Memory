export { openIndex, indexProject, syncIndex, executeTool, getStats, closeIndex, type CodeGraphInstance } from "./bridge.js";
// Structured accessors — used by Workspace code retrieval, which has to aggregate several
// graphs and therefore cannot work from the MCP tools' formatted markdown.
export {
  searchSymbols,
  findSymbolsByName,
  getCallersOf,
  getCalleesOf,
  type CodeGraphNode,
  type CodeGraphSearchHit,
  type CodeGraphRelation,
} from "./bridge.js";
// Bulk accessors — cross-repository relation discovery enumerates parts of a graph
// (imports, routes, exported symbols) rather than querying it.
export {
  getNodesOfKind,
  listIndexedFiles,
  getProjectRoot,
  type CodeGraphNodeKind,
} from "./bridge.js";
export { normalizeRepoUrl, sourceKey, parseSourceKey } from "./normalize.js";
