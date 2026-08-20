/**
 * A multi-repository system with KNOWN cross-repository relations — the Phase 2B
 * acceptance dataset.
 *
 * The Phase 2A benchmark used ten topically distinct repositories that share nothing.
 * That is the right dataset for "which repository holds this code?" and completely the
 * wrong one for "how are these repositories wired together?": with no real dependency
 * between any two, precision is trivially 1.0 and recall is undefined.
 *
 * So this fixture is a small company's estate, written so that every edge is a decision
 * a person made and can point at:
 *
 *     common-sdk      ◀── package_dependency ── gateway, auth-service, order-service,
 *                                                billing-service, notification-service
 *     auth-sdk        ◀── package_dependency ── gateway, order-service
 *     gateway         ── http_call ──▶ auth-service, order-service
 *     order-service   ── http_call ──▶ billing-service
 *     billing-service ── http_call ──▶ notification-service
 *
 * And, just as deliberately, it contains TRAPS — pairs that look related and are not.
 * They are listed in `NEGATIVE_CASES` and are the most important part of the dataset:
 *
 *   - `legacy-parser` and `report-parser` both export `parse`, `tokenize` and `Options`,
 *     and neither depends on the other.
 *   - `analytics-service` serves `GET /users/:id` exactly like `auth-service` does, and
 *     nobody calls it.
 *   - `standalone-cli` calls `GET /users/:id` through a base URL that names no service,
 *     so it must not attach to either owner.
 *   - `mirror-service` declares a dependency on `@acme/common-sdk` in a COMMENT-shaped
 *     string, not in its manifest.
 *
 * Ground truth is declared as data (`GROUND_TRUTH`), not asserted inline, so precision
 * and recall are computed against a list a reviewer can read and disagree with.
 */

export interface FixtureRepo {
  /** Workspace Repository name — also what a client's base URL has to name. */
  key: string;
  description: string;
  tags: string[];
  /** Relative path → file contents. `package.json` included where it matters. */
  files: Record<string, string>;
}

export type GroundTruthType = "package_dependency" | "import_dependency" | "http_call";

export interface GroundTruthEdge {
  source: string;
  target: string;
  type: GroundTruthType;
  /** Present when the edge is expected to resolve to a specific exported symbol. */
  targetSymbol?: string;
  /** Why a human says this edge exists. Read during review, not by the code. */
  why: string;
}

const pkg = (name: string, extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ name, version: "1.0.0", ...extra }, null, 2)}\n`;

export const REPOSITORIES: FixtureRepo[] = [
  // ── The two libraries everything hangs off ──
  {
    key: "common-sdk",
    description: "shared helpers for configuration, retries and structured errors",
    tags: ["sdk", "shared", "config"],
    files: {
      "package.json": pkg("@acme/common-sdk", { main: "src/index.ts" }),
      "src/index.ts": `export { loadConfig } from "./config.js";
export { withRetry } from "./retry.js";
export { AcmeError } from "./errors.js";
`,
      "src/config.ts": `/** Reads service configuration from the environment. */
export function loadConfig(prefix: string): Record<string, string> { return { prefix }; }
`,
      "src/retry.ts": `/** Runs an operation with bounded exponential backoff. */
export function withRetry<T>(op: () => T, attempts: number): T { void attempts; return op(); }
`,
      "src/errors.ts": `export class AcmeError extends Error { constructor(msg: string) { super(msg); } }
`,
    },
  },
  {
    key: "auth-sdk",
    description: "token signing and verification client used by edge services",
    tags: ["sdk", "auth", "jwt"],
    files: {
      "package.json": pkg("@acme/auth-sdk", {
        main: "src/index.ts",
        dependencies: { "@acme/common-sdk": "^1.0.0" },
      }),
      "src/index.ts": `export { verifyToken } from "./verify.js";
export { signToken } from "./sign.js";
`,
      "src/verify.ts": `import { AcmeError } from "@acme/common-sdk";
/** Verifies a bearer token's signature and expiry. */
export function verifyToken(raw: string): boolean {
  if (!raw) throw new AcmeError("empty token");
  return raw.length > 10;
}
`,
      "src/sign.ts": `/** Signs a subject into a bearer token. */
