/**
 * RouteEndpointIndex — every HTTP route a repository SERVES, at the path it is served on.
 *
 * The handler half is free. The CodeGraph engine's framework resolvers already emit a
 * `route` node per handler, with a stable shape verified against a real index:
 *
 *     name          "GET /users/:id"
 *     qualifiedName "src/users.controller.ts::GET:/users/:id"
 *     filePath      "src/users.controller.ts"
 *     startLine     5
 *
 * What that node does NOT say is where the router carrying it was mounted. A service
 * that writes
 *
 *     app.use("/api", usersRouter)          // src/server.ts
 *     router.get("/users/:id", …)           // src/users.router.ts
 *
 * serves `/api/users/:id`, and Phase 2B recorded `/users/:id` — so a client calling
 * `/api/users/1` matched nothing. That was the layer's single largest known recall gap.
 *
 * It is closed here, and closed WITHOUT touching the engine, because the mount is also
 * already in the graph: `app.use("/api", …)` is emitted as a `route` node named
 * `USE /api` at its own file and line. Phase 2B threw those away. This file keeps them,
 * reads the one source line each one sits on to learn which router was mounted, and
 * composes the prefix chain.
 *
 * The rules that keep composition from inventing endpoints:
 *
 *   1. A mount is only followed when its prefix is a STRING LITERAL. `app.use(PREFIX, r)`
 *      names a path this layer cannot know, so the router is left uncomposed and its
 *      routes keep their declared paths. Classified `unsupported`, not "resolver bug".
 *   2. A mounted argument is resolved to a file only through an import or require in
 *      that same file, with a RELATIVE specifier. A router arriving from a package is
 *      another repository's business.
 *   3. A target file whose routes hang off more than one receiver is refused, not
 *      guessed at: prefixing the wrong router would move an endpoint that is really
 *      served where it says it is.
 *   4. Cycles and runaway chains are bounded (`MAX_MOUNT_DEPTH`), so a router that
 *      mounts its own parent degrades to no composition rather than to a hang.
 *   5. A handler on a ROUTER this repository never mounts at a readable prefix is not
 *      indexed at all. Its declared path is not an endpoint — surveying four real
 *      Express applications found 28 handlers in that state, every one of them served
 *      somewhere else (`/register` is really `/v1/auth/register`). Publishing the
 *      declared path would invite a client calling it to match, which is a false
 *      positive; publishing nothing costs recall that was already lost. A handler on an
 *      APP (`const app = express()`) is a root and keeps its path.
 *
 * Known engine limit, measured and recorded rather than worked around: the framework
 * resolver only emits `route` nodes for handlers registered on a receiver literally
 * named `app` or `router`. `server.get(…)`, `apiRouter.get(…)` and `fastify.get(…)`
 * produce no node at all, so this index cannot see them however it is written. That is
 * a parser-side gap; see the Phase 2B.5 report for its quantified effect.
 */

import type { CodeGraphNode } from "../../engines/code/index.js";
import type { CodeGraphHandle, RelationRepository } from "../context.js";
import { isTestFile } from "./symbol-index.js";

/** Ceiling on route nodes read per graph. */
const MAX_ROUTES_PER_GRAPH = 5_000;
/** Ceiling on how many mounts one router may be reached through. */
const MAX_EFFECTIVE_PATHS = 8;
/** Ceiling on mount-chain length. `/v1` → `/users` → `/:id` is depth 2. */
const MAX_MOUNT_DEPTH = 8;

/** Methods worth matching. `ALL` is a wildcard, `USE` is a mount; neither is an endpoint. */
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

export interface RouteEndpoint {
  repositoryId: string;
  repositoryName: string;
  codeGraphId: string;
  method: string;
  /** The path as the HANDLER declares it, e.g. `/users/:id`. Kept for evidence. */
  rawPath: string;
  /**
   * The path the service actually serves, e.g. `/api/users/:id`.
   *
   * Equal to `rawPath` when the router was never mounted under a prefix, or when the
   * mount could not be resolved. `mountPrefix` says which of the two happened.
   */
  servedPath: string;
  /** Composed prefix, `""` when the handler is reached at its declared path. */
  mountPrefix: string;
  /** The `app.use(…)` statements that produced `mountPrefix`, outermost first. */
  mountChain: MountEvidence[];
  /** Parameter-erased `servedPath`, e.g. `/api/users/{}`. What matching compares. */
  normalizedPath: string;
  /** Path segment count, so a match can require the same shape. */
  segmentCount: number;
  file: string;
  line?: number;
  /** Route node name, e.g. `GET /users/:id`. */
  label: string;
}

