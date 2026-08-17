/**
 * CollectionDetailView —— 单个项目知识集详情：项目管理 + Wiki 绑定 + 跨项目检索。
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
  type KnowledgeProjectDetail,
} from '@/lib/knowledge-api';
import { tea } from '@/lib/tea-bridge';
import { MarkdownView } from '@/components/MarkdownView';
import type { ProjectRow, UseProjectCollections } from './useProjectCollections';

type ResultView = 'global' | 'grouped';
const VISIBILITIES: AssetVisibility[] = ['team', 'private', 'restricted', 'agent', 'task'];

export function CollectionDetailView({ store }: { store: UseProjectCollections }) {
  const { t } = useTranslation();
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [projName, setProjName] = useState('');
  const [projDesc, setProjDesc] = useState('');
  const [projRepos, setProjRepos] = useState('');
  const [projTags, setProjTags] = useState('');
  const [projVisibility, setProjVisibility] = useState<AssetVisibility>('team');
  const [editingProject, setEditingProject] = useState<KnowledgeProjectDetail | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [addExistingId, setAddExistingId] = useState('');
  const [bindTarget, setBindTarget] = useState<ProjectRow | null>(null);
  const [bindWikiId, setBindWikiId] = useState('');
  const [resultView, setResultView] = useState<ResultView>('global');
  const [pagePreview, setPagePreview] = useState<{ title: string; body: string } | null>(null);

  const detail = store.detail;

  /** 团队里尚未加入本集合的 Project，供「加入已有项目」下拉。 */
  const addableProjects = useMemo(() => {
    const inCollection = new Set(store.projectRows.map((r) => r.project.project_id));
    return store.teamProjects.filter((p) => !inCollection.has(p.project_id));
  }, [store.projectRows, store.teamProjects]);

  if (!detail) {
    return store.detailLoading ? (
      <StatusTip status="loading" loadingText={t('collections.loading')} />
    ) : (
      <StatusTip status="empty" emptyText={t('collections.detail.missing')} />
    );
  }

  async function submitCreateProject(): Promise<void> {
    if (!projName.trim()) return;
    setSubmitting(true);
    try {
      await store.createProject({
        name: projName.trim(),
        description: projDesc.trim() || undefined,
        repository_urls: projRepos.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
        tags: projTags.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
        visibility: projVisibility,
      });
      setShowCreateProject(false);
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

  function beginEditProject(project: KnowledgeProjectDetail): void {
    setEditingProject(project);
    setProjName(project.name);
    setProjDesc(project.description ?? '');
    setProjRepos(project.repository_urls.join('\n'));
    setProjTags(project.tags.join(', '));
    setProjVisibility(project.visibility);
  }

  async function submitEditProject(): Promise<void> {
    if (!editingProject || !projName.trim()) return;
    setSubmitting(true);
    try {
      await store.updateProject(editingProject.project_id, {
        name: projName.trim(),
        description: projDesc.trim() || null,
        repository_urls: projRepos.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
        tags: projTags.split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
        visibility: projVisibility,
      });
      setEditingProject(null);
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
      await store.bindWiki(bindTarget.project.project_id, bindWikiId);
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
        title: `${ev.project_name} · ${ev.title}`,
        body: page.content || t('collections.search.pageMissing'),
      });
    } catch (err) {
      tea.notify.error(err);
    }
  }

  const projectColumns = [
    {
      key: 'name',
      header: t('collections.detail.column.project'),
      render: (row: ProjectRow) => (
        <div className="_collections-name-cell">
          <span>{row.project.name}</span>
          <Text theme="label" className="_collections-id">{row.project.project_id}</Text>
        </div>
      ),
    },
    {
      key: 'wikis',
      header: t('collections.detail.column.wikis'),
      render: (row: ProjectRow) =>
        row.wikiIds.length === 0 ? (
          <Text theme="label">{t('collections.detail.noWiki')}</Text>
        ) : (
          <div className="_collections-wiki-tags">
            {row.wikiIds.map((id) => {
              const wiki = row.wikis.find((w) => w.wiki_id === id);
              return (
                <Tag key={id} theme={wiki?.status === 'ready' ? 'success' : 'warning'} variant="soft" size="sm">
                  {wiki?.name ?? id}
                  <Button
                    type="link"
                    className="_collections-tag-remove"
                    onClick={() => void store.unbindWiki(row.project.project_id, id, wiki?.name ?? id)}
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
      header: t('collections.detail.column.meta'),
      render: (row: ProjectRow) => (
        <div className="_collections-meta">
          {row.project.repository_urls.length > 0 && (
            <Text theme="label" className="_collections-repo">{row.project.repository_urls.join(', ')}</Text>
          )}
          {row.project.tags.length > 0 && (
            <div className="_collections-wiki-tags">
              {row.project.tags.map((tag) => (
                <Tag key={tag} variant="soft" size="sm">{tag}</Tag>
              ))}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'actions',
      header: t('collections.column.actions'),
      width: 260,
      render: (row: ProjectRow) => (
        <div className="_collections-actions">
          <Button type="link" onClick={() => beginEditProject(row.project)}>
            {t('collections.action.edit')}
          </Button>
          <Button type="link" onClick={() => { setBindTarget(row); setBindWikiId(''); }}>
            {t('collections.detail.action.bindWiki')}
          </Button>
          <Button
            type="link"
            onClick={() => void store.removeProjectFromCollection(row.project.project_id, row.project.name)}
          >
            {t('collections.detail.action.remove')}
          </Button>
          <Button type="link" onClick={() => void store.deleteProject(row.project.project_id, row.project.name)}>
            {t('collections.action.delete')}
          </Button>
        </div>
      ),
    },
  ];

  const result = store.searchResult;

  function renderEvidence(ev: KnowledgeEvidence, index: number) {
    return (
      <div className="_collections-evidence" key={`${ev.project_id}-${ev.asset_id}-${ev.location}-${index}`}>
        <div className="_collections-evidence-head">
          <Tag theme="primary" variant="soft" size="sm">{ev.project_name}</Tag>
          <Button type="link" onClick={() => void openEvidence(ev)}>{ev.title}</Button>
          <Text theme="label" className="_collections-evidence-loc">{ev.location}</Text>
        </div>
        <div className="_collections-evidence-snippet">{ev.snippet}</div>
        <div className="_collections-evidence-scores">
          <Text theme="label">
            {t('collections.search.scores', {
              rank: ev.local_rank,
              raw: ev.raw_score === null ? '—' : ev.raw_score.toFixed(4),
              fusion: ev.fusion_score.toFixed(6),
            })}
          </Text>
          <Text theme="label" className="_collections-evidence-wiki">
            {String(ev.metadata.wiki_name ?? ev.asset_id)}
          </Text>
        </div>
      </div>
    );
  }

  return (
    <div className="_asset-collections-page">
      <Card className="_asset-page-header">
        <Card.Body>
          <Justify
            left={
              <div>
                <Button type="link" onClick={store.backToList}>← {t('collections.detail.back')}</Button>
                <h2 className="_asset-page-header-title">{detail.name}</h2>
                <Text theme="label">{detail.description || t('collections.detail.noDescription')}</Text>
                <div className="_collections-detail-meta">
                  <Text theme="label">{detail.collection_id}</Text>
                  <Tag variant="soft" size="sm">{t(`collections.visibility.${detail.visibility}`)}</Tag>
                  <Text theme="label">{t('collections.detail.projectCount', { count: detail.project_count })}</Text>
                </div>
              </div>
            }
            right={
              <div className="_collections-actions">
                <Button
                  onClick={() => store.setAllocateTarget({ collection_id: detail.collection_id, name: detail.name })}
                >
                  {t('collections.action.allocate')}
                </Button>
                <Button type="primary" onClick={() => setShowCreateProject(true)}>
                  {t('collections.detail.action.newProject')}
                </Button>
              </div>
            }
          />
        </Card.Body>
      </Card>

      {/* ── 跨项目检索 ── */}
      <Card className="_asset-collections-content-card">
        <Card.Body>
          <h3 className="_collections-section-title">{t('collections.search.title')}</h3>
          <Text theme="label" className="_collections-section-desc">{t('collections.search.desc')}</Text>
          <div className="_collections-search-bar">
            <Input
              value={store.searchQuery}
              onChange={store.setSearchQuery}
              placeholder={t('collections.search.placeholder')}
              className="_collections-search-input"
            />
            <SelectMultiple
              appearance="button"
              value={store.searchProjectIds}
              onChange={(ids: string[]) => store.setSearchProjectIds(ids)}
              placeholder={t('collections.search.allProjects')}
              options={store.projectRows.map((r) => ({ value: r.project.project_id, text: r.project.name }))}
              className="_collections-search-projects"
            />
            <Select
              appearance="button"
              value={String(store.searchLimit)}
              onChange={(v) => store.setSearchLimit(Number(v))}
              options={['10', '20', '50', '100'].map((n) => ({ value: n, text: t('collections.search.limit', { n }) }))}
            />
            <Button
              type="primary"
              disabled={!store.searchQuery.trim() || store.searching}
              onClick={() => void store.runSearch()}
            >
              {store.searching ? t('collections.search.running') : t('collections.search.run')}
            </Button>
            {(result || store.searchError) && (
              <Button type="weak" onClick={store.clearSearch}>{t('collections.search.clear')}</Button>
            )}
          </div>

          {/* 请求失败 ≠ 无匹配 ≠ 部分失败：三种状态分开表达 */}
          {store.searchError && (
            <StatusTip status="error" errorText={t('collections.search.requestFailed', { message: store.searchError })} />
          )}

          {result && (
            <div className="_collections-search-result">
              <div className="_collections-search-stats">
                <Text theme="label">
                  {t('collections.search.stats', {
                    projects: result.stats.project_count,
                    wikis: result.stats.unique_wiki_count,
                    searched: result.stats.searched_wiki_count,
                    returned: result.stats.returned_count,
                  })}
                </Text>
                {result.stats.partial && (
                  <Tag theme="warning" variant="soft" size="sm">{t('collections.search.partial')}</Tag>
                )}
              </div>

              {result.failures.length > 0 && (
                <div className="_collections-failures">
                  <Text theme="warning">{t('collections.search.failuresTitle')}</Text>
                  <ul>
                    {result.failures.map((f, i) => (
                      <li key={`${f.project_id}-${f.asset_id}-${i}`}>
                        {f.project_name} · {f.asset_id} —{' '}
                        {t(`collections.search.failure.${f.reason}`)}
                        {f.status ? `（${f.status}）` : ''}
                        {f.message ? `：${f.message}` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {result.results.length === 0 ? (
                <StatusTip status="empty" emptyText={t('collections.search.noMatch')} />
              ) : (
                <>
                  <Segment
                    value={resultView}
                    onChange={(v) => setResultView(v as ResultView)}
                    options={[
                      { value: 'global', text: t('collections.search.view.global') },
                      { value: 'grouped', text: t('collections.search.view.grouped') },
                    ]}
                  />
                  {resultView === 'global' ? (
                    <div className="_collections-evidence-list">
                      {result.results.map((ev, i) => renderEvidence(ev, i))}
                    </div>
                  ) : (
                    <div className="_collections-evidence-groups">
                      {result.groups.map((g) => (
                        <div className="_collections-evidence-group" key={g.project_id}>
                          <h4>
                            {g.project_name}
                            <Text theme="label"> · {t('collections.search.groupCount', { count: g.result_count })}</Text>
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
      <Card className="_asset-collections-content-card">
        <Card.Body>
          <Table.ActionPanel>
            <Justify
              left={<h3 className="_collections-section-title">{t('collections.detail.projects')}</h3>}
              right={
                addableProjects.length > 0 ? (
                  <div className="_collections-actions">
                    <Select
                      appearance="button"
                      value={addExistingId}
                      onChange={setAddExistingId}
                      placeholder={t('collections.detail.addExisting')}
                      options={addableProjects.map((p) => ({ value: p.project_id, text: p.name }))}
                    />
                    <Button
                      disabled={!addExistingId}
                      onClick={async () => {
                        try {
                          await store.addExistingProject(addExistingId);
                          setAddExistingId('');
                        } catch (err) {
                          tea.notify.error(err);
                        }
                      }}
                    >
                      {t('collections.detail.action.add')}
                    </Button>
                  </div>
                ) : undefined
              }
            />
          </Table.ActionPanel>
          {store.detailLoading ? (
            <StatusTip status="loading" loadingText={t('collections.loading')} />
          ) : store.projectRows.length === 0 ? (
            <StatusTip status="empty" emptyText={t('collections.detail.emptyProjects')} />
          ) : (
            <Table
              records={store.projectRows}
              recordKey={(row: ProjectRow) => row.project.project_id}
              columns={projectColumns}
            />
          )}
        </Card.Body>
      </Card>

      {showCreateProject && (
        <Modal visible caption={t('collections.detail.action.newProject')} onClose={() => setShowCreateProject(false)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('collections.form.name')} required>
                <Input value={projName} onChange={setProjName} />
              </Form.Item>
              <Form.Item label={t('collections.form.description')}>
                <Input multiline value={projDesc} onChange={setProjDesc} />
              </Form.Item>
              <Form.Item label={t('collections.form.repositoryUrls')}>
                <Input multiline value={projRepos} onChange={setProjRepos} placeholder={t('collections.form.listPlaceholder')} />
              </Form.Item>
              <Form.Item label={t('collections.form.tags')}>
                <Input value={projTags} onChange={setProjTags} placeholder={t('collections.form.listPlaceholder')} />
              </Form.Item>
              <Form.Item label={t('collections.form.visibility')}>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={projVisibility}
                  onChange={(v) => setProjVisibility(v as AssetVisibility)}
                  options={VISIBILITIES.map((v) => ({ value: v, text: t(`collections.visibility.${v}`) }))}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={!projName.trim() || submitting} onClick={() => void submitCreateProject()}>
              {submitting ? t('collections.form.submitting') : t('collections.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setShowCreateProject(false)}>{t('collections.form.cancel')}</Button>
          </Modal.Footer>
        </Modal>
      )}

      {editingProject && (
        <Modal visible caption={t('collections.detail.action.editProject')} onClose={() => setEditingProject(null)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('collections.form.name')} required>
                <Input value={projName} onChange={setProjName} />
              </Form.Item>
              <Form.Item label={t('collections.form.description')}>
                <Input multiline value={projDesc} onChange={setProjDesc} />
              </Form.Item>
              <Form.Item label={t('collections.form.repositoryUrls')}>
                <Input multiline value={projRepos} onChange={setProjRepos} placeholder={t('collections.form.listPlaceholder')} />
              </Form.Item>
              <Form.Item label={t('collections.form.tags')}>
                <Input value={projTags} onChange={setProjTags} placeholder={t('collections.form.listPlaceholder')} />
              </Form.Item>
              <Form.Item label={t('collections.form.visibility')}>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={projVisibility}
                  onChange={(v) => setProjVisibility(v as AssetVisibility)}
                  options={VISIBILITIES.map((v) => ({ value: v, text: t(`collections.visibility.${v}`) }))}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={!projName.trim() || submitting} onClick={() => void submitEditProject()}>
              {submitting ? t('collections.form.submitting') : t('collections.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setEditingProject(null)}>{t('collections.form.cancel')}</Button>
          </Modal.Footer>
        </Modal>
      )}

      {bindTarget && (
        <Modal visible caption={t('collections.detail.action.bindWiki')} onClose={() => setBindTarget(null)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('collections.detail.bindWikiFor')}>
                <Text>{bindTarget.project.name}</Text>
              </Form.Item>
              <Form.Item label={t('collections.detail.selectWiki')} required>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={bindWikiId}
                  onChange={setBindWikiId}
                  placeholder={t('collections.detail.selectWikiPlaceholder')}
                  options={store.teamWikis
                    .filter((w) => !bindTarget.wikiIds.includes(w.wiki_id))
                    .map((w) => ({ value: w.wiki_id, text: `${w.name}（${w.status}）` }))}
                />
              </Form.Item>
              <Text theme="label">{t('collections.detail.bindWikiHint')}</Text>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={!bindWikiId || submitting} onClick={() => void submitBindWiki()}>
              {submitting ? t('collections.form.submitting') : t('collections.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setBindTarget(null)}>{t('collections.form.cancel')}</Button>
          </Modal.Footer>
        </Modal>
      )}

      {pagePreview && (
        <Modal visible size="l" caption={pagePreview.title} onClose={() => setPagePreview(null)}>
          <Modal.Body>
            <div className="_collections-page-preview">
              <MarkdownView>{pagePreview.body}</MarkdownView>
            </div>
          </Modal.Body>
          <Modal.Footer>
            <Button type="weak" onClick={() => setPagePreview(null)}>{t('collections.form.close')}</Button>
          </Modal.Footer>
        </Modal>
      )}
    </div>
  );
}
