/**
 * Relation discovery at 5, 10 and 20 repositories, over real CodeGraph indexes.
 *
 * The number this exists to keep honest is not latency — it is SHAPE. A naive
 * implementation compares every repository with every other and every symbol with every
 * other, which is O(N² × nodes) and looks perfectly fine at N = 3.
 *
 * The three indexes exist to avoid that: a package name, a symbol name and a route key
 * are all hash lookups, so discovery is linear in the number of imports, manifests and
 * routes — not quadratic in repositories. This test measures per-repository cost across
 * a 4× range and asserts it does not grow with N.
 */

import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { indexProject, type CodeGraphInstance } from "../engines/code/index.js";
import { createHarness, makeCodeGraph, SERVICE_A, TEAM_A } from "../store/__fixtures__/workspace.js";
import { SqliteWorkspaceRelationStore } from "./store/relation-store.js";
import { CrossRepositoryRelationManager } from "./relation-manager.js";

const TIMEOUT_MS = 600_000;

const roots: string[] = [];
const openInstances: CodeGraphInstance[] = [];

afterAll(() => {
  for (const instance of openInstances) {
    try {
      instance.cg.close?.();
    } catch {
      /* best effort */
    }
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * A synthetic estate of `count` services.
 *
 * Every service depends on a shared SDK and on its predecessor, and calls its
 * predecessor over HTTP — so the number of TRUE relations grows linearly with `count`
 * and the number of same-named symbols across repositories grows with it too. That
 * second property is the load-bearing one: it is what would make a name-equality
 * implementation blow up quadratically.
 */
function writeEstate(root: string, count: number): string[] {
  const names = ["shared-sdk", ...Array.from({ length: count - 1 }, (_, i) => `svc-${String(i).padStart(2, "0")}`)];

  const write = (name: string, files: Record<string, string>): void => {
    for (const [rel, body] of Object.entries(files)) {
      const path = join(root, name, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }
  };

  write("shared-sdk", {
    "package.json": `${JSON.stringify({ name: "@perf/shared-sdk", version: "1.0.0" }, null, 2)}\n`,
    "src/index.ts": `export function loadConfig(prefix: string): string { return prefix; }
export function handle(input: string): string { return input; }
`,
  });

  for (let i = 0; i < count - 1; i++) {
    const name = `svc-${String(i).padStart(2, "0")}`;
    const previous = i === 0 ? null : `svc-${String(i - 1).padStart(2, "0")}`;
    const dependencies: Record<string, string> = {
      "@perf/shared-sdk": "^1.0.0",
      express: "^4.18.0",
      axios: "^1.6.0",
    };
    if (previous) dependencies[`@perf/${previous}`] = "^1.0.0";

    // `handle` is exported by EVERY service AND by the SDK. A name-equality resolver
    // would propose count² edges here; an evidence-based one proposes none.
    const clientCall = previous
      ? `const PREVIOUS_URL = process.env.SVC_${String(i - 1).padStart(2, "0")}_URL ?? "http://svc-${String(i - 1).padStart(2, "0")}:8080";
export async function callPrevious(id: string): Promise<unknown> {
  const res = await axios.get(\`\${PREVIOUS_URL}/svc-${String(i - 1).padStart(2, "0")}/items/\${id}\`);
  return res.data;
}
`
      : "";

    write(name, {
      "package.json": `${JSON.stringify({ name: `@perf/${name}`, version: "1.0.0", dependencies }, null, 2)}\n`,
      "src/routes.ts": `import express from "express";
import axios from "axios";
import { loadConfig } from "@perf/shared-sdk";
${previous ? `import { handle as previousHandle } from "@perf/${previous}";\n` : ""}
const cfg = loadConfig("${name.toUpperCase()}");
const router = express.Router();

router.get("/${name}/items/:id", (req, res) => { res.json({ id: req.params.id, cfg }); });

export function handle(input: string): string { return input; }
${clientCall}
export default router;
`,
    });
  }

  return names;
}

interface Measurement {
  repositories: number;
  relations: number;
  candidates: number;
  totalMs: number;
  loadMs: number;
  indexMs: number;
  discoveryMs: number;
  verifyMs: number;
  persistMs: number;
  perRepositoryMs: number;
}

async function measure(count: number): Promise<Measurement> {
  const root = mkdtempSync(join(tmpdir(), `p2b-perf-${count}-`));
  roots.push(root);
  const names = writeEstate(root, count);

  const harness = createHarness();
  const workspaceId = harness.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: `perf-${count}`,
  }).row.workspace_id;

  const instanceByGraphId = new Map<string, CodeGraphInstance>();
  for (const name of names) {
    const instance = await indexProject(join(root, name));
    openInstances.push(instance);
    const repository = harness.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name,
    }).row;
    const cg = makeCodeGraph(harness.assetStore, SERVICE_A, TEAM_A, name);
    harness.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", cg.code_graph_id);
    harness.service.bindRepository(SERVICE_A, workspaceId, repository.repository_id);
    instanceByGraphId.set(cg.code_graph_id, instance);
  }

  const store = new SqliteWorkspaceRelationStore(
    harness.db,
    (serviceId, wsId) => harness.workspaceStore.getWorkspaceById(serviceId, wsId)?.team_id ?? null,
  );
  const manager = new CrossRepositoryRelationManager({
    workspaceService: harness.service,
    assetStore: harness.assetStore,
    relationStore: store,
    loadCodeGraph: async (row) => instanceByGraphId.get(row.code_graph_id) ?? null,
  });

  const outcome = await manager.rebuild({ serviceId: SERVICE_A, workspaceId });
  if (outcome.kind !== "ok") throw new Error("rebuild failed");
  const { stats, relations } = outcome.response;

  return {
    repositories: count,
    relations: relations.length,
    candidates: stats.candidate_count,
    totalMs: stats.total_latency_ms,
    loadMs: stats.load_latency_ms,
    indexMs: stats.index_latency_ms,
    discoveryMs: stats.discovery_latency_ms,
    verifyMs: stats.verification_latency_ms,
    persistMs: stats.persist_latency_ms,
    perRepositoryMs: stats.total_latency_ms / count,
  };
}

