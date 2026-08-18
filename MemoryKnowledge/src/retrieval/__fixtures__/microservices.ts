/**
 * A ten-repository microservice Workspace with genuinely different subject matter, plus
 * the ground truth for a handful of queries.
 *
 * This exists so routing can be measured, not just smoke-tested. "The request returned
 * 200" says nothing about whether the right repositories were opened; Recall@K against a
 * declared ground truth does.
 *
 * Every repository gets a distinct description, tag set, wiki name and page-title list.
 * Page titles double as the deterministic wiki hits, so an evidence-level assertion can
 * name the exact page it expects without an LLM or a real index anywhere in the loop.
 */

export interface RepositorySpec {
  /** Stable key used in ground truth and assertions. */
  key: string;
  name: string;
  description: string;
  tags: string[];
  repositoryUrl: string;
  wikiName: string;
  /** Page titles: routing hints AND the fake engine's hit titles. */
  pageTitles: string[];
}

export const MICROSERVICE_REPOSITORIES: RepositorySpec[] = [
  {
    key: "auth-service",
    name: "auth-service",
    description:
      "Issues and validates JWT access tokens, runs the OAuth2 login flow and rotates refresh tokens.",
    tags: ["auth", "jwt", "oauth2", "identity"],
    repositoryUrl: "https://example.com/auth-service.git",
    wikiName: "Auth Service Design",
    pageTitles: [
      "JWT token validation",
      "Refresh token rotation",
      "OAuth2 authorization code flow",
      "Password hashing and storage",
    ],
  },
  {
    key: "gateway",
    name: "gateway",
    description:
      "Edge API gateway: request routing, rate limiting and JWT verification before traffic reaches a service.",
    tags: ["gateway", "routing", "jwt", "edge"],
    repositoryUrl: "https://example.com/gateway.git",
    wikiName: "Gateway Architecture",
    pageTitles: [
      "Edge JWT verification and token validation",
      "Rate limiting buckets",
      "Upstream routing table",
    ],
  },
  {
    key: "user-service",
    name: "user-service",
    description: "User profiles, avatars, display preferences and account settings CRUD.",
    tags: ["user", "profile", "account"],
    repositoryUrl: "https://example.com/user-service.git",
    wikiName: "User Service Handbook",
    pageTitles: ["User profile schema", "Avatar upload pipeline", "Account preference defaults"],
  },
  {
    key: "order-service",
    name: "order-service",
    description:
      "Order lifecycle: creation, cancellation, refund initiation and the inventory reservation call.",
    tags: ["order", "cancellation", "refund", "checkout"],
    repositoryUrl: "https://example.com/order-service.git",
    wikiName: "Order Lifecycle",
    pageTitles: [
      "Order cancellation flow",
      "Refund initiation and eligibility",
      "Inventory reservation call",
      "Checkout state machine",
    ],
  },
  {
    key: "payment-service",
    name: "payment-service",
    description:
      "Card capture, settlement, refund processing and reconciliation with the payment provider.",
    tags: ["payment", "refund", "settlement", "billing"],
    repositoryUrl: "https://example.com/payment-service.git",
    wikiName: "Payments Runbook",
    pageTitles: [
      "Refund processing and chargebacks",
      "Settlement reconciliation",
      "Provider integration contract",
    ],
  },
  {
    key: "inventory-service",
    name: "inventory-service",
    description:
      "Stock levels, warehouse allocation and the reservation ledger that holds items during checkout.",
    tags: ["inventory", "stock", "reservation", "warehouse"],
    repositoryUrl: "https://example.com/inventory-service.git",
    wikiName: "Inventory Ledger",
    pageTitles: [
      "Inventory reservation ledger",
      "Stock level reconciliation",
      "Warehouse allocation strategy",
    ],
  },
  {
    key: "notification-service",
    name: "notification-service",
    description: "Delivers email, SMS and push notifications, with templating and retry policy.",
    tags: ["notification", "email", "sms", "push"],
    repositoryUrl: "https://example.com/notification-service.git",
    wikiName: "Notification Delivery",
    pageTitles: [
      "Email template rendering",
      "Push notification delivery",
      "SMS provider failover",
    ],
  },
  {
    key: "admin-web",
    name: "admin-web",
    description: "Internal admin console: React dashboards, operator tooling and audit views.",
    tags: ["frontend", "react", "admin", "dashboard"],
    repositoryUrl: "https://example.com/admin-web.git",
    wikiName: "Admin Console Guide",
    pageTitles: ["Dashboard layout", "Operator audit view", "React component conventions"],
  },
  {
    key: "recommendation-service",
    name: "recommendation-service",
    description:
      "Candidate generation and ranking model serving for the personalised recommendation feed.",
    tags: ["recommendation", "ranking", "ml", "personalisation"],
    repositoryUrl: "https://example.com/recommendation-service.git",
    wikiName: "Recommendation Ranking",
    pageTitles: [
      "Ranking model serving",
      "Candidate generation stage",
      "Feature store layout",
    ],
  },
  {
    key: "common-sdk",
    name: "common-sdk",
    description: "Shared client SDK: transport, retry policy, serialization and tracing helpers.",
    tags: ["sdk", "library", "retry", "tracing"],
    repositoryUrl: "https://example.com/common-sdk.git",
    wikiName: "Common SDK Reference",
    pageTitles: ["Retry and backoff policy", "Serialization format", "Trace propagation"],
  },
];

/**
 * Routing ground truth. `expected` is the set a competent router MUST surface;
 * `alsoAcceptable` are repositories whose presence is defensible but not required, and
 * whose absence is not a miss.
 */
export interface RoutingCase {
  query: string;
  expected: string[];
  alsoAcceptable?: string[];
  /** Page title that should be reachable as evidence when the query is routed well. */
  expectedEvidenceTitle?: string;
}

export const ROUTING_CASES: RoutingCase[] = [
  {
    query: "JWT token validation",
    expected: ["auth-service", "gateway"],
    expectedEvidenceTitle: "JWT token validation",
  },
  {
    query: "refund and order cancellation",
    expected: ["order-service", "payment-service"],
    expectedEvidenceTitle: "Order cancellation flow",
  },
  {
    query: "inventory reservation",
    expected: ["inventory-service", "order-service"],
    expectedEvidenceTitle: "Inventory reservation ledger",
  },
  {
    query: "notification email delivery",
    expected: ["notification-service"],
    expectedEvidenceTitle: "Email template rendering",
  },
  {
    query: "recommendation ranking model",
    expected: ["recommendation-service"],
    expectedEvidenceTitle: "Ranking model serving",
  },
];

/** Recall@K of `retrieved` (an ordered id list) against a ground-truth set. */
export function recallAtK(retrieved: readonly string[], expected: readonly string[], k: number): number {
  if (expected.length === 0) return 1;
  const top = new Set(retrieved.slice(0, k));
  const hit = expected.filter((e) => top.has(e)).length;
  return hit / expected.length;
}
