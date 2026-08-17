/**
 * useProjectCollections —— 项目知识集页的全部数据与状态。
 *
 * 与 useWikiSources 同构：team 上下文 + 列表/详情两级视图 + Agent 分配。
 * 页面组件只做渲染，所有请求、加载态与错误处理收口在这里。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  knowledgeApi,
  type AssetVisibility,
  type CrossWikiSearchResult,
  type KnowledgeProjectDetail,
  type ProjectCollectionDetail,
  type ProjectCollectionWithProjects,
  type WikiDetail,
} from '@/lib/knowledge-api';
import { useTeams, useAgents } from '@/services';
import { readAuth } from '@/components/LoginGate';
import { tea } from '@/lib/tea-bridge';

export type CollectionSubView = 'list' | 'detail';
export type CollectionScopeTab = 'team' | 'fixed';

/** 某个 Project 及其已绑定的 Wiki 明细（详情页按项目展开时用）。 */
export interface ProjectRow {
  project: KnowledgeProjectDetail;
  wikiIds: string[];
  /** 绑定的 Wiki 明细；从团队 Wiki 池 join，缺失（已删/无权限）则不在列表里。 */
  wikis: WikiDetail[];
}

export interface UseProjectCollections {
  activeTeamId: string;
  activeTeam: { team_id: string; name: string } | null;
  currentUser: string;
  teamAgents: Array<{ id: string; name: string }>;

  subView: CollectionSubView;
  scopeTab: CollectionScopeTab;
  setScopeTab: (t: CollectionScopeTab) => void;
  agentFilter: string;
  setAgentFilter: (id: string) => void;

  collections: ProjectCollectionDetail[];
  loading: boolean;
  keyword: string;
  setKeyword: (v: string) => void;
  filteredCollections: ProjectCollectionDetail[];

  detail: ProjectCollectionWithProjects | null;
  detailLoading: boolean;
  projectRows: ProjectRow[];
  teamWikis: WikiDetail[];

  openDetail: (collectionId: string) => Promise<void>;
  backToList: () => void;
  refreshDetail: () => Promise<void>;

  // 搜索
  searchQuery: string;
  setSearchQuery: (v: string) => void;
  searchProjectIds: string[];
  setSearchProjectIds: (ids: string[]) => void;
  searchLimit: number;
  setSearchLimit: (n: number) => void;
  searchResult: CrossWikiSearchResult | null;
  searching: boolean;
  searchError: string | null;
  runSearch: () => Promise<void>;
  clearSearch: () => void;

  // 变更
  createCollection: (input: { name: string; description?: string; visibility?: AssetVisibility }) => Promise<void>;
  updateCollection: (id: string, patch: { name?: string; description?: string | null; visibility?: AssetVisibility }) => Promise<void>;
  deleteCollection: (id: string, name: string) => Promise<void>;
  createProject: (input: { name: string; description?: string; repository_urls?: string[]; tags?: string[]; visibility?: AssetVisibility }) => Promise<void>;
  updateProject: (
    projectId: string,
    patch: { name?: string; description?: string | null; repository_urls?: string[]; tags?: string[]; visibility?: AssetVisibility },
  ) => Promise<void>;
  deleteProject: (projectId: string, name: string) => Promise<void>;
  addExistingProject: (projectId: string) => Promise<void>;
  removeProjectFromCollection: (projectId: string, name: string) => Promise<void>;
  bindWiki: (projectId: string, wikiId: string) => Promise<void>;
  unbindWiki: (projectId: string, wikiId: string, wikiName: string) => Promise<void>;
  teamProjects: KnowledgeProjectDetail[];
  reloadTeamProjects: () => Promise<void>;

  // Agent 分配
  allocateTarget: { collection_id: string; name: string } | null;
  setAllocateTarget: (v: { collection_id: string; name: string } | null) => void;
  allocate: (agentId: string) => Promise<void>;
  fixedItems: Array<{ knowledge_id: string; name: string; description?: string | null; visibility: string }>;
  fixedLoading: boolean;
  unbindFromAgent: (collectionId: string, name: string) => Promise<void>;

