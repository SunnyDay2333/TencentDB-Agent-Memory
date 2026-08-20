/**
 * PackageIndex — who PROVIDES which package name, and who DECLARES a dependency on one.
 *
 * This is the highest-certainty data in the whole layer, and it is the reason
 * `package_dependency` is the first relation type implemented. A manifest saying
 *
 *     "dependencies": { "@company/auth-sdk": "^1.0.0" }
 *
 * next to another repository whose manifest says
 *
 *     "name": "@company/auth-sdk"
 *
 * is not an inference. It is two declarations that name each other, both quotable, both
 * at a known line in a known file.
 *
 * Scope, stated plainly: **npm / package.json only.** Maven, Gradle, Cargo, go.mod and
 * pip are not read. Supporting one ecosystem properly is worth more than five badly,
 * and every unsupported ecosystem simply produces no candidates — never a wrong one.
 *
 * The manifest is NOT in the code graph (the engine indexes source, not JSON), so it is
 * read from the checkout the graph was built against. See `CodeGraphHandle.readManifest`
 * for why that is safe.
 */

import type { CodeGraphHandle, RelationRepository } from "../context.js";

/** Manifest basenames this index is willing to read. Nothing else is opened. */
export const MANIFEST_BASENAME = "package.json";

/** Ceiling on manifests read per code graph — a monorepo must not unbound the scan. */
const MAX_MANIFESTS_PER_GRAPH = 64;
/** Ceiling on directories considered as workspace members. */
const MAX_MEMBER_DIRS = 2000;

/** Dependency sections read, in the order their `kind` is reported. */
export const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export type DependencyKind = (typeof DEPENDENCY_SECTIONS)[number];

/** A package name a repository publishes, as declared by one of its manifests. */
export interface ProvidedPackage {
  repositoryId: string;
  repositoryName: string;
  codeGraphId: string;
  packageName: string;
  version?: string;
  /** Repository-relative manifest path, e.g. `package.json` or `packages/ui/package.json`. */
  manifestPath: string;
  /** 1-based line of the `"name"` key inside that manifest. */
  nameLine?: number;
  /** Verbatim manifest line, for evidence. */
  snippet?: string;
}

/** A dependency a repository declares on some package name. */
export interface DeclaredDependency {
  repositoryId: string;
  repositoryName: string;
  codeGraphId: string;
  packageName: string;
  versionRange: string;
  kind: DependencyKind;
  manifestPath: string;
  line?: number;
  snippet?: string;
}

export interface PackageIndex {
  /** package name → every repository providing it. Length > 1 means ambiguous. */
  providers: Map<string, ProvidedPackage[]>;
  /** repository id → every dependency it declares. */
  dependenciesByRepository: Map<string, DeclaredDependency[]>;
  /** repository id → every package name it provides. */
  providedByRepository: Map<string, ProvidedPackage[]>;
  /** How many manifests were actually read. Reported in the rebuild stats. */
  manifestCount: number;
}

/**
 * The package part of an import specifier.
 *
 *   `@company/auth-sdk/verify` → `@company/auth-sdk`
 *   `lodash/fp`               → `lodash`
 *   `./local`                 → null   (relative — never a package)
 *   `node:fs`                 → null   (builtin protocol)
 *
 * A scoped name keeps two segments; an unscoped one keeps one. This is the npm rule,
 * not a heuristic, which is why a subpath import can be attributed to its package
 * without guessing.
 */
export function packageNameFromSpecifier(specifier: string): string | null {
  const raw = specifier.trim();
  if (!raw) return null;
  // Relative, absolute and protocol-prefixed specifiers are never workspace packages.
  if (raw.startsWith(".") || raw.startsWith("/") || raw.includes(":")) return null;
  const parts = raw.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  if (parts[0].startsWith("@")) {
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0];
}

/** Directory part of a repository-relative path, `""` for a root-level file. */
function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function joinRelative(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/**
 * 1-based line of the first `"key"` occurrence at or after `fromLine`.
 *
 * Used to attach a real line number to manifest evidence. Deliberately simple: JSON is
 * re-parsed for VALUES, this only locates the text so a human can open the file at the
 * right place. A wrong line would be visible immediately in the snippet, and a missing
 * one degrades to no line rather than to a fabricated one.
 */
function findKeyLine(lines: string[], key: string, fromLine = 0): number | undefined {
  const needle = `"${key}"`;
  for (let i = fromLine; i < lines.length; i++) {
    if (lines[i].includes(needle)) return i + 1;
  }
  return undefined;
}

interface ParsedManifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  workspaces?: unknown;
}

function parseManifest(text: string): ParsedManifest | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as ParsedManifest;
  } catch {
    // A manifest that does not parse contributes nothing. It is not an error: a
    // repository is allowed to contain a broken or templated JSON file.
    return null;
  }
}

/** `workspaces: [...]` or `workspaces: { packages: [...] }`. Anything else → none. */
function workspacePatterns(manifest: ParsedManifest): string[] {
  const raw = manifest.workspaces;
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { packages?: unknown }).packages)
      ? ((raw as { packages: unknown[] }).packages)
      : [];
  return list.filter((p): p is string => typeof p === "string");
}

/**
 * Directories a workspace pattern selects, matched against directories that actually
 * contain indexed files.
 *
 * Only one level of `*` is expanded (`packages/*`, `apps/*`) — the same limit the
 * CodeGraph engine's own workspace resolution applies, so the two agree about what a
 * member package is. A `**` pattern is treated as its non-recursive prefix rather than
 * being ignored, which is the conservative reading.
 */
