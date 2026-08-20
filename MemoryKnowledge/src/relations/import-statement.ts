/**
 * Parsing the ONE thing the CodeGraph engine does not break an import into: its bindings.
 *
 * The engine gives us the specifier as `Node.name` and the verbatim statement as
 * `Node.signature`. It turns the bindings into internal `references` edges, which
 * resolve inside a repository and therefore never point at another one. So to answer
 * "which symbol of the target package does this import actually pull in", the statement
 * text has to be read.
 *
 * This is a small parser over a small grammar, not a JS parser. It handles the ES module
 * import forms and refuses anything it does not recognise, because the consequence of a
 * wrong answer here is a symbol-level edge pointing at the wrong symbol — worse than no
 * symbol at all. Every uncertain case degrades to "no named bindings", which downgrades
 * the relation to repository level rather than guessing.
 */

/** One `{ imported as local }` pair. `local` equals `imported` when there is no alias. */
export interface ImportBinding {
  /** The name as the TARGET package exports it. This is what gets resolved. */
  imported: string;
  /** The name as the SOURCE file refers to it. Reported, never resolved against. */
  local: string;
}

export interface ParsedImportStatement {
  /** Named bindings — the only form that identifies a symbol in the target. */
  named: ImportBinding[];
  /** `import x from "m"` — the target symbol is the module's default, not a name. */
  hasDefault: boolean;
  /** `import * as ns from "m"` — pulls the whole module, names nothing. */
  hasNamespace: boolean;
  /** `import "m"` — a side-effect import; establishes the dependency, names nothing. */
  sideEffectOnly: boolean;
  /** `import type { T } from "m"` — erased at runtime, still a real source dependency. */
  typeOnly: boolean;
}

const EMPTY: ParsedImportStatement = {
  named: [],
  hasDefault: false,
  hasNamespace: false,
  sideEffectOnly: false,
  typeOnly: false,
};

/** A JS identifier, plus `default` which is legal inside a named clause. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isIdentifier(value: string): boolean {
  return IDENTIFIER.test(value);
}

/**
 * Split a `{ … }` clause on commas.
 *
 * Named clauses cannot nest braces or contain strings, so a plain split is correct
 * here — there is no case where a comma inside the braces means something else.
 */
function parseNamedClause(clause: string): ImportBinding[] {
  const out: ImportBinding[] = [];
  for (const raw of clause.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;

    // `type X` / `type X as Y` — TS inline type specifier. The binding is still a real
    // named import of X; only its erasure differs.
    const withoutInlineType = entry.replace(/^type\s+/, "");

    const asMatch = withoutInlineType.match(/^(\S+)\s+as\s+(\S+)$/);
    if (asMatch) {
      const [, imported, local] = asMatch;
      // `default as X` is the default export under a name — not a named export.
      if (imported === "default") continue;
      if (!isIdentifier(imported) || !isIdentifier(local)) continue;
      out.push({ imported, local });
      continue;
    }

    if (!isIdentifier(withoutInlineType)) continue;
    out.push({ imported: withoutInlineType, local: withoutInlineType });
  }
  return out;
}

/**
 * Parse an ES import statement.
 *
 * Returns `EMPTY` for anything unrecognised — a CommonJS `require`, a dynamic
 * `import()`, a language whose statement text does not follow this grammar. That is the
 * safe direction: no bindings means the relation stays at repository level.
 */
export function parseImportStatement(statement: string | undefined): ParsedImportStatement {
  if (!statement) return EMPTY;
  // Collapse newlines: a multi-line `import {\n a,\n b\n} from "m"` is one statement.
  const text = statement.replace(/\s+/g, " ").trim();
  if (!text.startsWith("import")) return EMPTY;

  const typeOnly = /^import\s+type\s/.test(text);

  // `import "module"` — nothing between `import` and the specifier.
  if (/^import\s+['"]/.test(text)) {
    return { ...EMPTY, sideEffectOnly: true };
  }

  // Everything between `import` and the final `from`.
  const fromAt = text.lastIndexOf(" from ");
  if (fromAt === -1) return EMPTY;
  let clause = text.slice("import".length, fromAt).trim();
  if (typeOnly) clause = clause.replace(/^type\s+/, "").trim();
  if (!clause) return EMPTY;

  let hasDefault = false;
  let hasNamespace = false;
  let named: ImportBinding[] = [];

  // Peel the braced clause out first; whatever remains is the default and/or namespace.
  const braceStart = clause.indexOf("{");
  const braceEnd = clause.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    named = parseNamedClause(clause.slice(braceStart + 1, braceEnd));
    clause = (clause.slice(0, braceStart) + clause.slice(braceEnd + 1)).trim();
  }

  // What is left is the default binding, a `* as ns` namespace, or both.
  for (const part of clause.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const namespaceMatch = entry.match(/^\*\s*as\s+(\S+)$/);
    if (namespaceMatch) {
      if (isIdentifier(namespaceMatch[1])) hasNamespace = true;
      continue;
    }
    if (isIdentifier(entry)) hasDefault = true;
  }

  return { named, hasDefault, hasNamespace, sideEffectOnly: false, typeOnly };
}
