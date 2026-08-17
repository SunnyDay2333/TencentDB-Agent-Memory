/**
 * CollectionsPanel —— 项目知识集列表视图（团队资产 / Agent 固定资产两个 tab）。
 * 详情视图在 CollectionDetailView；数据与状态全部来自 useProjectCollections。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Card,
  Form,
  Input,
  Justify,
  MetricsBoard,
  Modal,
  SearchBox,
  Segment,
  Select,
  StatusTip,
  Table,
  Tag,
  Text,
} from 'tea-component';
import AllocateAssetDialog from '@/pages/ResourcePage/components/AllocateAssetDialog';
import { AssetPageHeader } from '@/pages/ResourcePage/components/AssetPageHeader';
import type { AssetVisibility, ProjectCollectionDetail } from '@/lib/knowledge-api';
import { tea } from '@/lib/tea-bridge';
import { useProjectCollections, type CollectionScopeTab } from './useProjectCollections';
import { CollectionDetailView } from './CollectionDetailView';
import './collections-panel.css';

const VISIBILITIES: AssetVisibility[] = ['team', 'private', 'restricted', 'agent', 'task'];

export default function CollectionsPanel() {
  const { t } = useTranslation();
  const store = useProjectCollections();
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newVisibility, setNewVisibility] = useState<AssetVisibility>('team');
  const [submitting, setSubmitting] = useState(false);
  const [editing, setEditing] = useState<ProjectCollectionDetail | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editVisibility, setEditVisibility] = useState<AssetVisibility>('team');

  if (store.subView === 'detail') {
    return <CollectionDetailView store={store} />;
  }

  const stats = {
    total: store.collections.length,
    projects: store.collections.reduce((n, c) => n + (c.project_count ?? 0), 0),
  };

  async function submitCreate(): Promise<void> {
    if (!newName.trim()) return;
    setSubmitting(true);
    try {
      await store.createCollection({
        name: newName.trim(),
        description: newDesc.trim() || undefined,
        visibility: newVisibility,
      });
      setShowCreate(false);
      setNewName('');
      setNewDesc('');
      setNewVisibility('team');
    } catch (err) {
      tea.notify.error(err);
    } finally {
      setSubmitting(false);
    }
  }

  async function submitEdit(): Promise<void> {
    if (!editing) return;
    setSubmitting(true);
    try {
      await store.updateCollection(editing.collection_id, {
        name: editName.trim() || undefined,
        description: editDesc.trim() || null,
        visibility: editVisibility,
      });
      setEditing(null);
    } catch (err) {
      tea.notify.error(err);
    } finally {
      setSubmitting(false);
    }
  }

  const teamColumns = [
    {
      key: 'name',
      header: t('collections.column.name'),
      render: (row: ProjectCollectionDetail) => (
        <div className="_collections-name-cell">
          <Button type="link" onClick={() => void store.openDetail(row.collection_id)}>
            {row.name}
          </Button>
          <Text theme="label" className="_collections-id">
            {row.collection_id}
          </Text>
        </div>
      ),
    },
    {
      key: 'description',
      header: t('collections.column.description'),
      render: (row: ProjectCollectionDetail) => (
        <span className="_collections-desc">{row.description || '—'}</span>
      ),
    },
    {
      key: 'project_count',
      header: t('collections.column.projectCount'),
      width: 110,
      render: (row: ProjectCollectionDetail) => (row.project_count ?? '—'),
    },
    {
      key: 'unique_wiki_count',
      header: t('collections.column.wikiCount'),
      width: 100,
      render: (row: ProjectCollectionDetail) => (row.unique_wiki_count ?? '—'),
    },
    {
      key: 'visibility',
      header: t('collections.column.visibility'),
      width: 110,
      render: (row: ProjectCollectionDetail) => (
        <Tag theme={row.visibility === 'team' ? 'success' : 'default'} variant="soft" size="sm">
          {t(`collections.visibility.${row.visibility}`)}
        </Tag>
      ),
    },
    {
      key: 'updated_at',
      header: t('collections.column.updatedAt'),
      width: 180,
      render: (row: ProjectCollectionDetail) =>
        row.updated_at ? new Date(row.updated_at).toLocaleString() : '—',
    },
    {
      key: 'actions',
      header: t('collections.column.actions'),
      width: 240,
      render: (row: ProjectCollectionDetail) => (
        <div className="_collections-actions">
          <Button type="link" onClick={() => void store.openDetail(row.collection_id)}>
            {t('collections.action.open')}
          </Button>
          <Button
            type="link"
            onClick={() => store.setAllocateTarget({ collection_id: row.collection_id, name: row.name })}
          >
            {t('collections.action.allocate')}
          </Button>
          <Button
            type="link"
            onClick={() => {
              setEditing(row);
              setEditName(row.name);
              setEditDesc(row.description ?? '');
              setEditVisibility(row.visibility);
            }}
          >
            {t('collections.action.edit')}
          </Button>
          <Button type="link" onClick={() => void store.deleteCollection(row.collection_id, row.name)}>
            {t('collections.action.delete')}
          </Button>
        </div>
      ),
    },
  ];

  const fixedColumns = [
    { key: 'name', header: t('collections.column.name'), render: (row: { name: string; knowledge_id: string }) => (
      <div className="_collections-name-cell">
        <span>{row.name}</span>
        <Text theme="label" className="_collections-id">{row.knowledge_id}</Text>
      </div>
    ) },
    { key: 'type', header: t('collections.column.type'), width: 140, render: () => (
      <Tag theme="primary" variant="soft" size="sm">{t('collections.assetTypeLabel')}</Tag>
    ) },
    { key: 'actions', header: t('collections.column.actions'), width: 200, render: (row: { knowledge_id: string; name: string }) => (
      <div className="_collections-actions">
        <Button type="link" onClick={() => void store.openDetail(row.knowledge_id)}>
          {t('collections.action.open')}
        </Button>
        <Button type="link" onClick={() => void store.unbindFromAgent(row.knowledge_id, row.name)}>
          {t('collections.action.unbindAgent')}
        </Button>
      </div>
    ) },
  ];

  return (
    <div className="_asset-collections-page">
      <AssetPageHeader
        title={t('collections.title')}
        subtitle={
          <Text theme="label">
            {store.activeTeam
              ? t('collections.subtitle.team', { name: store.activeTeam.name, count: stats.total })
              : t('collections.subtitle.global', { count: stats.total })}
          </Text>
        }
        scope={
          <Segment
            value={store.scopeTab}
            onChange={(v) => store.setScopeTab(v as CollectionScopeTab)}
            options={[
              { value: 'team', text: t('collections.scope.team') },
              { value: 'fixed', text: t('collections.scope.fixed') },
            ]}
          />
        }
        agent={
          store.scopeTab === 'fixed' ? (
            <Select
              appearance="button"
              matchButtonWidth
              value={store.agentFilter}
              onChange={store.setAgentFilter}
              disabled={store.teamAgents.length === 0}
              placeholder={t('collections.noAgentPlaceholder')}
              options={store.teamAgents.map((a) => ({ value: a.id, text: `${a.name}（${a.id}）` }))}
            />
          ) : undefined
        }
        actions={
          store.scopeTab !== 'fixed' ? (
            <Button type="primary" onClick={() => setShowCreate(true)}>
              {t('collections.create')}
            </Button>
          ) : undefined
        }
      />

      <Card className="_asset-collections-content-card">
        <Card.Body>
          {store.scopeTab === 'team' ? (
            <>
              <div className="_asset-collections-stats">
                <MetricsBoard title={t('collections.metrics.total')} value={stats.total} />
                <MetricsBoard title={t('collections.metrics.projects')} value={stats.projects} />
              </div>
              <Table.ActionPanel>
                <Justify
                  right={
                    <SearchBox
                      value={store.keyword}
                      onChange={store.setKeyword}
                      placeholder={t('collections.searchPlaceholder')}
                    />
                  }
                />
              </Table.ActionPanel>
              {store.loading ? (
                <StatusTip status="loading" loadingText={t('collections.loading')} />
              ) : store.filteredCollections.length === 0 ? (
                <StatusTip
                  status="empty"
                  emptyText={
                    <div className="_collections-empty">
                      <p>{t('collections.empty.title')}</p>
                      <p className="_collections-empty-desc">{t('collections.empty.desc')}</p>
                    </div>
                  }
                />
              ) : (
                <Table records={store.filteredCollections} recordKey="collection_id" columns={teamColumns} />
              )}
            </>
          ) : (
            <>
              {store.teamAgents.length === 0 ? (
                <StatusTip status="empty" emptyText={t('collections.fixed.noAgent')} />
              ) : store.fixedLoading ? (
                <StatusTip status="loading" loadingText={t('collections.loading')} />
              ) : store.fixedItems.length === 0 ? (
                <StatusTip status="empty" emptyText={t('collections.fixed.empty')} />
              ) : (
                <Table records={store.fixedItems} recordKey="knowledge_id" columns={fixedColumns} />
              )}
            </>
          )}
        </Card.Body>
      </Card>

      {showCreate && (
        <Modal visible caption={t('collections.create')} onClose={() => setShowCreate(false)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('collections.form.name')} required>
                <Input value={newName} onChange={setNewName} placeholder={t('collections.form.namePlaceholder')} />
              </Form.Item>
              <Form.Item label={t('collections.form.description')}>
                <Input
                  multiline
                  value={newDesc}
                  onChange={setNewDesc}
                  placeholder={t('collections.form.descriptionPlaceholder')}
                />
              </Form.Item>
              <Form.Item label={t('collections.form.visibility')}>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={newVisibility}
                  onChange={(v) => setNewVisibility(v as AssetVisibility)}
                  options={VISIBILITIES.map((v) => ({ value: v, text: t(`collections.visibility.${v}`) }))}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={!newName.trim() || submitting} onClick={() => void submitCreate()}>
              {submitting ? t('collections.form.submitting') : t('collections.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setShowCreate(false)}>
              {t('collections.form.cancel')}
            </Button>
          </Modal.Footer>
        </Modal>
      )}

      {editing && (
        <Modal visible caption={t('collections.action.edit')} onClose={() => setEditing(null)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('collections.form.name')} required>
                <Input value={editName} onChange={setEditName} />
              </Form.Item>
              <Form.Item label={t('collections.form.description')}>
                <Input multiline value={editDesc} onChange={setEditDesc} />
              </Form.Item>
              <Form.Item label={t('collections.form.visibility')}>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={editVisibility}
                  onChange={(v) => setEditVisibility(v as AssetVisibility)}
                  options={VISIBILITIES.map((v) => ({ value: v, text: t(`collections.visibility.${v}`) }))}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={submitting} onClick={() => void submitEdit()}>
              {submitting ? t('collections.form.submitting') : t('collections.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setEditing(null)}>
              {t('collections.form.cancel')}
            </Button>
          </Modal.Footer>
        </Modal>
      )}

      {store.allocateTarget && (
        <AllocateAssetDialog
          assetType="project_collection"
          assetLabel={store.allocateTarget.name}
          agents={store.teamAgents}
          team={store.activeTeam ?? null}
          onClose={() => store.setAllocateTarget(null)}
          onAllocate={store.allocate}
        />
      )}
    </div>
  );
}
