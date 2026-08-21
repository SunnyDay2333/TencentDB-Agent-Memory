/**
 * MCP tool definitions — 15 query-class tools for LLM agents.
 *
 * Tools map to knowledge API query endpoints. Management operations
 * (create/delete/sync/bind) are NOT exposed as MCP tools — those are control-plane
 * operations handled by the management UI.
 *
 * Code-Graph (8):         code_search, code_explore, code_callers, code_callees,
 *                          code_impact, code_node, code_status, code_files
 * Wiki (4):               wiki_search, wiki_read, wiki_list, wiki_graph
 * Workspace (8):          workspace_list_repositories, workspace_wiki_search,
 *                          workspace_code_search, workspace_code_callers,
 *                          workspace_code_callees, workspace_find_cross_repository_relations,
 *                          workspace_find_cross_repository_paths,
 *                          workspace_analyze_cross_repository_impact
 *
 * The `workspace_` prefix is load-bearing, not decoration. `code_callers` answers
 * "who calls this, inside ONE code graph" and its evidence is `scope: "repository"`;
 * `workspace_code_callers` asks every repository in a Workspace and returns each
 * repository's own answer, still `scope: "repository"`, never joined across repositories.
 * Only `workspace_find_cross_repository_relations` returns edges that cross a repository
 * boundary, and those carry `scope: "workspace"`. Two tools with one name would make
 * that distinction invisible at exactly the moment an agent needs it.
 *
 * `workspace_find_cross_repository_paths` (Phase 2C) is the only tool that CHAINS those
 * edges, and it does so under an explicit composition rule per ordered pair of relation
 * types — never on connectivity alone. It is a thin forward to the same
 * `/workspace/relations/paths` route the HTTP Agent surface calls; no traversal or
 * composition logic exists in this file or anywhere else in `src/mcp/`.
 *
 * `workspace_analyze_cross_repository_impact` (Phase 2D) propagates a TYPED change along
 * those edges, against their stored direction, and only where the edge's evidence names
 * what changed. It is a thin forward to `/workspace/impact/analyze`; no propagation rule,
 * no traversal and no confidence arithmetic exists in `src/mcp/`. Note the two tools are
 * NOT interchangeable and the difference is not a matter of degree: a path says the code
 * is connected, an impact says a specific change may travel that connection. `code_impact`
 * is a third thing again — it is the CodeGraph engine's single-repository query, scoped to
 * one repository and unrelated to this layer.
 *
 * Every tool here forwards to the same HTTP route the `/v3/tools/call` Agent surface
 * uses, so the two surfaces cannot drift in behaviour — only in naming, which
 * `tools.test.ts` pins.
 */

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
  };
  /** HTTP endpoint to forward to (without /v3 prefix). */
  endpoint: string;
}

