import { t } from '@data-governor/ui/locale';
import { Fragment, useCallback, useEffect, useState } from 'react';
import type { DatasetProfile, DatasetVersion, QueryInput, QueryResult } from '@data-governor/protocol';
import type { WorkspaceContents } from '@data-governor/protocol/studio';
import { request, routes, studioRoutes } from '@/api';
import { ResourceLink } from '@/navigation';
import type { Location } from '@/navigation';
import { cn } from '@/lib/utils';
import { datasetLink } from '@/workspace';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Icon } from './icons';
import { Busy, DataTable, EmptyState, ErrorNotice, PageHeading, Panel, formatDate, formatNumber } from './studio-ui';
import { ImportButton } from './sources';

export function DatasetIndex({ groups, onImport }: { groups: DatasetVersion[][]; onImport(): void }) {
  return <>
    <PageHeading title={t('数据目录')} description={t('查看数据集与已提交的版本。')} actions={<ImportButton onClick={onImport} />} />
    <Panel title={t('数据集')}>
      {groups.length ? <DataTable columns={[t('数据集'), t('当前版本'), t('更新于'), t('格式')]} rowKeys={groups.map(([version]) => version.id)}
        rows={groups.map(([version]) => [
          <ResourceLink className="text-link" to={datasetLink(version)}>{version.name}</ResourceLink>,
          <Badge variant="secondary" className="status-good">v{version.version}</Badge>, formatDate(version.createdAt), 'Parquet',
        ])} /> : <EmptyState title={t('工作区里还没有数据')} description={t('导入 Parquet 后即可查看列、示例数据与 Profile。')} />}
    </Panel>
  </>;
}

function useDetails<T>(load: () => Promise<T>) {
  const [state, setState] = useState<{ data?: T; error?: unknown }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setState({});
    void load().then(data => { if (active) setState({ data }); }, error => { if (active) setState({ error }); });
    return () => { active = false; };
  }, [load, attempt]);
  return { ...state, retry: () => setAttempt(count => count + 1) };
}

const pageSize = 20;

function DatasetRows({ workspacePath, version, schemaOnly }: {
  workspacePath: string; version: DatasetVersion; schemaOnly: boolean;
}) {
  const [pageOffset, setPageOffset] = useState(0);
  const { datasetId, id: versionId } = version;
  const load = useCallback(() => {
    const input: Omit<QueryInput, 'parameters'> = {
      workspacePath, datasetId, versionId, limit: schemaOnly ? 1 : pageSize, offset: pageOffset,
      sql: schemaOnly ? 'SELECT * FROM data LIMIT 0' : 'SELECT * FROM data',
    };
    return request<QueryResult>(routes.executeQuery, input);
  }, [workspacePath, datasetId, versionId, schemaOnly, pageOffset]);
  const { data, error, retry } = useDetails(load);
  if (error) return <ErrorNotice error={error} action={<Button variant="outline" size="sm" onClick={retry}>{t('重试')}</Button>} />;
  if (schemaOnly) return data ? <DataTable columns={[t('字段'), t('类型')]}
    rows={data.columns.map(column => [<code>{column.name}</code>, <code>{column.type}</code>])} /> : <Busy />;

  const hasLoadedPage = data?.offset === pageOffset;
  return <>
    <div className="sample-toolbar">
      <span><Icon name="table" /><strong>{t('示例数据')}</strong></span><span><Badge variant="secondary">{t('版本 v')}{version.version}</Badge><small>Parquet</small></span>
    </div>
    {hasLoadedPage ? <DataTable columns={data.columns.map(column => <code title={column.type}>{column.name}</code>)}
      rows={data.rows.map(row => row.map(value => value === null ? <span className="muted">NULL</span>
        : <code>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</code>))} /> : <Busy />}
    <div className="pagination">
      <span role="status">{hasLoadedPage && (data.rows.length ? t('第 {0}–{1} 行', formatNumber(pageOffset + 1), formatNumber(pageOffset + data.rows.length)) : t('没有数据'))}</span>
      <div className="actions">
        <Button variant="outline" size="icon-sm" aria-label={t('上一页')} disabled={pageOffset === 0 || !hasLoadedPage}
          onClick={() => setPageOffset(value => Math.max(0, value - pageSize))}><Icon name="chevron-left" /></Button>
        <Button variant="outline" size="icon-sm" aria-label={t('下一页')} disabled={!hasLoadedPage || !data?.hasMore}
          onClick={() => setPageOffset(value => value + pageSize)}><Icon name="chevron-right" /></Button>
      </div>
    </div>
  </>;
}

