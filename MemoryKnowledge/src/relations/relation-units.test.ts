/**
 * Unit tests for the pieces that decide whether an edge is real.
 *
 * These are deliberately separate from the acceptance run: acceptance proves the whole
 * pipeline reaches the right answer on a designed system, and these prove each rule is
 * the rule we meant — including the ones whose whole job is to say "no".
 */

import { describe, it, expect } from "vitest";

import { parseImportStatement } from "./import-statement.js";
import { packageNameFromSpecifier } from "./indexes/package-index.js";
import { normalizePath, parseRouteNode, routeKey } from "./indexes/route-index.js";
import { parseUrlExpression } from "./indexes/http-client-index.js";
import { buildRepositoryIdentity, distinctiveTokens, identityTokens, matchIdentity } from "./service-identity.js";
import { relationId, candidateRelationId, isRelationId } from "./relation-id.js";
import { computeConfidence, VERIFY_MIN_CONFIDENCE } from "./types.js";
import type { CodeGraphNode } from "../engines/code/index.js";

describe("packageNameFromSpecifier", () => {
  it("keeps two segments for a scoped package and one otherwise", () => {
    expect(packageNameFromSpecifier("@company/auth-sdk")).toBe("@company/auth-sdk");
    expect(packageNameFromSpecifier("@company/auth-sdk/verify")).toBe("@company/auth-sdk");
    expect(packageNameFromSpecifier("lodash")).toBe("lodash");
    expect(packageNameFromSpecifier("lodash/fp/map")).toBe("lodash");
  });

  it("refuses anything that is not a package specifier", () => {
    // A relative import is internal to the repository — never a cross-repository edge.
    expect(packageNameFromSpecifier("./local")).toBeNull();
    expect(packageNameFromSpecifier("../sibling")).toBeNull();
    expect(packageNameFromSpecifier("/absolute")).toBeNull();
    expect(packageNameFromSpecifier("node:fs")).toBeNull();
    expect(packageNameFromSpecifier("@scope")).toBeNull();
    expect(packageNameFromSpecifier("")).toBeNull();
  });
});

describe("parseImportStatement", () => {
  it("reads named bindings, with and without aliases", () => {
    const parsed = parseImportStatement(`import { verify, sign as issue } from "@a/b";`);
    expect(parsed.named).toEqual([
      { imported: "verify", local: "verify" },
      { imported: "sign", local: "issue" },
    ]);
    expect(parsed.hasDefault).toBe(false);
    expect(parsed.hasNamespace).toBe(false);
  });

  it("survives a multi-line statement", () => {
    const parsed = parseImportStatement(`import {\n  a,\n  b,\n} from "@a/b";`);
    expect(parsed.named.map((n) => n.imported)).toEqual(["a", "b"]);
  });

  it("keeps TS type imports — they are still a source dependency", () => {
    const typeOnly = parseImportStatement(`import type { Config } from "@a/b";`);
    expect(typeOnly.typeOnly).toBe(true);
    expect(typeOnly.named.map((n) => n.imported)).toEqual(["Config"]);

    const inline = parseImportStatement(`import { type Config, load } from "@a/b";`);
    expect(inline.named.map((n) => n.imported)).toEqual(["Config", "load"]);
  });

  it("names no symbol for default, namespace and side-effect imports", () => {
    const dflt = parseImportStatement(`import sdk from "@a/b";`);
    expect(dflt.hasDefault).toBe(true);
    expect(dflt.named).toEqual([]);

    const ns = parseImportStatement(`import * as sdk from "@a/b";`);
    expect(ns.hasNamespace).toBe(true);
    expect(ns.named).toEqual([]);

    const side = parseImportStatement(`import "@a/b";`);
    expect(side.sideEffectOnly).toBe(true);
    expect(side.named).toEqual([]);
  });

  it("reads a mixed default + named clause", () => {
    const parsed = parseImportStatement(`import React, { useState } from "react";`);
    expect(parsed.hasDefault).toBe(true);
    expect(parsed.named.map((n) => n.imported)).toEqual(["useState"]);
  });

  it("treats `default as X` as the default export, not a named one", () => {
    const parsed = parseImportStatement(`import { default as sdk } from "@a/b";`);
    expect(parsed.named).toEqual([]);
  });

  it("returns nothing for forms it does not understand", () => {
    // Better a repository-level edge than a symbol-level edge pointing at the wrong symbol.
    expect(parseImportStatement(`const { a } = require("@a/b");`).named).toEqual([]);
    expect(parseImportStatement(`await import("@a/b")`).named).toEqual([]);
    expect(parseImportStatement(undefined).named).toEqual([]);
  });
});

