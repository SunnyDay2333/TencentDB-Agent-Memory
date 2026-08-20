/**
 * Phase 2B.5 — the two gaps the first live run exposed, measured against declared truth.
 *
 * 1. MOUNT PREFIXES. A router mounted at `app.use("/api", router)` serves
 *    `/api/users/:id`, and Phase 2B indexed it as `/users/:id`. Every client calling the
 *    real endpoint missed. This suite declares, per route shape, what the service really
 *    serves, and scores the index against it:
 *
 *        direct            app.get("/health")                        supported
 *        single mount      app.use("/api", ordersRouter)             supported
 *        nested mount      app.use("/v1", api) → api.use("/users",…) supported
 *        same-file mount   app.use("/billing", billing)              supported
 *        dynamic mount     app.use(PREFIX, router)                   unsupported
 *
 *    `unsupported` is a declared category, not a failure: the engine emits no node at
 *    all for a mount whose path is decided at runtime, so no implementation of this
 *    layer can see it. Keeping it separate from "resolver bug" is the whole point of
 *    scoring it here.
 *
 * 2. COMMONJS. Twelve real repositories produced zero import relations because
 *    `var send = require('send')` is not an `import` node. The CJS repositories below
 *    are the regression that keeps that fixed.
 *
 * Everything is indexed by the production `indexProject` and rebuilt through the
 * production manager. Nothing here is mocked.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { indexProject, type CodeGraphInstance } from "../engines/code/index.js";
import { createHarness, makeCodeGraph, SERVICE_A, TEAM_A, type TestHarness } from "../store/__fixtures__/workspace.js";
import { SqliteWorkspaceRelationStore } from "./store/relation-store.js";
import { CrossRepositoryRelationManager } from "./relation-manager.js";
import type { VerifiedCrossRepositoryRelation } from "./types.js";

const INDEX_TIMEOUT_MS = 300_000;

const pkg = (name: string, extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ name, version: "1.0.0", ...extra }, null, 2)}\n`;

// ═══════════════════════════════════════════════════════════════════════════
//  The system under test
// ═══════════════════════════════════════════════════════════════════════════

const REPOSITORIES: Array<{ key: string; files: Record<string, string> }> = [
  {
    // A server that reaches its endpoints through every mounting shape that exists.
    key: "orders-api",
    files: {
      "package.json": pkg("@acme/orders-api", { dependencies: { express: "^4.18.0" } }),
      "src/server.ts": `import express from "express";
import ordersRouter from "./orders.router.js";
import apiRouter from "./api.router.js";
import { Router } from "express";

const app = express();

// direct — served exactly as written
app.get("/health", (req, res) => res.json({ ok: true }));

// single mount, router in another file
app.use("/api", ordersRouter);

// nested mount, two levels
app.use("/v1", apiRouter);

// same-file mount
const billing = Router();
app.use("/billing", billing);

export default app;
`,
      "src/orders.router.ts": `import { Router } from "express";
const router = Router();
router.get("/orders/:id", (req, res) => res.json({}));
router.post("/orders", (req, res) => res.json({}));
export default router;
`,
      "src/api.router.ts": `import { Router } from "express";
import usersRouter from "./users.router.js";
const router = Router();
router.use("/users", usersRouter);
export default router;
`,
      "src/users.router.ts": `import { Router } from "express";
const router = Router();
router.get("/:id", (req, res) => res.json({}));
export default router;
`,
    },
  },
  {
    // The same server style, but the prefix is decided at runtime. Nothing can read it.
    key: "reports-api",
    files: {
      "package.json": pkg("@acme/reports-api", { dependencies: { express: "^4.18.0" } }),
      "src/server.ts": `import express from "express";
import reportsRouter from "./reports.router.js";

const app = express();
const PREFIX = process.env.REPORTS_PREFIX ?? "/reports";
app.use(PREFIX, reportsRouter);
export default app;
`,
      "src/reports.router.ts": `import { Router } from "express";
const router = Router();
router.get("/daily/:day", (req, res) => res.json({}));
export default router;
`,
    },
  },
  {
    // The client. Every call names the service it is talking to, as the resolver demands.
    key: "storefront",
    files: {
      "package.json": pkg("@acme/storefront", { dependencies: { axios: "^1.6.0" } }),
      "src/orders.ts": `import axios from "axios";

const ORDERS_API = process.env.ORDERS_API_URL ?? "http://orders-api:8080";
const REPORTS_API = process.env.REPORTS_API_URL ?? "http://reports-api:8080";

export async function health() {
  return axios.get(\`\${ORDERS_API}/health\`);
}

export async function order(id: string) {
  return axios.get(\`\${ORDERS_API}/api/orders/\${id}\`);
}

export async function createOrder(body: unknown) {
  return axios.post(\`\${ORDERS_API}/api/orders\`, body);
}

export async function user(id: string) {
  return axios.get(\`\${ORDERS_API}/v1/users/\${id}\`);
}

/** The path the handler DECLARES, which is not the path the service serves. */
export async function unmountedOrder(id: string) {
  return axios.get(\`\${ORDERS_API}/orders/\${id}\`);
}

/** A runtime-decided prefix on the server side; nothing static can match this. */
export async function dailyReport(day: string) {
  return axios.get(\`\${REPORTS_API}/reports/daily/\${day}\`);
}
`,
    },
  },
  // ── CommonJS: the shape twelve real repositories are written in ──
  {
    key: "cjs-sdk",
    files: {
      "package.json": pkg("@acme/cjs-sdk", { main: "index.js" }),
      "index.js": `'use strict'
function encode (value) { return String(value) }
module.exports = encode
`,
    },
  },
  {
    key: "cjs-consumer",
    files: {
      "package.json": pkg("@acme/cjs-consumer", { dependencies: { "@acme/cjs-sdk": "^1.0.0" } }),
      "index.js": `'use strict'
var encode = require('@acme/cjs-sdk')
module.exports = function run (v) { return encode(v) }
`,
      "lib/deep.js": `'use strict'
var deep = require('@acme/cjs-sdk/lib/deep')
module.exports = deep
`,
    },
  },
];