export function signToken(subject: string): string { return "t-" + subject; }
`,
    },
  },

  // ── Services ──
  {
    key: "gateway",
    description: "edge API gateway that authenticates requests and fans them out",
    tags: ["gateway", "edge", "routing"],
    files: {
      "package.json": pkg("@acme/gateway", {
        dependencies: {
          "@acme/auth-sdk": "^1.0.0",
          "@acme/common-sdk": "^1.0.0",
          express: "^4.18.0",
          axios: "^1.6.0",
        },
      }),
      "src/server.ts": `import express from "express";
import axios from "axios";
import { verifyToken } from "@acme/auth-sdk";
import { loadConfig } from "@acme/common-sdk";

const cfg = loadConfig("GATEWAY");
const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL ?? "http://auth-service:8080";
const ORDER_SERVICE_URL = process.env.ORDER_SERVICE_URL ?? "http://order-service:8080";

const app = express();

app.post("/gateway/login", async (req, res) => {
  const ok = verifyToken(String(req.headers.authorization ?? ""));
  if (!ok) return res.status(401).end();
  const profile = await axios.get(\`\${AUTH_SERVICE_URL}/users/\${req.body.id}\`);
  res.json(profile.data);
});

app.get("/gateway/orders", async (req, res) => {
  const orders = await axios.get(\`\${ORDER_SERVICE_URL}/orders\`);
  res.json(orders.data);
});

export default app;
`,
    },
  },
  {
    key: "auth-service",
    description: "issues sessions, stores credentials and serves user profiles",
    tags: ["auth", "identity", "users"],
    files: {
      "package.json": pkg("@acme/auth-service", {
        dependencies: { "@acme/common-sdk": "^1.0.0", express: "^4.18.0" },
      }),
      "src/routes.ts": `import express from "express";
import { withRetry } from "@acme/common-sdk";

const router = express.Router();

router.get("/users/:id", (req, res) => {
  const user = withRetry(() => ({ id: req.params.id }), 3);
  res.json(user);
});

router.post("/sessions", (req, res) => { res.json({ token: "t" }); });

export default router;
`,
      // The entry every runnable service has. A router serves nothing until an app
      // mounts it, and the mount is what decides the path — the index now refuses to
      // treat an unmounted router's declared path as an endpoint, because surveying
      // real Express applications showed that path is usually not what is served.
      "src/server.ts": `import express from "express";
import router from "./routes.js";

const app = express();
app.use("/", router);

export default app;
`,
    },
  },
  {
    key: "order-service",
    description: "order lifecycle, cancellation and refund initiation",
    tags: ["order", "checkout", "refund"],
    files: {
      "package.json": pkg("@acme/order-service", {
        dependencies: {
          "@acme/common-sdk": "^1.0.0",
          "@acme/auth-sdk": "^1.0.0",
          express: "^4.18.0",
          axios: "^1.6.0",
        },
      }),
      "src/routes.ts": `import express from "express";
import axios from "axios";
import { verifyToken } from "@acme/auth-sdk";
import { withRetry } from "@acme/common-sdk";

const BILLING_SERVICE_URL = process.env.BILLING_SERVICE_URL ?? "http://billing-service:8080";
const router = express.Router();

router.get("/orders", (req, res) => { res.json([]); });

router.post("/orders/:id/refund", async (req, res) => {
  if (!verifyToken(String(req.headers.authorization ?? ""))) return res.status(401).end();
  const charge = await withRetry(
    () => axios.post(\`\${BILLING_SERVICE_URL}/charges/\${req.params.id}/refund\`, {}),
    3,
  );
  res.json(charge.data);
});

export default router;
`,
      // The entry every runnable service has. A router serves nothing until an app
      // mounts it, and the mount is what decides the path — the index now refuses to
      // treat an unmounted router's declared path as an endpoint, because surveying
      // real Express applications showed that path is usually not what is served.
      "src/server.ts": `import express from "express";
import router from "./routes.js";

const app = express();
app.use("/", router);

export default app;
`,
    },
  },
  {
    key: "billing-service",
    description: "charges, refunds and payment provider reconciliation",
    tags: ["billing", "payments", "charges"],
    files: {
      "package.json": pkg("@acme/billing-service", {
        dependencies: { "@acme/common-sdk": "^1.0.0", express: "^4.18.0" },
      }),
      "src/routes.ts": `import express from "express";
import { AcmeError } from "@acme/common-sdk";

const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL ?? "http://notification-service:8080";
const router = express.Router();

router.post("/charges/:id/refund", async (req, res) => {
  if (!req.params.id) throw new AcmeError("missing charge");
  await fetch(\`\${NOTIFICATION_SERVICE_URL}/notifications\`, {
    method: "POST",
    body: JSON.stringify({ kind: "refund" }),
  });
  res.json({ refunded: true });
});

export default router;
`,
      // The entry every runnable service has. A router serves nothing until an app
      // mounts it, and the mount is what decides the path — the index now refuses to
      // treat an unmounted router's declared path as an endpoint, because surveying
      // real Express applications showed that path is usually not what is served.
      "src/server.ts": `import express from "express";
import router from "./routes.js";

const app = express();
app.use("/", router);

export default app;
`,
    },
  },
  {
    key: "notification-service",
    description: "email and push notification delivery with templating",
    tags: ["notification", "email", "push"],
    files: {
      "package.json": pkg("@acme/notification-service", {
        dependencies: { "@acme/common-sdk": "^1.0.0", express: "^4.18.0" },
      }),
      "src/routes.ts": `import express from "express";
import { loadConfig } from "@acme/common-sdk";

const cfg = loadConfig("NOTIFY");
const router = express.Router();

router.post("/notifications", (req, res) => { res.json({ queued: true, cfg }); });

export default router;
`,
      // The entry every runnable service has. A router serves nothing until an app
      // mounts it, and the mount is what decides the path — the index now refuses to
      // treat an unmounted router's declared path as an endpoint, because surveying
      // real Express applications showed that path is usually not what is served.
      "src/server.ts": `import express from "express";
import router from "./routes.js";

const app = express();
app.use("/", router);

export default app;
`,
    },
  },

  // ── Negative cases: designed to look related and not be ──
  {
    key: "legacy-parser",
    description: "the retired configuration file parser, kept for migrations",
    tags: ["parser", "legacy", "config"],
    files: {
      "package.json": pkg("@acme/legacy-parser"),
      "src/parse.ts": `export interface Options { strict: boolean }
/** Parses the legacy dot-config format. */
export function parse(input: string, options: Options): string[] { void options; return input.split("."); }
export function tokenize(input: string): string[] { return input.split(""); }
`,
    },
  },
  {
    key: "report-parser",
    description: "parses uploaded CSV reports into typed rows",
    tags: ["parser", "report", "csv"],
    files: {
      "package.json": pkg("@acme/report-parser"),
      "src/parse.ts": `export interface Options { delimiter: string }
/** Parses a CSV report body into rows. */
export function parse(input: string, options: Options): string[][] {
  return input.split("\\n").map((line) => line.split(options.delimiter));
}
export function tokenize(input: string): string[] { return input.split(","); }
`,
    },
  },
  {
    key: "analytics-service",
    description: "aggregates product usage events into dashboards",
    tags: ["analytics", "events", "dashboard"],
    files: {
      "package.json": pkg("@acme/analytics-service", { dependencies: { express: "^4.18.0" } }),
      "src/routes.ts": `import express from "express";

const router = express.Router();

// Same method and path as auth-service. A different service entirely.
router.get("/users/:id", (req, res) => { res.json({ events: [], id: req.params.id }); });

export default router;
`,
      // The entry every runnable service has. A router serves nothing until an app
      // mounts it, and the mount is what decides the path — the index now refuses to
      // treat an unmounted router's declared path as an endpoint, because surveying
      // real Express applications showed that path is usually not what is served.
      "src/server.ts": `import express from "express";
import router from "./routes.js";

const app = express();
app.use("/", router);

export default app;
`,
    },
  },
  {
    key: "standalone-cli",
    description: "operator command line tool for ad-hoc queries",
    tags: ["cli", "operator", "tooling"],
    files: {
      "package.json": pkg("@acme/standalone-cli", { dependencies: { axios: "^1.6.0" } }),
      "src/main.ts": `import axios from "axios";

// A base URL that names no service in particular. Two repositories serve /users/:id,
// and nothing here says which one this is talking to — so no relation may be created.
const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";

export async function fetchUser(id: string): Promise<unknown> {
  const res = await axios.get(\`\${BASE_URL}/users/\${id}\`);
  return res.data;
}
`,
    },
  },
  {
    key: "mirror-service",
    description: "read-only mirror of public catalogue data",
    tags: ["mirror", "catalogue", "readonly"],
    files: {
      "package.json": pkg("@acme/mirror-service", { dependencies: { express: "^4.18.0" } }),
      "src/routes.ts": `import express from "express";

// Mentions @acme/common-sdk in prose only — it does not depend on it. A resolver that
// matched text rather than declarations would invent an edge here.
// TODO: consider adopting @acme/common-sdk for retries.
const router = express.Router();
router.get("/mirror/catalogue", (req, res) => { res.json([]); });
export default router;
`,
      // The entry every runnable service has. A router serves nothing until an app
      // mounts it, and the mount is what decides the path — the index now refuses to
      // treat an unmounted router's declared path as an endpoint, because surveying
      // real Express applications showed that path is usually not what is served.
      "src/server.ts": `import express from "express";
import router from "./routes.js";

const app = express();
app.use("/", router);

export default app;
`,
    },
  },
];

