/**
 * /api/v1/knowledge/workspace/* —— 知识工作区（Repository Workspace）管控路由。
 *
 * 与 wiki-routes 同结构：validatePanelMetaHeaders → auth/verify(+team-member 或
 * meta ACL) → KS → envelope。管控自身不持久化 Workspace 数据，只做：
 *
 *   1. 权限门控（meta_asset 是权限权威，Panel 不自建 ACL）；
 *   2. 创建后幂等登记 meta_asset（asset_id == workspace_id）+ 内核
 *      entity_knowledge（type=workspace），这两者分别是"能否分配给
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
  ASSET_TYPE_WORKSPACE,
} from './common.js';

const VALID_VISIBILITY: AssetVisibility[] = ['private', 'team', 'restricted', 'agent', 'task'];

/** KS 的 workspace / repository id 命名空间。前端传错前缀直接 400，不打 KS。 */
const WORKSPACE_ID_RE = /^ws-[0-9a-z]{8}$/;
const REPOSITORY_ID_RE = /^repo-[0-9a-z]{8}$/;
const WIKI_ID_RE = /^wiki-[0-9a-z]{8}$/;
const CODE_GRAPH_ID_RE = /^cg-[0-9a-z]{8}$/;

/** Asset kinds a Repository can bind, with the id namespace each one requires. */
const BINDABLE_ASSET_TYPES: Record<string, RegExp> = {
  wiki: WIKI_ID_RE,
  code_graph: CODE_GRAPH_ID_RE,
};

function readVisibility(body: Record<string, unknown>): AssetVisibility | null | 'invalid' {
  const v = body.visibility;
  if (v === undefined || v === null || v === '') return null;
  return typeof v === 'string' && (VALID_VISIBILITY as string[]).includes(v)
    ? (v as AssetVisibility)
    : 'invalid';
}

