/**
 * /api/v1/knowledge/project-collection/* —— 项目知识集（Project Collection）管控路由。
 *
 * 与 wiki-routes 同结构：validatePanelMetaHeaders → auth/verify(+team-member 或
 * meta ACL) → KS → envelope。管控自身不持久化 Collection 数据，只做：
 *
 *   1. 权限门控（meta_asset 是权限权威，Panel 不自建 ACL）；
 *   2. 创建后幂等登记 meta_asset（asset_id == collection_id）+ 内核
 *      entity_knowledge（type=project-collection），这两者分别是"能否分配给
 *      Agent"和"Proxy 能否注入"的闸门；
 *   3. 删除时按 KS → entity_knowledge → meta_asset 级联清理，但**不删**集合里
 *      引用的原 Wiki。
 *
 * 门控划分：
 *   - 带 team_id 的端点（list / create / bind / unbind）→ 要求 team 成员；
 *   - id-only 端点（get / update / delete / search）→ 走 requireKnowledgeRead，
 *     即 meta_asset + acl/check + team 成员三重判定。
 */
import type { Hono } from 'hono';
import { validatePanelMetaHeaders } from '../../middleware/validate-panel-headers.js';
import { respondControlError, respondEnvelope } from '../../envelope.js';
import type { PanelDeps } from '../../../panel-deps.js';
import type { MetaCallContext } from '../../../kernel/types.js';
import { toKernelCredentials } from '../../../kernel/types.js';
import type { AssetVisibility } from '../../../kernel/ports/knowledge-client-port.js';
import {
  buildCtx,
  readJson,
  str,
  strArray,
  okEnvelope,
  requireTeamMember,
  requireKnowledgeRead,
  runKs,
  ensureKnowledgeAsset,
  deleteKnowledgeCascade,
  ASSET_TYPE_PROJECT_COLLECTION,
} from './common.js';

const VALID_VISIBILITY: AssetVisibility[] = ['private', 'team', 'restricted', 'agent', 'task'];

/** KS 的 collection / project id 命名空间。前端传错前缀直接 400，不打 KS。 */
const COLLECTION_ID_RE = /^pc-[0-9a-z]{8}$/;
const PROJECT_ID_RE = /^proj-[0-9a-z]{8}$/;
const WIKI_ID_RE = /^wiki-[0-9a-z]{8}$/;

function readVisibility(body: Record<string, unknown>): AssetVisibility | null | 'invalid' {
  const v = body.visibility;
  if (v === undefined || v === null || v === '') return null;
  return typeof v === 'string' && (VALID_VISIBILITY as string[]).includes(v)
    ? (v as AssetVisibility)
    : 'invalid';
}

/**
 * 同步内核 entity_knowledge（Proxy 注入的唯一闸门）。
 * Collection 没有 ingest 流程，创建即可注入，故在 create/update 时直接写。
 * best-effort：失败不阻断管控主流程，下次 update 会自愈。
 */
async function syncKnowledgeEntity(
  deps: PanelDeps,
  ctx: MetaCallContext,
  entity: {
    knowledge_id: string;
    service_url: string | null;
    name: string;
    summary: string | null;
    team_id: string;
    user_id: string;
  },
): Promise<boolean> {
  if (!entity.service_url) {
    deps.logger.warn('[project-collection] skip knowledge entity: KS returned no service_url', {
      knowledge_id: entity.knowledge_id,
    });
    return false;
  }
  const cred = toKernelCredentials(
    ctx,
    { timeoutMs: deps.config.metadataRemoteTimeoutMs },
    { omitUserKey: true },
  );
  const payload = {
    knowledge_id: entity.knowledge_id,
    type: 'project-collection',
    service_url: entity.service_url,
    name: entity.name,
    summary: entity.summary ?? '',
    team_id: entity.team_id,
    user_id: entity.user_id,
  };
  try {
    const createEnv = await deps.kernelHttp.postEnvelope('/v3/knowledge/create', payload, cred);
    if (createEnv.code === 0) return true;

    // create 在当前 Core 是 upsert，但兼容只允许显式 update 的旧实现。注意
    // postEnvelope 会把 HTTP/业务错误包装成 envelope，因此必须检查 code，不能
    // 依赖 catch。
    const updateEnv = await deps.kernelHttp.postEnvelope(
      '/v3/knowledge/update',
      {
        knowledge_id: entity.knowledge_id,
        name: entity.name,
        summary: entity.summary ?? '',
        service_url: entity.service_url,
      },
      cred,
    );
    if (updateEnv.code === 0) return true;
    deps.logger.warn('[project-collection] knowledge entity sync failed', {
      knowledge_id: entity.knowledge_id,
      create_code: createEnv.code,
      update_code: updateEnv.code,
    });
  } catch {
    deps.logger.warn('[project-collection] knowledge entity sync transport failed', {
      knowledge_id: entity.knowledge_id,
    });
  }
  return false;
}