describe("normalizePath", () => {
  it("erases parameters in every framework's syntax", () => {
    expect(normalizePath("/users/:id")).toBe("/users/{}");
    expect(normalizePath("/users/{id}")).toBe("/users/{}");
    expect(normalizePath("/users/<int:id>")).toBe("/users/{}");
    expect(normalizePath("/users/[id]")).toBe("/users/{}");
    expect(normalizePath("/users/*")).toBe("/users/{}");
  });

  it("erases concrete values so a client URL can meet a server template", () => {
    expect(normalizePath("/users/123")).toBe("/users/{}");
    expect(normalizePath("/users/${id}")).toBe("/users/{}");
    expect(normalizePath("/users/3f1c9c2e-1111-2222-3333-444455556666")).toBe("/users/{}");
  });

  it("keeps path structure that is not a value", () => {
    expect(normalizePath("/api/v1/users")).toBe("/api/v1/users");
    expect(normalizePath("/Users/Profile")).toBe("/users/profile");
    expect(normalizePath("/users/")).toBe("/users");
    expect(normalizePath("/users?limit=10")).toBe("/users");
  });
});

describe("parseRouteNode", () => {
  const node = (name: string): CodeGraphNode => ({
    id: "n",
    kind: "route",
    name,
    filePath: "src/routes.ts",
  });

  it("splits the engine's `<METHOD> <path>` route name", () => {
    expect(parseRouteNode(node("GET /users/:id"))).toEqual({ method: "GET", path: "/users/:id" });
    expect(parseRouteNode(node("POST /users"))).toEqual({ method: "POST", path: "/users" });
  });

  it("refuses anything that is not an HTTP endpoint", () => {
    // Mounts and GraphQL operations are not endpoints a client call can hit.
    expect(parseRouteNode(node("USE /api"))).toBeNull();
    expect(parseRouteNode(node("ALL /api"))).toBeNull();
    expect(parseRouteNode(node("QUERY users"))).toBeNull();
    expect(parseRouteNode(node("GET users"))).toBeNull();
    expect(parseRouteNode(node("something"))).toBeNull();
  });

  it("keys routes by method and normalised path", () => {
    expect(routeKey("get", "/users/{}")).toBe("GET /users/{}");
  });
});

describe("parseUrlExpression", () => {
  it("separates the addressed service from the path in a template literal", () => {
    const parsed = parseUrlExpression("`${USER_SERVICE}/users/${id}`");
    expect(parsed?.normalizedPath).toBe("/users/{}");
    // `${id}` sits INSIDE the path and is a value, not a clue about the callee. If it
    // leaked into baseExpressions, a variable named after a service could identify one.
    expect(parsed?.baseExpressions).toEqual(["USER_SERVICE"]);
  });

  it("never treats an in-path interpolation as a service clue", () => {
    const parsed = parseUrlExpression("`${BASE}/users/${userServiceId}`");
    expect(parsed?.baseExpressions).toEqual(["BASE"]);
  });

  it("reads a literal absolute URL's host", () => {
    const parsed = parseUrlExpression(`"http://user-service:8080/users/42"`);
    expect(parsed?.literalHost).toBe("user-service");
    expect(parsed?.normalizedPath).toBe("/users/{}");
  });

  it("reads a concatenation", () => {
    const parsed = parseUrlExpression(`ORDER_SERVICE_URL + "/orders/" + id`);
    expect(parsed?.normalizedPath).toBe("/orders/{}");
    expect(parsed?.baseExpressions).toContain("ORDER_SERVICE_URL");
  });

  it("collects a dotted config chain as a clue", () => {
    const parsed = parseUrlExpression("`${process.env.BILLING_SERVICE_URL}/charges`");
    expect(parsed?.baseExpressions).toContain("process.env.BILLING_SERVICE_URL");
    expect(parsed?.normalizedPath).toBe("/charges");
  });

  it("reports no literal host when the host itself is interpolated", () => {
    const parsed = parseUrlExpression("`http://${HOST}/users/1`");
    expect(parsed?.literalHost).toBeUndefined();
    expect(parsed?.baseExpressions).toContain("HOST");
  });

  it("gives up on a URL with no readable path", () => {
    // A fully dynamic URL can neither confirm nor refute anything.
    expect(parseUrlExpression("url")).toBeNull();
    expect(parseUrlExpression("buildUrl(id)")).toBeNull();
    expect(parseUrlExpression("`${BASE}`")).toBeNull();
  });
});

