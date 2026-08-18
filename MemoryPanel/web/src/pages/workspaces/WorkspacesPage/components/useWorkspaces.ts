/**
 * useWorkspaces —— 知识工作区页的全部数据与状态。
 *
 * 与 useWikiSources 同构：team 上下文 + 列表/详情两级视图 + Agent 分配。
 * 页面组件只做渲染，所有请求、加载态与错误处理收口在这里。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  knowledgeApi,
  type AssetVisibility,
  type WorkspaceSearchResult,
  type WorkspaceRepositoryDetail,
  type WorkspaceDetail,
  type WorkspaceWithRepositories,
  type WikiDetail,
} from '@/lib/knowledge-api';
import { useTeams, useAgents } from '@/services';
import { readAuth } from '@/components/LoginGate';
import { tea } from '@/lib/tea-bridge';

export type WorkspaceSubView = 'list' | 'detail';
export type WorkspaceScopeTab = 'team' | 'fixed';

/** 某个 Repository 及其已绑定的 Wiki 明细（详情页按项目展开时用）。 */
export interface RepositoryRow {
  repository: WorkspaceRepositoryDetail;
  wikiIds: string[];
  /** 绑定的 Wiki 明细；从团队 Wiki 池 join，缺失（已删/无权限）则不在列表里。 */
  wikis: WikiDetail[];
}

export interface UseWorkspaces {
  activeTeamId: string;
  activeTeam: { team_id: string; name: string } | null;
  currentUser: string;
  teamAgents: Array<{ id: string; name: string }>;

  subView: WorkspaceSubView;
  scopeTab: WorkspaceScopeTab;
  setScopeTab: (t: WorkspaceScopeTab) => void;
  agentFilter: string;
  setAgentFilter: (id: string) => void;

  workspaces: WorkspaceDetail[];
  loading: boolean;
  keyword: string;
  setKeyword: (v: string) => void;
  filteredWorkspaces: WorkspaceDetail[];

  detail: WorkspaceWithRepositories | null;
  detailLoading: boolean;
  repositoryRows: RepositoryRow[];
  teamWikis: WikiDetail[];

  openDetail: (workspaceId: string) => Promise<void>;
  backToList: () => void;
  refreshDetail: () => Promise<void>;

  // 搜索
  searchQuery: string;
  setSearchQuery: (v: string) => void;
  searchRepositoryIds: string[];
  setSearchRepositoryIds: (ids: string[]) => void;
  searchLimit: number;
  setSearchLimit: (n: number) => void;
  searchResult: WorkspaceSearchResult | null;
  searching: boolean;
  searchError: string | null;
  runSearch: () => Promise<void>;
  clearSearch: () => void;

  // 变更
  createWorkspace: (input: { name: string; description?: string; visibility?: AssetVisibility }) => Promise<void>;
  updateWorkspace: (id: string, patch: { name?: string; description?: string | null; visibility?: AssetVisibility }) => Promise<void>;
  deleteWorkspace: (id: string, name: string) => Promise<void>;
  createRepository: (input: { name: string; description?: string; repository_urls?: string[]; tags?: string[]; visibility?: AssetVisibility }) => Promise<void>;
  updateRepository: (
    repositoryId: string,
    patch: { name?: string; description?: string | null; repository_urls?: string[]; tags?: string[]; visibility?: AssetVisibility },
  ) => Promise<void>;
  deleteRepository: (repositoryId: string, name: string) => Promise<void>;
  addExistingRepository: (repositoryId: string) => Promise<void>;
  removeRepositoryFromWorkspace: (repositoryId: string, name: string) => Promise<void>;
  bindWiki: (repositoryId: string, wikiId: string) => Promise<void>;
  unbindWiki: (repositoryId: string, wikiId: string, wikiName: string) => Promise<void>;
  teamRepositories: WorkspaceRepositoryDetail[];
  reloadTeamRepositories: () => Promise<void>;

  // Agent 分配
  allocateTarget: { workspace_id: string; name: string } | null;
  setAllocateTarget: (v: { workspace_id: string; name: string } | null) => void;
  allocate: (agentId: string) => Promise<void>;
  fixedItems: Array<{ knowledge_id: string; name: string; description?: string | null; visibility: string }>;
  fixedLoading: boolean;
  unbindFromAgent: (workspaceId: string, name: string) => Promise<void>;

  fetchWorkspaces: () => Promise<void>;
}

