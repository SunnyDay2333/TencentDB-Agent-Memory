/**
 * HttpClientIndex — every outbound HTTP call this layer can see.
 *
 * The CodeGraph engine stores no string literals and no call arguments, so
 * `axios.get(`${USER_SERVICE}/users/${id}`)` produces exactly zero nodes and zero
 * edges. That was verified against a real index, not assumed. Adding it to the engine
 * would be a parser change across forty languages; this layer instead reads the source
 * itself, under three hard limits that keep it from becoming a general file reader:
 *
 *   1. Only files the graph ALREADY indexed are opened, so the engine's ignore rules,
 *      `node_modules` exclusion and language detection all still apply.
 *   2. Only JS/TS files, because those are the only clients this version understands.
 *   3. Only `fetch(...)` and `axios.<method>(...)`. A generic `client.get(...)` is not
 *      matched: a wrapper's method name says nothing about HTTP, and matching it would
 *      flood the candidate space with calls that are not requests at all.
 *
 * Everything this produces is a CANDIDATE input. A client call on its own never
 * verifies a relation — see `http-resolver.ts` for the evidence a relation demands.
 */

import type { CodeGraphNode } from "../../engines/code/index.js";
import type { CodeGraphHandle, RelationRepository } from "../context.js";
import { isTestFile } from "./symbol-index.js";
import { normalizePath } from "./route-index.js";

/** Ceiling on files opened per graph. A 50k-file monorepo degrades, never stalls. */
const MAX_FILES_PER_GRAPH = 3_000;
/** Ceiling on client calls captured per graph. */
const MAX_CALLS_PER_GRAPH = 2_000;

const JS_TS_FILE = /\.(m?[jt]sx?|cjs|cts|mts)$/i;

/** One outbound call site, as far as static text can describe it. */
export interface HttpClientCall {
  repositoryId: string;
  repositoryName: string;
  codeGraphId: string;

  /** `GET`, `POST`, … Defaults to `GET` when the call does not say. */
  method: string;
  /** Whether the method was written down or assumed. Affects the signal emitted. */
  methodExplicit: boolean;

  /** The URL expression verbatim, e.g. "`${USER_SERVICE}/users/${id}`". */
  urlExpression: string;
  /** Path part with interpolations erased, e.g. `/users/{}`. Empty when unreadable. */
  normalizedPath: string;
  /** Host from a literal URL (`http://user-service:8080/…`), when there is one. */
  literalHost?: string;
  /**
   * Identifiers the URL is built from — `USER_SERVICE`, `config.userServiceUrl`,
   * `process.env.USER_SERVICE_URL`. The raw material for identifying the callee.
   */
  baseExpressions: string[];

  /** Which client produced it. Evidence only. */
  client: "fetch" | "axios";

  file: string;
  line: number;
  /** Enclosing function/method, when a graph node covers that line. */
  callerSymbol?: string;
  callerQualifiedName?: string;
  callerLine?: number;
  callerEndLine?: number;

  /** Verbatim source line, for evidence. */
  snippet: string;
}

export interface HttpClientIndex {
  byRepository: Map<string, HttpClientCall[]>;
  totalCalls: number;
  filesScanned: number;
  /** True when a cap was hit, so a missing call can be explained rather than puzzled at. */
  truncated: boolean;
}

// ── Call-site recognition ─────────────────────────────────────────────────────

/** `axios.get(`, `axios.post(`, … — the method is in the name. */
const AXIOS_CALL = /\baxios\s*\.\s*(get|post|put|patch|delete|head|options)\s*\(/gi;
/** `fetch(` — the method, if any, is in the second argument. */
const FETCH_CALL = /(?<![.\w$])fetch\s*\(/g;

/** Line number (1-based) of an offset in a source string. */
function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Text from an opening delimiter to its match, respecting nesting and quotes.
 *
 * Needed because a URL argument routinely contains parentheses of its own
 * (`fetch(buildUrl(id))`) and template literals contain `${…}` expressions. Returns
 * null when the delimiter never closes inside the budget, which is the safe answer for
 * a file this scanner does not understand.
 */
function readBalanced(source: string, openIndex: number): string | null {
  const open = source[openIndex];
  const close = open === "(" ? ")" : open === "{" ? "}" : null;
  if (!close) return null;

  let depth = 0;
  let quote: string | null = null;
  let escaped = false;

  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return source.slice(openIndex + 1, i);
    }
  }
  return null;
}

/**
 * Split an argument list on top-level commas only.
 *
 * `fetch(url, { method: "POST", headers: {...} })` must yield two arguments, not five.
 */
