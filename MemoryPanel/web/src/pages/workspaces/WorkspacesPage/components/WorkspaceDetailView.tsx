/**
 * WorkspaceDetailView —— 单个知识工作区详情：项目管理 + Wiki 绑定 + 跨项目检索。
 *
 * 检索结果同时给两种视图：全局融合排序、按项目分组。两者共用同一份 results 数组
 * （groups 里存的是下标），保证两个视图看到的是同一批证据。
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Card,
  Form,
  Input,
  Justify,
  Modal,
  Segment,
  Select,
  SelectMultiple,
  StatusTip,
  Table,
  Tag,
  Text,
} from 'tea-component';
import {
  knowledgeApi,
  type AssetVisibility,
  type KnowledgeEvidence,
  type WorkspaceRepositoryDetail,
} from '@/lib/knowledge-api';
import { tea } from '@/lib/tea-bridge';
import { MarkdownView } from '@/components/MarkdownView';
import type { RepositoryRow, UseWorkspaces } from './useWorkspaces';

type ResultView = 'global' | 'grouped';
const VISIBILITIES: AssetVisibility[] = ['team', 'private', 'restricted', 'agent', 'task'];

export function WorkspaceDetailView({ store }: { store: UseWorkspaces }) {
  const { t } = useTranslation();
  const [showCreateRepository, setShowCreateRepository] = useState(false);
  const [projName, setProjName] = useState('');
  const [projDesc, setProjDesc] = useState('');
  const [projRepos, setProjRepos] = useState('');
  const [projTags, setProjTags] = useState('');
  const [projVisibility, setProjVisibility] = useState<AssetVisibility>('team');
  const [editingRepository, setEditingRepository] = useState<WorkspaceRepositoryDetail | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [addExistingId, setAddExistingId] = useState('');
  const [bindTarget, setBindTarget] = useState<RepositoryRow | null>(null);
  const [bindWikiId, setBindWikiId] = useState('');
  const [resultView, setResultView] = useState<ResultView>('global');
  const [pagePreview, setPagePreview] = useState<{ title: string; body: string } | null>(null);

  const detail = store.detail;

  /** 团队里尚未加入本集合的 Repository，供「加入已有项目」下拉。 */
  const addableRepositories = useMemo(() => {
    const inWorkspace = new Set(store.repositoryRows.map((r) => r.repository.repository_id));
    return store.teamRepositories.filter((p) => !inWorkspace.has(p.repository_id));
  }, [store.repositoryRows, store.teamRepositories]);

  if (!detail) {
    return store.detailLoading ? (
      <StatusTip status="loading" loadingText={t('workspaces.loading')} />
    ) : (
      <StatusTip status="empty" emptyText={t('workspaces.detail.missing')} />
    );
  }

  async function submitCreateRepository(): Promise<void> {
    if (!projName.trim()) return;
    setSubmitting(true);
    try {
      await store.createRepository({
        name: projName.trim(),
        description: projDesc.trim() || undefined,
        repository_urls: projRepos.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
        tags: projTags.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
        visibility: projVisibility,
      });
      setShowCreateRepository(false);
      setProjName('');
      setProjDesc('');
      setProjRepos('');
      setProjTags('');
      setProjVisibility('team');
    } catch (err) {
      tea.notify.error(err);
    } finally {
      setSubmitting(false);
    }
  }

  function beginEditRepository(repository: WorkspaceRepositoryDetail): void {
    setEditingRepository(repository);
    setProjName(repository.name);
    setProjDesc(repository.description ?? '');
    setProjRepos(repository.repository_urls.join('\n'));
    setProjTags(repository.tags.join(', '));
    setProjVisibility(repository.visibility);
  }

  async function submitEditRepository(): Promise<void> {
    if (!editingRepository || !projName.trim()) return;
    setSubmitting(true);
    try {
      await store.updateRepository(editingRepository.repository_id, {
        name: projName.trim(),
        description: projDesc.trim() || null,
        repository_urls: projRepos.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
        tags: projTags.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
        visibility: projVisibility,
      });
      setEditingRepository(null);
      setProjName('');
      setProjDesc('');
      setProjRepos('');
      setProjTags('');
      setProjVisibility('team');
    } catch (err) {
      tea.notify.error(err);
    } finally {
      setSubmitting(false);
    }
  }

  async function submitBindWiki(): Promise<void> {
    if (!bindTarget || !bindWikiId) return;
    setSubmitting(true);
    try {
      await store.bindWiki(bindTarget.repository.repository_id, bindWikiId);
      setBindTarget(null);
      setBindWikiId('');
    } catch (err) {
      tea.notify.error(err);
    } finally {
      setSubmitting(false);
    }
  }

  /** 点开一条证据 → 回读原 Wiki 页面。位置来自证据本身，不做二次猜测。 */
  async function openEvidence(ev: KnowledgeEvidence): Promise<void> {
    try {
      const page = await knowledgeApi.wiki.read(ev.asset_id, ev.location);
      setPagePreview({
        title: `${ev.repository_name} · ${ev.title}`,
        body: page.content || t('workspaces.search.pageMissing'),
      });
    } catch (err) {
      tea.notify.error(err);
    }
  }

  const repositoryColumns = [
    {
      key: 'name',
      header: t('workspaces.detail.column.repository'),
      render: (row: RepositoryRow) => (
        <div className="_workspaces-name-cell">
          <span>{row.repository.name}</span>
          <Text theme="label" className="_workspaces-id">{row.repository.repository_id}</Text>
        </div>
      ),
    },
    {
      key: 'wikis',
      header: t('workspaces.detail.column.wikis'),
      render: (row: RepositoryRow) =>
        row.wikiIds.length === 0 ? (
          <Text theme="label">{t('workspaces.detail.noWiki')}</Text>
        ) : (
          <div className="_workspaces-wiki-tags">
            {row.wikiIds.map((id) => {
              const wiki = row.wikis.find((w) => w.wiki_id === id);
              return (
                <Tag key={id} theme={wiki?.status === 'ready' ? 'success' : 'warning'} variant="soft" size="sm">
                  {wiki?.name ?? id}
                  <Button
                    type="link"
                    className="_workspaces-tag-remove"
                    onClick={() => void store.unbindWiki(row.repository.repository_id, id, wiki?.name ?? id)}
                  >
                    ×
                  </Button>
                </Tag>
              );
            })}
          </div>
        ),
    },
    {
      key: 'meta',
      header: t('workspaces.detail.column.meta'),
      render: (row: RepositoryRow) => (
        <div className="_workspaces-meta">
          {row.repository.repository_urls.length > 0 && (
            <Text theme="label" className="_workspaces-repo">{row.repository.repository_urls.join(', ')}</Text>
          )}
          {row.repository.tags.length > 0 && (
            <div className="_workspaces-wiki-tags">
              {row.repository.tags.map((tag) => (
                <Tag key={tag} variant="soft" size="sm">{tag}</Tag>
              ))}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'actions',
      header: t('workspaces.column.actions'),
      width: 260,
      render: (row: RepositoryRow) => (
        <div className="_workspaces-actions">
          <Button type="link" onClick={() => beginEditRepository(row.repository)}>
            {t('workspaces.action.edit')}
          </Button>
          <Button type="link" onClick={() => { setBindTarget(row); setBindWikiId(''); }}>
            {t('workspaces.detail.action.bindWiki')}
          </Button>
          <Button
            type="link"
            onClick={() => void store.removeRepositoryFromWorkspace(row.repository.repository_id, row.repository.name)}
          >
            {t('workspaces.detail.action.remove')}
          </Button>
          <Button type="link" onClick={() => void store.deleteRepository(row.repository.repository_id, row.repository.name)}>
            {t('workspaces.action.delete')}
          </Button>
        </div>
      ),
    },
  ];

  const result = store.searchResult;

  function renderEvidence(ev: KnowledgeEvidence, index: number) {
    return (
      <div className="_workspaces-evidence" key={`${ev.repository_id}-${ev.asset_id}-${ev.location}-${index}`}>
        <div className="_workspaces-evidence-head">
          <Tag theme="primary" variant="soft" size="sm">{ev.repository_name}</Tag>
          <Button type="link" onClick={() => void openEvidence(ev)}>{ev.title}</Button>
          <Text theme="label" className="_workspaces-evidence-loc">{ev.location}</Text>
        </div>
        <div className="_workspaces-evidence-snippet">{ev.snippet}</div>
        <div className="_workspaces-evidence-scores">
          <Text theme="label">
            {t('workspaces.search.scores', {
              rank: ev.local_rank,
              raw: ev.raw_score === null ? '—' : ev.raw_score.toFixed(4),
              ranking: ev.ranking_score.toFixed(4),
              // Naming the source keeps a deterministic fallback from reading like a
              // semantic relevance judgement.
              source: t(`workspaces.search.rankingSource.${ev.ranking_source}`),
            })}
          </Text>
          <Text theme="label" className="_workspaces-evidence-wiki">
            {String(ev.metadata.wiki_name ?? ev.asset_id)}
          </Text>
        </div>
      </div>
    );
  }

  return (
    <div className="_asset-workspaces-page">
      <Card className="_asset-page-header">
        <Card.Body>
          <Justify
            left={
              <div>
                <Button type="link" onClick={store.backToList}>← {t('workspaces.detail.back')}</Button>
                <h2 className="_asset-page-header-title">{detail.name}</h2>
                <Text theme="label">{detail.description || t('workspaces.detail.noDescription')}</Text>
                <div className="_workspaces-detail-meta">
                  <Text theme="label">{detail.workspace_id}</Text>
                  <Tag variant="soft" size="sm">{t(`workspaces.visibility.${detail.visibility}`)}</Tag>
                  <Text theme="label">{t('workspaces.detail.repositoryCount', { count: detail.repository_count })}</Text>
                </div>
              </div>
            }
            right={
              <div className="_workspaces-actions">
                <Button
                  onClick={() => store.setAllocateTarget({ workspace_id: detail.workspace_id, name: detail.name })}
                >
                  {t('workspaces.action.allocate')}
                </Button>
                <Button type="primary" onClick={() => setShowCreateRepository(true)}>
                  {t('workspaces.detail.action.newRepository')}
                </Button>
              </div>
            }
          />
        </Card.Body>
      </Card>

      {/* ── 跨项目检索 ── */}
      <Card className="_asset-workspaces-content-card">
        <Card.Body>
          <h3 className="_workspaces-section-title">{t('workspaces.search.title')}</h3>
          <Text theme="label" className="_workspaces-section-desc">{t('workspaces.search.desc')}</Text>
          <div className="_workspaces-search-bar">
            <Input
              value={store.searchQuery}
              onChange={store.setSearchQuery}
              placeholder={t('workspaces.search.placeholder')}
              className="_workspaces-search-input"
            />
            <SelectMultiple
              appearance="button"
              value={store.searchRepositoryIds}
              onChange={(ids: string[]) => store.setSearchRepositoryIds(ids)}
              placeholder={t('workspaces.search.allRepositories')}
              options={store.repositoryRows.map((r) => ({ value: r.repository.repository_id, text: r.repository.name }))}
              className="_workspaces-search-repositories"
            />
            <Select
              appearance="button"
              value={String(store.searchLimit)}
              onChange={(v) => store.setSearchLimit(Number(v))}
              options={['10', '20', '50', '100'].map((n) => ({ value: n, text: t('workspaces.search.limit', { n }) }))}
            />
            <Button
              type="primary"
              disabled={!store.searchQuery.trim() || store.searching}
              onClick={() => void store.runSearch()}
            >
              {store.searching ? t('workspaces.search.running') : t('workspaces.search.run')}
            </Button>
            {(result || store.searchError) && (
              <Button type="weak" onClick={store.clearSearch}>{t('workspaces.search.clear')}</Button>
            )}
          </div>

          {/* 请求失败 ≠ 无匹配 ≠ 部分失败：三种状态分开表达 */}
          {store.searchError && (
            <StatusTip status="error" errorText={t('workspaces.search.requestFailed', { message: store.searchError })} />
          )}

          {result && (
            <div className="_workspaces-search-result">
              <div className="_workspaces-search-stats">
                <Text theme="label">
                  {t('workspaces.search.stats', {
                    repositories: result.stats.selected_repository_count,
                    wikis: result.stats.unique_wiki_count,
                    searched: result.stats.searched_wiki_count,
                    returned: result.stats.returned_count,
                  })}
                </Text>
                {result.stats.partial && (
                  <Tag theme="warning" variant="soft" size="sm">{t('workspaces.search.partial')}</Tag>
                )}
              </div>

              {/* 路由退化不是"没有结果"，而是"服务端没判断出该查哪"——必须区分开说。 */}
              {result.stats.routing_fallback && (
                <Text theme="warning">{t('workspaces.search.routingFallback')}</Text>
              )}

              {result.failures.length > 0 && (
                <div className="_workspaces-failures">
                  <Text theme="warning">{t('workspaces.search.failuresTitle')}</Text>
                  <ul>
                    {result.failures.map((f, i) => (
                      <li key={`${f.repository_id}-${f.asset_id}-${i}`}>
                        {f.repository_name} · {f.asset_id} —{' '}
                        {t(`workspaces.search.failure.${f.reason}`)}
                        {f.status ? `（${f.status}）` : ''}
                        {f.message ? `：${f.message}` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {result.results.length === 0 ? (
                <StatusTip status="empty" emptyText={t('workspaces.search.noMatch')} />
              ) : (
                <>
                  <Segment
                    value={resultView}
                    onChange={(v) => setResultView(v as ResultView)}
                    options={[
                      { value: 'global', text: t('workspaces.search.view.global') },
                      { value: 'grouped', text: t('workspaces.search.view.grouped') },
                    ]}
                  />
                  {resultView === 'global' ? (
                    <div className="_workspaces-evidence-list">
                      {result.results.map((ev, i) => renderEvidence(ev, i))}
                    </div>
                  ) : (
                    <div className="_workspaces-evidence-groups">
                      {result.groups.map((g) => (
                        <div className="_workspaces-evidence-group" key={g.repository_id}>
                          <h4>
                            {g.repository_name}
                            <Text theme="label"> · {t('workspaces.search.groupCount', { count: g.result_count })}</Text>
                          </h4>
                          {g.result_indexes.map((idx) => renderEvidence(result.results[idx], idx))}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </Card.Body>
      </Card>

      {/* ── 项目列表 ── */}
      <Card className="_asset-workspaces-content-card">
        <Card.Body>
          <Table.ActionPanel>
            <Justify
              left={<h3 className="_workspaces-section-title">{t('workspaces.detail.repositories')}</h3>}
              right={
                addableRepositories.length > 0 ? (
                  <div className="_workspaces-actions">
                    <Select
                      appearance="button"
                      value={addExistingId}
                      onChange={setAddExistingId}
                      placeholder={t('workspaces.detail.addExisting')}
                      options={addableRepositories.map((p) => ({ value: p.repository_id, text: p.name }))}
                    />
                    <Button
                      disabled={!addExistingId}
                      onClick={async () => {
                        try {
                          await store.addExistingRepository(addExistingId);
                          setAddExistingId('');
                        } catch (err) {
                          tea.notify.error(err);
                        }
                      }}
                    >
                      {t('workspaces.detail.action.add')}
                    </Button>
                  </div>
                ) : undefined
              }
            />
          </Table.ActionPanel>
          {store.detailLoading ? (
            <StatusTip status="loading" loadingText={t('workspaces.loading')} />
          ) : store.repositoryRows.length === 0 ? (
            <StatusTip status="empty" emptyText={t('workspaces.detail.emptyRepositories')} />
          ) : (
            <Table
              records={store.repositoryRows}
              recordKey={(row: RepositoryRow) => row.repository.repository_id}
              columns={repositoryColumns}
            />
          )}
        </Card.Body>
      </Card>

      {showCreateRepository && (
        <Modal visible caption={t('workspaces.detail.action.newRepository')} onClose={() => setShowCreateRepository(false)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('workspaces.form.name')} required>
                <Input value={projName} onChange={setProjName} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.description')}>
                <Input multiline value={projDesc} onChange={setProjDesc} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.repositoryUrls')}>
                <Input multiline value={projRepos} onChange={setProjRepos} placeholder={t('workspaces.form.listPlaceholder')} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.tags')}>
                <Input value={projTags} onChange={setProjTags} placeholder={t('workspaces.form.listPlaceholder')} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.visibility')}>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={projVisibility}
                  onChange={(v) => setProjVisibility(v as AssetVisibility)}
                  options={VISIBILITIES.map((v) => ({ value: v, text: t(`workspaces.visibility.${v}`) }))}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={!projName.trim() || submitting} onClick={() => void submitCreateRepository()}>
              {submitting ? t('workspaces.form.submitting') : t('workspaces.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setShowCreateRepository(false)}>{t('workspaces.form.cancel')}</Button>
          </Modal.Footer>
        </Modal>
      )}

      {editingRepository && (
        <Modal visible caption={t('workspaces.detail.action.editRepository')} onClose={() => setEditingRepository(null)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('workspaces.form.name')} required>
                <Input value={projName} onChange={setProjName} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.description')}>
                <Input multiline value={projDesc} onChange={setProjDesc} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.repositoryUrls')}>
                <Input multiline value={projRepos} onChange={setProjRepos} placeholder={t('workspaces.form.listPlaceholder')} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.tags')}>
                <Input value={projTags} onChange={setProjTags} placeholder={t('workspaces.form.listPlaceholder')} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.visibility')}>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={projVisibility}
                  onChange={(v) => setProjVisibility(v as AssetVisibility)}
                  options={VISIBILITIES.map((v) => ({ value: v, text: t(`workspaces.visibility.${v}`) }))}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={!projName.trim() || submitting} onClick={() => void submitEditRepository()}>
              {submitting ? t('workspaces.form.submitting') : t('workspaces.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setEditingRepository(null)}>{t('workspaces.form.cancel')}</Button>
          </Modal.Footer>
        </Modal>
      )}

      {bindTarget && (
        <Modal visible caption={t('workspaces.detail.action.bindWiki')} onClose={() => setBindTarget(null)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('workspaces.detail.bindWikiFor')}>
                <Text>{bindTarget.repository.name}</Text>
              </Form.Item>
              <Form.Item label={t('workspaces.detail.selectWiki')} required>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={bindWikiId}
                  onChange={setBindWikiId}
                  placeholder={t('workspaces.detail.selectWikiPlaceholder')}
                  options={store.teamWikis
                    .filter((w) => !bindTarget.wikiIds.includes(w.wiki_id))
                    .map((w) => ({ value: w.wiki_id, text: `${w.name}（${w.status}）` }))}
                />
              </Form.Item>
              <Text theme="label">{t('workspaces.detail.bindWikiHint')}</Text>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={!bindWikiId || submitting} onClick={() => void submitBindWiki()}>
              {submitting ? t('workspaces.form.submitting') : t('workspaces.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setBindTarget(null)}>{t('workspaces.form.cancel')}</Button>
          </Modal.Footer>
        </Modal>
      )}

      {pagePreview && (
        <Modal visible size="l" caption={pagePreview.title} onClose={() => setPagePreview(null)}>
          <Modal.Body>
            <div className="_workspaces-page-preview">
              <MarkdownView>{pagePreview.body}</MarkdownView>
            </div>
          </Modal.Body>
          <Modal.Footer>
            <Button type="weak" onClick={() => setPagePreview(null)}>{t('workspaces.form.close')}</Button>
          </Modal.Footer>
        </Modal>
      )}
    </div>
  );
}