/**
 * What `orders-api` and `reports-api` really serve, written down from the source by a
 * person, and what each shape costs.
 */
const ROUTE_GROUND_TRUTH: Array<{
  repository: string;
  method: string;
  servedPath: string;
  shape: "direct" | "single_mount" | "nested_mount" | "same_file_mount" | "dynamic_mount";
  support: "supported" | "unsupported";
}> = [
  { repository: "orders-api", method: "GET", servedPath: "/health", shape: "direct", support: "supported" },
  { repository: "orders-api", method: "GET", servedPath: "/api/orders/:id", shape: "single_mount", support: "supported" },
  { repository: "orders-api", method: "POST", servedPath: "/api/orders", shape: "single_mount", support: "supported" },
  { repository: "orders-api", method: "GET", servedPath: "/v1/users/:id", shape: "nested_mount", support: "supported" },
  { repository: "reports-api", method: "GET", servedPath: "/reports/daily/:day", shape: "dynamic_mount", support: "unsupported" },
];

/** Client calls, and the edge each one must or must not produce. */
const HTTP_GROUND_TRUTH: Array<{
  call: string;
  target: string | null;
  servedPath?: string;
  why: string;
  support: "supported" | "unsupported";
}> = [
  { call: "GET /health", target: "orders-api", servedPath: "/health", support: "supported", why: "declared on the app itself" },
  { call: "GET /api/orders/{}", target: "orders-api", servedPath: "/api/orders/:id", support: "supported", why: "orders.router mounted at /api" },
  { call: "POST /api/orders", target: "orders-api", servedPath: "/api/orders", support: "supported", why: "orders.router mounted at /api" },
  { call: "GET /v1/users/{}", target: "orders-api", servedPath: "/v1/users/:id", support: "supported", why: "users.router under api.router under /v1" },
  { call: "GET /orders/{}", target: null, support: "supported", why: "the handler's declared path is NOT served — the router lives at /api" },
  // A REAL endpoint that this layer cannot see. Declared with its true target so it is
  // counted as an unsupported miss, not quietly as a correct absence.
  { call: "GET /reports/daily/{}", target: "reports-api", servedPath: "/reports/daily/:day", support: "unsupported", why: "app.use(PREFIX, …) — the engine emits no mount node for a runtime path" },
];

interface Built {
  harness: TestHarness;
  workspaceId: string;
  manager: CrossRepositoryRelationManager;
  keyByRepositoryId: Map<string, string>;
  instances: CodeGraphInstance[];
  root: string;
}

let built: Built;