/**
 * Every cross-repository edge that genuinely exists, confirmed by reading the fixture.
 *
 * `package_dependency` edges are one per (source, target) pair. `import_dependency` and
 * `http_call` are declared at the (source, target, symbol/route) granularity the
 * resolvers can actually reach, so recall measures whether the intended fact was found —
 * not whether an arbitrary number of duplicates was produced.
 */
export const GROUND_TRUTH: GroundTruthEdge[] = [
  // ── package_dependency ──
  { source: "auth-sdk", target: "common-sdk", type: "package_dependency", why: "auth-sdk/package.json declares @acme/common-sdk" },
  { source: "gateway", target: "common-sdk", type: "package_dependency", why: "gateway/package.json declares @acme/common-sdk" },
  { source: "gateway", target: "auth-sdk", type: "package_dependency", why: "gateway/package.json declares @acme/auth-sdk" },
  { source: "auth-service", target: "common-sdk", type: "package_dependency", why: "auth-service/package.json declares @acme/common-sdk" },
  { source: "order-service", target: "common-sdk", type: "package_dependency", why: "order-service/package.json declares @acme/common-sdk" },
  { source: "order-service", target: "auth-sdk", type: "package_dependency", why: "order-service/package.json declares @acme/auth-sdk" },
  { source: "billing-service", target: "common-sdk", type: "package_dependency", why: "billing-service/package.json declares @acme/common-sdk" },
  { source: "notification-service", target: "common-sdk", type: "package_dependency", why: "notification-service/package.json declares @acme/common-sdk" },

  // ── import_dependency, symbol-level ──
  { source: "auth-sdk", target: "common-sdk", type: "import_dependency", targetSymbol: "AcmeError", why: "auth-sdk/src/verify.ts imports { AcmeError }" },
  { source: "gateway", target: "auth-sdk", type: "import_dependency", targetSymbol: "verifyToken", why: "gateway/src/server.ts imports { verifyToken }" },
  { source: "gateway", target: "common-sdk", type: "import_dependency", targetSymbol: "loadConfig", why: "gateway/src/server.ts imports { loadConfig }" },
  { source: "auth-service", target: "common-sdk", type: "import_dependency", targetSymbol: "withRetry", why: "auth-service/src/routes.ts imports { withRetry }" },
  { source: "order-service", target: "auth-sdk", type: "import_dependency", targetSymbol: "verifyToken", why: "order-service/src/routes.ts imports { verifyToken }" },
  { source: "order-service", target: "common-sdk", type: "import_dependency", targetSymbol: "withRetry", why: "order-service/src/routes.ts imports { withRetry }" },
  { source: "billing-service", target: "common-sdk", type: "import_dependency", targetSymbol: "AcmeError", why: "billing-service/src/routes.ts imports { AcmeError }" },
  { source: "notification-service", target: "common-sdk", type: "import_dependency", targetSymbol: "loadConfig", why: "notification-service/src/routes.ts imports { loadConfig }" },

  // ── http_call ──
  { source: "gateway", target: "auth-service", type: "http_call", why: "gateway calls ${AUTH_SERVICE_URL}/users/:id, which auth-service serves" },
  { source: "gateway", target: "order-service", type: "http_call", why: "gateway calls ${ORDER_SERVICE_URL}/orders, which order-service serves" },
  { source: "order-service", target: "billing-service", type: "http_call", why: "order-service calls ${BILLING_SERVICE_URL}/charges/:id/refund" },
  { source: "billing-service", target: "notification-service", type: "http_call", why: "billing-service fetches ${NOTIFICATION_SERVICE_URL}/notifications with method POST" },
];