function splitArguments(argsText: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  let start = 0;

  for (let i = 0; i < argsText.length; i++) {
    const ch = argsText[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      out.push(argsText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argsText.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

// ── URL expression parsing ────────────────────────────────────────────────────

export interface ParsedUrlExpression {
  /** Path with interpolations erased. Empty when no path could be read. */
  normalizedPath: string;
  literalHost?: string;
  baseExpressions: string[];
}

/** Stands in for an interpolated value while an expression is flattened to text. */
const HOLE = "\u0000";

/** An identifier or dotted member chain: `USER_SERVICE`, `process.env.X`, `cfg.a.b`. */
const IDENTIFIER_CHAIN = /[A-Za-z_$][A-Za-z0-9_$]*(?:\s*\.\s*[A-Za-z_$][A-Za-z0-9_$]*)*/g;

/**
 * Turn a URL expression into a path plus the identifiers its PREFIX is built from.
 *
 * Handles the three shapes that cover almost every real client call:
 *
 *   "/users/1"                        literal
 *   `${USER_SERVICE}/users/${id}`     template literal
 *   USER_SERVICE + "/users/" + id     concatenation
 *
 * The asymmetry that makes the whole HTTP resolver safe: an interpolation BEFORE the
 * path names the SERVICE being addressed, while one INSIDE the path is a VALUE and
 * becomes a `{}` hole. So `${USER_SERVICE}` is a clue about the callee and `${id}` is
 * not — mixing them would let a loop variable that happens to be called `userService`
 * identify a repository, which is precisely the guess this layer must never make.
 *
 * Keeping that separation means tracking WHERE each interpolation landed, not just that
 * it existed, which is why the expression is flattened with positions rather than by a
 * plain `String.replace`.
 */
export function parseUrlExpression(expression: string): ParsedUrlExpression | null {
  const raw = expression.trim();
  if (!raw) return null;

  // Flatten to text, recording each interpolation's offset and the identifiers it
  // mentioned. The sentinel is NUL rather than a space because a literal space can
  // legitimately appear in a URL string.
  let flattened = "";
  const holes: Array<{ offset: number; identifiers: string[] }> = [];

  const pushHole = (text: string): void => {
    const identifiers: string[] = [];
    collectIdentifiers(text, identifiers);
    holes.push({ offset: flattened.length, identifiers });
    flattened += HOLE;
  };

  if (raw.startsWith("`") && raw.endsWith("`") && raw.length >= 2) {
    const body = raw.slice(1, -1);
    const interpolation = /\$\{([^}]*)\}/g;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = interpolation.exec(body)) !== null) {
      flattened += body.slice(cursor, match.index);
      pushHole(match[1]);
      cursor = match.index + match[0].length;
    }
    flattened += body.slice(cursor);
  } else if (/^['"]/.test(raw) && raw.length >= 2 && raw[0] === raw[raw.length - 1]) {
    flattened = raw.slice(1, -1);
  } else if (raw.includes("+")) {
    // Concatenation: string pieces contribute text, everything else is a hole.
    for (const piece of raw.split("+")) {
      const p = piece.trim();
      if (!p) continue;
      if (/^['"`]/.test(p) && p.length >= 2 && p[0] === p[p.length - 1]) {
        flattened += p.slice(1, -1);
      } else {
        pushHole(p);
      }
    }
  } else {
    // A bare identifier or call — no readable path at all.
    return null;
  }

  // Absolute URL: pull the host out, keep the rest as the path.
  let literalHost: string | undefined;
  let consumed = 0;
  const schemeMatch = flattened.match(/^[a-z][a-z0-9+.-]*:\/\/([^/]*)/i);
  if (schemeMatch) {
    const host = schemeMatch[1].replace(/:\d+$/, "");
    // `http://${HOST}/users` has a literal scheme but an interpolated host. The hole's
    // identifiers still count as a clue; there is simply no literal host to report, and
    // reporting the sentinel as one would be worse than reporting none.
    if (host && !host.includes(HOLE)) literalHost = host;
    consumed = schemeMatch[0].length;
  }

  // Everything up to the first `/` after the scheme is base; the rest is path.
  const firstSlash = flattened.indexOf("/", consumed);
  if (firstSlash === -1) return null;
  const pathPart = flattened.slice(firstSlash);

  // ONLY holes before the path contribute clues. `${id}` in `/users/${id}` does not.
  const baseExpressions = new Set<string>();
  for (const hole of holes) {
    if (hole.offset >= firstSlash) break;
    for (const identifier of hole.identifiers) baseExpressions.add(identifier);
  }

  // A sentinel inside the path is a value, so it becomes a `{}` hole.
  const withHoles = pathPart.split(HOLE).join("{}");
  const normalizedPath = normalizePath(withHoles);
  if (!normalizedPath.startsWith("/")) return null;

  return {
    normalizedPath,
    ...(literalHost ? { literalHost } : {}),
    baseExpressions: [...baseExpressions],
  };
}

function collectIdentifiers(text: string, into: string[]): void {
  const matches = text.match(IDENTIFIER_CHAIN);
  if (!matches) return;
  for (const m of matches) {
    const cleaned = m.replace(/\s+/g, "");
    if (cleaned) into.push(cleaned);
  }
}

/** `{ method: "POST" }` → `POST`. Anything unreadable → null, and the caller assumes GET. */
function methodFromFetchOptions(optionsText: string | undefined): string | null {
  if (!optionsText) return null;
  const match = optionsText.match(/\bmethod\s*:\s*['"`]([A-Za-z]+)['"`]/);
  return match ? match[1].toUpperCase() : null;
}

// ── Scanning ──────────────────────────────────────────────────────────────────

/** Function/method nodes of one file, so a call can be attributed to its caller. */
function enclosingSymbolLookup(handle: CodeGraphHandle): Map<string, CodeGraphNode[]> {
  const byFile = new Map<string, CodeGraphNode[]>();
  for (const kind of ["function", "method"] as const) {
    for (const node of handle.nodesOfKind(kind)) {
      if (node.startLine === undefined) continue;
      const list = byFile.get(node.filePath);
      if (list) list.push(node);
      else byFile.set(node.filePath, [node]);
    }
  }
  return byFile;
}

/** The tightest function/method whose line range contains `line`. */
function enclosingSymbol(nodes: CodeGraphNode[] | undefined, line: number): CodeGraphNode | null {
  if (!nodes) return null;
  let best: CodeGraphNode | null = null;
  for (const node of nodes) {
    const start = node.startLine ?? 0;
    const end = node.endLine ?? start;
    if (line < start || line > end) continue;
    if (!best || start > (best.startLine ?? 0)) best = node;
  }
  return best;
}

function scanFile(
  handle: CodeGraphHandle,
  file: string,
  source: string,
  symbolsByFile: Map<string, CodeGraphNode[]>,
  out: HttpClientCall[],
): void {
  const lines = source.split("\n");
  const symbols = symbolsByFile.get(file);

  const record = (
    client: "fetch" | "axios",
    method: string,
    methodExplicit: boolean,
    urlExpression: string,
    offset: number,
  ): void => {
    const parsed = parseUrlExpression(urlExpression);
    // No readable path — a fully dynamic URL. Nothing to match against; dropped rather
    // than recorded, because a call with no path cannot produce or refute a candidate.
    if (!parsed) return;

    const line = lineAt(source, offset);
    const caller = enclosingSymbol(symbols, line);
    out.push({
      repositoryId: handle.repositoryId,
      repositoryName: handle.repositoryName,
      codeGraphId: handle.codeGraphId,
      method,
      methodExplicit,
      urlExpression: urlExpression.slice(0, 200),
      normalizedPath: parsed.normalizedPath,
      ...(parsed.literalHost ? { literalHost: parsed.literalHost } : {}),
      baseExpressions: parsed.baseExpressions,
      client,
      file,
      line,
      ...(caller
        ? {
            callerSymbol: caller.name,
            ...(caller.qualifiedName !== undefined ? { callerQualifiedName: caller.qualifiedName } : {}),
            ...(caller.startLine !== undefined ? { callerLine: caller.startLine } : {}),
            ...(caller.endLine !== undefined ? { callerEndLine: caller.endLine } : {}),
          }
        : {}),
      snippet: (lines[line - 1] ?? "").trim().slice(0, 240),
    });
  };

  AXIOS_CALL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AXIOS_CALL.exec(source)) !== null) {
    const openIndex = match.index + match[0].length - 1;
    const args = readBalanced(source, openIndex);
    if (args === null) continue;
    const first = splitArguments(args)[0];
    if (!first) continue;
    record("axios", match[1].toUpperCase(), true, first, match.index);
  }

  FETCH_CALL.lastIndex = 0;
  while ((match = FETCH_CALL.exec(source)) !== null) {
    const openIndex = match.index + match[0].length - 1;
    const args = readBalanced(source, openIndex);
    if (args === null) continue;
    const parts = splitArguments(args);
    if (parts.length === 0) continue;
    const explicit = methodFromFetchOptions(parts[1]);
    record("fetch", explicit ?? "GET", explicit !== null, parts[0], match.index);
  }
}

export function buildHttpClientIndex(repositories: RelationRepository[]): HttpClientIndex {
  const index: HttpClientIndex = {
    byRepository: new Map(),
    totalCalls: 0,
    filesScanned: 0,
    truncated: false,
  };

  for (const repo of repositories) {
    for (const handle of repo.graphs) {
      const files = handle
        .indexedFiles()
        .filter((f) => JS_TS_FILE.test(f) && !isTestFile(f));
      if (files.length > MAX_FILES_PER_GRAPH) index.truncated = true;

      const symbolsByFile = enclosingSymbolLookup(handle);
      const calls: HttpClientCall[] = [];

      for (const file of files.slice(0, MAX_FILES_PER_GRAPH)) {
        const source = handle.readIndexedFile(file);
        if (source === null) continue;
        index.filesScanned++;
        // Cheap pre-filter: skip the file entirely unless a client name appears in it.
        if (!source.includes("fetch(") && !source.includes("axios")) continue;
        scanFile(handle, file, source, symbolsByFile, calls);
        if (calls.length >= MAX_CALLS_PER_GRAPH) {
          index.truncated = true;
          break;
        }
      }

      if (calls.length === 0) continue;
      const existing = index.byRepository.get(handle.repositoryId);
      if (existing) existing.push(...calls);
      else index.byRepository.set(handle.repositoryId, calls);
      index.totalCalls += calls.length;
    }
  }

  return index;
}
