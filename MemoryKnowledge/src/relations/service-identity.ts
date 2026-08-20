/**
 * Deciding WHICH repository a client call is addressed to.
 *
 * This module exists because of one rule, and it is the most important rule in the HTTP
 * resolver:
 *
 *     Repo A: GET /users/:id        Repo B: fetch("/users/123")
 *     → NOT a relation, on this evidence alone.
 *
 * A workspace with two user services has two repositories serving `/users/:id`. Path
 * and method agreement narrows the field; it does not pick a winner. Something in the
 * call has to NAME the callee, and that is what this module looks for:
 *
 *   - a literal host                `http://user-service:8080/users/1`
 *   - a base identifier             `${USER_SERVICE_URL}/users/1`
 *   - an env var                    `process.env.USER_SERVICE_URL`
 *   - a config field                `config.userServiceBaseUrl`
 *
 * All four are the same operation underneath: tokenise the clue, tokenise the
 * repository's identity, and ask whether the clue contains every distinctive token of
 * that identity. Distinctive is the load-bearing word — `service`, `api` and `url` are
 * shared by every repository in a microservice workspace and cannot identify anything.
 */

/**
 * Tokens too common in service naming to distinguish one repository from another.
 *
 * Dropping these is what makes `USER_SERVICE_URL` identify `user-service` but not
 * `order-service`: after the generic tokens go, the first has `user` left to match and
 * the second has `order`, which the clue does not contain.
 */
const GENERIC_TOKENS = new Set([
  "service", "services", "svc", "server", "api", "apis", "app", "backend", "gateway",
  "url", "uri", "endpoint", "endpoints", "host", "hostname", "base", "baseurl",
  "http", "https", "www", "com", "net", "org", "io", "dev", "local", "localhost",
  "internal", "cluster", "svcs", "prod", "staging", "test", "env", "process",
  "config", "cfg", "settings", "client", "sdk", "lib", "js", "ts", "node", "npm",
  "the", "and", "of", "v1", "v2", "v3", "main", "core", "common", "shared", "utils",
]);

/**
 * Split any identifier-ish string into lowercase word tokens.
 *
 *   `USER_SERVICE_URL`          → user, service, url
 *   `userServiceBaseUrl`        → user, service, base, url
 *   `process.env.AUTH_SDK_HOST` → process, env, auth, sdk, host
 *   `@company/auth-sdk`         → company, auth, sdk
 *   `user-service.internal`     → user, service, internal
 */
export function identityTokens(value: string): string[] {
  return value
    .split(/[^A-Za-z0-9]+/)
    .flatMap((chunk) => chunk.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

/** The tokens of `value` that could distinguish one repository from another. */
export function distinctiveTokens(value: string): Set<string> {
  return new Set(identityTokens(value).filter((t) => t.length > 1 && !GENERIC_TOKENS.has(t)));
}

/**
 * Everything that names a repository: its Workspace name, the git repo name, and every
 * package it publishes.
 *
 * Several spellings are kept rather than merged because they disambiguate differently —
 * a workspace Repository called `Users` and a package called `@company/user-service` are
 * both legitimate ways for a client to refer to the same thing.
 */
export interface RepositoryIdentity {
  repositoryId: string;
  repositoryName: string;
  /** One distinctive-token set per spelling. A clue matching ANY of them identifies it. */
  tokenSets: Array<{ source: string; tokens: Set<string> }>;
}

/**
 * An npm scope is an ORGANISATION, not a service.
 *
 * Every package in `@acme/*` carries `acme`, so a clue like `USER_SERVICE_URL` — which a
 * developer would never prefix with the org name — could not match `@acme/user-service`
 * at all, and the package spelling would be dead weight. Registering the unscoped part
 * as its own spelling fixes that without weakening anything: `user-service` still has to
 * match on `user`, and the full scoped name stays available for a clue that does spell
 * the scope out.
 */
function spellingsOf(packageName: string): string[] {
  if (!packageName.startsWith("@")) return [packageName];
  const slash = packageName.indexOf("/");
  if (slash === -1) return [packageName];
  const unscoped = packageName.slice(slash + 1);
  return unscoped ? [packageName, unscoped] : [packageName];
}

export function buildRepositoryIdentity(input: {
  repositoryId: string;
  repositoryName: string;
  repoNames: string[];
  packageNames: string[];
}): RepositoryIdentity {
  const seen = new Set<string>();
  const tokenSets: Array<{ source: string; tokens: Set<string> }> = [];

  const spellings = [
    input.repositoryName,
    ...input.repoNames,
    ...input.packageNames.flatMap(spellingsOf),
  ];
  for (const spelling of spellings) {
    if (!spelling || seen.has(spelling)) continue;
    seen.add(spelling);
    const tokens = distinctiveTokens(spelling);
    // A spelling with no distinctive tokens ("api", "core") identifies nothing and is
    // dropped rather than kept as a set that matches everything.
    if (tokens.size === 0) continue;
    tokenSets.push({ source: spelling, tokens });
  }

  return { repositoryId: input.repositoryId, repositoryName: input.repositoryName, tokenSets };
}

export interface IdentityMatch {
  repositoryId: string;
  /** Which spelling matched, e.g. `@company/user-service`. */
  matchedSpelling: string;
  /** Which clue matched it, e.g. `USER_SERVICE_URL`. */
  clue: string;
  /** The distinctive tokens that had to be present. Reported so the match is checkable. */
  tokens: string[];
}

/**
 * Does any clue name this repository?
 *
 * A match requires EVERY distinctive token of some spelling to appear in the clue.
 * Subset in that direction, not the other: a clue `USER_SERVICE_URL` identifies
 * `user-service` (tokens `{user}` ⊆ clue), while the same clue does NOT identify
 * `user-profile-service` (tokens `{user, profile}` ⊄ clue). That asymmetry is what
 * keeps two similarly-named services apart.
 */
export function matchIdentity(identity: RepositoryIdentity, clues: string[]): IdentityMatch | null {
  for (const clue of clues) {
    if (!clue) continue;
    const clueTokens = new Set(identityTokens(clue));
    for (const set of identity.tokenSets) {
      let all = true;
      for (const token of set.tokens) {
        if (!clueTokens.has(token)) {
          all = false;
          break;
        }
      }
      if (all) {
        return {
          repositoryId: identity.repositoryId,
          matchedSpelling: set.source,
          clue,
          tokens: [...set.tokens],
        };
      }
    }
  }
  return null;
}
