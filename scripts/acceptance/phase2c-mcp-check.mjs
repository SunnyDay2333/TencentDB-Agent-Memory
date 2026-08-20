/**
 * Phase 2C MCP stdio validation.
 *
 * Speaks the MCP JSON-RPC framing over a real child process, against the real stdio
 * entry point, which forwards to the real Hub. No SDK client, no mock transport — the
 * point is to prove the surface an agent actually connects to works.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const entry = process.env.MCP_ENTRY;
const out = process.env.OUT || "/tmp/p2c-mcp.json";
const WS = process.env.WS;
const FROM = process.env.FROM;
const TO = process.env.TO;

const child = spawn(process.execPath, [entry], {
  env: {
    ...process.env,
    KNOWLEDGE_API_URL: process.env.KNOWLEDGE_API_URL || "http://127.0.0.1:8424",
    KNOWLEDGE_SERVICE_ID: process.env.TDAI_SERVICE_ID || "default",
  },
  stdio: ["pipe", "pipe", "pipe"],
});

let buffer = "";
const pending = new Map();
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  }
});
const stderr = [];
child.stderr.on("data", (c) => stderr.push(c.toString()));

let nextId = 1;
function send(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`${method} timed out`));
      }
    }, 20_000);
  });
}

const report = { timestamp: new Date().toISOString(), entry, workspace_id: WS };

try {
  await send("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "phase2c-check", version: "1" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  const list = await send("tools/list", {});
  const names = list.result.tools.map((t) => t.name);
  report.tools_listed = names.length;
  report.workspace_tools = names.filter((n) => n.startsWith("workspace_"));
  report.path_tool_present = names.includes("workspace_find_cross_repository_paths");

  const pathTool = list.result.tools.find((t) => t.name === "workspace_find_cross_repository_paths");
  report.path_tool_schema = pathTool
    ? {
        required: pathTool.inputSchema.required,
        properties: Object.keys(pathTool.inputSchema.properties),
        semantics_enum: pathTool.inputSchema.properties.semantics?.items?.enum,
        relation_types_enum: pathTool.inputSchema.properties.relation_types?.items?.enum,
        max_hops_maximum: pathTool.inputSchema.properties.max_hops?.maximum,
      }
    : null;
  report.description_states_not_implemented = Boolean(
    pathTool && /NOT IMPLEMENTED/.test(pathTool.description),
  );
  report.description_disclaims_impact = Boolean(
    pathTool && /does NOT perform change-impact analysis/i.test(pathTool.description),
  );
  report.description_states_incompleteness = Boolean(pathTool && /0\.338/.test(pathTool.description));

  const calls = {};
  for (const [label, args] of Object.entries({
    "reach the far end": { workspace_id: WS, from_repository_id: FROM, to_repository_id: TO, max_hops: 3 },
    expansion: { workspace_id: WS, from_repository_id: FROM, max_hops: 2 },
    "package only": {
      workspace_id: WS,
      from_repository_id: FROM,
      max_hops: 3,
      relation_types: ["package_dependency"],
    },
    "static only": {
      workspace_id: WS,
      from_repository_id: FROM,
      max_hops: 3,
      semantics: ["static_dependency"],
    },
  })) {
    const res = await send("tools/call", {
      name: "workspace_find_cross_repository_paths",
      arguments: args,
    });
    const text = res.result.content[0].text;
    const data = JSON.parse(text);
    calls[label] = {
      isError: res.result.isError === true,
      found: data.found,
      paths: data.paths.length,
      hops: [...new Set(data.paths.map((p) => p.hops))].sort(),
      semantics: [...new Set(data.paths.map((p) => p.semantic))],
      granularities: [...new Set(data.paths.map((p) => p.granularity))],
      scopes: [...new Set(data.paths.flatMap((p) => p.edges.map((e) => e.scope)))],
      incomplete_static_graph: data.coverage?.incomplete_static_graph,
      no_path_meaning_present: /not evidence that no dependency exists/i.test(
        data.coverage?.no_path_meaning ?? "",
      ),
      evidence_on_every_edge: data.paths.every((p) => p.edges.every((e) => e.evidence?.length > 0)),
      debug_leaked: data.stats?.rejected_compositions !== undefined,
    };
  }

  // A pair with no path must still answer, with the coverage sentence attached.
  const none = await send("tools/call", {
    name: "workspace_find_cross_repository_paths",
    arguments: { workspace_id: WS, from_repository_id: TO, to_repository_id: FROM, max_hops: 3 },
  });
  const noneData = JSON.parse(none.result.content[0].text);
  calls["reverse direction (expected empty)"] = {
    isError: none.result.isError === true,
    found: noneData.found,
    paths: noneData.paths.length,
    incomplete_static_graph: noneData.coverage?.incomplete_static_graph,
    no_path_meaning_present: /not evidence that no dependency exists/i.test(
      noneData.coverage?.no_path_meaning ?? "",
    ),
  };

  report.calls = calls;
  report.scope_ok = Object.values(calls).every(
    (c) => !c.scopes || c.scopes.length === 0 || (c.scopes.length === 1 && c.scopes[0] === "workspace"),
  );
  report.no_debug_leak = Object.values(calls).every((c) => c.debug_leaked !== true);
  report.every_call_carries_coverage = Object.values(calls).every(
    (c) => c.incomplete_static_graph === true && c.no_path_meaning_present === true,
  );
  report.passed =
    report.path_tool_present &&
    report.scope_ok &&
    report.no_debug_leak &&
    report.every_call_carries_coverage &&
    report.description_states_not_implemented &&
    report.description_disclaims_impact &&
    Object.values(calls).every((c) => !c.isError);
} finally {
  child.kill();
}

report.stderr_tail = stderr.join("").split("\n").slice(-6);
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
