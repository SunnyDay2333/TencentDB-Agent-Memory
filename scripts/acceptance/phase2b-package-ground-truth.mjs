/**
 * Build the package-dependency ground truth for a live workspace, from OUTSIDE the tool.
 *
 * Recall is only worth reporting if the expected edges were written down independently
 * of what the tool produced. So this script does not read the Hub, the relation store,
 * or the checkouts the CodeGraph engine cloned. It fetches each repository's
 * `package.json` from GitHub at the exact commit the live setup recorded, and derives
 * the edges from those manifests:
 *
 *     A → B   ⟺   some dependency key in A's manifest equals B's manifest "name"
 *
 * That is the definition of an npm dependency, applied to twelve files a reviewer can
 * open. The hand-written list in `phase2b-dataset.mjs` stays as a floor — it was
 * written first and is deliberately conservative — and this one is exhaustive, so
 * precision can be computed rather than excused.
 *
 * Usage:
 *   SETUP=/tmp/p2b-live.json OUT=/tmp/p2b-package-gt.json \
 *     node scripts/acceptance/phase2b-package-ground-truth.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";

const setupPath = process.env.SETUP || "/tmp/p2b-live.json";
const outputPath = process.env.OUT || "/tmp/p2b-package-gt.json";
const setup = JSON.parse(readFileSync(setupPath, "utf-8"));

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/** `https://github.com/expressjs/express.git` → `expressjs/express`. */
function githubSlug(url) {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url);
  return match ? `${match[1]}/${match[2]}` : null;
}

async function fetchManifest(repo) {
  const slug = githubSlug(repo.url);
  if (!slug) throw new Error(`${repo.key}: not a GitHub URL: ${repo.url}`);
  // The commit the Hub actually indexed, so the manifest matches the graph exactly.
  const ref = repo.commit || repo.branch || "HEAD";
  const url = `https://raw.githubusercontent.com/${slug}/${ref}/package.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${repo.key}: HTTP ${res.status} for ${url}`);
  return { manifest: JSON.parse(await res.text()), source: url };
}

async function main() {
  const manifests = new Map();
  for (const repo of setup.repos) {
    const { manifest, source } = await fetchManifest(repo);
    manifests.set(repo.key, { manifest, source });
    console.log(`  ${repo.key.padEnd(14)} name=${manifest.name} @ ${repo.commit ?? repo.branch}`);
  }

  // package name → repository key. A name published by two repositories is ambiguous
  // and is excluded from the ground truth: the tool is required to refuse those too.
  const providerByPackage = new Map();
  const ambiguous = new Set();
  for (const [key, { manifest }] of manifests) {
    const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
    if (!name) continue;
    if (providerByPackage.has(name)) ambiguous.add(name);
    else providerByPackage.set(name, key);
  }
  for (const name of ambiguous) providerByPackage.delete(name);

  const edges = [];
  for (const [key, { manifest, source }] of manifests) {
    for (const section of DEPENDENCY_SECTIONS) {
      const block = manifest[section];
      if (!block || typeof block !== "object") continue;
      for (const [dependency, range] of Object.entries(block)) {
        const target = providerByPackage.get(dependency);
        if (!target || target === key) continue;
        edges.push({ source: key, target, package: dependency, section, range, manifest: source });
      }
    }
  }
  edges.sort((a, b) => `${a.source}>${a.target}`.localeCompare(`${b.source}>${b.target}`));

  const report = {
    generated_from: setupPath,
    repository_count: manifests.size,
    ambiguous_package_names: [...ambiguous],
    edge_count: edges.length,
    edges,
  };
  writeFileSync(outputPath, JSON.stringify(report, null, 2));
  console.log(`\n${edges.length} dependency edges between the ${manifests.size} repositories`);
  for (const edge of edges) console.log(`  ${edge.source} → ${edge.target}  (${edge.section}: "${edge.package}": "${edge.range}")`);
  console.log(`\nwrote ${outputPath}`);
}
main().catch((e) => { console.error("GROUND TRUTH FAILED:", e.message); process.exit(1); });
