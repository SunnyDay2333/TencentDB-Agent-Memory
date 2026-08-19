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

import { registerWorkspaceRoutes } from '../../src/panel/http/routes/knowledge/workspace-routes.js';
import { registerKnowledgeListRoutes } from '../../src/panel/http/routes/knowledge/list-routes.js';
import { registerKnowledgeAllocateRoutes } from '../../src/panel/http/routes/knowledge/allocate-routes.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

let registeredPaths: Set<string>;
let webClientSource: string;
let workspacesPanelSource: string;
let workspaceDetailSource: string;

beforeAll(() => {
  const deps = {} as PanelDeps;
  const api = new Hono();
  // Route registration only needs `deps` lazily (inside handlers), so an empty object
  // is enough to enumerate the routing table.
  registerWorkspaceRoutes(api, deps);
  registerKnowledgeListRoutes(api, deps);
  registerKnowledgeAllocateRoutes(api, deps);
  registeredPaths = new Set(api.routes.map((r) => r.path));

  const here = dirname(fileURLToPath(import.meta.url));
  webClientSource = readFileSync(join(here, '..', '..', 'web', 'src', 'lib', 'knowledge-api.ts'), 'utf-8');
  workspacesPanelSource = readFileSync(
    join(here, '..', '..', 'web', 'src', 'pages', 'workspaces', 'WorkspacesPage', 'components', 'WorkspacesPanel.tsx'),
    'utf-8',
  );
  workspaceDetailSource = readFileSync(
    join(here, '..', '..', 'web', 'src', 'pages', 'workspaces', 'WorkspacesPage', 'components', 'WorkspaceDetailView.tsx'),
    'utf-8',
  );
});

/** Every `/workspace/...` literal the web client posts to. */
function webPaths(): string[] {
  const matches = webClientSource.matchAll(/'(\/workspace\/[a-z/-]+)'/g);
  return [...new Set([...matches].map((m) => m[1]))];
}

describe('web client paths resolve to Panel routes', () => {
  it('finds the expected set of calls in the web client', () => {
    const paths = webPaths();
    // Guard against the regex silently matching nothing after a refactor.
    expect(paths.length).toBeGreaterThanOrEqual(12);
    expect(paths).toContain('/workspace/create');
    expect(paths).toContain('/workspace/wiki/search');
    expect(paths).toContain('/workspace/team-assets');
  });

  it('registers every path the web client calls', () => {
    for (const path of webPaths()) {
      expect(registeredPaths.has(`/knowledge${path}`), `unregistered: /knowledge${path}`).toBe(true);
    }
  });

  it('registers the full management surface', () => {
    const expected = [
      '/knowledge/workspace/create',
      '/knowledge/workspace/get',
      '/knowledge/workspace/list',
      '/knowledge/workspace/update',
      '/knowledge/workspace/delete',
      '/knowledge/workspace/repository/create',
      '/knowledge/workspace/repository/get',
      '/knowledge/workspace/repository/list',
      '/knowledge/workspace/repository/update',
      '/knowledge/workspace/repository/delete',
      '/knowledge/workspace/repository/bind',
      '/knowledge/workspace/repository/unbind',
      '/knowledge/workspace/repository/profile/refresh',
      '/knowledge/workspace/asset/bind',
      '/knowledge/workspace/asset/unbind',
      '/knowledge/workspace/wiki/search',
      '/knowledge/workspace/team-assets',
    ];
    for (const path of expected) {
      expect(registeredPaths.has(path), `missing route ${path}`).toBe(true);
    }
  });

  it('keeps the pre-existing wiki/code-graph team-asset routes', () => {
    expect(registeredPaths.has('/knowledge/wiki/team-assets')).toBe(true);
    expect(registeredPaths.has('/knowledge/code-graph/team-assets')).toBe(true);
  });

  it('reuses the shared allocate/unbind endpoints rather than adding workspace-specific ones', () => {
    // The web client assigns a workspace to an Agent through the generic
    // /knowledge/allocate route; a parallel implementation would fork the ACL path.
    expect(webClientSource).toContain('allocateKnowledge(teamId, workspaceId, agentId)');
    expect(registeredPaths.has('/knowledge/allocate')).toBe(true);
    expect(registeredPaths.has('/knowledge/unbind')).toBe(true);
    expect([...registeredPaths].some((p) => p.includes('workspace/allocate'))).toBe(false);
  });

  it('keeps the required list metrics and Repository edit controls wired to real APIs', () => {
    expect(workspacesPanelSource).toContain("t('workspaces.column.wikiCount')");
    expect(workspacesPanelSource).toContain("t('workspaces.column.updatedAt')");
    expect(workspacesPanelSource).toContain('editVisibility');
    expect(workspaceDetailSource).toContain('store.updateRepository(');
    expect(workspaceDetailSource).toContain('projVisibility');
    expect(webClientSource).toContain("panelPost('/workspace/repository/update'");
  });
});