/** Pairs that must produce NO relation. Each one defeats a specific wrong shortcut. */
export interface NegativeCase {
  name: string;
  source: string;
  target: string;
  /** The shortcut that would wrongly connect them. */
  trap: string;
}

export const NEGATIVE_CASES: NegativeCase[] = [
  {
    name: "same exported symbol names",
    source: "legacy-parser",
    target: "report-parser",
    trap: "both export parse, tokenize and Options; symbol-name equality would connect them",
  },
  {
    name: "same exported symbol names (reverse direction)",
    source: "report-parser",
    target: "legacy-parser",
    trap: "the same trap, in the other direction",
  },
  {
    name: "same HTTP route path, different service",
    source: "gateway",
    target: "analytics-service",
    trap: "analytics-service serves GET /users/:id exactly like auth-service; path matching alone would attach the gateway's call to it",
  },
  {
    name: "unidentified base URL",
    source: "standalone-cli",
    target: "auth-service",
    trap: "the CLI calls GET /users/:id through BASE_URL, which names no service; §15 forbids connecting on path alone",
  },
  {
    name: "unidentified base URL (other owner)",
    source: "standalone-cli",
    target: "analytics-service",
    trap: "the same call would match this owner equally well, which is exactly why neither may be chosen",
  },
  {
    name: "package named in a comment",
    source: "mirror-service",
    target: "common-sdk",
    trap: "mirror-service mentions @acme/common-sdk in a comment but declares and imports nothing",
  },
];