/**
 * 同步内核 entity_knowledge（Proxy 注入的唯一闸门）。
 * Workspace 没有 ingest 流程，创建即可注入，故在 create/update 时直接写。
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
    deps.logger.warn('[workspace] skip knowledge entity: KS returned no service_url', {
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
    type: 'workspace',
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
    deps.logger.warn('[workspace] knowledge entity sync failed', {
      knowledge_id: entity.knowledge_id,
      create_code: createEnv.code,
      update_code: updateEnv.code,
    });
  } catch {
    deps.logger.warn('[workspace] knowledge entity sync transport failed', {
      knowledge_id: entity.knowledge_id,
    });
  }
  return false;
}

export function registerWorkspaceRoutes(api: Hono, deps: PanelDeps): void {
  const mw = validatePanelMetaHeaders(deps);
  const P = '/knowledge/workspace';

  // ═══════════════ Workspace ═══════════════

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
      detail = await kc.workspaceCreate(
        teamId,
        { name, description: str(body, 'description'), visibility: visibility ?? undefined },
        gate.userId,
      );
    } catch (err) {
      return runKs(c, () => Promise.reject(err));
    }

    // meta_asset = 权限权威；没有它就无法分配给 Agent。
    const reg = await ensureKnowledgeAsset(deps, ctx, {
      assetId: detail.workspace_id,
      teamId,
      assetType: ASSET_TYPE_WORKSPACE,
      name: detail.name,
      description: detail.description,
      ownerUserId: gate.userId,
      serviceUrl: detail.service_url,
      visibility: detail.visibility,
    });
    if (!reg.ok) return respondEnvelope(c, reg.env); // 用户重试，KS create 幂等自愈

    const entitySynced = await syncKnowledgeEntity(deps, ctx, {
      knowledge_id: detail.workspace_id,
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
    const workspaceId = str(body, 'workspace_id');
    if (!workspaceId) return respondControlError(c, 400, 'MISSING_COLLECTION_ID');
    if (!WORKSPACE_ID_RE.test(workspaceId)) return respondControlError(c, 400, 'INVALID_WORKSPACE_ID');
    const gate = await requireKnowledgeRead(deps, c, ctx, workspaceId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.workspaceGet(workspaceId));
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
      kc.workspaceList(teamId, {
        limit: typeof body.limit === 'number' ? body.limit : undefined,
        offset: typeof body.offset === 'number' ? body.offset : undefined,
      }),
    );
  });

  api.post(`${P}/update`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const workspaceId = str(body, 'workspace_id');
    if (!workspaceId) return respondControlError(c, 400, 'MISSING_COLLECTION_ID');
    if (!WORKSPACE_ID_RE.test(workspaceId)) return respondControlError(c, 400, 'INVALID_WORKSPACE_ID');
    const visibility = readVisibility(body);
    if (visibility === 'invalid') return respondControlError(c, 400, 'INVALID_VISIBILITY');

    const gate = await requireKnowledgeRead(deps, c, ctx, workspaceId, { action: 'write' });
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
      const detail = await kc.workspaceUpdate(workspaceId, patch);

      // meta_asset 与 entity_knowledge 跟随更新，否则团队列表 / Agent 注入会看到旧值。
      const assetEnv = await deps.metaKernel.invoke(
        'asset/update',
        {
          asset_id: workspaceId,
          ...(patch.name ? { name: detail.name } : {}),
          ...(patch.description !== undefined ? { description: detail.description ?? '' } : {}),
          ...(patch.visibility ? { visibility: patch.visibility } : {}),
        },
        ctx,
      );
      if (assetEnv.code !== 0) throw new Error('META_ASSET_SYNC_FAILED');

      const entitySynced = await syncKnowledgeEntity(deps, ctx, {
        knowledge_id: detail.workspace_id,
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
    const workspaceId = str(body, 'workspace_id');
    if (!workspaceId) return respondControlError(c, 400, 'MISSING_COLLECTION_ID');
    if (!WORKSPACE_ID_RE.test(workspaceId)) return respondControlError(c, 400, 'INVALID_WORKSPACE_ID');
    const gate = await requireKnowledgeRead(deps, c, ctx, workspaceId, { action: 'write' });
    if ('error' in gate) return gate.error;

    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, async () => {
      const result = await kc.workspaceDelete(workspaceId);
      const cascadeDeleted = await deleteKnowledgeCascade(deps, ctx, [workspaceId]);
      if (!cascadeDeleted) throw new Error('KNOWLEDGE_CASCADE_DELETE_FAILED');
      return result;
    });
  });

  // ═══════════════ Repository ═══════════════
  //
  // Repository 不是独立的 meta 资产：它没有自己的 service_url，也不会被单独分配给
  // Agent，权限完全随所属 Workspace。因此这里只做 team 成员门控。

  api.post(`${P}/repository/create`, mw, async (c) => {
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
      kc.workspaceRepositoryCreate(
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

  api.post(`${P}/repository/get`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const repositoryId = str(body, 'repository_id');
    if (!repositoryId) return respondControlError(c, 400, 'MISSING_PROJECT_ID');
    if (!REPOSITORY_ID_RE.test(repositoryId)) return respondControlError(c, 400, 'INVALID_REPOSITORY_ID');
    // 先取详情拿 team_id，再用它做成员门控：Repository 没有独立 meta 资产，
    // 归属只能从 KS 行上读。KS 已按 service_id 收敛，跨租户拿不到行。
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    let detail;
    try {
      detail = await kc.workspaceRepositoryGet(repositoryId);
    } catch (err) {
      return runKs(c, () => Promise.reject(err));
    }
    const gate = await requireTeamMember(deps, c, ctx, detail.team_id);
    if ('error' in gate) return gate.error;
    return respondEnvelope(c, okEnvelope(c, detail));
  });

  api.post(`${P}/repository/list`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const workspaceId = str(body, 'workspace_id');
    const teamId = str(body, 'team_id');

    if (workspaceId) {
      if (!WORKSPACE_ID_RE.test(workspaceId)) return respondControlError(c, 400, 'INVALID_WORKSPACE_ID');
      const gate = await requireKnowledgeRead(deps, c, ctx, workspaceId);
      if ('error' in gate) return gate.error;
      const kc = deps.knowledgeClientFactory(ctx.instanceId);
      return runKs(c, () => kc.workspaceRepositoryList({ workspaceId }));
    }

    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () =>
      kc.workspaceRepositoryList({
        teamId,
        limit: typeof body.limit === 'number' ? body.limit : undefined,
        offset: typeof body.offset === 'number' ? body.offset : undefined,
      }),
    );
  });

  api.post(`${P}/repository/update`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const repositoryId = str(body, 'repository_id');
    if (!repositoryId) return respondControlError(c, 400, 'MISSING_PROJECT_ID');
    if (!REPOSITORY_ID_RE.test(repositoryId)) return respondControlError(c, 400, 'INVALID_REPOSITORY_ID');
    const visibility = readVisibility(body);
    if (visibility === 'invalid') return respondControlError(c, 400, 'INVALID_VISIBILITY');
    const teamId = str(body, 'team_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    let detail;
    try {
      detail = await kc.workspaceRepositoryGet(repositoryId);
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
      return kc.workspaceRepositoryUpdate(repositoryId, patch);
    });
  });

  api.post(`${P}/repository/delete`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const repositoryId = str(body, 'repository_id');
    const teamId = str(body, 'team_id');
    if (!repositoryId) return respondControlError(c, 400, 'MISSING_PROJECT_ID');
    if (!REPOSITORY_ID_RE.test(repositoryId)) return respondControlError(c, 400, 'INVALID_REPOSITORY_ID');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    let detail;
    try {
      detail = await kc.workspaceRepositoryGet(repositoryId);
    } catch (err) {
      return runKs(c, () => Promise.reject(err));
    }
    if (detail.team_id !== teamId) return respondControlError(c, 404, 'PROJECT_NOT_FOUND');
    const gate = await requireTeamMember(deps, c, ctx, detail.team_id);
    if ('error' in gate) return gate.error;
    return runKs(c, () => kc.workspaceRepositoryDelete(repositoryId));
  });

  // ═══════════════ 绑定 ═══════════════

  api.post(`${P}/repository/bind`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const workspaceId = str(body, 'workspace_id');
    const repositoryId = str(body, 'repository_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!workspaceId || !WORKSPACE_ID_RE.test(workspaceId)) {
      return respondControlError(c, 400, 'INVALID_WORKSPACE_ID');
    }
    if (!repositoryId || !REPOSITORY_ID_RE.test(repositoryId)) {
      return respondControlError(c, 400, 'INVALID_REPOSITORY_ID');
    }
    const gate = await requireKnowledgeRead(deps, c, ctx, workspaceId, { action: 'write' });
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    const position = typeof body.position === 'number' ? body.position : undefined;
    return runKs(c, () => kc.workspaceBindRepository(teamId, workspaceId, repositoryId, position));
  });

  api.post(`${P}/repository/unbind`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const workspaceId = str(body, 'workspace_id');
    const repositoryId = str(body, 'repository_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!workspaceId || !WORKSPACE_ID_RE.test(workspaceId)) {
      return respondControlError(c, 400, 'INVALID_WORKSPACE_ID');
    }
    if (!repositoryId || !REPOSITORY_ID_RE.test(repositoryId)) {
      return respondControlError(c, 400, 'INVALID_REPOSITORY_ID');
    }
    const gate = await requireKnowledgeRead(deps, c, ctx, workspaceId, { action: 'write' });
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.workspaceUnbindRepository(teamId, workspaceId, repositoryId));
  });

  // 资产绑定（wiki / code_graph 同一条路径）：调用者必须同时是 team 成员，且对该
  // 资产本身有 read 权限——否则可以把自己看不见的资产挂进 Workspace 再借 Workspace 读它。
  api.post(`${P}/asset/bind`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const repositoryId = str(body, 'repository_id');
    const assetId = str(body, 'asset_id');
    const assetType = str(body, 'asset_type') ?? 'wiki';
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!repositoryId || !REPOSITORY_ID_RE.test(repositoryId)) {
      return respondControlError(c, 400, 'INVALID_REPOSITORY_ID');
    }
    const idPattern = BINDABLE_ASSET_TYPES[assetType];
    if (!idPattern) return respondControlError(c, 400, 'INVALID_ASSET_TYPE');
    if (!assetId || !idPattern.test(assetId)) return respondControlError(c, 400, 'INVALID_ASSET_ID');

    const teamGate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in teamGate) return teamGate.error;
    const assetGate = await requireKnowledgeRead(deps, c, ctx, assetId);
    if ('error' in assetGate) return assetGate.error;

    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () => kc.workspaceBindAsset(teamId, repositoryId, assetId, assetType));
  });

  api.post(`${P}/asset/unbind`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const repositoryId = str(body, 'repository_id');
    const assetId = str(body, 'asset_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (!repositoryId || !REPOSITORY_ID_RE.test(repositoryId)) {
      return respondControlError(c, 400, 'INVALID_REPOSITORY_ID');
    }
    if (!assetId) return respondControlError(c, 400, 'MISSING_ASSET_ID');
    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () =>
      kc.workspaceUnbindAsset(teamId, repositoryId, assetId, str(body, 'asset_type') ?? 'wiki'),
    );
  });

  /**
   * 重建 Repository 的路由 Profile。
   *
   * Profile 在 create / update / bind / unbind 以及 Wiki ingest 完成后会自动刷新，
   * 这里是「已经漂了」时的显式修复入口：传 repository_id 修一个，传 wiki_id 则修所有
   * 绑定该 Wiki 的仓库（一个 Wiki 可能被多个仓库引用，它们会一起过期）。
   *
   * 权限：与其它写操作一致，要求调用者是该 team 成员。
   */
  api.post(`${P}/repository/profile/refresh`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    const repositoryId = str(body, 'repository_id');
    const wikiId = str(body, 'wiki_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    if (repositoryId && !REPOSITORY_ID_RE.test(repositoryId)) {
      return respondControlError(c, 400, 'INVALID_REPOSITORY_ID');
    }
    if (wikiId && !WIKI_ID_RE.test(wikiId)) return respondControlError(c, 400, 'INVALID_ASSET_ID');
    if (!repositoryId && !wikiId) return respondControlError(c, 400, 'MISSING_REPOSITORY_ID');

    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () =>
      kc.workspaceRefreshRepositoryProfile(repositoryId ? { repositoryId } : { wikiId: wikiId! }),
    );
  });

  // ═══════════════ 跨仓库检索 ═══════════════

  api.post(`${P}/wiki/search`, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const workspaceId = str(body, 'workspace_id');
    const query = str(body, 'query');
    if (!workspaceId || !WORKSPACE_ID_RE.test(workspaceId)) {
      return respondControlError(c, 400, 'INVALID_WORKSPACE_ID');
    }
    if (!query) return respondControlError(c, 400, 'MISSING_QUERY');
    const gate = await requireKnowledgeRead(deps, c, ctx, workspaceId);
    if ('error' in gate) return gate.error;

    const repositoryIds = strArray(body, 'repository_ids');
    const kc = deps.knowledgeClientFactory(ctx.instanceId);
    return runKs(c, () =>
      kc.workspaceWikiSearch(workspaceId, {
        query,
        repository_ids: repositoryIds.length > 0 ? repositoryIds : undefined,
        limit: typeof body.limit === 'number' ? body.limit : undefined,
        // 控制台需要看到"为什么选了这几个仓库"，所以放行 debug；
        // 其余检索基础设施参数（并发 / 每 Wiki 候选数 / 路由宽度 / 检索模式）
        // 都是 KS 服务端配置，不透传。
        debug: body.debug === true,
      }),
    );
  });
}