/** One `app.use("/prefix", router)`, quotable like any other evidence. */
export interface MountEvidence {
  prefix: string;
  file: string;
  line?: number;
  /** The source line, verbatim. */
  snippet: string;
}

export interface RouteIndex {
  /** repository id → its routes. */
  byRepository: Map<string, RouteEndpoint[]>;
  /** `${METHOD} ${normalizedPath}` → every repository route matching it. */
  byMethodAndPath: Map<string, RouteEndpoint[]>;
  totalRoutes: number;
  /** Mounts seen, and how many of them could be followed. Reported in rebuild stats. */
  mountCount: number;
  mountResolvedCount: number;
  /** Routes whose served path differs from their declared path. */
  prefixedRouteCount: number;
  /**
   * Handlers dropped because they hang off a router with no readable mount, so their
   * served path is unknown. A recall cost, taken deliberately to avoid claiming an
   * endpoint at a path nothing answers on.
   */
  unmountedRouteCount: number;
}

/**
 * Erase path parameters so a client's concrete URL can be compared with a server's
 * template.
 *
 *   `/users/:id`          → `/users/{}`
 *   `/users/{id}`         → `/users/{}`
 *   `/users/<int:id>`     → `/users/{}`      (Django)
 *   `/users/*`            → `/users/{}`
 *   `/users/123`          → `/users/{}`      (a bare number is a value, not a route name)
 *   `/api/v1/users`       → `/api/v1/users`  (v1 is part of the path, not a parameter)
 *
 * A trailing slash is dropped and the result is lower-cased: HTTP paths are
 * case-sensitive in principle and case-insensitive in practice, and matching a client
 * that wrote `/Users` against a server that wrote `/users` is the right call.
 *
 * The numeric rule is the one that carries risk: it is what lets `/users/123` match
 * `/users/:id`, and it is also why path matching ALONE can never verify a relation.
 */
