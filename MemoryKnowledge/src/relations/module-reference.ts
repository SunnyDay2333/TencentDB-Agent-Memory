/**
 * Every way one file in this workspace names a module in another package.
 *
 * Phase 2B originally read exactly one of them: the engine's `import` node, which it
 * emits for ES module syntax. The first live run said what that costs — twelve real
 * repositories (the Express ecosystem), 12 manifests read, 26 package dependencies
 * found, and **zero** import candidates. Not one. Because that ecosystem is CommonJS:
 *
 *     var send = require('send')
 *
 * produces no `import` node at all. It produces a `variable` node named `send` whose
 * `signature` is `= require('send')` — the specifier, verbatim, in the graph, just
 * under a different kind. Verified against a real index, not assumed.
 *
 * So this module normalises both spellings into one `ModuleReference`, and every
 * consumer reads that instead of `nodesOfKind("import")`. The rule for what counts is
 * unchanged and deliberately narrow: the specifier must appear as a STRING LITERAL in
 * the graph's own record of the statement. Nothing is inferred from a variable, a
 * computed path or a dynamic `import()`.
 *
 * Known gap, recorded rather than papered over: a destructured require
 *
 *     const { createError } = require('http-errors')
 *
 * produces NO node of any kind — the engine binds no single identifier to it. Those
 * dependencies are invisible to this layer and show up as false negatives, never as
 * false positives. See the Phase 2B.5 report for the measured impact.
 */

import type { CodeGraphNode } from "../engines/code/index.js";
import type { CodeGraphHandle } from "./context.js";
import { parseImportStatement, type ImportBinding } from "./import-statement.js";

/** How the source file spelled the dependency. Reported on evidence, never guessed. */
export type ModuleReferenceForm = "esm_import" | "commonjs_require";

export interface ModuleReference {
  /** Raw specifier as written: `@company/auth-sdk`, `send/lib/thing`, `./local`. */
  specifier: string;
  form: ModuleReferenceForm;

  /**
   * The statement, for evidence.
   *
   * For an ESM import this is the engine's verbatim `signature`. For a require it is
   * `<binding> = require('<specifier>')` — the engine's own two fields joined, which
   * omits the `var` / `const` keyword and nothing else. `statementVerbatim` says which
   * of the two a reader is looking at.
   */
  statement: string;
  statementVerbatim: boolean;

  file: string;
  line?: number;
  endLine?: number;
  language?: string;

  /** Named bindings the statement pulls out of the target. ESM only. */
  named: ImportBinding[];
  hasDefault: boolean;
  hasNamespace: boolean;
  sideEffectOnly: boolean;
}

/**
 * `= require('x')` / `= require("x")`, and nothing else.
 *
 * Anchored at both ends so `= wrap(require('x'))`, `= require(dynamic)` and
 * `= require('x').create()` do not match: each of those means the binding is not the
 * module, and attaching evidence to it would misdescribe the source.
 */
const REQUIRE_SIGNATURE = /^\s*=\s*require\(\s*(['"])([^'"]+)\1\s*\)\s*;?\s*$/;

/** Node kinds a `const x = require(...)` / `var x = require(...)` can land on. */
const REQUIRE_BEARING_KINDS = ["variable", "constant"] as const;

/** Ceiling on module references read per graph, mirroring the import cap. */
const MAX_REFERENCES_PER_GRAPH = 50_000;

function esmReference(node: CodeGraphNode): ModuleReference | null {
  if (!node.name) return null;
  const parsed = parseImportStatement(node.signature);
  return {
    specifier: node.name,
    form: "esm_import",
    statement: node.signature ?? node.name,
    statementVerbatim: node.signature !== undefined,
    file: node.filePath,
    ...(node.startLine !== undefined ? { line: node.startLine } : {}),
    ...(node.endLine !== undefined ? { endLine: node.endLine } : {}),
    ...(node.language !== undefined ? { language: node.language } : {}),
    named: parsed.named,
    hasDefault: parsed.hasDefault,
    hasNamespace: parsed.hasNamespace,
    sideEffectOnly: parsed.sideEffectOnly,
  };
}

function requireReference(node: CodeGraphNode): ModuleReference | null {
  if (!node.name || node.signature === undefined) return null;
  const match = REQUIRE_SIGNATURE.exec(node.signature);
  if (!match) return null;
  const specifier = match[2];
  if (!specifier) return null;
  return {
    specifier,
    form: "commonjs_require",
    statement: `${node.name} ${node.signature.trim()}`,
    statementVerbatim: false,
    file: node.filePath,
    ...(node.startLine !== undefined ? { line: node.startLine } : {}),
    ...(node.endLine !== undefined ? { endLine: node.endLine } : {}),
    ...(node.language !== undefined ? { language: node.language } : {}),
    // `var send = require('send')` binds the module object itself, exactly like a
    // default import. It names no export of the target, so no symbol is resolvable
    // from it — which is the accurate answer, not a shortcoming to work around.
    named: [],
    hasDefault: true,
    hasNamespace: false,
    sideEffectOnly: false,
  };
}

/**
 * Every module reference one graph makes, ESM and CommonJS alike.
 *
 * Order is stable: ESM imports first in the engine's own order, then requires. Two runs
 * over an unchanged graph produce the same list, which is what keeps relation ids and
 * the rebuild's output deterministic.
 */
export function moduleReferences(handle: CodeGraphHandle): ModuleReference[] {
  const out: ModuleReference[] = [];

  for (const node of handle.nodesOfKind("import")) {
    const reference = esmReference(node);
    if (reference) out.push(reference);
    if (out.length >= MAX_REFERENCES_PER_GRAPH) return out;
  }

  for (const kind of REQUIRE_BEARING_KINDS) {
    for (const node of handle.nodesOfKind(kind)) {
      const reference = requireReference(node);
      if (reference) out.push(reference);
      if (out.length >= MAX_REFERENCES_PER_GRAPH) return out;
    }
  }

  return out;
}