async function build(): Promise<Built> {
  const root = mkdtempSync(join(tmpdir(), "p2b5-mount-"));
  const harness = createHarness();
  const { row: workspace } = harness.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: "Phase 2B.5 mount prefixes",
  });

  const instances: CodeGraphInstance[] = [];
  const instanceByGraphId = new Map<string, CodeGraphInstance>();
  const keyByRepositoryId = new Map<string, string>();

  for (const spec of REPOSITORIES) {
    const dir = join(root, spec.key);
    for (const [rel, body] of Object.entries(spec.files)) {
      const path = join(dir, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }
    const instance = await indexProject(dir);
    instances.push(instance);

    const { row: repository } = harness.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: spec.key,
      description: spec.key,
      tags: [],
    });
    const cgRow = makeCodeGraph(harness.assetStore, SERVICE_A, TEAM_A, spec.key);
    harness.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", cgRow.code_graph_id);
    harness.service.bindRepository(SERVICE_A, workspace.workspace_id, repository.repository_id);

    instanceByGraphId.set(cgRow.code_graph_id, instance);
    keyByRepositoryId.set(repository.repository_id, spec.key);
  }

  const manager = new CrossRepositoryRelationManager({
    workspaceService: harness.service,
    assetStore: harness.assetStore,
    relationStore: new SqliteWorkspaceRelationStore(harness.db, (serviceId, workspaceId) =>
      harness.workspaceStore.getWorkspaceById(serviceId, workspaceId)?.team_id ?? null,
    ),
    loadCodeGraph: async (row) => instanceByGraphId.get(row.code_graph_id) ?? null,
  });

  return { harness, workspaceId: workspace.workspace_id, manager, keyByRepositoryId, instances, root };
}

beforeAll(async () => {
  built = await build();
}, INDEX_TIMEOUT_MS);

afterAll(() => {
  if (!built) return;
  rmSync(built.root, { recursive: true, force: true });
});

describe("Phase 2B.5 — router mount prefixes", () => {
  let relations: VerifiedCrossRepositoryRelation[];
  let stats: Record<string, unknown>;

  beforeAll(async () => {
    const outcome = await built.manager.rebuild({ serviceId: SERVICE_A, workspaceId: built.workspaceId });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") throw new Error("rebuild failed");
    relations = outcome.response.relations;
    stats = outcome.response.stats as unknown as Record<string, unknown>;
  }, INDEX_TIMEOUT_MS);

  it("serves every statically-mountable route at its composed path", () => {
    const httpEdges = relations.filter((r) => r.type === "http_call");
    const served = new Set(
      httpEdges.map((r) => `${built.keyByRepositoryId.get(r.target.repositoryId)} ${r.target.qualifiedName}`),
    );

    const rows: string[] = [];
    let supported = 0;
    let found = 0;
    for (const truth of ROUTE_GROUND_TRUTH) {
      const key = `${truth.repository} ${truth.method} ${truth.servedPath}`;
      const hit = served.has(key);
      if (truth.support === "supported") {
        supported++;
        if (hit) found++;
      }
      rows.push(`  ${truth.shape.padEnd(17)} ${truth.support.padEnd(12)} ${hit ? "reached" : "not reached"}  ${key}`);
    }
    console.log(`\nroute shapes (${found}/${supported} supported shapes reachable):\n${rows.join("\n")}`);

    // Every supported shape must be reachable at its real path. This is the gap that
    // Phase 2B.5 exists to close: before the fix, only `direct` passed.
    expect(found).toBe(supported);
  });

  it("scores http_call against declared ground truth, keeping unsupported separate", () => {
    const httpEdges = relations.filter((r) => r.type === "http_call");
    const byCall = new Map<string, VerifiedCrossRepositoryRelation>();
    for (const relation of httpEdges) {
      const call = relation.evidence.find((e) => e.kind === "http_client_call");
      const method = String(call?.metadata?.method ?? "");
      const path = String(call?.metadata?.normalized_path ?? "");
      byCall.set(`${method} ${path}`, relation);
    }

    let tp = 0;
    let fp = 0;
    let fn = 0;
    let unsupportedMisses = 0;
    const rows: string[] = [];

    for (const truth of HTTP_GROUND_TRUTH) {
      const found = byCall.get(truth.call);
      const foundTarget = found ? built.keyByRepositoryId.get(found.target.repositoryId) : null;

      if (truth.target === null) {
        if (found) {
          fp++;
          rows.push(`  FP  ${truth.call} → ${foundTarget} (${truth.why})`);
        } else {
          rows.push(`  ok  ${truth.call} → no edge (${truth.why})`);
        }
        continue;
      }
      if (!found) {
        if (truth.support === "unsupported") unsupportedMisses++;
        else fn++;
        rows.push(`  ${truth.support === "unsupported" ? "un" : "FN"}  ${truth.call} → expected ${truth.target}`);
        continue;
      }
      if (foundTarget !== truth.target) {
        fp++;
        rows.push(`  FP  ${truth.call} → ${foundTarget}, expected ${truth.target}`);
        continue;
      }
      if (truth.servedPath && found.target.qualifiedName !== `${truth.call.split(" ")[0]} ${truth.servedPath}`) {
        fp++;
        rows.push(`  FP  ${truth.call} → ${found.target.qualifiedName}, expected served path ${truth.servedPath}`);
        continue;
      }
      tp++;
      rows.push(`  TP  ${truth.call} → ${foundTarget} ${found.target.qualifiedName}`);
    }

    const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
    const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
    console.log(
      `\nhttp_call vs ground truth:\n${rows.join("\n")}\n` +
        `  TP=${tp} FP=${fp} FN=${fn} unsupported_miss=${unsupportedMisses} ` +
        `precision=${precision.toFixed(3)} recall=${recall.toFixed(3)}`,
    );

    // Asserted exactly, because these five numbers are what the Phase 2B.5 report
    // quotes. A wrong edge is a lie and a missing supported edge is a regression; the
    // single unsupported miss is the runtime-prefix mount, and it is expected to stay.
    expect({ tp, fp, fn, unsupportedMisses, precision, recall }).toEqual({
      tp: 4,
      fp: 0,
      fn: 0,
      unsupportedMisses: 1,
      precision: 1,
      recall: 1,
    });
  });

  it("reports how many mounts it saw and how many it could follow", () => {
    console.log(
      `\nmounts: seen=${stats.route_mount_count} followed=${stats.route_mount_resolved_count} ` +
        `routes=${stats.route_count} prefixed=${stats.route_prefixed_count}`,
    );
    // Four literal mounts in orders-api (/api, /v1, /users, /billing); the runtime-path
    // mount in reports-api produces no node and therefore is not even "seen".
    expect(stats.route_mount_count).toBe(4);
    expect(stats.route_mount_resolved_count).toBe(4);
    // Three handlers move: the two in orders.router (mounted at /api) and the one in
    // users.router (reached through /v1 → /users). `/billing` mounts a router with no
    // handlers, so a fourth mount does not mean a fourth relocated route.
    expect(stats.route_prefixed_count).toBe(3);
  });

  it("does not serve a mounted handler at its declared path", () => {
    // `/orders/:id` is written in the handler and is NOT an endpoint of this service.
    const httpEdges = relations.filter((r) => r.type === "http_call");
    const declaredPaths = httpEdges.map((r) => r.target.qualifiedName);
    expect(declaredPaths).not.toContain("GET /orders/:id");
  });
});

