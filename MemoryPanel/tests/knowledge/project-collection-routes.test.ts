/**
 * Panel control-plane routes for Project Collection.
 *
 * The interesting behaviour is not the KS passthrough — it is what the Panel does
 * *around* it: team/ACL gating, idempotent meta_asset registration (the gate for
 * "can this be assigned to an Agent"), knowledge-entity sync (the gate for "can the
 * Proxy inject it"), and delete cascading that must never touch the bound wikis.
 *
 * KS and the kernel are faked at the port boundary, so these assert the Panel's own
 * orchestration rather than re-testing MemoryKnowledge.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';

import { registerProjectCollectionRoutes } from '../../src/panel/http/routes/knowledge/project-collection-routes.js';
import { registerKnowledgeAllocateRoutes } from '../../src/panel/http/routes/knowledge/allocate-routes.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

const INSTANCE = 'mem-test';
const TEAM = 'team-a';
const USER = 'usr-owner';
const USER_KEY = 'uk-owner';
const AGENT = 'agt-1';
const COLLECTION_ID = 'pc-4a7b2c31';
const PROJECT_ID = 'proj-51d0e8fa';
const WIKI_ID = 'wiki-9c1f2ba0';
const SERVICE_URL = 'http://127.0.0.1:8421/v3';

interface MetaCall { action: string; payload: Record<string, unknown> }
interface KernelCall { path: string; body: Record<string, unknown> }

let metaCalls: MetaCall[];
let kernelCalls: KernelCall[];
let ksCalls: Array<{ method: string; args: unknown[] }>;
let assets: Map<string, Record<string, unknown>>;
let bindings: Array<Record<string, unknown>>;
let kernelCodes: Map<string, number>;
let projectTeamId: string;
let assetDeleteCode: number;
let app: Hono;

/** Records every KS call and returns a plausible payload. */
function makeKnowledgeClient() {
  const record = (method: string, ...args: unknown[]) => ksCalls.push({ method, args });
  const collectionDetail = {
    collection_id: COLLECTION_ID,
    team_id: TEAM,
    name: 'RAG Related Work',
    description: 'ten related works',
    summary: 'ten related works',
    owner_user_id: USER,
    visibility: 'team',
    service_url: SERVICE_URL,
    status: 'ready',
    type: 'project-collection',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
  return {
    projectCollectionCreate: async (...a: unknown[]) => { record('projectCollectionCreate', ...a); return collectionDetail; },
    projectCollectionGet: async (...a: unknown[]) => {
      record('projectCollectionGet', ...a);
      return { ...collectionDetail, project_count: 10, projects: [] };
    },
    projectCollectionList: async (...a: unknown[]) => { record('projectCollectionList', ...a); return { items: [collectionDetail], total: 1 }; },
    projectCollectionUpdate: async (...a: unknown[]) => { record('projectCollectionUpdate', ...a); return { ...collectionDetail, name: 'Renamed' }; },
    projectCollectionDelete: async (...a: unknown[]) => { record('projectCollectionDelete', ...a); return { collection_id: COLLECTION_ID, deleted: true }; },
    knowledgeProjectCreate: async (...a: unknown[]) => {
      record('knowledgeProjectCreate', ...a);
      return { project_id: PROJECT_ID, team_id: TEAM, name: 'LightRAG', description: null, repository_urls: [], tags: [], owner_user_id: USER, visibility: 'team', created_at: '', updated_at: '' };
    },
    knowledgeProjectGet: async (...a: unknown[]) => {
      record('knowledgeProjectGet', ...a);
      return { project_id: PROJECT_ID, team_id: projectTeamId, name: 'LightRAG', description: null, repository_urls: [], tags: [], owner_user_id: USER, visibility: 'team', created_at: '', updated_at: '', assets: [{ asset_type: 'wiki', asset_id: WIKI_ID, created_at: '' }], collection_ids: [COLLECTION_ID] };
    },
    knowledgeProjectList: async (...a: unknown[]) => { record('knowledgeProjectList', ...a); return { items: [], total: 0 }; },
    knowledgeProjectUpdate: async (...a: unknown[]) => { record('knowledgeProjectUpdate', ...a); return { project_id: PROJECT_ID, team_id: TEAM, name: 'X', description: null, repository_urls: [], tags: [], owner_user_id: USER, visibility: 'team', created_at: '', updated_at: '' }; },
    knowledgeProjectDelete: async (...a: unknown[]) => { record('knowledgeProjectDelete', ...a); return { project_id: PROJECT_ID, deleted: true }; },
    projectCollectionBindProject: async (...a: unknown[]) => { record('projectCollectionBindProject', ...a); return { collection_id: COLLECTION_ID, project_id: PROJECT_ID, created: true }; },
    projectCollectionUnbindProject: async (...a: unknown[]) => { record('projectCollectionUnbindProject', ...a); return { collection_id: COLLECTION_ID, project_id: PROJECT_ID, removed: true }; },
    projectCollectionBindAsset: async (...a: unknown[]) => { record('projectCollectionBindAsset', ...a); return { project_id: PROJECT_ID, asset_type: 'wiki', asset_id: WIKI_ID, created: true }; },
    projectCollectionUnbindAsset: async (...a: unknown[]) => { record('projectCollectionUnbindAsset', ...a); return { project_id: PROJECT_ID, asset_type: 'wiki', asset_id: WIKI_ID, removed: true }; },
    projectCollectionWikiSearch: async (...a: unknown[]) => {
      record('projectCollectionWikiSearch', ...a);
      return {
        collection: { collection_id: COLLECTION_ID, name: 'RAG Related Work' },
        query: 'chunking',
        results: [], groups: [], failures: [],
        stats: { project_count: 10, wiki_binding_count: 10, unique_wiki_count: 10, wiki_count: 10, searched_wiki_count: 10, failed_wiki_count: 0, attribution_failure_count: 0, candidate_count: 0, returned_count: 0, partial: false },
      };
    },
  } as unknown as ReturnType<PanelDeps['knowledgeClientFactory']>;
}

function makeDeps(): PanelDeps {
  return {
    config: { metadataRemoteTimeoutMs: 5000 },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    instanceRegistry: {
      resolve: (id: string) => ({ instance_id: id, gateway_endpoint: 'http://kernel', api_key: 'k' }),
    },
    kernelHttp: {
      postEnvelope: async (path: string, body: Record<string, unknown>) => {
        kernelCalls.push({ path, body });
        const code = kernelCodes.get(path) ?? 0;
        return { code, message: code === 0 ? 'ok' : 'failed', data: code === 0 ? {} : null };
      },
    },
    metaKernel: {
      invoke: async (action: string, payload: Record<string, unknown>) => {
        metaCalls.push({ action, payload });
        switch (action) {
          case 'auth/verify':
            return { code: 0, message: 'ok', data: { valid: true, user: { user_id: USER } } };
          case 'team-member/get':
            return payload.team_id === TEAM
              ? { code: 0, message: 'ok', data: { team_id: TEAM, user_id: USER, role: 'admin' } }
              : { code: 404, message: 'not found', data: null };
          case 'asset/get': {
            const a = assets.get(payload.asset_id as string);
            return a ? { code: 0, message: 'ok', data: a } : { code: 404, message: 'not found', data: null };
          }
          case 'asset/create':
            assets.set(payload.asset_id as string, { ...payload, status: 'draft' });
            return { code: 0, message: 'ok', data: payload };
          case 'asset/update': {
            const a = assets.get(payload.asset_id as string);
            if (a) Object.assign(a, payload);
            return { code: 0, message: 'ok', data: a ?? null };
          }
          case 'asset/delete':
            for (const id of (payload.asset_ids as string[]) ?? []) assets.delete(id);
            return { code: assetDeleteCode, message: assetDeleteCode === 0 ? 'ok' : 'failed', data: {} };
          case 'acl/check':
            return { code: 0, message: 'ok', data: { allowed: true } };
          case 'agent/get':
            return { code: 0, message: 'ok', data: { agent_id: AGENT, team_id: TEAM, owner_user_id: USER } };
          case 'agent-fixed-asset/list':
            return { code: 0, message: 'ok', data: { items: bindings, total: bindings.length } };
          case 'agent-fixed-asset/set':
            bindings = (payload.bindings as Array<Record<string, unknown>>) ?? [];
            return { code: 0, message: 'ok', data: {} };
          default:
            return { code: 0, message: 'ok', data: {} };
        }
      },
    },
    knowledgeClientFactory: () => makeKnowledgeClient(),
  } as unknown as PanelDeps;
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(`/api/v1${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-tdai-service-id': INSTANCE,
      'x-tdai-user-key': USER_KEY,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function json(res: Response): Promise<{ code: number; message: string; data: any }> {
  return (await res.json()) as { code: number; message: string; data: any };
}

/** Pretend the collection is already registered as a meta asset. */
function seedCollectionAsset(over: Record<string, unknown> = {}) {
  assets.set(COLLECTION_ID, {
    asset_id: COLLECTION_ID,
    team_id: TEAM,
    asset_type: 'project_collection',
    name: 'RAG Related Work',
    owner_user_id: USER,
    visibility: 'team',
    status: 'approved',
    ...over,
  });
}

beforeEach(() => {
  metaCalls = [];
  kernelCalls = [];
  ksCalls = [];
  assets = new Map();
  bindings = [];
  kernelCodes = new Map();
  projectTeamId = TEAM;
  assetDeleteCode = 0;
  const deps = makeDeps();
  app = new Hono();
  const api = new Hono();
  registerProjectCollectionRoutes(api, deps);
  registerKnowledgeAllocateRoutes(api, deps);
  app.route('/api/v1', api);
});

describe('create registers the asset chain', () => {
  it('creates in KS, registers meta_asset and syncs the knowledge entity', async () => {
    const res = await post('/knowledge/project-collection/create', { team_id: TEAM, name: 'RAG Related Work' });
    expect(res.status).toBe(200);
    expect((await json(res)).data.collection_id).toBe(COLLECTION_ID);

    // meta_asset — the gate for assigning to an Agent.
    const created = metaCalls.find((m) => m.action === 'asset/create');
    expect(created).toBeDefined();
    expect(created!.payload.asset_id).toBe(COLLECTION_ID);
    expect(created!.payload.asset_type).toBe('project_collection');
    expect(created!.payload.content_ref).toBe(SERVICE_URL);
    expect(created!.payload.visibility).toBe('team');

    // knowledge entity — the gate for Proxy injection.
    const entity = kernelCalls.find((k) => k.path === '/v3/knowledge/create');
    expect(entity).toBeDefined();
    expect(entity!.body.knowledge_id).toBe(COLLECTION_ID);
    expect(entity!.body.type).toBe('project-collection');
    expect(entity!.body.service_url).toBe(SERVICE_URL);
  });

  it('is idempotent on meta_asset when the asset already exists', async () => {
    seedCollectionAsset();
    await post('/knowledge/project-collection/create', { team_id: TEAM, name: 'RAG Related Work' });
    expect(metaCalls.filter((m) => m.action === 'asset/create')).toHaveLength(0);
  });

  it('does not report success when Core rejects both knowledge entity writes', async () => {
    kernelCodes.set('/v3/knowledge/create', 503);
    kernelCodes.set('/v3/knowledge/update', 503);
    const res = await post('/knowledge/project-collection/create', { team_id: TEAM, name: 'RAG Related Work' });
    expect(res.status).toBe(502);
    expect(kernelCalls.map((c) => c.path)).toEqual([
      '/v3/knowledge/create',
      '/v3/knowledge/update',
    ]);
  });

  it('rejects an illegal visibility before calling KS', async () => {
    const res = await post('/knowledge/project-collection/create', { team_id: TEAM, name: 'X', visibility: 'public' });
    expect(res.status).toBe(400);
    expect(ksCalls).toHaveLength(0);
  });

  it('requires team_id, name and team membership', async () => {
    expect((await post('/knowledge/project-collection/create', { name: 'X' })).status).toBe(400);
    expect((await post('/knowledge/project-collection/create', { team_id: TEAM })).status).toBe(400);
    const foreign = await post('/knowledge/project-collection/create', { team_id: 'team-other', name: 'X' });
    expect(foreign.status).toBe(403);
  });

  it('requires the panel headers', async () => {
    const res = await app.request('/api/v1/knowledge/project-collection/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ team_id: TEAM, name: 'X' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('id namespaces are enforced at the control plane', () => {
  it('400s a wrong-prefix collection_id without calling KS', async () => {
    for (const bad of ['wiki-12345678', 'proj-12345678', 'nonsense']) {
      const res = await post('/knowledge/project-collection/get', { collection_id: bad });
      expect(res.status, bad).toBe(400);
    }
    expect(ksCalls).toHaveLength(0);
  });

  it('400s a wrong-prefix project_id and asset_id', async () => {
    expect((await post('/knowledge/project-collection/project/get', { project_id: 'pc-12345678' })).status).toBe(400);
    seedCollectionAsset();
    const res = await post('/knowledge/project-collection/asset/bind', {
      team_id: TEAM, project_id: PROJECT_ID, asset_id: 'cg-12345678',
    });
    expect(res.status).toBe(400);
  });
});

describe('read gating', () => {
  it('404s a collection with no meta asset registered', async () => {
    const res = await post('/knowledge/project-collection/get', { collection_id: COLLECTION_ID });
    // requireKnowledgeRead: no meta asset → not readable.
    expect([403, 404]).toContain(res.status);
    expect(ksCalls.find((k) => k.method === 'projectCollectionGet')).toBeUndefined();
  });

  it('passes through once the meta asset exists and ACL allows', async () => {
    seedCollectionAsset();
    const res = await post('/knowledge/project-collection/get', { collection_id: COLLECTION_ID });
    expect(res.status).toBe(200);
    expect((await json(res)).data.project_count).toBe(10);
  });

  it('gates cross-project search behind the same read check', async () => {
    const denied = await post('/knowledge/project-collection/wiki/search', {
      collection_id: COLLECTION_ID, query: 'chunking',
    });
    expect([403, 404]).toContain(denied.status);

    seedCollectionAsset();
    const ok = await post('/knowledge/project-collection/wiki/search', {
      collection_id: COLLECTION_ID, query: 'chunking',
    });
    expect(ok.status).toBe(200);
    expect((await json(ok)).data.stats.project_count).toBe(10);
  });

  it('does not forward the concurrency knob to KS', async () => {
    seedCollectionAsset();
    await post('/knowledge/project-collection/wiki/search', {
      collection_id: COLLECTION_ID, query: 'chunking', limit: 5, concurrency: 999,
    });
    const call = ksCalls.find((k) => k.method === 'projectCollectionWikiSearch');
    expect(call).toBeDefined();
    expect(JSON.stringify(call!.args)).not.toContain('concurrency');
    expect(JSON.stringify(call!.args)).toContain('"limit":5');
  });

  it('requires a query', async () => {
    seedCollectionAsset();
    expect((await post('/knowledge/project-collection/wiki/search', { collection_id: COLLECTION_ID })).status).toBe(400);
  });
});

describe('wiki binding requires read access to the wiki itself', () => {
  it('refuses to bind a wiki the caller cannot read', async () => {
    // Project id is well-formed and the caller is a team member, but the wiki has no
    // meta asset → requireKnowledgeRead denies. Otherwise a user could smuggle an
    // unreadable wiki into a collection and read it through the collection.
    const res = await post('/knowledge/project-collection/asset/bind', {
      team_id: TEAM, project_id: PROJECT_ID, asset_id: WIKI_ID,
    });
    expect([403, 404]).toContain(res.status);
    expect(ksCalls.find((k) => k.method === 'projectCollectionBindAsset')).toBeUndefined();
  });

  it('binds once the wiki is readable', async () => {
    assets.set(WIKI_ID, {
      asset_id: WIKI_ID, team_id: TEAM, asset_type: 'llm_wiki',
      name: 'W', owner_user_id: USER, visibility: 'team', status: 'approved',
    });
    const res = await post('/knowledge/project-collection/asset/bind', {
      team_id: TEAM, project_id: PROJECT_ID, asset_id: WIKI_ID,
    });
    expect(res.status).toBe(200);
    expect((await json(res)).data.created).toBe(true);
  });
});

describe('delete cascades metadata but not the wikis', () => {
  it('deletes in KS, then removes the knowledge entity and the meta asset', async () => {
    seedCollectionAsset();
    const res = await post('/knowledge/project-collection/delete', { collection_id: COLLECTION_ID });
    expect(res.status).toBe(200);

    expect(ksCalls.find((k) => k.method === 'projectCollectionDelete')).toBeDefined();
    expect(kernelCalls.find((k) => k.path === '/v3/knowledge/delete')).toBeDefined();
    expect(metaCalls.find((m) => m.action === 'asset/delete')).toBeDefined();
    expect(assets.has(COLLECTION_ID)).toBe(false);

    // No wiki was touched anywhere in the cascade.
    const wikiTouches = ksCalls.filter((k) => k.method.toLowerCase().includes('wiki') && k.method !== 'projectCollectionWikiSearch');
    expect(wikiTouches).toHaveLength(0);
  });

  it('surfaces an incomplete Core/meta cascade instead of silently succeeding', async () => {
    seedCollectionAsset();
    kernelCodes.set('/v3/knowledge/delete', 503);
    const res = await post('/knowledge/project-collection/delete', { collection_id: COLLECTION_ID });
    expect(res.status).toBe(502);
  });
});

describe('Project writes use the Project actual team', () => {
  it('rejects a forged team_id before updating a foreign-team Project', async () => {
    projectTeamId = 'team-foreign';
    const res = await post('/knowledge/project-collection/project/update', {
      team_id: TEAM,
      project_id: PROJECT_ID,
      name: 'forged update',
    });
    expect(res.status).toBe(404);
    expect(ksCalls.find((k) => k.method === 'knowledgeProjectUpdate')).toBeUndefined();
  });

  it('rejects a forged team_id before deleting a foreign-team Project', async () => {
    projectTeamId = 'team-foreign';
    const res = await post('/knowledge/project-collection/project/delete', {
      team_id: TEAM,
      project_id: PROJECT_ID,
    });
    expect(res.status).toBe(404);
    expect(ksCalls.find((k) => k.method === 'knowledgeProjectDelete')).toBeUndefined();
  });
});

describe('Agent allocation accepts a project collection', () => {
  it('binds a pc- asset with injection_mode=tool', async () => {
    seedCollectionAsset();
    const res = await post('/knowledge/allocate', {
      knowledge_id: COLLECTION_ID, agent_id: AGENT, team_id: TEAM,
    });
    expect(res.status).toBe(200);
    expect((await json(res)).data.allocated).toBe(true);

    expect(bindings).toHaveLength(1);
    expect(bindings[0].asset_id).toBe(COLLECTION_ID);
    expect(bindings[0].asset_type).toBe('project_collection');
    expect(bindings[0].injection_mode).toBe('tool');
  });

  it('rejects a non-knowledge asset type', async () => {
    assets.set('skl-1', {
      asset_id: 'skl-1', team_id: TEAM, asset_type: 'skill',
      name: 'S', owner_user_id: USER, visibility: 'team', status: 'approved',
    });
    const res = await post('/knowledge/allocate', { knowledge_id: 'skl-1', agent_id: AGENT, team_id: TEAM });
    expect(res.status).toBe(400);
  });

  it('lists the collection in the agent fixed-asset tab', async () => {
    seedCollectionAsset();
    await post('/knowledge/allocate', { knowledge_id: COLLECTION_ID, agent_id: AGENT, team_id: TEAM });

    // agent-fixed-asset/list-with-detail is faked to return the raw bindings list;
    // assert the route keeps project_collection through its type filter.
    const deps = makeDeps();
    const listApp = new Hono();
    const listApi = new Hono();
    (deps.metaKernel as any).invoke = async (action: string, payload: Record<string, unknown>) => {
      if (action === 'auth/verify') return { code: 0, message: 'ok', data: { valid: true, user: { user_id: USER } } };
      if (action === 'agent/get') return { code: 0, message: 'ok', data: { agent_id: AGENT, team_id: TEAM, owner_user_id: USER } };
      if (action === 'agent-fixed-asset/list-with-detail') {
        return { code: 0, message: 'ok', data: { items: [
          { asset_id: COLLECTION_ID, asset_type: 'project_collection', name: 'RAG Related Work', status: 'approved', visibility: 'team', created_at: '' },
          { asset_id: 'skl-1', asset_type: 'skill', name: 'S', status: 'approved', visibility: 'team', created_at: '' },
        ], total: 2 } };
      }
      void payload;
      return { code: 0, message: 'ok', data: {} };
    };
    registerKnowledgeAllocateRoutes(listApi, deps);
    listApp.route('/api/v1', listApi);

    const res = await listApp.request('/api/v1/knowledge/agent-fixed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-tdai-service-id': INSTANCE, 'x-tdai-user-key': USER_KEY },
      body: JSON.stringify({ agent_id: AGENT }),
    });
    const body = await json(res);
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0].asset_type).toBe('project_collection');
  });
});