function expandPattern(pattern: string, dirs: Set<string>): string[] {
  const cleaned = pattern.replace(/\/+$/, "");
  if (!cleaned.includes("*")) return dirs.has(cleaned) ? [cleaned] : [];

  const starAt = cleaned.indexOf("*");
  const prefix = cleaned.slice(0, starAt).replace(/\/+$/, "");
  const out: string[] = [];
  for (const dir of dirs) {
    if (prefix && !dir.startsWith(`${prefix}/`)) continue;
    if (!prefix && dir.includes("/")) continue;
    // One level below the prefix — `packages/ui`, not `packages/ui/src`.
    const rest = prefix ? dir.slice(prefix.length + 1) : dir;
    if (rest && !rest.includes("/")) out.push(dir);
  }
  return out;
}

/** Every directory that holds at least one indexed file, plus their ancestors. */
function indexedDirectories(handle: CodeGraphHandle): Set<string> {
  const dirs = new Set<string>([""]);
  for (const file of handle.indexedFiles()) {
    let dir = dirOf(file);
    while (dir && !dirs.has(dir)) {
      dirs.add(dir);
      dir = dirOf(dir);
      if (dirs.size >= MAX_MEMBER_DIRS) return dirs;
    }
  }
  return dirs;
}

/** Read one manifest and fold it into the accumulating index. */
function readInto(
  handle: CodeGraphHandle,
  manifestPath: string,
  index: PackageIndex,
): ParsedManifest | null {
  const text = handle.readManifest(manifestPath);
  if (text === null) return null;
  const manifest = parseManifest(text);
  if (!manifest) return null;
  index.manifestCount++;

  const lines = text.split("\n");

  if (typeof manifest.name === "string" && manifest.name.trim()) {
    const packageName = manifest.name.trim();
    const nameLine = findKeyLine(lines, "name");
    const provided: ProvidedPackage = {
      repositoryId: handle.repositoryId,
      repositoryName: handle.repositoryName,
      codeGraphId: handle.codeGraphId,
      packageName,
      ...(typeof manifest.version === "string" ? { version: manifest.version } : {}),
      manifestPath,
      ...(nameLine !== undefined ? { nameLine } : {}),
      ...(nameLine !== undefined ? { snippet: lines[nameLine - 1].trim() } : {}),
    };
    const existing = index.providers.get(packageName);
    if (existing) existing.push(provided);
    else index.providers.set(packageName, [provided]);

    const byRepo = index.providedByRepository.get(handle.repositoryId);
    if (byRepo) byRepo.push(provided);
    else index.providedByRepository.set(handle.repositoryId, [provided]);
  }

  for (const section of DEPENDENCY_SECTIONS) {
    const block = manifest[section];
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const sectionLine = findKeyLine(lines, section);
    for (const [depName, range] of Object.entries(block)) {
      if (typeof range !== "string") continue;
      const line = findKeyLine(lines, depName, sectionLine ? sectionLine - 1 : 0);
      const declared: DeclaredDependency = {
        repositoryId: handle.repositoryId,
        repositoryName: handle.repositoryName,
        codeGraphId: handle.codeGraphId,
        packageName: depName,
        versionRange: range,
        kind: section,
        manifestPath,
        ...(line !== undefined ? { line } : {}),
        ...(line !== undefined ? { snippet: lines[line - 1].trim() } : {}),
      };
      const list = index.dependenciesByRepository.get(handle.repositoryId);
      if (list) list.push(declared);
      else index.dependenciesByRepository.set(handle.repositoryId, [declared]);
    }
  }

  return manifest;
}

/**
 * Build the index over every repository in the workspace.
 *
 * Per graph: the root manifest always, plus workspace-member manifests when the root
 * declares any. Both are capped. A repository binding several graphs contributes each
 * graph's manifests separately, so a package is attributed to the graph that declares
 * it rather than to an arbitrary one.
 */
export function buildPackageIndex(repositories: RelationRepository[]): PackageIndex {
  const index: PackageIndex = {
    providers: new Map(),
    dependenciesByRepository: new Map(),
    providedByRepository: new Map(),
    manifestCount: 0,
  };

  for (const repo of repositories) {
    for (const handle of repo.graphs) {
      const root = readInto(handle, MANIFEST_BASENAME, index);
      if (!root) continue;

      const patterns = workspacePatterns(root);
      if (patterns.length === 0) continue;

      const dirs = indexedDirectories(handle);
      const seen = new Set<string>();
      let read = 1;
      for (const pattern of patterns) {
        for (const dir of expandPattern(pattern, dirs)) {
          if (!dir || seen.has(dir)) continue;
          seen.add(dir);
          if (read >= MAX_MANIFESTS_PER_GRAPH) break;
          if (readInto(handle, joinRelative(dir, MANIFEST_BASENAME), index)) read++;
        }
        if (read >= MAX_MANIFESTS_PER_GRAPH) break;
      }
    }
  }

  return index;
}

/**
 * Which repositories provide `packageName`, excluding `excludeRepositoryId`.
 *
 * Self-exclusion matters: a monorepo whose root manifest depends on its own member
 * package would otherwise produce a repository-to-itself edge, which is not a
 * cross-repository relation at all.
 */
export function providersOf(
  index: PackageIndex,
  packageName: string,
  excludeRepositoryId: string,
): ProvidedPackage[] {
  const all = index.providers.get(packageName) ?? [];
  return all.filter((p) => p.repositoryId !== excludeRepositoryId);
}