export function registerProjectCollectionRoutes(api: Hono, deps: PanelDeps): void {
  const mw = validatePanelMetaHeaders(deps);
  const P = '/knowledge/project-collection';

  // ═══════════════ Collection ═══════════════

  // 创建 → KS create → 登记 meta_asset → 写 entity_knowledge
  api.post(`${P}/create`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const name = str(body, 'name');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!name) return respondControlError(c, 400, 'MISSING_NAME');
    const visibility = readVisibility(body);
    if (visibility === 'invalid') return respondControlError(c, 400, 'INVALID_VISIBILITY');

    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;

    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    let detail;
    try {
      detail = await kc.projectCollectionCreate(
        teamId,
        { name, description: str(body, 'description'), visibility: visibility ?? undefined },
        gate.userId,
      );
    } catch (err) {
      return runKs(c, () => Promise.reject(err));
    }

    // meta_asset = 权限权威；没有它就无法分配给 Agent。
    const reg = await ensureKnowledgeAsset(deps, ctx, {
      assetId: detail.collection_id,
      teamId,
      assetType: ASSET_TYPE_PROJECT_COLLECTION,
      name: detail.name,
      description: detail.description,
      ownerUserId: gate.userId,
      serviceUrl: detail.service_url,
      visibility: detail.visibility,
    });
    if (!reg.ok) return respondEnvelope(c, reg.env); // 用户重试，KS create 幂等自愈

    const entitySynced = await syncKnowledgeEntity(deps, ctx, {
      knowledge_id: detail.collection_id,
      service_url: detail.service_url,
      name: detail.name,
      summary: detail.summary,
      team_id: teamId,
      user_id: gate.userId,
    });
    if (!entitySynced) return respondControlError(c, 502, 'KNOWLEDGE_ENTITY_SYNC_FAILED');

    return respondEnvelope(c, okEnvelope(c, detail));
  });

  api.post(`${P}/get`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const collectionId = str(body, 'collection_id');
    if (!collectionId) return respondControlError(c, 400, 'MISSING_COLLECTION_ID');
    if (!COLLECTION_ID_RE.test(collectionId)) return respondControlError(c, 400, 'INVALID_COLLECTION_ID');
    const gate = await requireKnowledgeRead(deps, c, ctx, collectionId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.projectCollectionGet(collectionId));
  });

  api.post(`${P}/list`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () =>
      kc.projectCollectionList(teamId, {
        limit: typeof body.limit === 'number' ? body.limit : undefined,
        offset: typeof body.offset === 'number' ? body.offset : undefined,
      }),
    );
  });

  api.post(`${P}/update`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const collectionId = str(body, 'collection_id');
    if (!collectionId) return respondControlError(c, 400, 'MISSING_COLLECTION_ID');
    if (!COLLECTION_ID_RE.test(collectionId)) return respondControlError(c, 400, 'INVALID_COLLECTION_ID');
    const visibility = readVisibility(body);
    if (visibility === 'invalid') return respondControlError(c, 400, 'INVALID_VISIBILITY');

    const gate = await requireKnowledgeRead(deps, c, ctx, collectionId, { action: 'write' });
    if ('error' in gate) return gate.error;

    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, async () => {
      const patch: { name?: string; description?: string | null; visibility?: AssetVisibility } = {};
      const name = str(body, 'name');
      if (name) patch.name = name;
      if (body.description !== undefined) {
        patch.description = typeof body.description === 'string' ? body.description : null;
      }
      if (visibility) patch.visibility = visibility;
      const detail = await kc.projectCollectionUpdate(collectionId, patch);

      // meta_asset 与 entity_knowledge 跟随更新，否则团队列表 / Agent 注入会看到旧值。
      const assetEnv = await deps.metaKernel.invoke(
        'asset/update',
        {
          asset_id: collectionId,
          ...(patch.name ? { name: detail.name } : {}),
          ...(patch.description !== undefined ? { description: detail.description ?? '' } : {}),
          ...(patch.visibility ? { visibility: patch.visibility } : {}),
        },
        ctx,
      );
      if (assetEnv.code !== 0) throw new Error('META_ASSET_SYNC_FAILED');

      const entitySynced = await syncKnowledgeEntity(deps, ctx, {
        knowledge_id: detail.collection_id,
        service_url: detail.service_url,
        name: detail.name,
        summary: detail.summary,
        team_id: detail.team_id,
        user_id: gate.userId,
      });
      if (!entitySynced) throw new Error('KNOWLEDGE_ENTITY_SYNC_FAILED');
      return detail;
    });
  });

  // 删除：KS → entity_knowledge → meta_asset（含 Agent 绑定级联）。原 Wiki 不动。
  api.post(`${P}/delete`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const collectionId = str(body, 'collection_id');
    if (!collectionId) return respondControlError(c, 400, 'MISSING_COLLECTION_ID');
    if (!COLLECTION_ID_RE.test(collectionId)) return respondControlError(c, 400, 'INVALID_COLLECTION_ID');
    const gate = await requireKnowledgeRead(deps, c, ctx, collectionId, { action: 'write' });
    if ('error' in gate) return gate.error;

    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, async () => {
      const result = await kc.projectCollectionDelete(collectionId);
      const cascadeDeleted = await deleteKnowledgeCascade(deps, ctx, [collectionId]);
      if (!cascadeDeleted) throw new Error('KNOWLEDGE_CASCADE_DELETE_FAILED');
      return result;
    });
  });

  // ═══════════════ Project ═══════════════
  //
  // Project 不是独立的 meta 资产：它没有自己的 service_url，也不会被单独分配给
  // Agent，权限完全随所属 Collection。因此这里只做 team 成员门控。

  api.post(`${P}/project/create`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const name = str(body, 'name');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!name) return respondControlError(c, 400, 'MISSING_NAME');
    const visibility = readVisibility(body);
    if (visibility === 'invalid') return respondControlError(c, 400, 'INVALID_VISIBILITY');
    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;

    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () =>
      kc.knowledgeProjectCreate(
        teamId,
        {
          name,
          description: str(body, 'description'),
          repository_urls: strArray(body, 'repository_urls'),
          tags: strArray(body, 'tags'),
          visibility: visibility ?? undefined,
        },
        gate.userId,
      ),
    );
  });

  api.post(`${P}/project/get`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const projectId = str(body, 'project_id');
    if (!projectId) return respondControlError(c, 400, 'MISSING_PROJECT_ID');
    if (!PROJECT_ID_RE.test(projectId)) return respondControlError(c, 400, 'INVALID_PROJECT_ID');
    // 先取详情拿 team_id，再用它做成员门控：Project 没有独立 meta 资产，
    // 归属只能从 KS 行上读。KS 已按 service_id 收敛，跨租户拿不到行。
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    let detail;
    try {
      detail = await kc.knowledgeProjectGet(projectId);
    } catch (err) {
      return runKs(c, () => Promise.reject(err));
    }
    const gate = await requireTeamMember(deps, c, ctx, detail.team_id);
    if ('error' in gate) return gate.error;
    return respondEnvelope(c, okEnvelope(c, detail));
  });

  api.post(`${P}/project/list`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const collectionId = str(body, 'collection_id');
    const teamId = str(body, 'team_id');

    if (collectionId) {
      if (!COLLECTION_ID_RE.test(collectionId)) return respondControlError(c, 400, 'INVALID_COLLECTION_ID');
      const gate = await requireKnowledgeRead(deps, c, ctx, collectionId);
      if ('error' in gate) return gate.error;
      const kc = deps.knowledgeClientFactory(ctx.instanceId);
      return runKs(c, () => kc.knowledgeProjectList({ collectionId }));
    }

    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () =>
      kc.knowledgeProjectList({
        teamId,
        limit: typeof body.limit === 'number' ? body.limit : undefined,
        offset: typeof body.offset === 'number' ? body.offset : undefined,
      }),
    );
  });

  api.post(`${P}/project/update`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const projectId = str(body, 'project_id');
    if (!projectId) return respondControlError(c, 400, 'MISSING_PROJECT_ID');
    if (!PROJECT_ID_RE.test(projectId)) return respondControlError(c, 400, 'INVALID_PROJECT_ID');
    const visibility = readVisibility(body);
    if (visibility === 'invalid') return respondControlError(c, 400, 'INVALID_VISIBILITY');
    const teamId = str(body, 'team_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    let detail;
    try {
      detail = await kc.knowledgeProjectGet(projectId);
    } catch (err) {
      return runKs(c, () => Promise.reject(err));
    }
    if (detail.team_id !== teamId) return respondControlError(c, 404, 'PROJECT_NOT_FOUND');
    const gate = await requireTeamMember(deps, c, ctx, detail.team_id);
    if ('error' in gate) return gate.error;

    return runKs(c, () => {
      const patch: {
        name?: string;
        description?: string | null;
        repository_urls?: string[];
        tags?: string[];
        visibility?: AssetVisibility;
      } = {};
      const name = str(body, 'name');
      if (name) patch.name = name;
      if (body.description !== undefined) {
        patch.description = typeof body.description === 'string' ? body.description : null;
      }
      if (Array.isArray(body.repository_urls)) patch.repository_urls = strArray(body, 'repository_urls');
      if (Array.isArray(body.tags)) patch.tags = strArray(body, 'tags');
      if (visibility) patch.visibility = visibility;
      return kc.knowledgeProjectUpdate(projectId, patch);
    });
  });

  api.post(`${P}/project/delete`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const projectId = str(body, 'project_id');
    const teamId = str(body, 'team_id');
    if (!projectId) return respondControlError(c, 400, 'MISSING_PROJECT_ID');
    if (!PROJECT_ID_RE.test(projectId)) return respondControlError(c, 400, 'INVALID_PROJECT_ID');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    let detail;
    try {
      detail = await kc.knowledgeProjectGet(projectId);
    } catch (err) {
      return runKs(c, () => Promise.reject(err));
    }
    if (detail.team_id !== teamId) return respondControlError(c, 404, 'PROJECT_NOT_FOUND');
    const gate = await requireTeamMember(deps, c, ctx, detail.team_id);
    if ('error' in gate) return gate.error;
    return runKs(c, () => kc.knowledgeProjectDelete(projectId));
  });

  // ═══════════════ 绑定 ═══════════════

  api.post(`${P}/project/bind`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const collectionId = str(body, 'collection_id');
    const projectId = str(body, 'project_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!collectionId || !COLLECTION_ID_RE.test(collectionId)) {
      return respondControlError(c, 400, 'INVALID_COLLECTION_ID');
    }
    if (!projectId || !PROJECT_ID_RE.test(projectId)) {
      return respondControlError(c, 400, 'INVALID_PROJECT_ID');
    }
    const gate = await requireKnowledgeRead(deps, c, ctx, collectionId, { action: 'write' });
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    const position = typeof body.position === 'number' ? body.position : undefined;
    return runKs(c, () => kc.projectCollectionBindProject(teamId, collectionId, projectId, position));
  });

  api.post(`${P}/project/unbind`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const collectionId = str(body, 'collection_id');
    const projectId = str(body, 'project_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!collectionId || !COLLECTION_ID_RE.test(collectionId)) {
      return respondControlError(c, 400, 'INVALID_COLLECTION_ID');
    }
    if (!projectId || !PROJECT_ID_RE.test(projectId)) {
      return respondControlError(c, 400, 'INVALID_PROJECT_ID');
    }
    const gate = await requireKnowledgeRead(deps, c, ctx, collectionId, { action: 'write' });
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.projectCollectionUnbindProject(teamId, collectionId, projectId));
  });

  // Wiki 绑定：调用者必须同时是 team 成员且对该 Wiki 有 read 权限，
  // 避免把自己看不见的 Wiki 挂进集合再借集合读它。
  api.post(`${P}/asset/bind`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const projectId = str(body, 'project_id');
    const assetId = str(body, 'asset_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!projectId || !PROJECT_ID_RE.test(projectId)) {
      return respondControlError(c, 400, 'INVALID_PROJECT_ID');
    }
    if (!assetId || !WIKI_ID_RE.test(assetId)) return respondControlError(c, 400, 'INVALID_ASSET_ID');

    const teamGate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in teamGate) return teamGate.error;
    const wikiGate = await requireKnowledgeRead(deps, c, ctx, assetId);
    if ('error' in wikiGate) return wikiGate.error;

    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.projectCollectionBindAsset(teamId, projectId, assetId, 'wiki'));
  });

  api.post(`${P}/asset/unbind`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const projectId = str(body, 'project_id');
    const assetId = str(body, 'asset_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!projectId || !PROJECT_ID_RE.test(projectId)) {
      return respondControlError(c, 400, 'INVALID_PROJECT_ID');
    }
    if (!assetId) return respondControlError(c, 400, 'MISSING_ASSET_ID');
    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () =>
      kc.projectCollectionUnbindAsset(teamId, projectId, assetId, str(body, 'asset_type') ?? 'wiki'),
    );
  });

  // ═══════════════ 跨项目检索 ═══════════════

  api.post(`${P}/wiki/search`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const collectionId = str(body, 'collection_id');
    const query = str(body, 'query');
    if (!collectionId || !COLLECTION_ID_RE.test(collectionId)) {
      return respondControlError(c, 400, 'INVALID_COLLECTION_ID');
    }
    if (!query) return respondControlError(c, 400, 'MISSING_QUERY');
    const gate = await requireKnowledgeRead(deps, c, ctx, collectionId);
    if ('error' in gate) return gate.error;

    const projectIds = strArray(body, 'project_ids');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () =>
      kc.projectCollectionWikiSearch(collectionId, {
        query,
        project_ids: projectIds.length > 0 ? projectIds : undefined,
        limit: typeof body.limit === 'number' ? body.limit : undefined,
        per_wiki_limit: typeof body.per_wiki_limit === 'number' ? body.per_wiki_limit : undefined,
        // concurrency 不透传：服务端安全阈值，不给前端调。
      }),
    );
  });
}