  fetchCollections: () => Promise<void>;
}

export function useProjectCollections(): UseProjectCollections {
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

  const [scopeTab, setScopeTab] = useState<CollectionScopeTab>('team');
  const [agentFilter, setAgentFilter] = useState('');
  const [subView, setSubView] = useState<CollectionSubView>('list');

  const [collections, setCollections] = useState<ProjectCollectionDetail[]>([]);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState('');

  const [detail, setDetail] = useState<ProjectCollectionWithProjects | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [projectRows, setProjectRows] = useState<ProjectRow[]>([]);
  const [teamWikis, setTeamWikis] = useState<WikiDetail[]>([]);
  const [teamProjects, setTeamProjects] = useState<KnowledgeProjectDetail[]>([]);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchProjectIds, setSearchProjectIds] = useState<string[]>([]);
  const [searchLimit, setSearchLimit] = useState(20);
  const [searchResult, setSearchResult] = useState<CrossWikiSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [allocateTarget, setAllocateTarget] = useState<{ collection_id: string; name: string } | null>(null);
  const [fixedItems, setFixedItems] = useState<UseProjectCollections['fixedItems']>([]);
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

  const fetchCollections = useCallback(async () => {
    if (!activeTeamId) {
      setCollections([]);
      return;
    }
    setLoading(true);
    try {
      setCollections(await knowledgeApi.projectCollection.teamAssets(activeTeamId));
    } catch (err) {
      tea.notify.error(err);
      setCollections([]);
    } finally {
      setLoading(false);
    }
  }, [activeTeamId]);

  const reloadTeamProjects = useCallback(async () => {
    if (!activeTeamId) return;
    try {
      setTeamProjects(await knowledgeApi.projectCollection.projectList({ teamId: activeTeamId }));
    } catch {
      setTeamProjects([]);
    }
  }, [activeTeamId]);

  const fetchFixed = useCallback(async () => {
    if (!agentFilter) {
      setFixedItems([]);
      return;
    }
    setFixedLoading(true);
    try {
      const items = await knowledgeApi.projectCollection.agentFixed(agentFilter);
      setFixedItems(items);
    } catch (err) {
      tea.notify.error(err);
      setFixedItems([]);
    } finally {
      setFixedLoading(false);
    }
  }, [agentFilter]);

  useEffect(() => {
    void fetchCollections();
  }, [fetchCollections]);

  useEffect(() => {
    if (scopeTab === 'fixed') void fetchFixed();
  }, [scopeTab, fetchFixed]);

  /** 详情：集合 + 每个 Project 的绑定 Wiki + 团队 Wiki 池（供绑定下拉用）。 */
  const loadDetail = useCallback(
    async (collectionId: string) => {
      setDetailLoading(true);
      try {
        const [collection, wikis] = await Promise.all([
          knowledgeApi.projectCollection.get(collectionId),
          activeTeamId ? knowledgeApi.wiki.teamAssets(activeTeamId).catch(() => []) : Promise.resolve([]),
        ]);
        setDetail(collection);
        setTeamWikis(wikis);

        const wikiById = new Map(wikis.map((w) => [w.wiki_id, w]));
        // 逐个 Project 取绑定；失败的项目降级为"无绑定"而不是整页报错。
        const rows = await Promise.all(
          collection.projects.map(async (project): Promise<ProjectRow> => {
            try {
              const full = await knowledgeApi.projectCollection.projectGet(project.project_id);
              const wikiIds = full.assets.filter((a) => a.asset_type === 'wiki').map((a) => a.asset_id);
              return {
                project: full,
                wikiIds,
                wikis: wikiIds.map((id) => wikiById.get(id)).filter((w): w is WikiDetail => !!w),
              };
            } catch {
              return { project, wikiIds: [], wikis: [] };
            }
          }),
        );
        setProjectRows(rows);
      } catch (err) {
        tea.notify.error(err);
      } finally {
        setDetailLoading(false);
      }
    },
    [activeTeamId],
  );

  const openDetail = useCallback(
    async (collectionId: string) => {
      setSubView('detail');
      setSearchResult(null);
      setSearchError(null);
      setSearchProjectIds([]);
      await Promise.all([loadDetail(collectionId), reloadTeamProjects()]);
    },
    [loadDetail, reloadTeamProjects],
  );

  const backToList = useCallback(() => {
    setSubView('list');
    setDetail(null);
    setProjectRows([]);
    setSearchResult(null);
    void fetchCollections();
  }, [fetchCollections]);

  const refreshDetail = useCallback(async () => {
    if (detail) await loadDetail(detail.collection_id);
  }, [detail, loadDetail]);

  // ── 变更操作 ──

  const createCollection = useCallback(
    async (input: { name: string; description?: string; visibility?: AssetVisibility }) => {
      if (!activeTeamId) return;
      await knowledgeApi.projectCollection.create(activeTeamId, input);
      tea.notify.success(t('collections.toast.created'));
      await fetchCollections();
    },
    [activeTeamId, fetchCollections, t],
  );

  const updateCollection = useCallback(
    async (id: string, patch: { name?: string; description?: string | null; visibility?: AssetVisibility }) => {
      await knowledgeApi.projectCollection.update(id, patch);
      tea.notify.success(t('collections.toast.updated'));
      await fetchCollections();
      if (detail?.collection_id === id) await loadDetail(id);
    },
    [detail, fetchCollections, loadDetail, t],
  );

  const deleteCollection = useCallback(
    async (id: string, name: string) => {
      const ok = await tea.confirm({
        message: t('collections.confirm.deleteCollection', { name }),
      });
      if (!ok) return;
      await knowledgeApi.projectCollection.delete(id);
      tea.notify.success(t('collections.toast.deleted'));
      if (detail?.collection_id === id) backToList();
      else await fetchCollections();
    },
    [backToList, detail, fetchCollections, t],
  );

  const createProject = useCallback(
    async (input: { name: string; description?: string; repository_urls?: string[]; tags?: string[]; visibility?: AssetVisibility }) => {
      if (!activeTeamId || !detail) return;
      const project = await knowledgeApi.projectCollection.projectCreate(activeTeamId, input);
      // 新建即加入当前集合——用户在集合详情页点的"新建项目"，语义就是加进来。
      await knowledgeApi.projectCollection.bindProject(activeTeamId, detail.collection_id, project.project_id);
      tea.notify.success(t('collections.toast.projectCreated'));
      await Promise.all([refreshDetail(), reloadTeamProjects()]);
    },
    [activeTeamId, detail, refreshDetail, reloadTeamProjects, t],
  );

  const deleteProject = useCallback(
    async (projectId: string, name: string) => {
      if (!activeTeamId) return;
      const ok = await tea.confirm({ message: t('collections.confirm.deleteProject', { name }) });
      if (!ok) return;
      await knowledgeApi.projectCollection.projectDelete(activeTeamId, projectId);
      tea.notify.success(t('collections.toast.projectDeleted'));
      await Promise.all([refreshDetail(), reloadTeamProjects()]);
    },
    [activeTeamId, refreshDetail, reloadTeamProjects, t],
  );

  const updateProject = useCallback(
    async (
      projectId: string,
      patch: { name?: string; description?: string | null; repository_urls?: string[]; tags?: string[]; visibility?: AssetVisibility },
    ) => {
      if (!activeTeamId) return;
      await knowledgeApi.projectCollection.projectUpdate(activeTeamId, projectId, patch);
      tea.notify.success(t('collections.toast.projectUpdated'));
      await Promise.all([refreshDetail(), reloadTeamProjects()]);
    },
    [activeTeamId, refreshDetail, reloadTeamProjects, t],
  );

  const addExistingProject = useCallback(
    async (projectId: string) => {
      if (!activeTeamId || !detail) return;
      await knowledgeApi.projectCollection.bindProject(activeTeamId, detail.collection_id, projectId);
      tea.notify.success(t('collections.toast.projectAdded'));
      await refreshDetail();
    },
    [activeTeamId, detail, refreshDetail, t],
  );

  const removeProjectFromCollection = useCallback(
    async (projectId: string, name: string) => {
      if (!activeTeamId || !detail) return;
      const ok = await tea.confirm({ message: t('collections.confirm.removeProject', { name }) });
      if (!ok) return;
      await knowledgeApi.projectCollection.unbindProject(activeTeamId, detail.collection_id, projectId);
      tea.notify.success(t('collections.toast.projectRemoved'));
      await refreshDetail();
    },
    [activeTeamId, detail, refreshDetail, t],
  );

  const bindWiki = useCallback(
    async (projectId: string, wikiId: string) => {
      if (!activeTeamId) return;
      await knowledgeApi.projectCollection.bindWiki(activeTeamId, projectId, wikiId);
      tea.notify.success(t('collections.toast.wikiBound'));
      await refreshDetail();
    },
    [activeTeamId, refreshDetail, t],
  );

  const unbindWiki = useCallback(
    async (projectId: string, wikiId: string, wikiName: string) => {
      if (!activeTeamId) return;
      const ok = await tea.confirm({ message: t('collections.confirm.unbindWiki', { name: wikiName }) });
      if (!ok) return;
      await knowledgeApi.projectCollection.unbindWiki(activeTeamId, projectId, wikiId);
      tea.notify.success(t('collections.toast.wikiUnbound'));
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
      const res = await knowledgeApi.projectCollection.search(detail.collection_id, {
        query: searchQuery.trim(),
        project_ids: searchProjectIds.length > 0 ? searchProjectIds : undefined,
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
  }, [detail, searchLimit, searchProjectIds, searchQuery]);

  const clearSearch = useCallback(() => {
    setSearchResult(null);
    setSearchError(null);
    setSearchQuery('');
    setSearchProjectIds([]);
  }, []);

  // ── Agent 分配 ──

  const allocate = useCallback(
    async (agentId: string) => {
      if (!activeTeamId || !allocateTarget) return;
      await knowledgeApi.projectCollection.allocate(activeTeamId, allocateTarget.collection_id, agentId);
      tea.notify.success(t('collections.toast.allocated'));
      setAllocateTarget(null);
      if (scopeTab === 'fixed') await fetchFixed();
    },
    [activeTeamId, allocateTarget, fetchFixed, scopeTab, t],
  );

  const unbindFromAgent = useCallback(
    async (collectionId: string, name: string) => {
      if (!agentFilter) return;
      const ok = await tea.confirm({ message: t('collections.confirm.unbindAgent', { name }) });
      if (!ok) return;
      await knowledgeApi.projectCollection.unbindAgent(collectionId, agentFilter);
      tea.notify.success(t('collections.toast.agentUnbound'));
      await fetchFixed();
    },
    [agentFilter, fetchFixed, t],
  );

  const filteredCollections = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return collections;
    return collections.filter(
      (c) =>
        c.name.toLowerCase().includes(kw) ||
        (c.description ?? '').toLowerCase().includes(kw) ||
        c.collection_id.toLowerCase().includes(kw),
    );
  }, [collections, keyword]);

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
    collections,
    loading,
    keyword,
    setKeyword,
    filteredCollections,
    detail,
    detailLoading,
    projectRows,
    teamWikis,
    openDetail,
    backToList,
    refreshDetail,
    searchQuery,
    setSearchQuery,
    searchProjectIds,
    setSearchProjectIds,
    searchLimit,
    setSearchLimit,
    searchResult,
    searching,
    searchError,
    runSearch,
    clearSearch,
    createCollection,
    updateCollection,
    deleteCollection,
    createProject,
    updateProject,
    deleteProject,
    addExistingProject,
    removeProjectFromCollection,
    bindWiki,
    unbindWiki,
    teamProjects,
    reloadTeamProjects,
    allocateTarget,
    setAllocateTarget,
    allocate,
    fixedItems,
    fixedLoading,
    unbindFromAgent,
    fetchCollections,
  };
}