describe("service identity — which repository is being addressed", () => {
  const identityFor = (name: string, packageNames: string[] = []) =>
    buildRepositoryIdentity({
      repositoryId: `repo-${name}`,
      repositoryName: name,
      repoNames: [],
      packageNames,
    });

  it("splits every naming convention into the same tokens", () => {
    expect(identityTokens("USER_SERVICE_URL")).toEqual(["user", "service", "url"]);
    expect(identityTokens("userServiceBaseUrl")).toEqual(["user", "service", "base", "url"]);
    expect(identityTokens("@acme/user-service")).toEqual(["acme", "user", "service"]);
  });

  it("drops the tokens every service shares", () => {
    expect([...distinctiveTokens("user-service")]).toEqual(["user"]);
    expect([...distinctiveTokens("api")]).toEqual([]);
  });

  it("matches a clue that contains every distinctive token", () => {
    const match = matchIdentity(identityFor("user-service"), ["USER_SERVICE_URL"]);
    expect(match?.repositoryId).toBe("repo-user-service");
  });

  it("does NOT match a differently-named neighbour", () => {
    // The trap: `USER_SERVICE_URL` must not identify `user-profile-service`, whose
    // distinctive tokens include `profile`.
    expect(matchIdentity(identityFor("user-profile-service"), ["USER_SERVICE_URL"])).toBeNull();
    expect(matchIdentity(identityFor("order-service"), ["USER_SERVICE_URL"])).toBeNull();
  });

  it("identifies nothing from a clue that names nothing", () => {
    expect(matchIdentity(identityFor("user-service"), ["BASE_URL"])).toBeNull();
    expect(matchIdentity(identityFor("user-service"), ["process.env.API_URL"])).toBeNull();
    expect(matchIdentity(identityFor("user-service"), [])).toBeNull();
  });

  it("has no token set at all for a repository whose name is entirely generic", () => {
    // A repository called `api` must never be identified by an `API_URL` clue — that
    // would attach every unnamed call in the workspace to it.
    const generic = identityFor("api");
    expect(generic.tokenSets).toEqual([]);
    expect(matchIdentity(generic, ["API_URL"])).toBeNull();
  });

  it("matches through a published package name, scope stripped", () => {
    // A developer writes USER_SERVICE_URL, never ACME_USER_SERVICE_URL, so the scope is
    // registered as its own spelling. The match reports which spelling won.
    const match = matchIdentity(identityFor("users", ["@acme/user-service"]), ["USER_SERVICE_URL"]);
    expect(match?.matchedSpelling).toBe("user-service");
    expect(match?.tokens).toEqual(["user"]);
  });

  it("still matches a clue that does spell the scope out", () => {
    const match = matchIdentity(identityFor("users", ["@acme/user-service"]), ["ACME_USER_SERVICE_URL"]);
    expect(match?.repositoryId).toBe("repo-users");
  });
});

describe("relation identity", () => {
  const base = {
    workspaceId: "ws-000000aa",
    type: "import_dependency" as const,
    source: { repositoryId: "repo-a", codeGraphId: "cg-a", file: "src/a.ts", line: 3 },
    target: { repositoryId: "repo-b", codeGraphId: "cg-b", symbol: "verify" },
  };

  it("is deterministic, so a rebuild upserts rather than duplicates", () => {
    expect(relationId(base)).toBe(relationId(base));
    expect(isRelationId(relationId(base))).toBe(true);
  });

  it("ignores line numbers — an edit above an import is not a new dependency", () => {
    const moved = { ...base, source: { ...base.source, line: 99 } };
    expect(relationId(moved)).toBe(relationId(base));
  });

  it("distinguishes the file the dependency is used in", () => {
    const otherFile = { ...base, source: { ...base.source, file: "src/b.ts" } };
    expect(relationId(otherFile)).not.toBe(relationId(base));
  });

  it("distinguishes type, direction and both endpoints", () => {
    expect(relationId({ ...base, type: "package_dependency" })).not.toBe(relationId(base));
    expect(relationId({ ...base, source: base.target, target: base.source })).not.toBe(relationId(base));
    expect(
      relationId({ ...base, target: { ...base.target, symbol: "sign" } }),
    ).not.toBe(relationId(base));
  });

  it("keeps candidate ids in their own namespace", () => {
    const candidate = candidateRelationId(base);
    expect(candidate.startsWith("relc-")).toBe(true);
    expect(isRelationId(candidate)).toBe(false);
  });
});

describe("confidence", () => {
  it("is the clamped sum of its signals, reproducible by hand", () => {
    expect(computeConfidence([{ type: "a", weight: 0.55 }, { type: "b", weight: 0.2 }])).toBe(0.75);
    expect(computeConfidence([{ type: "a", weight: 0.9 }, { type: "b", weight: 0.9 }])).toBe(1);
    expect(computeConfidence([])).toBe(0);
    expect(computeConfidence([{ type: "a", weight: -1 }])).toBe(0);
  });

  it("puts the two required import signals just above the verification floor", () => {
    // If this changes, an import relation silently stops verifying on its own evidence.
    expect(0.55 + 0.2).toBeGreaterThanOrEqual(VERIFY_MIN_CONFIDENCE);
  });

  it("leaves an HTTP candidate below the floor without a named target", () => {
    // client call + route definition, and nothing identifying the callee.
    expect(0.2 + 0.35).toBeLessThan(VERIFY_MIN_CONFIDENCE);
  });
});