function Profile({ workspacePath, datasetId, versionId }: { workspacePath: string; datasetId: string; versionId: string }) {
  const load = useCallback(() => request<DatasetProfile>(studioRoutes.profile, { workspacePath, datasetId, versionId }), [workspacePath, datasetId, versionId]);
  const { data, error, retry } = useDetails(load);
  if (error) return <ErrorNotice error={error} action={<Button variant="outline" size="sm" onClick={retry}>{t('重试')}</Button>} />;
  if (!data) return <Busy>{t('正在分析数据列…')}</Busy>;
  return <>
    <dl className="profile-summary">
      <div><dt>{t('数据行数')}</dt><dd>{formatNumber(data.rowCount)}</dd></div>
      <div><dt>{t('字段数')}</dt><dd>{formatNumber(data.columns.length)}</dd></div>
      <div><dt>{t('存在缺失的字段')}</dt><dd>{formatNumber(data.columns.filter(column => column.missing > 0).length)}</dd></div>
    </dl>
    <DataTable columns={[t('字段'), t('类型'), t('缺失值'), t('缺失率'), t('不同值')]} rows={data.columns.map(column => [
      <code>{column.name}</code>, <code>{column.type}</code>,
      formatNumber(column.missing), data.rowCount ? <span className="missing-rate">
        <meter aria-hidden="true" min={0} max={data.rowCount} value={column.missing} />
        {(100 * column.missing / data.rowCount).toFixed(2)}%
      </span> : '—',
      formatNumber(column.distinct),
    ])} />
  </>;
}

export function DatasetPage({ location, groups, data, onImport }: {
  location: Location; groups: DatasetVersion[][]; data: WorkspaceContents; onImport(): void;
}) {
  if (!location.resourceId && !location.versionId) return <DatasetIndex groups={groups} onImport={onImport} />;
  const versions = location.resourceId ? groups.find(([latest]) => latest.datasetId === location.resourceId)
    : groups.find(group => group.some(item => item.id === location.versionId));
  const version = location.versionId ? versions?.find(item => item.id === location.versionId) : versions?.[0];
  if (!version || !versions) return <EmptyState title={t('找不到请求的数据版本')} description={t('请从目录选择一个可用的数据集版本。')}
    action={<ResourceLink className="text-link" to={{ view: 'datasets' }}>{t('返回数据目录')}</ResourceLink>} />;
  return <SelectedDataset key={version.id} version={version} versions={versions} data={data} />;
}

