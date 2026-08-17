/**
 * Web client ↔ Panel route contract.
 *
 * The WebUI calls the Panel over string paths, and the web app has no test runner of
 * its own, so a renamed route would only surface as a 404 at runtime. This reads the
 * paths out of the web API client and asserts every one of them is a route the Panel
 * actually registers.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { registerProjectCollectionRoutes } from '../../src/panel/http/routes/knowledge/project-collection-routes.js';
import { registerKnowledgeListRoutes } from '../../src/panel/http/routes/knowledge/list-routes.js';
import { registerKnowledgeAllocateRoutes } from '../../src/panel/http/routes/knowledge/allocate-routes.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

let registeredPaths: Set<string>;
let webClientSource: string;
let collectionsPanelSource: string;
let collectionDetailSource: string;

beforeAll(() => {
  const deps = {} as PanelDeps;
  const api = new Hono();
  // Route registration only needs `deps` lazily (inside handlers), so an empty object
  // is enough to enumerate the routing table.
  registerProjectCollectionRoutes(api, deps);
  registerKnowledgeListRoutes(api, deps);
  registerKnowledgeAllocateRoutes(api, deps);
  registeredPaths = new Set(api.routes.map((r) => r.path));

  const here = dirname(fileURLToPath(import.meta.url));
  webClientSource = readFileSync(join(here, '..', '..', 'web', 'src', 'lib', 'knowledge-api.ts'), 'utf-8');
  collectionsPanelSource = readFileSync(
    join(here, '..', '..', 'web', 'src', 'pages', 'collections', 'CollectionsPage', 'components', 'CollectionsPanel.tsx'),
    'utf-8',
  );
  collectionDetailSource = readFileSync(
    join(here, '..', '..', 'web', 'src', 'pages', 'collections', 'CollectionsPage', 'components', 'CollectionDetailView.tsx'),
    'utf-8',
  );
});

/** Every `/project-collection/...` literal the web client posts to. */
function webPaths(): string[] {
  const matches = webClientSource.matchAll(/'(\/project-collection\/[a-z/-]+)'/g);
  return [...new Set([...matches].map((m) => m[1]))];
}

describe('web client paths resolve to Panel routes', () => {
  it('finds the expected set of calls in the web client', () => {
    const paths = webPaths();
    // Guard against the regex silently matching nothing after a refactor.
    expect(paths.length).toBeGreaterThanOrEqual(12);
    expect(paths).toContain('/project-collection/create');
    expect(paths).toContain('/project-collection/wiki/search');
    expect(paths).toContain('/project-collection/team-assets');
  });

  it('registers every path the web client calls', () => {
    for (const path of webPaths()) {
      expect(registeredPaths.has(`/knowledge${path}`), `unregistered: /knowledge${path}`).toBe(true);
    }
  });

  it('registers the full management surface', () => {
    const expected = [
      '/knowledge/project-collection/create',
      '/knowledge/project-collection/get',
      '/knowledge/project-collection/list',
      '/knowledge/project-collection/update',
      '/knowledge/project-collection/delete',
      '/knowledge/project-collection/project/create',
      '/knowledge/project-collection/project/get',
      '/knowledge/project-collection/project/list',
      '/knowledge/project-collection/project/update',
      '/knowledge/project-collection/project/delete',
      '/knowledge/project-collection/project/bind',
      '/knowledge/project-collection/project/unbind',
      '/knowledge/project-collection/asset/bind',
      '/knowledge/project-collection/asset/unbind',
      '/knowledge/project-collection/wiki/search',
      '/knowledge/project-collection/team-assets',
    ];
    for (const path of expected) {
      expect(registeredPaths.has(path), `missing route ${path}`).toBe(true);
    }
  });

  it('keeps the pre-existing wiki/code-graph team-asset routes', () => {
    expect(registeredPaths.has('/knowledge/wiki/team-assets')).toBe(true);
    expect(registeredPaths.has('/knowledge/code-graph/team-assets')).toBe(true);
  });

  it('reuses the shared allocate/unbind endpoints rather than adding collection-specific ones', () => {
    // The web client assigns a collection to an Agent through the generic
    // /knowledge/allocate route; a parallel implementation would fork the ACL path.
    expect(webClientSource).toContain('allocateKnowledge(teamId, collectionId, agentId)');
    expect(registeredPaths.has('/knowledge/allocate')).toBe(true);
    expect(registeredPaths.has('/knowledge/unbind')).toBe(true);
    expect([...registeredPaths].some((p) => p.includes('project-collection/allocate'))).toBe(false);
  });

  it('keeps the required list metrics and Project edit controls wired to real APIs', () => {
    expect(collectionsPanelSource).toContain("t('collections.column.wikiCount')");
    expect(collectionsPanelSource).toContain("t('collections.column.updatedAt')");
    expect(collectionsPanelSource).toContain('editVisibility');
    expect(collectionDetailSource).toContain('store.updateProject(');
    expect(collectionDetailSource).toContain('projVisibility');
    expect(webClientSource).toContain("panelPost('/project-collection/project/update'");
  });
});
