export {
  createWikiSourceManager,
  runIngestIncremental,
  // Shared with repository-profile routing so there is exactly ONE tokenizer in the
  // service: CJK bigrams, stop words and mixed CJK/Latin splitting stay identical
  // between the wiki index and the routing index.
  tokenize,
  createThrottledProgressFn,
  PROGRESS_THROTTLE_MS,
  type WikiSourceManager,
  type SearchOptions,
  type IngestProgress,
  type ProgressFn,
  type IngestExecOptions,
} from "./manager.js";
export type {
  WikiPage,
  WikiSourceConfig,
  WikiSourceState,
  GraphNode,
  GraphEdge,
  CommunityInfo,
  SearchResult,
  SearchResponse,
  RelatedPage,
  ResultLink,
} from "./types.js";