describe("Phase 2B.5 — CommonJS requires", () => {
  let relations: VerifiedCrossRepositoryRelation[];

  beforeAll(async () => {
    const outcome = await built.manager.rebuild({ serviceId: SERVICE_A, workspaceId: built.workspaceId });
    if (outcome.kind !== "ok") throw new Error("rebuild failed");
    relations = outcome.response.relations;
  }, INDEX_TIMEOUT_MS);

  it("finds an import relation through `var x = require('pkg')`", () => {
    const edges = relations.filter(
      (r) =>
        r.type === "import_dependency" &&
        built.keyByRepositoryId.get(r.source.repositoryId) === "cjs-consumer" &&
        built.keyByRepositoryId.get(r.target.repositoryId) === "cjs-sdk",
    );
    expect(edges.length).toBeGreaterThan(0);

    const evidence = edges[0].evidence.find((e) => e.kind === "import_statement");
    expect(evidence?.metadata?.reference_form).toBe("commonjs_require");
    expect(evidence?.file).toBe("index.js");
    expect(String(evidence?.snippet)).toContain("require('@acme/cjs-sdk')");
  });

  it("attributes a subpath require to the package that publishes it", () => {
    const edges = relations.filter(
      (r) =>
        r.type === "import_dependency" &&
        built.keyByRepositoryId.get(r.source.repositoryId) === "cjs-consumer",
    );
    const specifiers = edges.flatMap((e) =>
      e.evidence.filter((x) => x.kind === "import_statement").map((x) => String(x.metadata?.specifier)),
    );
    expect(specifiers).toContain("@acme/cjs-sdk/lib/deep");
  });

  it("leaves the target symbol unresolved rather than guessing", () => {
    // CommonJS `module.exports = encode` is not an export the engine marks, and
    // `var encode = require(...)` names no export either. Repository level is the
    // accurate answer.
    const edges = relations.filter(
      (r) =>
        r.type === "import_dependency" &&
        built.keyByRepositoryId.get(r.source.repositoryId) === "cjs-consumer",
    );
    for (const edge of edges) {
      expect(edge.target.symbol).toBeUndefined();
      const statement = edge.evidence.find((e) => e.kind === "import_statement");
      expect(statement?.metadata?.symbol_target).toBe("commonjs_require_names_no_symbol");
    }
  });
});
