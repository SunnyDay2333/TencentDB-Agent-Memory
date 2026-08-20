/**
 * The Phase 2B live dataset: which repositories, and which edges between them are
 * already known to exist.
 *
 * Kept in its own module — with no environment validation and no side effects — so the
 * evaluation script can import the ground truth without also being forced to hold the
 * credentials the setup script needs.
 */

/**
 * Twelve real repositories that genuinely depend on each other.
 *
 * `key` is also the Workspace Repository name, and `package` is what that repository
 * publishes — the two things a relation's endpoints are reported against.
 */
export const REPOS = [
  { key: "express", package: "express", url: "https://github.com/expressjs/express.git", branch: "4.x",
    description: "web application framework assembled from the router, send and jshttp packages", tags: ["http", "framework", "router"] },
  { key: "serve-static", package: "serve-static", url: "https://github.com/expressjs/serve-static.git", branch: "master",
    description: "static file serving middleware built on send", tags: ["http", "static", "middleware"] },
  { key: "send", package: "send", url: "https://github.com/pillarjs/send.git", branch: "master",
    description: "streams a file from disk as an HTTP response with range and conditional support", tags: ["http", "file", "stream"] },
  { key: "finalhandler", package: "finalhandler", url: "https://github.com/pillarjs/finalhandler.git", branch: "master",
    description: "final request handler that turns an unhandled request into a response", tags: ["http", "handler", "error"] },
  { key: "parseurl", package: "parseurl", url: "https://github.com/pillarjs/parseurl.git", branch: "master",
    description: "parses and caches the URL of an incoming request", tags: ["http", "url", "parse"] },
  { key: "encodeurl", package: "encodeurl", url: "https://github.com/pillarjs/encodeurl.git", branch: "master",
    description: "percent-encodes a URL without double-encoding what is already encoded", tags: ["http", "url", "encode"] },
  { key: "etag", package: "etag", url: "https://github.com/jshttp/etag.git", branch: "master",
    description: "generates HTTP entity tags for response bodies and file stats", tags: ["http", "etag", "cache"] },
  { key: "fresh", package: "fresh", url: "https://github.com/jshttp/fresh.git", branch: "master",
    description: "decides whether a cached response is still fresh from request headers", tags: ["http", "cache", "conditional"] },
  { key: "range-parser", package: "range-parser", url: "https://github.com/jshttp/range-parser.git", branch: "master",
    description: "parses the HTTP Range header into byte ranges", tags: ["http", "range", "parse"] },
  { key: "on-finished", package: "on-finished", url: "https://github.com/jshttp/on-finished.git", branch: "master",
    description: "runs a callback when an HTTP request or response finishes or errors", tags: ["http", "lifecycle", "callback"] },
  { key: "http-errors", package: "http-errors", url: "https://github.com/jshttp/http-errors.git", branch: "master",
    description: "creates HTTP error objects with status codes for middleware to throw", tags: ["http", "error", "status"] },
  { key: "escape-html", package: "escape-html", url: "https://github.com/component/escape-html.git", branch: "master",
    description: "escapes a string for safe interpolation into HTML", tags: ["html", "escape", "security"] },
];

/**
 * Cross-repository package dependencies that hold on these branches.
 *
 * Declared here as EXTERNAL ground truth — read off the npm dependency graph, not off
 * whatever the tool discovers — so recall means something. Kept to the edges that are
 * stable rather than exhaustive: a missing declaration here counts against nothing,
 * while a wrong one would make the numbers meaningless.
 */
export const EXPECTED_PACKAGE_EDGES = [
  ["express", "serve-static"],
  ["express", "finalhandler"],
  ["express", "parseurl"],
  ["express", "encodeurl"],
  ["express", "etag"],
  ["express", "fresh"],
  ["express", "escape-html"],
  ["express", "on-finished"],
  ["express", "send"],
  ["serve-static", "send"],
  ["serve-static", "parseurl"],
  ["serve-static", "encodeurl"],
  ["serve-static", "escape-html"],
  ["send", "etag"],
  ["send", "fresh"],
  ["send", "range-parser"],
  ["send", "escape-html"],
  ["send", "encodeurl"],
  ["send", "http-errors"],
  ["send", "on-finished"],
  ["finalhandler", "parseurl"],
  ["finalhandler", "encodeurl"],
  ["finalhandler", "escape-html"],
  ["finalhandler", "on-finished"],
];