describe("relation discovery scales linearly in repositories", () => {
  it(
    "measures 5 / 10 / 20 repositories",
    async () => {
      const results: Measurement[] = [];
      for (const count of [5, 10, 20]) {
        results.push(await measure(count));
      }

      const lines = [
        "",
        "── Phase 2B relation discovery performance ──────────────────────────────",
        "repos  relations  candidates    total   load  index  discover  verify  persist   per-repo",
      ];
      for (const r of results) {
        lines.push(
          `${String(r.repositories).padStart(5)}  ${String(r.relations).padStart(9)}  ${String(r.candidates).padStart(10)}  ` +
            `${`${r.totalMs}ms`.padStart(7)}  ${`${r.loadMs}ms`.padStart(5)}  ${`${r.indexMs}ms`.padStart(5)}  ` +
            `${`${r.discoveryMs}ms`.padStart(8)}  ${`${r.verifyMs}ms`.padStart(6)}  ${`${r.persistMs}ms`.padStart(7)}  ` +
            `${r.perRepositoryMs.toFixed(2)}ms`,
        );
      }
      lines.push("─────────────────────────────────────────────────────────────────────────");
      console.log(lines.join("\n"));

      const [five, ten, twenty] = results;

      // Relation count grows linearly with the estate, as the fixture is built to.
      expect(twenty.relations).toBeGreaterThan(ten.relations);
      expect(ten.relations).toBeGreaterThan(five.relations);

      /**
       * The shape assertion. Quadratic work would make per-repository cost grow with N;
       * an index-driven implementation keeps it flat. The bound is generous (4×) because
       * this measures wall-clock on a shared CI machine, but a genuinely O(N²) regression
       * at a 4× size increase would show up as roughly 4× per-repository cost and blow
       * straight through it.
       */
      const baseline = Math.max(five.perRepositoryMs, 1);
      expect(twenty.perRepositoryMs).toBeLessThan(baseline * 4);

      // And an absolute ceiling, so a pathological slowdown fails loudly rather than
      // being explained away by the ratio.
      expect(twenty.totalMs).toBeLessThan(30_000);
    },
    TIMEOUT_MS,
  );
});
