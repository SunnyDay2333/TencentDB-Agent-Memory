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
export { normalizeRepoUrl, sourceKey, parseSourceKey } from "./normalize.js";