function SelectedDataset({ version, versions, data }: { version: DatasetVersion; versions: DatasetVersion[]; data: WorkspaceContents }) {
  const run = data.runs.find(item => item.output?.id === version.id);
  const asset = data.imports.find(item => item.version.id === version.id);
  const workspacePath = data.workspace.path;
  const latest = versions[0];
  const tabs = [['overview', t('概览')], ['schema', t('列')], ['preview', t('示例数据')], ['profile', 'Profile'],
    ['quality', t('质量规则')], ['versions', t('版本')], ['lineage', t('血缘')]];

  return <>
    <nav className="object-path" aria-label={t('当前位置')}>
      <Icon name="database" /><ResourceLink to={{ view: 'datasets' }}>{t('数据目录')}</ResourceLink>
      <Icon name="chevron-right" /><strong aria-current="page">{version.name}</strong>
    </nav>
    <div className="dataset-heading">
      <PageHeading title={version.name} description={<>{t('已提交版本 v')}{version.version} · Parquet</>}
        actions={<ResourceLink className={cn(buttonVariants({ variant: 'outline' }))}
          to={{ view: 'queries', resourceId: version.datasetId, versionId: version.id }}>
          <Icon name="code" data-icon="inline-start" />{t('在 SQL 编辑器打开')}
        </ResourceLink>} />
    </div>
    <Tabs defaultValue="overview" className="dataset-tabs">
      <TabsList variant="line" aria-label={t('数据集视图')}>
        {tabs.map(([value, label]) => <TabsTrigger key={value} value={value}>{label}</TabsTrigger>)}
      </TabsList>
      <TabsContent value="overview" className="table-detail">
        <h2>{t('表信息')}</h2>
        <dl>
          <dt>{t('来源')}</dt><dd>{version.sourcePath}</dd>
          <dt>{t('所选版本')}</dt><dd>v{version.version}</dd>
          <dt>{t('当前版本')}</dt><dd><ResourceLink className="text-link" to={datasetLink(latest)}>v{latest.version}</ResourceLink></dd>
          <dt>{t('数据格式')}</dt><dd>Parquet</dd>
          <dt>{t('大小')}</dt><dd>{formatNumber(version.bytes)} {t('字节')}</dd>
          <dt>{t('提交时间')}</dt><dd>{formatDate(version.createdAt)}</dd>
          <dt>{t('数据集 ID')}</dt><dd><code>{version.datasetId}</code></dd>
          <dt>{t('版本 ID')}</dt><dd><code>{version.id}</code></dd>
          <dt>SHA-256</dt><dd><code>{version.sha256}</code></dd>
        </dl>
      </TabsContent>
      <TabsContent value="schema"><DatasetRows workspacePath={workspacePath} version={version} schemaOnly /></TabsContent>
      <TabsContent value="preview"><DatasetRows workspacePath={workspacePath} version={version} schemaOnly={false} /></TabsContent>
      <TabsContent value="profile"><Profile workspacePath={workspacePath} datasetId={version.datasetId} versionId={version.id} /></TabsContent>
      <TabsContent value="quality">{run?.report ? <DataTable columns={[t('规则'), t('严重程度'), t('检查行数'), t('失败行数')]}
        rows={run.report.results.map(result => [<code>{result.ruleId}</code>, result.severity === 'error' ? t('错误') : t('警告'),
          formatNumber(result.checked), formatNumber(result.failed)])} /> : <EmptyState title={t('此版本没有本地质量报告')} />}</TabsContent>
      <TabsContent value="versions"><DataTable columns={[t('版本'), t('来源'), t('提交时间'), t('状态')]} rowKeys={versions.map(item => item.id)}
        rows={versions.map(item => [
          <ResourceLink className="text-link" to={datasetLink(item)} aria-current={item.id === version.id ? 'true' : undefined}>v{item.version}</ResourceLink>,
          item.sourcePath, formatDate(item.createdAt), <Badge variant="secondary" className={item.id === latest.id ? 'status-good' : undefined}>
            {item.id === latest.id ? t('当前版本') : t('历史版本')}
          </Badge>,
        ])} /></TabsContent>
      <TabsContent value="lineage" className="table-detail"><dl>
        {run && <><dt>{t('运行')}</dt><dd><ResourceLink className="text-link" to={{ view: 'runs', resourceId: run.id }}>{run.id}</ResourceLink></dd>
          <dt>{t('治理流程')}</dt><dd><ResourceLink className="text-link" to={{ view: 'pipelines', resourceId: run.pipelineId, revision: run.revision }}>r{run.revision} · {run.pipelineId}</ResourceLink></dd>
          {[{ alias: 'data', ...run.input }, ...run.inputs ?? []].map(source => {
            const input = data.datasets.find(item => item.id === source.versionId);
            return <Fragment key={source.alias}><dt>{t('输入版本 ·')} {source.alias}</dt><dd>{input
              ? <ResourceLink className="text-link" to={datasetLink(input)}>{input.name} · v{input.version}</ResourceLink>
              : source.versionId}</dd></Fragment>;
          })}</>}
        {asset && <><dt>{t('已导入资产')}</dt><dd><ResourceLink className="text-link" to={{ view: 'assets', resourceId: asset.assetId }}>{asset.assetId}</ResourceLink></dd></>}
        {!run && !asset && <><dt>{t('本地 Parquet')}</dt><dd>{version.sourcePath}</dd></>}
        <dt>{t('数据版本')}</dt><dd>{version.name} · v{version.version}</dd>
      </dl></TabsContent>
    </Tabs>
  </>;
}