export function normalizePath(path: string): string {
  const withoutQuery = path.split(/[?#]/)[0];
  const trimmed = withoutQuery.replace(/\/+$/, "") || "/";
  const segments = trimmed.split("/").map((segment) => {
    if (!segment) return segment;
    // Explicit parameter syntaxes across frameworks.
    if (/^[:*$]/.test(segment)) return "{}";
    if (/^\{.*\}$/.test(segment)) return "{}";
    if (/^<.*>$/.test(segment)) return "{}";
    if (/^\[.*\]$/.test(segment)) return "{}";
    // A segment that is entirely a number, a uuid, or a template hole is a value.
    if (/^\d+$/.test(segment)) return "{}";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return "{}";
    if (/^\$\{.*\}$/.test(segment)) return "{}";
    return segment.toLowerCase();
  });
  return segments.join("/") || "/";
}

export function routeKey(method: string, normalizedPath: string): string {
  return `${method.toUpperCase()} ${normalizedPath}`;
}

/**
 * Join a mount prefix onto a handler path.
 *
 * `/api` + `/users/:id` → `/api/users/:id`; `/api` + `/` → `/api`. Express's own rule.
 */
export function joinRoutePath(prefix: string, path: string): string {
  const left = prefix.replace(/\/+$/, "");
  const right = path.startsWith("/") ? path : `/${path}`;
  if (right === "/") return left || "/";
  return `${left}${right}` || "/";
}

/**
 * Split a `route` node's name into method and path.
 *
 * Returns null for anything that is not `<METHOD> <path>` — a GraphQL operation node,
 * a framework mount, a route the engine could not name. Silence is correct: a route we
 * cannot read is not a route we should guess at.
 */
export function parseRouteNode(node: CodeGraphNode): { method: string; path: string } | null {
  const parsed = splitRouteName(node.name);
  if (!parsed) return null;
  if (!HTTP_METHODS.has(parsed.method)) return null;
  return parsed;
}

/** The mount half of the same node shape: `USE /api`. */
export function parseMountNode(node: CodeGraphNode): { path: string } | null {
  const parsed = splitRouteName(node.name);
  if (!parsed || parsed.method !== "USE") return null;
  return { path: parsed.path };
}

function splitRouteName(rawName: string): { method: string; path: string } | null {
  const raw = rawName.trim();
  const space = raw.indexOf(" ");
  if (space === -1) return null;
  const method = raw.slice(0, space).toUpperCase();
  const path = raw.slice(space + 1).trim();
  if (!path.startsWith("/")) return null;
  return { method, path };
}

// ── Reading the one line a route or a mount sits on ───────────────────────────

/**
 * The receiver a handler was registered on: `app` in `app.get("/x", …)`.
 *
 * The engine does not record it, and it is what tells `app.get` (served at its declared
 * path) apart from `router.get` (served wherever that router is mounted). Read from the
 * statement's own line, matched against the method the node already reported so a line
 * holding two calls cannot be misattributed.
 */
function receiverAt(lines: string[], line: number | undefined, method: string): string | null {
  if (line === undefined) return null;
  const text = lines[line - 1];
  if (text === undefined) return null;
  const match = new RegExp(
    `([A-Za-z_$][A-Za-z0-9_$]*)\\s*\\.\\s*${method.toLowerCase()}\\s*\\(`,
    "i",
  ).exec(text);
  return match ? match[1] : null;
}

/** What a receiver identifier was bound to, as its own declaration says. */
type ReceiverKind = "app" | "router";

/**
 * `const app = express()` → app; `const router = express.Router()` → router.
 *
 * Read from the declaration node the engine already emits (`= express()` /
 * `= Router()` / `= express.Router()`). When the file has no such node the receiver's
 * NAME decides, which is sound here because the engine only emits route nodes for
 * receivers literally named `app` or `router` in the first place.
 */
function receiverKind(
  declarations: Map<string, string>,
  file: string,
  receiver: string,
): ReceiverKind {
  const signature = declarations.get(`${file}${KEY_SEPARATOR}${receiver}`);
  if (signature) {
    if (/\bRouter\s*\(/.test(signature)) return "router";
    if (/\bexpress\s*\(\s*\)/.test(signature)) return "app";
  }
  return receiver.toLowerCase() === "app" ? "app" : "router";
}

interface ParsedMount {
  receiver: string;
  prefix: string;
  /** The second argument, verbatim: `usersRouter`, `require("./users")`, `[a, b]`. */
  argument: string;
  snippet: string;
}

/**
 * `app.use("/api", usersRouter)` → receiver `app`, prefix `/api`, argument `usersRouter`.
 *
 * Only a literal prefix is accepted. `app.use(PREFIX, r)` returns null, which leaves the
 * mounted router uncomposed — the honest outcome for a path that is decided at runtime.
 */
function parseMountAt(lines: string[], line: number | undefined, prefix: string): ParsedMount | null {
  if (line === undefined) return null;
  const text = lines[line - 1];
  if (text === undefined) return null;

  const match = /([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*use\s*\(\s*(['"`])([^'"`]*)\2\s*,\s*(.+?)\s*\)\s*;?\s*$/.exec(
    text.trim(),
  );
  if (!match) return null;
  // The engine already parsed the prefix out of the same statement. If the two readings
  // disagree, this line is not the statement the node meant and nothing is assumed.
  if (match[3] !== prefix) return null;

  return {
    receiver: match[1],
    prefix: match[3],
    argument: match[4],
    snippet: text.trim().slice(0, 240),
  };
}

/** `import x from "./y"`, `import * as x from "./y"`, `const x = require("./y")`. */
function moduleBindings(source: string): Map<string, string> {
  const out = new Map<string, string>();
  const importDefault = /import\s+(?:\*\s+as\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s+['"]([^'"]+)['"]/g;
  const requireBinding = /(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [importDefault, requireBinding]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) out.set(m[1], m[2]);
  }
  return out;
}

/** `require("./users")` written straight into the mount call. */
function inlineRequireSpecifier(argument: string): string | null {
  const match = /^require\(\s*['"]([^'"]+)['"]\s*\)$/.exec(argument.trim());
  return match ? match[1] : null;
}

/**
 * Split `mw, usersRouter` into its top-level arguments.
 *
 * `app.use("/api", authMiddleware, usersRouter)` mounts BOTH at `/api`; which of them
 * carries routes is not this function's business, so every argument is returned and
 * each is resolved independently. Guessing that "the router is the last one" would be
 * wrong for `app.use("/api", router, errorHandler)`.
 */
function splitTopLevelArguments(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) { escaped = false; continue; }
    if (quote) {
      if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** Directory part of a repository-relative path, `""` for a root-level file. */
function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/** Normalise `a/./b`, `a/../b` — no filesystem involved, these are index paths. */
function normalizeRelative(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

const SOURCE_EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * A relative specifier → the indexed file it names.
 *
 * Only files the graph indexed are candidates, so this can neither reach outside the
 * repository nor invent a module. `./users.js` also resolves to `users.ts`, because
 * that is what an ESM-style TypeScript import means.
 */
function resolveRelativeSpecifier(
  specifier: string,
  fromFile: string,
  indexed: Set<string>,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = normalizeRelative(`${dirOf(fromFile)}/${specifier}`);
  if (!base) return null;

  const stems = [base];
  // `./users.js` in TypeScript source means `./users.ts`.
  const jsExtension = /\.(m|c)?js$/.exec(base);
  if (jsExtension) stems.push(base.slice(0, jsExtension.index));

  for (const stem of stems) {
    for (const extension of SOURCE_EXTENSIONS) {
      const candidate = `${stem}${extension}`;
      if (candidate && indexed.has(candidate)) return candidate;
    }
    for (const extension of SOURCE_EXTENSIONS) {
      if (!extension) continue;
      const candidate = `${stem}/index${extension}`;
      if (indexed.has(candidate)) return candidate;
    }
  }
  return null;
}

// ── Mount graph ───────────────────────────────────────────────────────────────

/**
 * Separator inside a router key.
 *
 * NUL, written as an escape rather than as a literal control character so this file
 * stays readable text. A file path may contain a space; it cannot contain NUL, so two
 * different routers can never collide on one key.
 */
const KEY_SEPARATOR = "\u0000";

/** A router identity: the file it lives in, and the identifier it is bound to. */
function routerKey(file: string, receiver: string): string {
  return `${file}${KEY_SEPARATOR}${receiver}`;
}
/** Every receiver in a file — for a cross-file mount, which names one target file. */
function fileKey(file: string): string {
  return `${file}${KEY_SEPARATOR}*`;
}

interface MountEdge {
  parent: string;
  prefix: string;
  evidence: MountEvidence;
}

interface GraphRoutes {
  /** Method routes, with the router key each was registered on. */
  routes: Array<{ node: CodeGraphNode; method: string; path: string; key: string | null }>;
  /** child router key → the mounts that reach it. */
  mountsByChild: Map<string, MountEdge[]>;
  /** `file` + NUL + `identifier` → the declaration's signature, for receiverKind. */
  declarations: Map<string, string>;
  /**
   * file → every receiver identifier seen in it, from handlers AND from mounts.
   *
   * Mounts count: a router file that only forwards to sub-routers (`router.use("/users",
   * usersRouter)`) has no handler of its own, and leaving it out of this map is what
   * makes a two-level mount chain break at the middle link.
   */
  receiversByFile: Map<string, Set<string>>;
  mountCount: number;
  mountResolvedCount: number;
}

/**
 * Read one graph's route nodes and mount statements into a composable shape.
 *
 * Source is read only for files that carry a route or mount node, so a repository with
 * no HTTP surface costs nothing.
 */
function readGraphRoutes(handle: CodeGraphHandle): GraphRoutes {
  const out: GraphRoutes = {
    routes: [],
    mountsByChild: new Map(),
    declarations: new Map(),
    receiversByFile: new Map(),
    mountCount: 0,
    mountResolvedCount: 0,
  };
  const noteReceiver = (file: string, receiver: string): void => {
    const set = out.receiversByFile.get(file);
    if (set) set.add(receiver);
    else out.receiversByFile.set(file, new Set([receiver]));
  };

  const nodes = handle.nodesOfKind("route").slice(0, MAX_ROUTES_PER_GRAPH);
  const relevant = nodes.filter((n) => !isTestFile(n.filePath));
  if (relevant.length === 0) return out;

  // `const app = express()` / `const router = Router()` — the engine records both as
  // ordinary declarations, which is all that is needed to tell a root from a router.
  for (const kind of ["constant", "variable"] as const) {
    for (const node of handle.nodesOfKind(kind)) {
      if (!node.name || node.signature === undefined) continue;
      out.declarations.set(`${node.filePath}${KEY_SEPARATOR}${node.name}`, node.signature);
    }
  }

  const sources = new Map<string, string[] | null>();
  const linesOf = (file: string): string[] | null => {
    if (sources.has(file)) return sources.get(file) ?? null;
    const text = handle.readIndexedFile(file);
    const lines = text === null ? null : text.split("\n");
    sources.set(file, lines);
    return lines;
  };
  const bindings = new Map<string, Map<string, string>>();
  const bindingsOf = (file: string): Map<string, string> => {
    const cached = bindings.get(file);
    if (cached) return cached;
    const lines = linesOf(file);
    const parsed = lines ? moduleBindings(lines.join("\n")) : new Map<string, string>();
    bindings.set(file, parsed);
    return parsed;
  };
  const indexed = new Set(handle.indexedFiles());

  // Pass 1: method routes, each attributed to the receiver it was registered on.
  for (const node of relevant) {
    const parsed = parseRouteNode(node);
    if (!parsed) continue;
    const lines = linesOf(node.filePath);
    const receiver = lines ? receiverAt(lines, node.startLine, parsed.method) : null;
    if (receiver) noteReceiver(node.filePath, receiver);
    out.routes.push({
      node,
      method: parsed.method,
      path: parsed.path,
      key: receiver ? routerKey(node.filePath, receiver) : null,
    });
  }

  // Pass 2: mounts. Each one links a parent receiver to a child router.
  for (const node of relevant) {
    const mount = parseMountNode(node);
    if (!mount) continue;
    out.mountCount++;

    const lines = linesOf(node.filePath);
    if (!lines) continue;
    const parsed = parseMountAt(lines, node.startLine, mount.path);
    // A prefix that is not a literal, or a statement this scanner does not recognise.
    // The mounted router keeps its declared paths; nothing is invented.
    if (!parsed) continue;

    const evidence: MountEvidence = {
      prefix: parsed.prefix,
      file: node.filePath,
      ...(node.startLine !== undefined ? { line: node.startLine } : {}),
      snippet: parsed.snippet,
    };
    const parent = routerKey(node.filePath, parsed.receiver);
    noteReceiver(node.filePath, parsed.receiver);

    let resolvedAny = false;
    for (const argument of splitTopLevelArguments(parsed.argument)) {
      // Which router did it mount? Either a module in this repository …
      const specifier =
        inlineRequireSpecifier(argument) ?? bindingsOf(node.filePath).get(argument) ?? null;
      const targetFile = specifier
        ? resolveRelativeSpecifier(specifier, node.filePath, indexed)
        : null;

      let child: string | null = null;
      if (targetFile) {
        child = fileKey(targetFile);
      } else if (!specifier && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(argument)) {
        // … or a router declared in this same file.
        child = routerKey(node.filePath, argument);
      }
      if (!child) continue;

      resolvedAny = true;
      const list = out.mountsByChild.get(child);
      if (list) list.push({ parent, prefix: parsed.prefix, evidence });
      else out.mountsByChild.set(child, [{ parent, prefix: parsed.prefix, evidence }]);
    }
    if (resolvedAny) out.mountResolvedCount++;
  }

  return out;
}

/**
 * Every prefix chain that reaches a router, outermost mount first.
 *
 * Returns `[[]]` — one empty chain — for a router nothing mounts, which is the root
 * case and means "served at its declared path".
 */
function chainsFor(
  key: string,
  mountsByChild: Map<string, MountEdge[]>,
  fileKeyOf: (key: string) => string,
  visiting: Set<string>,
  depth: number,
): MountEvidence[][] {
  if (depth > MAX_MOUNT_DEPTH || visiting.has(key)) return [];
  // A router is reachable both by its own identifier and as "the router this file
  // exports"; a cross-file mount only knows the second.
  const edges = [...(mountsByChild.get(key) ?? []), ...(mountsByChild.get(fileKeyOf(key)) ?? [])];
  if (edges.length === 0) return [[]];

  visiting.add(key);
  const out: MountEvidence[][] = [];
  for (const edge of edges) {
    for (const parentChain of chainsFor(edge.parent, mountsByChild, fileKeyOf, visiting, depth + 1)) {
      out.push([...parentChain, edge.evidence]);
      if (out.length >= MAX_EFFECTIVE_PATHS) break;
    }
    if (out.length >= MAX_EFFECTIVE_PATHS) break;
  }
  visiting.delete(key);
  return out;
}

export function buildRouteIndex(repositories: RelationRepository[]): RouteIndex {
  const index: RouteIndex = {
    byRepository: new Map(),
    byMethodAndPath: new Map(),
    totalRoutes: 0,
    mountCount: 0,
    mountResolvedCount: 0,
    prefixedRouteCount: 0,
    unmountedRouteCount: 0,
  };

  for (const repo of repositories) {
    for (const handle of repo.graphs) {
      const graph = readGraphRoutes(handle);
      index.mountCount += graph.mountCount;
      index.mountResolvedCount += graph.mountResolvedCount;

      // A cross-file mount names a FILE, not a receiver. Applying its prefix is only
      // safe when that file holds a single router — otherwise the prefix would move
      // handlers that are served exactly where they say they are.
      const fileKeyOf = (key: string): string => {
        const file = key.split(KEY_SEPARATOR)[0];
        return (graph.receiversByFile.get(file)?.size ?? 0) === 1
          ? fileKey(file)
          : `${file}${KEY_SEPARATOR}?`;
      };

      for (const route of graph.routes) {
        const chains = route.key
          ? chainsFor(route.key, graph.mountsByChild, fileKeyOf, new Set(), 0)
          : [[]];
        // A router in a mount cycle yields no chain at all. Fall back to its declared
        // path rather than dropping the endpoint entirely.
        const usable = chains.length > 0 ? chains : [[]];

        // A handler on a router nothing mounts is not an endpoint at a known path.
        // Dropping it is the precision-first answer; see rule 5 in the file comment.
        if (route.key && usable.every((chain) => chain.length === 0)) {
          const receiver = route.key.split(KEY_SEPARATOR)[1];
          if (receiverKind(graph.declarations, route.node.filePath, receiver) === "router") {
            index.unmountedRouteCount++;
            continue;
          }
        }

        for (const chain of usable.slice(0, MAX_EFFECTIVE_PATHS)) {
          const mountPrefix = chain.map((m) => m.prefix.replace(/\/+$/, "")).join("");
          const servedPath = mountPrefix ? joinRoutePath(mountPrefix, route.path) : route.path;
          const normalizedPath = normalizePath(servedPath);
          const endpoint: RouteEndpoint = {
            repositoryId: handle.repositoryId,
            repositoryName: handle.repositoryName,
            codeGraphId: handle.codeGraphId,
            method: route.method,
            rawPath: route.path,
            servedPath,
            mountPrefix,
            mountChain: chain,
            normalizedPath,
            segmentCount: normalizedPath.split("/").filter(Boolean).length,
            file: route.node.filePath,
            ...(route.node.startLine !== undefined ? { line: route.node.startLine } : {}),
            label: route.node.name,
          };
          if (mountPrefix) index.prefixedRouteCount++;

          const byRepo = index.byRepository.get(handle.repositoryId);
          if (byRepo) byRepo.push(endpoint);
          else index.byRepository.set(handle.repositoryId, [endpoint]);

          const key = routeKey(route.method, normalizedPath);
          const byKey = index.byMethodAndPath.get(key);
          if (byKey) byKey.push(endpoint);
          else index.byMethodAndPath.set(key, [endpoint]);

          index.totalRoutes++;
        }
      }
    }
  }

  return index;
}

/**
 * Routes matching a method and path, excluding the calling repository.
 *
 * A service calling its own route is not a cross-repository relation, and a workspace
 * where a gateway proxies its own paths would otherwise produce a self-edge.
 */
export function routesMatching(
  index: RouteIndex,
  method: string,
  normalizedPath: string,
  excludeRepositoryId: string,
): RouteEndpoint[] {
  const exact = index.byMethodAndPath.get(routeKey(method, normalizedPath)) ?? [];
  return exact.filter((r) => r.repositoryId !== excludeRepositoryId);
}
