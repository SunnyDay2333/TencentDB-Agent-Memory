/**
 * Fake CodeGraph instances for retrieval tests.
 *
 * These stand in for `@colbymchenry/codegraph` at the bridge's structured seam — the same
 * shapes verified against a real index (`{node, score}` for search, `{node, edge}` for
 * relations). That lets the aggregation, attribution, failure-isolation and provenance
 * logic be tested deterministically, without indexing a repository per test.
 *
 * The 12-repository acceptance test uses REAL indexes; this is for unit-level behaviour.
 */

import type { CodeGraphInstance } from "../../engines/code/index.js";

export interface FakeSymbol {
  name: string;
  kind?: string;
  file: string;
  line?: number;
  endLine?: number;
  signature?: string;
  docstring?: string;
  qualifiedName?: string;
  /** Symbols that call this one, by name. */
  callers?: string[];
  /** Symbols this one calls, by name. */
  callees?: string[];
}

/** Deterministic node id, so relation lookups can be resolved by name. */
const idOf = (kind: string, name: string) => `${kind}:${name}`;

function toNode(sym: FakeSymbol) {
  const kind = sym.kind ?? "function";
  return {
    id: idOf(kind, sym.name),
    kind,
    name: sym.name,
    ...(sym.qualifiedName !== undefined ? { qualifiedName: sym.qualifiedName } : {}),
    filePath: sym.file,
    language: "typescript",
    startLine: sym.line ?? 1,
    endLine: sym.endLine ?? (sym.line ?? 1) + 3,
    ...(sym.signature !== undefined ? { signature: sym.signature } : {}),
    ...(sym.docstring !== undefined ? { docstring: sym.docstring } : {}),
    isExported: true,
  };
}

/**
 * Build a fake instance whose search matches on a case-insensitive substring of the
 * symbol name — crude on purpose, so a test's expectations are obvious from the fixture.
 */
export function makeFakeCodeGraph(symbols: FakeSymbol[]): CodeGraphInstance {
  const byName = new Map(symbols.map((s) => [s.name, s]));
  const byId = new Map(symbols.map((s) => [toNode(s).id, s]));

  const cg = {
    searchNodes(query: string) {
      const q = query.toLowerCase();
      return symbols
        .filter((s) => s.name.toLowerCase().includes(q) || (s.docstring ?? "").toLowerCase().includes(q))
        .map((s, i) => ({ node: toNode(s), score: 100 - i }));
    },
    getNodesByName(name: string) {
      const s = byName.get(name);
      return s ? [toNode(s)] : [];
    },
    getCallers(nodeId: string) {
      const s = byId.get(nodeId);
      if (!s) return [];
      return (s.callers ?? [])
        .map((n) => byName.get(n))
        .filter((x): x is FakeSymbol => !!x)
        .map((caller) => ({
          node: toNode(caller),
          edge: { kind: "calls", metadata: { confidence: 0.9 } },
        }));
    },
    getCallees(nodeId: string) {
      const s = byId.get(nodeId);
      if (!s) return [];
      return (s.callees ?? [])
        .map((n) => byName.get(n))
        .filter((x): x is FakeSymbol => !!x)
        .map((callee) => ({
          node: toNode(callee),
          edge: { kind: "calls", metadata: { confidence: 0.8 } },
        }));
    },
    getStats: () => ({ files: 1, nodes: symbols.length, edges: 0 }),
  };

  return { cg, handler: {}, projectRoot: "/fake" } as unknown as CodeGraphInstance;
}

/** An instance whose every query throws — for failure-isolation tests. */
export function makeBrokenCodeGraph(message = "index corrupted"): CodeGraphInstance {
  const boom = () => {
    throw new Error(message);
  };
  return {
    cg: { searchNodes: boom, getNodesByName: boom, getCallers: boom, getCallees: boom },
    handler: {},
    projectRoot: "/broken",
  } as unknown as CodeGraphInstance;
}

/** An instance that never answers — for timeout tests. */
export function makeHangingCodeGraph(): CodeGraphInstance {
  const hang = () => new Promise(() => {});
  return {
    cg: { searchNodes: hang, getNodesByName: hang, getCallers: hang, getCallees: hang },
    handler: {},
    projectRoot: "/hanging",
  } as unknown as CodeGraphInstance;
}
