/**
 * WorkspacesPanel —— 知识工作区列表视图（团队资产 / Agent 固定资产两个 tab）。
 * 详情视图在 WorkspaceDetailView；数据与状态全部来自 useWorkspaces。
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
import type { AssetVisibility, WorkspaceDetail } from '@/lib/knowledge-api';
import { tea } from '@/lib/tea-bridge';
import { useWorkspaces, type WorkspaceScopeTab } from './useWorkspaces';
import { WorkspaceDetailView } from './WorkspaceDetailView';
import './workspaces-panel.css';

const VISIBILITIES: AssetVisibility[] = ['team', 'private', 'restricted', 'agent', 'task'];

export default function WorkspacesPanel() {
  const { t } = useTranslation();
  const store = useWorkspaces();
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newVisibility, setNewVisibility] = useState<AssetVisibility>('team');
  const [submitting, setSubmitting] = useState(false);
  const [editing, setEditing] = useState<WorkspaceDetail | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editVisibility, setEditVisibility] = useState<AssetVisibility>('team');

  if (store.subView === 'detail') {
    return <WorkspaceDetailView store={store} />;
  }

  const stats = {
    total: store.workspaces.length,
    repositories: store.workspaces.reduce((n, c) => n + (c.repository_count ?? 0), 0),
  };

  async function submitCreate(): Promise<void> {
    if (!newName.trim()) return;
    setSubmitting(true);
    try {
      await store.createWorkspace({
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
      await store.updateWorkspace(editing.workspace_id, {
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
      header: t('workspaces.column.name'),
      render: (row: WorkspaceDetail) => (
        <div className="_workspaces-name-cell">
          <Button type="link" onClick={() => void store.openDetail(row.workspace_id)}>
            {row.name}
          </Button>
          <Text theme="label" className="_workspaces-id">
            {row.workspace_id}
          </Text>
        </div>
      ),
    },
    {
      key: 'description',
      header: t('workspaces.column.description'),
      render: (row: WorkspaceDetail) => (
        <span className="_workspaces-desc">{row.description || '—'}</span>
      ),
    },
    {
      key: 'repository_count',
      header: t('workspaces.column.repositoryCount'),
      width: 110,
      render: (row: WorkspaceDetail) => (row.repository_count ?? '—'),
    },
    {
      key: 'unique_wiki_count',
      header: t('workspaces.column.wikiCount'),
      width: 100,
      render: (row: WorkspaceDetail) => (row.unique_wiki_count ?? '—'),
    },
    {
      key: 'visibility',
      header: t('workspaces.column.visibility'),
      width: 110,
      render: (row: WorkspaceDetail) => (
        <Tag theme={row.visibility === 'team' ? 'success' : 'default'} variant="soft" size="sm">
          {t(`workspaces.visibility.${row.visibility}`)}
        </Tag>
      ),
    },
    {
      key: 'updated_at',
      header: t('workspaces.column.updatedAt'),
      width: 180,
      render: (row: WorkspaceDetail) =>
        row.updated_at ? new Date(row.updated_at).toLocaleString() : '—',
    },
    {
      key: 'actions',
      header: t('workspaces.column.actions'),
      width: 240,
      render: (row: WorkspaceDetail) => (
        <div className="_workspaces-actions">
          <Button type="link" onClick={() => void store.openDetail(row.workspace_id)}>
            {t('workspaces.action.open')}
          </Button>
          <Button
            type="link"
            onClick={() => store.setAllocateTarget({ workspace_id: row.workspace_id, name: row.name })}
          >
            {t('workspaces.action.allocate')}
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
            {t('workspaces.action.edit')}
          </Button>
          <Button type="link" onClick={() => void store.deleteWorkspace(row.workspace_id, row.name)}>
            {t('workspaces.action.delete')}
          </Button>
        </div>
      ),
    },
  ];

  const fixedColumns = [
    { key: 'name', header: t('workspaces.column.name'), render: (row: { name: string; knowledge_id: string }) => (
      <div className="_workspaces-name-cell">
        <span>{row.name}</span>
        <Text theme="label" className="_workspaces-id">{row.knowledge_id}</Text>
      </div>
    ) },
    { key: 'type', header: t('workspaces.column.type'), width: 140, render: () => (
      <Tag theme="primary" variant="soft" size="sm">{t('workspaces.assetTypeLabel')}</Tag>
    ) },
    { key: 'actions', header: t('workspaces.column.actions'), width: 200, render: (row: { knowledge_id: string; name: string }) => (
      <div className="_workspaces-actions">
        <Button type="link" onClick={() => void store.openDetail(row.knowledge_id)}>
          {t('workspaces.action.open')}
        </Button>
        <Button type="link" onClick={() => void store.unbindFromAgent(row.knowledge_id, row.name)}>
          {t('workspaces.action.unbindAgent')}
        </Button>
      </div>
    ) },
  ];

  return (
    <div className="_asset-workspaces-page">
      <AssetPageHeader
        title={t('workspaces.title')}
        subtitle={
          <Text theme="label">
            {store.activeTeam
              ? t('workspaces.subtitle.team', { name: store.activeTeam.name, count: stats.total })
              : t('workspaces.subtitle.global', { count: stats.total })}
          </Text>
        }
        scope={
          <Segment
            value={store.scopeTab}
            onChange={(v) => store.setScopeTab(v as WorkspaceScopeTab)}
            options={[
              { value: 'team', text: t('workspaces.scope.team') },
              { value: 'fixed', text: t('workspaces.scope.fixed') },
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
              placeholder={t('workspaces.noAgentPlaceholder')}
              options={store.teamAgents.map((a) => ({ value: a.id, text: `${a.name}（${a.id}）` }))}
            />
          ) : undefined
        }
        actions={
          store.scopeTab !== 'fixed' ? (
            <Button type="primary" onClick={() => setShowCreate(true)}>
              {t('workspaces.create')}
            </Button>
          ) : undefined
        }
      />

      <Card className="_asset-workspaces-content-card">
        <Card.Body>
          {store.scopeTab === 'team' ? (
            <>
              <div className="_asset-workspaces-stats">
                <MetricsBoard title={t('workspaces.metrics.total')} value={stats.total} />
                <MetricsBoard title={t('workspaces.metrics.repositories')} value={stats.repositories} />
              </div>
              <Table.ActionPanel>
                <Justify
                  right={
                    <SearchBox
                      value={store.keyword}
                      onChange={store.setKeyword}
                      placeholder={t('workspaces.searchPlaceholder')}
                    />
                  }
                />
              </Table.ActionPanel>
              {store.loading ? (
                <StatusTip status="loading" loadingText={t('workspaces.loading')} />
              ) : store.filteredWorkspaces.length === 0 ? (
                <StatusTip
                  status="empty"
                  emptyText={
                    <div className="_workspaces-empty">
                      <p>{t('workspaces.empty.title')}</p>
                      <p className="_workspaces-empty-desc">{t('workspaces.empty.desc')}</p>
                    </div>
                  }
                />
              ) : (
                <Table records={store.filteredWorkspaces} recordKey="workspace_id" columns={teamColumns} />
              )}
            </>
          ) : (
            <>
              {store.teamAgents.length === 0 ? (
                <StatusTip status="empty" emptyText={t('workspaces.fixed.noAgent')} />
              ) : store.fixedLoading ? (
                <StatusTip status="loading" loadingText={t('workspaces.loading')} />
              ) : store.fixedItems.length === 0 ? (
                <StatusTip status="empty" emptyText={t('workspaces.fixed.empty')} />
              ) : (
                <Table records={store.fixedItems} recordKey="knowledge_id" columns={fixedColumns} />
              )}
            </>
          )}
        </Card.Body>
      </Card>

      {showCreate && (
        <Modal visible caption={t('workspaces.create')} onClose={() => setShowCreate(false)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('workspaces.form.name')} required>
                <Input value={newName} onChange={setNewName} placeholder={t('workspaces.form.namePlaceholder')} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.description')}>
                <Input
                  multiline
                  value={newDesc}
                  onChange={setNewDesc}
                  placeholder={t('workspaces.form.descriptionPlaceholder')}
                />
              </Form.Item>
              <Form.Item label={t('workspaces.form.visibility')}>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={newVisibility}
                  onChange={(v) => setNewVisibility(v as AssetVisibility)}
                  options={VISIBILITIES.map((v) => ({ value: v, text: t(`workspaces.visibility.${v}`) }))}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={!newName.trim() || submitting} onClick={() => void submitCreate()}>
              {submitting ? t('workspaces.form.submitting') : t('workspaces.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setShowCreate(false)}>
              {t('workspaces.form.cancel')}
            </Button>
          </Modal.Footer>
        </Modal>
      )}

      {editing && (
        <Modal visible caption={t('workspaces.action.edit')} onClose={() => setEditing(null)}>
          <Modal.Body>
            <Form>
              <Form.Item label={t('workspaces.form.name')} required>
                <Input value={editName} onChange={setEditName} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.description')}>
                <Input multiline value={editDesc} onChange={setEditDesc} />
              </Form.Item>
              <Form.Item label={t('workspaces.form.visibility')}>
                <Select
                  appearance="button"
                  matchButtonWidth
                  value={editVisibility}
                  onChange={(v) => setEditVisibility(v as AssetVisibility)}
                  options={VISIBILITIES.map((v) => ({ value: v, text: t(`workspaces.visibility.${v}`) }))}
                />
              </Form.Item>
            </Form>
          </Modal.Body>
          <Modal.Footer>
            <Button type="primary" disabled={submitting} onClick={() => void submitEdit()}>
              {submitting ? t('workspaces.form.submitting') : t('workspaces.form.submit')}
            </Button>
            <Button type="weak" onClick={() => setEditing(null)}>
              {t('workspaces.form.cancel')}
            </Button>
          </Modal.Footer>
        </Modal>
      )}

      {store.allocateTarget && (
        <AllocateAssetDialog
          assetType="workspace"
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