/** Edge identity for scoring: repository pair plus type. */
export function edgeKey(source: string, target: string, type: string): string {
  return `${source}>${target}:${type}`;
}

export interface PrecisionRecall {
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  precision: number;
  recall: number;
  f1: number;
  missing: string[];
  spurious: string[];
}

/**
 * Score predicted edges against ground truth at the (source, target, type) level.
 *
 * Duplicate predictions of the same edge collapse to one: three import relations from
 * one repository to another are one fact found three times, and counting them as three
 * would inflate precision on a workspace that happens to import a lot.
 */
export function scoreEdges(
  predicted: Array<{ source: string; target: string; type: string }>,
  truth: GroundTruthEdge[],
): PrecisionRecall {
  const predictedSet = new Set(predicted.map((p) => edgeKey(p.source, p.target, p.type)));
  const truthSet = new Set(truth.map((t) => edgeKey(t.source, t.target, t.type)));

  const truePositives = [...predictedSet].filter((k) => truthSet.has(k));
  const spurious = [...predictedSet].filter((k) => !truthSet.has(k)).sort();
  const missing = [...truthSet].filter((k) => !predictedSet.has(k)).sort();

  const tp = truePositives.length;
  const fp = spurious.length;
  const fn = missing.length;
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  return {
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    precision,
    recall,
    f1,
    missing,
    spurious,
  };
}