export function useWorkspaces(): UseWorkspaces {
  const { t } = useTranslation();
  const { activeTeamId, activeTeam } = useTeams();
  const auth = readAuth();
  const currentUser = auth?.user_id ?? '';
  const { agents: allAgents } = useAgents(activeTeamId);
  // 固定资产 tab 只列 caller 自己 owner 的 agent（与 Wiki / Skill 面板一致）。
  const teamAgents = useMemo(
    () =>
      allAgents
        .filter((a) => a.owner_user_id === currentUser)
        .map((a) => ({ id: a.agent_id, name: a.name })),
    [allAgents, currentUser],
  );

  const [scopeTab, setScopeTab] = useState<WorkspaceScopeTab>('team');
  const [agentFilter, setAgentFilter] = useState('');
  const [subView, setSubView] = useState<WorkspaceSubView>('list');

  const [workspaces, setWorkspaces] = useState<WorkspaceDetail[]>([]);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState('');

  const [detail, setDetail] = useState<WorkspaceWithRepositories | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [repositoryRows, setRepositoryRows] = useState<RepositoryRow[]>([]);
  const [teamWikis, setTeamWikis] = useState<WikiDetail[]>([]);
  const [teamRepositories, setTeamRepositories] = useState<WorkspaceRepositoryDetail[]>([]);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchRepositoryIds, setSearchRepositoryIds] = useState<string[]>([]);
  const [searchLimit, setSearchLimit] = useState(20);
  const [searchResult, setSearchResult] = useState<WorkspaceSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [allocateTarget, setAllocateTarget] = useState<{ workspace_id: string; name: string } | null>(null);
  const [fixedItems, setFixedItems] = useState<UseWorkspaces['fixedItems']>([]);
  const [fixedLoading, setFixedLoading] = useState(false);

  useEffect(() => {
    if (teamAgents.length === 0) {
      setAgentFilter('');
      return;
    }
    if (!agentFilter || !teamAgents.some((a) => a.id === agentFilter)) {
      setAgentFilter(teamAgents[0].id);
    }
  }, [teamAgents, agentFilter]);

  const fetchWorkspaces = useCallback(async () => {
    if (!activeTeamId) {
      setWorkspaces([]);
      return;
    }
    setLoading(true);
    try {
      setWorkspaces(await knowledgeApi.workspace.teamAssets(activeTeamId));
    } catch (err) {
      tea.notify.error(err);
      setWorkspaces([]);
    } finally {
      setLoading(false);
    }
  }, [activeTeamId]);

  const reloadTeamRepositories = useCallback(async () => {
    if (!activeTeamId) return;
    try {
      setTeamRepositories(await knowledgeApi.workspace.repositoryList({ teamId: activeTeamId }));
    } catch {
      setTeamRepositories([]);
    }
  }, [activeTeamId]);

  const fetchFixed = useCallback(async () => {
    if (!agentFilter) {
      setFixedItems([]);
      return;
    }
    setFixedLoading(true);
    try {
      const items = await knowledgeApi.workspace.agentFixed(agentFilter);
      setFixedItems(items);
    } catch (err) {
      tea.notify.error(err);
      setFixedItems([]);
    } finally {
      setFixedLoading(false);
    }
  }, [agentFilter]);

  useEffect(() => {
    void fetchWorkspaces();
  }, [fetchWorkspaces]);

  useEffect(() => {
    if (scopeTab === 'fixed') void fetchFixed();
  }, [scopeTab, fetchFixed]);

  /** 详情：集合 + 每个 Repository 的绑定 Wiki + 团队 Wiki 池（供绑定下拉用）。 */
  const loadDetail = useCallback(
    async (workspaceId: string) => {
      setDetailLoading(true);
      try {
        const [workspace, wikis] = await Promise.all([
          knowledgeApi.workspace.get(workspaceId),
          activeTeamId ? knowledgeApi.wiki.teamAssets(activeTeamId).catch(() => []) : Promise.resolve([]),
        ]);
        setDetail(workspace);
        setTeamWikis(wikis);

        const wikiById = new Map(wikis.map((w) => [w.wiki_id, w]));
        // 逐个 Repository 取绑定；失败的项目降级为"无绑定"而不是整页报错。
        const rows = await Promise.all(
          workspace.repositories.map(async (repository): Promise<RepositoryRow> => {
            try {
              const full = await knowledgeApi.workspace.repositoryGet(repository.repository_id);
              const wikiIds = full.assets.filter((a) => a.asset_type === 'wiki').map((a) => a.asset_id);
              return {
                repository: full,
                wikiIds,
                wikis: wikiIds.map((id) => wikiById.get(id)).filter((w): w is WikiDetail => !!w),
              };
            } catch {
              return { repository, wikiIds: [], wikis: [] };
            }
          }),
        );
        setRepositoryRows(rows);
      } catch (err) {
        tea.notify.error(err);
      } finally {
        setDetailLoading(false);
      }
    },
    [activeTeamId],
  );

  const openDetail = useCallback(
    async (workspaceId: string) => {
      setSubView('detail');
      setSearchResult(null);
      setSearchError(null);
      setSearchRepositoryIds([]);
      await Promise.all([loadDetail(workspaceId), reloadTeamRepositories()]);
    },
    [loadDetail, reloadTeamRepositories],
  );

  const backToList = useCallback(() => {
    setSubView('list');
    setDetail(null);
    setRepositoryRows([]);
    setSearchResult(null);
    void fetchWorkspaces();
  }, [fetchWorkspaces]);

  const refreshDetail = useCallback(async () => {
    if (detail) await loadDetail(detail.workspace_id);
  }, [detail, loadDetail]);

  // ── 变更操作 ──

  const createWorkspace = useCallback(
    async (input: { name: string; description?: string; visibility?: AssetVisibility }) => {
      if (!activeTeamId) return;
      await knowledgeApi.workspace.create(activeTeamId, input);
      tea.notify.success(t('workspaces.toast.created'));
      await fetchWorkspaces();
    },
    [activeTeamId, fetchWorkspaces, t],
  );

  const updateWorkspace = useCallback(
    async (id: string, patch: { name?: string; description?: string | null; visibility?: AssetVisibility }) => {
      await knowledgeApi.workspace.update(id, patch);
      tea.notify.success(t('workspaces.toast.updated'));
      await fetchWorkspaces();
      if (detail?.workspace_id === id) await loadDetail(id);
    },
    [detail, fetchWorkspaces, loadDetail, t],
  );

  const deleteWorkspace = useCallback(
    async (id: string, name: string) => {
      const ok = await tea.confirm({
        message: t('workspaces.confirm.deleteWorkspace', { name }),
      });
      if (!ok) return;
      await knowledgeApi.workspace.delete(id);
      tea.notify.success(t('workspaces.toast.deleted'));
      if (detail?.workspace_id === id) backToList();
      else await fetchWorkspaces();
    },
    [backToList, detail, fetchWorkspaces, t],
  );

  const createRepository = useCallback(
    async (input: { name: string; description?: string; repository_urls?: string[]; tags?: string[]; visibility?: AssetVisibility }) => {
      if (!activeTeamId || !detail) return;
      const repository = await knowledgeApi.workspace.repositoryCreate(activeTeamId, input);
      // 新建即加入当前集合——用户在集合详情页点的"新建项目"，语义就是加进来。
      await knowledgeApi.workspace.bindRepository(activeTeamId, detail.workspace_id, repository.repository_id);
      tea.notify.success(t('workspaces.toast.repositoryCreated'));
      await Promise.all([refreshDetail(), reloadTeamRepositories()]);
    },
    [activeTeamId, detail, refreshDetail, reloadTeamRepositories, t],
  );

  const deleteRepository = useCallback(
    async (repositoryId: string, name: string) => {
      if (!activeTeamId) return;
      const ok = await tea.confirm({ message: t('workspaces.confirm.deleteRepository', { name }) });
      if (!ok) return;
      await knowledgeApi.workspace.repositoryDelete(activeTeamId, repositoryId);
      tea.notify.success(t('workspaces.toast.repositoryDeleted'));
      await Promise.all([refreshDetail(), reloadTeamRepositories()]);
    },
    [activeTeamId, refreshDetail, reloadTeamRepositories, t],
  );

  const updateRepository = useCallback(
    async (
      repositoryId: string,
      patch: { name?: string; description?: string | null; repository_urls?: string[]; tags?: string[]; visibility?: AssetVisibility },
    ) => {
      if (!activeTeamId) return;
      await knowledgeApi.workspace.repositoryUpdate(activeTeamId, repositoryId, patch);
      tea.notify.success(t('workspaces.toast.repositoryUpdated'));
      await Promise.all([refreshDetail(), reloadTeamRepositories()]);
    },
    [activeTeamId, refreshDetail, reloadTeamRepositories, t],
  );

  const addExistingRepository = useCallback(
    async (repositoryId: string) => {
      if (!activeTeamId || !detail) return;
      await knowledgeApi.workspace.bindRepository(activeTeamId, detail.workspace_id, repositoryId);
      tea.notify.success(t('workspaces.toast.repositoryAdded'));
      await refreshDetail();
    },
    [activeTeamId, detail, refreshDetail, t],
  );

  const removeRepositoryFromWorkspace = useCallback(
    async (repositoryId: string, name: string) => {
      if (!activeTeamId || !detail) return;
      const ok = await tea.confirm({ message: t('workspaces.confirm.removeRepository', { name }) });
      if (!ok) return;
      await knowledgeApi.workspace.unbindRepository(activeTeamId, detail.workspace_id, repositoryId);
      tea.notify.success(t('workspaces.toast.repositoryRemoved'));
      await refreshDetail();
    },
    [activeTeamId, detail, refreshDetail, t],
  );

  const bindWiki = useCallback(
    async (repositoryId: string, wikiId: string) => {
      if (!activeTeamId) return;
      await knowledgeApi.workspace.bindWiki(activeTeamId, repositoryId, wikiId);
      tea.notify.success(t('workspaces.toast.wikiBound'));
      await refreshDetail();
    },
    [activeTeamId, refreshDetail, t],
  );

  const unbindWiki = useCallback(
    async (repositoryId: string, wikiId: string, wikiName: string) => {
      if (!activeTeamId) return;
      const ok = await tea.confirm({ message: t('workspaces.confirm.unbindWiki', { name: wikiName }) });
      if (!ok) return;
      await knowledgeApi.workspace.unbindWiki(activeTeamId, repositoryId, wikiId);
      tea.notify.success(t('workspaces.toast.wikiUnbound'));
      await refreshDetail();
    },
    [activeTeamId, refreshDetail, t],
  );

  // ── 跨项目搜索 ──

  const runSearch = useCallback(async () => {
    if (!detail || !searchQuery.trim()) return;
    setSearching(true);
    setSearchError(null);
    try {
      const res = await knowledgeApi.workspace.search(detail.workspace_id, {
        query: searchQuery.trim(),
        repository_ids: searchRepositoryIds.length > 0 ? searchRepositoryIds : undefined,
        limit: searchLimit,
      });
      setSearchResult(res);
    } catch (err) {
      // 请求失败 ≠ 没有匹配：分开表达，避免把网络错误显示成"无结果"。
      setSearchResult(null);
      setSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  }, [detail, searchLimit, searchRepositoryIds, searchQuery]);

  const clearSearch = useCallback(() => {
    setSearchResult(null);
    setSearchError(null);
    setSearchQuery('');
    setSearchRepositoryIds([]);
  }, []);

  // ── Agent 分配 ──

  const allocate = useCallback(
    async (agentId: string) => {
      if (!activeTeamId || !allocateTarget) return;
      await knowledgeApi.workspace.allocate(activeTeamId, allocateTarget.workspace_id, agentId);
      tea.notify.success(t('workspaces.toast.allocated'));
      setAllocateTarget(null);
      if (scopeTab === 'fixed') await fetchFixed();
    },
    [activeTeamId, allocateTarget, fetchFixed, scopeTab, t],
  );

  const unbindFromAgent = useCallback(
    async (workspaceId: string, name: string) => {
      if (!agentFilter) return;
      const ok = await tea.confirm({ message: t('workspaces.confirm.unbindAgent', { name }) });
      if (!ok) return;
      await knowledgeApi.workspace.unbindAgent(workspaceId, agentFilter);
      tea.notify.success(t('workspaces.toast.agentUnbound'));
      await fetchFixed();
    },
    [agentFilter, fetchFixed, t],
  );

  const filteredWorkspaces = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return workspaces;
    return workspaces.filter(
      (c) =>
        c.name.toLowerCase().includes(kw) ||
        (c.description ?? '').toLowerCase().includes(kw) ||
        c.workspace_id.toLowerCase().includes(kw),
    );
  }, [workspaces, keyword]);

  return {
    activeTeamId: activeTeamId ?? '',
    activeTeam: activeTeam ?? null,
    currentUser,
    teamAgents,
    subView,
    scopeTab,
    setScopeTab,
    agentFilter,
    setAgentFilter,
    workspaces,
    loading,
    keyword,
    setKeyword,
    filteredWorkspaces,
    detail,
    detailLoading,
    repositoryRows,
    teamWikis,
    openDetail,
    backToList,
    refreshDetail,
    searchQuery,
    setSearchQuery,
    searchRepositoryIds,
    setSearchRepositoryIds,
    searchLimit,
    setSearchLimit,
    searchResult,
    searching,
    searchError,
    runSearch,
    clearSearch,
    createWorkspace,
    updateWorkspace,
    deleteWorkspace,
    createRepository,
    updateRepository,
    deleteRepository,
    addExistingRepository,
    removeRepositoryFromWorkspace,
    bindWiki,
    unbindWiki,
    teamRepositories,
    reloadTeamRepositories,
    allocateTarget,
    setAllocateTarget,
    allocate,
    fixedItems,
    fixedLoading,
    unbindFromAgent,
    fetchWorkspaces,
  };
}