export const MCP_TOOLS: McpToolDef[] = [
  // ── Code-Graph (8) ──

  {
    name: "code_search",
    description: "Quick symbol search by name in a code graph. Returns locations only (no code); use code_explore to get source.",
    inputSchema: {
      type: "object",
      properties: {
        code_graph_id: { type: "string", description: "The code graph ID (cg-...)" },
        query: { type: "string", description: "Symbol name or partial name (e.g. \"auth\", \"signIn\", \"UserService\")" },
        kind: {
          type: "string",
          enum: ["function", "method", "class", "interface", "type", "variable", "route", "component"],
          description: "Optional node-kind filter. Omit to search all kinds (do NOT pass \"any\"/\"symbol\"/\"file\" — not valid, yields zero results).",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max results (default: 10)" },
      },
      required: ["code_graph_id", "query"],
    },
    endpoint: "/code-graph/search",
  },
  {
    name: "code_explore",
    description: "Explore files in a code graph matching a query.",
    inputSchema: {
      type: "object",
      properties: {
        code_graph_id: { type: "string", description: "The code graph ID (cg-...)" },
        query: { type: "string", description: "Search query" },
        maxFiles: { type: "integer", minimum: 1, maximum: 200, description: "Max files to return (default: 12)" },
      },
      required: ["code_graph_id", "query"],
    },
    endpoint: "/code-graph/explore",
  },
  {
    name: "code_callers",
    description: "Find all callers of a symbol in a code graph.",
    inputSchema: {
      type: "object",
      properties: {
        code_graph_id: { type: "string", description: "The code graph ID (cg-...)" },
        symbol: { type: "string", description: "Symbol name to find callers for" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max results (default: 20)" },
      },
      required: ["code_graph_id", "symbol"],
    },
    endpoint: "/code-graph/callers",
  },
  {
    name: "code_callees",
    description: "Find all callees (functions called by) a symbol in a code graph.",
    inputSchema: {
      type: "object",
      properties: {
        code_graph_id: { type: "string", description: "The code graph ID (cg-...)" },
        symbol: { type: "string", description: "Symbol name to find callees for" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max results (default: 20)" },
      },
      required: ["code_graph_id", "symbol"],
    },
    endpoint: "/code-graph/callees",
  },
  {
    name: "code_impact",
    description: "Analyze the impact of changing a symbol (dependency chain).",
    inputSchema: {
      type: "object",
      properties: {
        code_graph_id: { type: "string", description: "The code graph ID (cg-...)" },
        symbol: { type: "string", description: "Symbol name to analyze impact for" },
        depth: { type: "integer", minimum: 1, maximum: 10, description: "Analysis depth (default: 2)" },
      },
      required: ["code_graph_id", "symbol"],
    },
    endpoint: "/code-graph/impact",
  },
  {
    name: "code_node",
    description: "Get detailed information about a specific symbol node in a code graph.",
    inputSchema: {
      type: "object",
      properties: {
        code_graph_id: { type: "string", description: "The code graph ID (cg-...)" },
        symbol: { type: "string", description: "Symbol name" },
        includeCode: { type: "boolean", description: "Include source code (default: false)" },
        file: { type: "string", description: "File path to disambiguate" },
        line: { type: "integer", minimum: 1, description: "Line number to disambiguate" },
      },
      required: ["code_graph_id", "symbol"],
    },
    endpoint: "/code-graph/node",
  },
  {
    name: "code_status",
    description: "Get the indexing status of a code graph.",
    inputSchema: {
      type: "object",
      properties: {
        code_graph_id: { type: "string", description: "The code graph ID (cg-...)" },
      },
      required: ["code_graph_id"],
    },
    endpoint: "/code-graph/status",
  },
  {
    name: "code_files",
    description: "List files in a code graph, optionally filtered by path or pattern.",
    inputSchema: {
      type: "object",
      properties: {
        code_graph_id: { type: "string", description: "The code graph ID (cg-...)" },
        path: { type: "string", description: "Path prefix filter" },
        pattern: { type: "string", description: "Glob pattern filter" },
        format: { type: "string", enum: ["tree", "flat"], description: "Output format (default: tree)" },
        includeMetadata: { type: "boolean", description: "Include file metadata (default: true)" },
        maxDepth: { type: "integer", minimum: 1, description: "Max tree depth" },
      },
      required: ["code_graph_id"],
    },
    endpoint: "/code-graph/files",
  },

  // ── Wiki (4) ──

  {
    name: "wiki_search",
    description: "Search wiki pages by keyword (BM25 full-text search). Optional graph multi-hop expansion (PRD: hop, decay, minScore) walks [[wikilink]] edges from BM25 seeds to surface graph-related pages whose body doesn't match the query directly. Each result also carries `related` (neighbour pages) and the response includes `links` (edges between results) for relationship visualisation.",
    inputSchema: {
      type: "object",
      properties: {
        wiki_id: { type: "string", description: "The wiki ID (wiki-...)" },
        query: { type: "string", description: "Search query" },
        limit: { type: "integer", description: "Max results (default: 20)" },
        hop: {
          type: "integer",
          minimum: 0,
          maximum: 5,
          description: "Graph expansion depth. 0 = pure BM25 (default), >0 = walk wikilink edges from seeds.",
        },
        decay: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Per-hop score decay factor when hop>0 (default 0.5).",
        },
        minScore: {
          type: "number",
          minimum: 0,
          description: "Minimum score threshold; nodes below this are dropped (default 0.1).",
        },
      },
      required: ["wiki_id", "query"],
    },
    endpoint: "/wiki/search",
  },
  {
    name: "wiki_read",
    description: "Read wiki page content by reference (page id or path).",
    inputSchema: {
      type: "object",
      properties: {
        wiki_id: { type: "string", description: "The wiki ID (wiki-...)" },
        refs: {
          type: "array",
          items: { type: "string" },
          description: "Page references (ids or relative paths, without .md)",
        },
      },
      required: ["wiki_id", "refs"],
    },
    endpoint: "/wiki/page/read",
  },
  {
    name: "wiki_list",
    description: "List all wiki pages with metadata (title, type, path).",
    inputSchema: {
      type: "object",
      properties: {
        wiki_id: { type: "string", description: "The wiki ID (wiki-...)" },
      },
      required: ["wiki_id"],
    },
    endpoint: "/wiki/page/ls",
  },
  {
    name: "wiki_graph",
    description: "Get the wiki knowledge graph (nodes, edges, communities).",
    inputSchema: {
      type: "object",
      properties: {
        wiki_id: { type: "string", description: "The wiki ID (wiki-...)" },
      },
      required: ["wiki_id"],
    },
    endpoint: "/wiki/graph",
  },

  // ── Workspace (2) — read-only, cross-repository ──

  {
    name: "workspace_list_repositories",
    description:
      "List the repositories inside a Workspace, with the wiki and code-graph assets bound to each. Use it to see what a Workspace covers before searching it.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "The Workspace ID (ws-...)" },
      },
      required: ["workspace_id"],
    },
    endpoint: "/workspace/repository/list",
  },
  {
    name: "workspace_wiki_search",
    description:
      "Search a Workspace's repository wikis in one call. Prefer this over looping wiki_search per repository: the server routes the query to the most relevant repositories, searches only their wikis, and reranks every candidate against the query so the ordering is comparable across repositories. Each item carries repository_id/repository_name, the wiki id and the page location so every claim stays traceable. Wikis that are missing, not ready, or that error out are reported in `failures` while the rest of the results are still returned.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "The Workspace ID (ws-...)" },
        query: { type: "string", description: "Natural-language question or keywords" },
        repository_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional: restrict the search to these repositories (each must belong to the Workspace). Omit to let the server route the query itself.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max evidence items returned (default: 20)" },
      },
      required: ["workspace_id", "query"],
    },
    endpoint: "/workspace/wiki/search",
  },
  {
    name: "workspace_code_search",
    description:
      "Search CODE across every repository in a Workspace in one call. The server picks the repositories worth opening, searches only their code graphs, and reranks all candidates together so results from different repositories are comparable. Prefer this over looping code_search per code graph. Each item carries repository_id/repository_name, the file and the line range. Evidence is `scope: \"repository\"` — a result is a symbol inside one repository, not a link between two.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "The Workspace ID (ws-...)" },
        query: { type: "string", description: "Symbol name, natural-language question, or keywords" },
        repository_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional: restrict the search to these repositories (each must belong to the Workspace). Omit to let the server route the query itself.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max evidence items returned (default: 20)" },
      },
      required: ["workspace_id", "query"],
    },
    endpoint: "/workspace/code/search",
  },
  {
    name: "workspace_code_callers",
    description:
      "Find what calls a symbol, across a Workspace. Each repository is resolved INDEPENDENTLY and the answers are concatenated: a caller found in repository A and a callee found in repository B do NOT form a call chain. Every item is `scope: \"repository\"`. For links that really cross a repository boundary use workspace_find_cross_repository_relations.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "The Workspace ID (ws-...)" },
        symbol: { type: "string", description: "The symbol whose callers you want" },
        repository_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional: restrict to these repositories of the Workspace.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max evidence items returned (default: 20)" },
      },
      required: ["workspace_id", "symbol"],
    },
    endpoint: "/workspace/code/callers",
  },
  {
    name: "workspace_code_callees",
    description:
      "Find what a symbol calls, across a Workspace. Like workspace_code_callers, each repository is resolved independently and the results are not a cross-repository call chain. Every item is `scope: \"repository\"`.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "The Workspace ID (ws-...)" },
        symbol: { type: "string", description: "The symbol whose callees you want" },
        repository_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional: restrict to these repositories of the Workspace.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max evidence items returned (default: 20)" },
      },
      required: ["workspace_id", "symbol"],
    },
    endpoint: "/workspace/code/callees",
  },
  {
    name: "workspace_find_cross_repository_paths",
    description:
      "Chain a Workspace's VERIFIED cross-repository relations into evidence-backed paths, under an explicit composition rule for every ordered pair of relation types. Answers \"how does A reach C, and through what\". Each path carries one of three semantics, and the difference matters: static_dependency (every hop is a build-time or source-level reference, so A's static closure reaches the far end — at REPOSITORY granularity, it does not say which symbol), request_flow (a SINGLE verified http_call edge: that call site issues this request when it executes), or graph_connectivity (the edges connect and nothing stronger is claimed — for example a package dependency followed by an HTTP call, which crosses from build time to runtime and composes into neither). Multi-hop request_flow is NOT IMPLEMENTED: chaining two HTTP calls would need the first route's handler to reach the second call site, an intra-repository control-flow fact no relation records, so two HTTP hops return graph_connectivity. This tool does NOT perform change-impact analysis, blast-radius scoring, runtime tracing or data-flow analysis, and it never proves that any code executed. Every path returns each hop's relation, file, line and quotable snippet, plus which rule licensed each join and whether the two edges met at repository, file or symbol level. READ `coverage`: the relation graph is high-precision and deliberately incomplete (HTTP route recall measured at 0.338), so found=false means only that no verified path exists in the currently indexed static relation graph — it is NOT evidence that no dependency exists.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "The Workspace ID (ws-...)" },
        from_repository_id: {
          type: "string",
          description: "Start repository (repo-...). Must belong to the Workspace.",
        },
        to_repository_id: {
          type: "string",
          description: "End repository (repo-...). Omit to list everything reachable from the start within max_hops.",
        },
        relation_types: {
          type: "array",
          items: {
            type: "string",
            enum: ["package_dependency", "import_dependency", "http_call"],
          },
          description: "Optional: only let these relation types take part in a path.",
        },
        semantics: {
          type: "array",
          items: {
            type: "string",
            enum: ["graph_connectivity", "static_dependency", "request_flow"],
          },
          description: "Optional: keep only paths with these semantics, e.g. [\"static_dependency\"].",
        },
        max_hops: { type: "integer", minimum: 1, maximum: 5, description: "Max hops (default: 3, server maximum: 5)" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max paths returned (default: 25)" },
      },
      required: ["workspace_id", "from_repository_id"],
    },
    endpoint: "/workspace/relations/paths",
  },
  {
    name: "workspace_analyze_cross_repository_impact",
    description:
      "Performs evidence-backed static impact analysis over a Workspace's VERIFIED cross-repository relations: given a TYPED change in one repository, which other repositories may it propagate to, through which relation, and on what evidence. The governing rule is reachable != affected — a repository is reported only when the evidence on the traversed edge NAMES the thing that changed, never merely because the graph connects. That is why the change must be typed: symbol_removed, symbol_signature_changed, package_api_changed, http_endpoint_removed, http_endpoint_changed, http_contract_changed or file_changed. An untyped \"something in B changed\" is rejected, because the only way to answer it is to walk every edge, which is reachability. Impact travels AGAINST the stored relation arrow: A --package_dependency--> B means A depends on B, so a change in B may reach A and never the reverse. Each result carries a level describing PROPAGATION STATUS, not severity: direct (one hop, the edge names the changed symbol/route/package), transitive (two or more static hops — the target's build closure contains the changed code, which does NOT establish that the target uses it), or potential (the edge is real but cannot name what changed, e.g. a namespace import, or a contract change with no schema indexed). Every step returns its relation, file, line, quotable snippet, the rule that licensed it and a deterministic explanation. This tool does NOT prove that any code executed, does NOT perform runtime tracing or data-flow analysis, and does NOT score blast radius. READ `coverage`: the relation graph is high-precision and deliberately incomplete (HTTP route recall measured at 0.338), so found=false means only that no verified impact exists in the currently indexed static relation graph — it is NEVER evidence that the change is safe, and this API has no 'safe' verdict by design.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "The Workspace ID (ws-...)" },
        repository_id: {
          type: "string",
          description: "The repository the change happened IN (repo-...). Must belong to the Workspace.",
        },
        change_type: {
          type: "string",
          enum: [
            "symbol_removed",
            "symbol_signature_changed",
            "package_api_changed",
            "http_endpoint_removed",
            "http_endpoint_changed",
            "http_contract_changed",
            "file_changed",
          ],
          description:
            "What kind of change. symbol_* requires `symbol`; http_* requires `http_method` and `http_path`; file_changed requires `file`. Supplying a field that has no meaning for the type is an error, not an ignored field.",
        },
        symbol: { type: "string", description: "Required for symbol_removed / symbol_signature_changed, e.g. \"verify\"" },
        qualified_name: { type: "string", description: "Optional: the symbol's qualified form, to disambiguate same-named exports" },
        file: { type: "string", description: "Required for file_changed. Repository-relative path." },
        http_method: { type: "string", description: "Required for http_*, e.g. \"GET\"" },
        http_path: { type: "string", description: "Required for http_*. The path as SERVED, e.g. \"/users/:id\"" },
        package_name: { type: "string", description: "Optional: narrow a package_api_changed to one package name" },
        levels: {
          type: "array",
          items: { type: "string", enum: ["direct", "transitive", "potential"] },
          description: "Optional: keep only these levels, e.g. [\"direct\"].",
        },
        relation_types: {
          type: "array",
          items: { type: "string", enum: ["package_dependency", "import_dependency", "http_call"] },
          description: "Optional: only let these relation types carry the change.",
        },
        max_hops: { type: "integer", minimum: 1, maximum: 5, description: "Max hops (default: 3, server maximum: 5)" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Max results returned (default: 50)" },
      },
      required: ["workspace_id", "repository_id", "change_type"],
    },
    endpoint: "/workspace/impact/analyze",
  },
  {
    name: "workspace_find_cross_repository_relations",
    description:
      "Return the cross-repository dependencies of a Workspace that have been VERIFIED against real source. Three kinds exist: package_dependency (A's package.json declares a dependency on the package B publishes), import_dependency (a source file in A imports or requires that package, with B's exported symbol attached when exactly one matches), and http_call (a client call in A reaches an HTTP route B serves, and the call site independently names B). Every relation carries both endpoints' repository, file, line and a quotable source snippet, and `metadata.scope` is always \"workspace\". What this tool does NOT do: multi-hop chains, impact analysis, or inferring a relation from a shared symbol name or a shared route path — when the evidence is short it returns nothing rather than a guess. Relations are built server-side by an explicit rebuild, so an empty result means either no rebuild yet or no verifiable cross-repository dependency.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string", description: "The Workspace ID (ws-...)" },
        query: { type: "string", description: "Optional: filter by repository name / symbol / file / evidence text (every word must match)" },
        repository_id: { type: "string", description: "Optional: only relations touching this repository, as either endpoint" },
        symbol: { type: "string", description: "Optional: exact match on either endpoint's symbol, e.g. \"verifyToken\"" },
        relation_type: {
          type: "string",
          enum: ["package_dependency", "import_dependency", "http_call"],
          description: "Optional: only one kind of relation",
        },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Max relations returned (default: 50)" },
      },
      required: ["workspace_id"],
    },
    endpoint: "/workspace/relations/search",
  },
];
