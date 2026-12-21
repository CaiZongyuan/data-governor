import { t } from '@data-governor/ui/locale';
import { Button } from '@ui-sdk/react/button';
import { Input } from '@ui-sdk/react/input';
import { useState } from 'react';
import { assetRightsSchema } from '@data-governor/protocol';
import type { AssetManifest, ImportedAsset, QualityReport, QueryResult, SavedQuery } from '@data-governor/protocol';
import type { AssetRelease } from '@data-governor/protocol/studio';
import { request, studioRoutes } from '../api.ts';
import type { WorkbenchProps } from '../api.ts';
import { inputFacts } from './NamedInputs.tsx';
import {
  Badge, Facts, Feedback, Heading, Loading, Panel, Report, ResultRows, Sheet, Table,
  datasetLabel, referenceLabel, useAction, useResource,
} from './shared.tsx';

interface Verification {
  manifest: AssetManifest;
  local: ImportedAsset;
  report: QualityReport;
  result: QueryResult;
}

export function AssetsPage(props: WorkbenchProps) {
  const { data, workspacePath, resourceId, versionId, revision, navigate, refresh } = props;
  const exportQuery = useResource<SavedQuery>(studioRoutes.getQuery, workspacePath, 'queryId', revision ? resourceId : undefined, revision);
  const [queryKey, setQueryKey] = useState(resourceId && revision ? `${resourceId}:${revision}` : '');
  const [directory, setDirectory] = useState('');
  const [receiving, setReceiving] = useState<ImportedAsset>();
  const [releasing, setReleasing] = useState<AssetRelease>();
  const [verification, setVerification] = useState<Verification>();
  const [reviewing, setReviewing] = useState(false);
  const { act, busy, error, clearError, mounted } = useAction();

  const linkedQuery = exportQuery.value;
  const queries = linkedQuery && !data.queries.some(item => keyOf(item) === keyOf(linkedQuery))
    ? [...data.queries, linkedQuery] : data.queries;
  const selected = queries.find(query => keyOf(query) === queryKey);
  const reportFor = (query: SavedQuery) => data.runs.find(run => run.status === 'succeeded' && run.report?.passed && run.approvedBy &&
    run.output?.datasetId === query.dataset.datasetId && run.output.id === query.dataset.versionId);
  const ready = selected && !selected.inputs?.length ? reportFor(selected) : undefined;
  const assetId = revision ? undefined : resourceId;
  const imported = receiving ?? data.imports.find(item => item.assetId === assetId && (!versionId || item.version.id === versionId));
  const exported = releasing ?? data.exports.find(item => item.manifest.id === assetId && (!versionId || item.manifest.data.id === versionId));

  function importAsset() {
    void act(async () => {
      const asset = await request<ImportedAsset>(studioRoutes.importAsset, { workspacePath, directory: directory.trim() });
      if (mounted.current) {
        if (imported?.assetId !== asset.assetId) setVerification(undefined);
        setReceiving(asset);
      }
      await refresh();
    });
  }

  function verifyAsset(assetId: string) {
    void act(async () => {
      setVerification(undefined);
      const response = await request<Verification>(studioRoutes.verifyAsset, { workspacePath, assetId });
      if (mounted.current) setVerification(response);
    });
  }

  return <>
    <Heading title={t('资产')} description={t('导出固定的数据与查询，或在当前工作区导入并独立复核。')} />
    {assetId && versionId && !imported && !exported && <p role="alert">{t('当前工作区没有此资产的指定版本。')}</p>}
    <Feedback error={error} status={busy ? t('正在处理资产…') : undefined} />
    <Panel title={t('准备交付包')} actions={<Button className="wb-button wb-primary" disabled={!ready || busy} onClick={() => setReviewing(true)}>
      {t('审核并批准导出')}
    </Button>}>
      <div className="wb-body wb-fields">
        {queries.length > 0 && <label className="wb-field">{t('已保存查询')}
          <select value={queryKey} onChange={event => setQueryKey(event.target.value)} disabled={busy}>
            <option value="">{t('选择查询修订')}</option>
            {queryKey && !selected && <option value={queryKey}>{t('指定查询修订')}</option>}
            {queries.map(query => <option key={keyOf(query)} value={keyOf(query)}>
              {query.name} · r{query.revision} · {referenceLabel(data.datasets, query.dataset)}
            </option>)}
          </select>
        </label>}
        {revision && resourceId && !exportQuery.value && !selected && <Loading error={exportQuery.error} retry={exportQuery.retry} />}
        {!queries.length && <p className="wb-help">{t('请先在 SQL 编辑器中保存引用已批准数据版本的查询。')}</p>}
        {selected && !ready && <p className="wb-help" role="status">{selected.inputs?.length
          ? t('交付包只包含一张表。请先通过治理流程生成关联结果，再保存仅引用该获批结果的查询。')
          : t('导出需要绑定通过质量校验并已获批准的数据版本。')}</p>}
        {ready && selected && <Facts facts={[
          [t('数据版本'), ready.output ? <code>{datasetLabel(ready.output)}</code> : referenceLabel(data.datasets, selected.dataset)],
          [t('质量证据'), <Badge tone="good">{t('质量通过 ·')} {ready.report?.results.length} {t('条规则')}</Badge>],
          [t('运行'), <Button className="wb-link" onClick={() => navigate('runs', ready.id)}><code>{ready.id}</code></Button>],
        ]} />}
        {!queries.length && <div><Button className="wb-button" onClick={() => navigate('queries')}>{t('打开 SQL 编辑器')}</Button></div>}
      </div>
    </Panel>
    <Panel title={t('导入与复核')} description={t('在当前工作区导入本地交付包。')}>
      <form className="wb-body wb-inline-form" onSubmit={event => { event.preventDefault(); importAsset(); }}>
        <label className="wb-field">{t('交付包目录')}<Input value={directory} onValueChange={setDirectory} disabled={busy} required /></label>
        <Button type="submit" className="wb-button" disabled={busy || !directory.trim()}>{t('导入交付包')}</Button>
      </form>
    </Panel>
    {data.exports.length > 0 && <Panel title={t('已导出资产')}>
      <Table label={t('已导出资产')} columns={[t('交付包'), t('数据版本'), t('查询修订'), t('批准人')]}>
        {data.exports.map(item => <tr key={item.manifest.id}>
          <th scope="row"><Button className="wb-link" aria-label={t('查看资产 {0}', item.manifest.id)} disabled={busy}
            onClick={() => { setReleasing(item); clearError(); }}><code>{item.manifest.id.slice(0, 8)}</code></Button></th>
          <td>{datasetLabel(item.manifest.data)}</td><td>{item.manifest.query.name} · r{item.manifest.query.revision}</td><td>{item.manifest.approvedBy}</td>
        </tr>)}
      </Table>
    </Panel>}
    {exported && <Panel title={t('已批准的交付包')} actions={<Badge tone="good">{t('已批准')}</Badge>}>
      <div className="wb-body wb-fields">
        <Facts facts={[
          [t('导出目录'), <code>{exported.directory}</code>],
          ...manifestFacts(exported.manifest),
        ]} />
      </div>
      <ManifestEvidence manifest={exported.manifest} />
    </Panel>}
    {data.imports.length > 0 && <Panel title={t('已导入资产')}>
      <Table label={t('已导入资产')} columns={[t('交付包'), t('本地版本'), t('交付查询')]}>
        {data.imports.map(item => <tr key={item.assetId}>
          <th scope="row"><Button className="wb-link" aria-label={t('查看导入资产 {0}', item.assetId)} disabled={busy} onClick={() => {
            if (imported?.assetId !== item.assetId) setVerification(undefined);
            setReceiving(item);
            clearError();
          }}><code>{item.assetId.slice(0, 8)}</code></Button></th>
          <td>{datasetLabel(item.version)}</td><td>{item.query.name} · r{item.query.revision}</td>
        </tr>)}
      </Table>
    </Panel>}
    {imported && <Panel title={t('已导入的交付包')} actions={<div className="wb-actions">
      <Button className="wb-button" disabled={busy} onClick={() => navigate('queries', imported.query.id, undefined, imported.query.revision)}>{t('打开交付查询')}</Button>
      <Button className="wb-button wb-primary" disabled={busy} onClick={() => verifyAsset(imported.assetId)}>{t('重跑查询和检查')}</Button>
    </div>}>
      <div className="wb-body"><Facts facts={[
        [t('交付包'), <code>{imported.assetId}</code>],
        [t('本地数据版本'), datasetLabel(imported.version)],
        [t('交付查询'), `${imported.query.name} · r${imported.query.revision}`],
      ]} /></div>
    </Panel>}
    {verification && <VerificationResult verification={verification} />}
    {reviewing && selected && ready?.report && <ExportSheet workspacePath={workspacePath} query={selected} report={ready.report}
      data={data} onClose={() => setReviewing(false)} onExport={asset => {
        setReleasing(asset);
        setReviewing(false);
      }} refresh={refresh} />}
  </>;
}

function keyOf(query: SavedQuery) {
  return `${query.id}:${query.revision}`;
}

function manifestFacts(manifest: AssetManifest): Parameters<typeof Facts>[0]['facts'] {
  return [
    [t('交付包'), <code>{manifest.id}</code>],
    [t('交付数据版本'), datasetLabel(manifest.data)],
    [t('数据 SHA-256'), <code>{manifest.data.sha256}</code>],
    [t('查询修订'), `${manifest.query.name} · r${manifest.query.revision}`],
    [t('来源运行'), <code>{manifest.lineage.runId} · r{manifest.lineage.revision}</code>],
    ...inputFacts([], manifest.lineage),
    [t('批准人'), manifest.approvedBy],
    [t('数据来源'), manifest.rights.source],
    [t('许可条款'), manifest.rights.license],
    [t('再分发'), t('已授权')],
  ];
}

function ManifestEvidence({ manifest }: { manifest: AssetManifest }) {
  return <>
    <details className="wb-details"><summary>{t('交付包保留的质量报告')}</summary><Report report={manifest.report} /></details>
    <details className="wb-details"><summary>{t('交付质量规则')}</summary><pre>{JSON.stringify(manifest.contract, null, 2)}</pre></details>
    <details className="wb-details"><summary>{t('交付查询 SQL')}</summary><pre>{manifest.query.sql}</pre>
      {manifest.query.parameters.length > 0 && <pre>{JSON.stringify(manifest.query.parameters, null, 2)}</pre>}
    </details>
  </>;
}

function reportsMatch(retained: QualityReport, local: QualityReport) {
  if (retained.passed !== local.passed || retained.rowCount !== local.rowCount || retained.results.length !== local.results.length) return false;
  const rules = new Map(local.results.map(rule => [rule.ruleId, rule]));
  return retained.results.every(rule => {
    const actual = rules.get(rule.ruleId);
    return actual?.severity === rule.severity && actual.checked === rule.checked && actual.failed === rule.failed;
  });
}

function VerificationResult({ verification }: { verification: Verification }) {
  const { manifest, local, report, result } = verification;
  const matches = reportsMatch(manifest.report, report);
  return <>
    <Panel title={t('独立复核')} description={datasetLabel(local.version)}
      actions={<Badge tone={matches ? 'good' : 'warn'}>{matches ? t('与保留报告一致') : t('与保留报告有差异')}</Badge>}>
      <div className="wb-body"><Facts facts={manifestFacts(manifest)} /></div>
      <div className="wb-evidence-title">{t('本地质量报告')}</div>
      <Report report={report} />
      <ManifestEvidence manifest={manifest} />
    </Panel>
    <Panel title={t('本地查询结果')} description={`${manifest.query.name} · r${manifest.query.revision}`}>
      <ResultRows result={result} />
      {result.hasMore && <p className="wb-body wb-help">{t('显示前')} {result.rows.length} {t('行。可打开交付查询查看其余页面。')}</p>}
    </Panel>
  </>;
}

function ExportSheet({ workspacePath, query, data, report, onClose, onExport, refresh }: Pick<WorkbenchProps, 'workspacePath' | 'data' | 'refresh'> & {
  query: SavedQuery; report: QualityReport; onClose: () => void; onExport: (asset: AssetRelease) => void;
}) {
  const [directory, setDirectory] = useState('');
  const [approver, setApprover] = useState('');
  const [source, setSource] = useState('');
  const [license, setLicense] = useState('');
  const [allowed, setAllowed] = useState(false);
  const { act, busy, error, mounted } = useAction();

  function approve() {
    void act(async () => {
      const rights = assetRightsSchema.safeParse({ source, license, redistribution: allowed ? 'allowed' : undefined });
      if (!rights.success) throw new Error(t('请填写来源及许可条款，并确认允许再分发。'));
      const asset = await request<AssetRelease>(studioRoutes.exportAsset, {
        workspacePath, queryId: query.id, revision: query.revision, directory: directory.trim(), approvedBy: approver.trim(), rights: rights.data,
      });
      if (mounted.current) onExport(asset);
      await refresh();
    });
  }

  return <Sheet title={t('审核并批准导出')} onClose={() => { if (!busy) onClose(); }}>
    <form className="wb-sheet-form" onSubmit={event => { event.preventDefault(); approve(); }}>
      <div className="wb-sheet-body wb-fields">
        <Facts facts={[
          [t('查询修订'), `${query.name} · r${query.revision}`],
          [t('数据版本'), <code>{referenceLabel(data.datasets, query.dataset)}</code>],
        ]} />
        <details className="wb-details"><summary>{t('查看查询 SQL')}</summary><pre>{query.sql}</pre>
          {query.parameters.length > 0 && <pre>{JSON.stringify(query.parameters, null, 2)}</pre>}
        </details>
        <Report report={report} />
        <label className="wb-field">{t('导出目录')}<Input required value={directory} onValueChange={setDirectory} disabled={busy} /></label>
        <label className="wb-field">{t('数据来源')}<Input required value={source} onValueChange={setSource} disabled={busy} /></label>
        <label className="wb-field">{t('许可条款')}<Input required value={license} onValueChange={setLicense} disabled={busy} /></label>
        <label className="wb-field">{t('批准人')}<Input required maxLength={255} value={approver} onValueChange={setApprover} disabled={busy} /></label>
        <label className="wb-check"><input type="checkbox" required checked={allowed} onChange={event => setAllowed(event.target.checked)} disabled={busy} />{t('所披露的条款允许再分发此数据')}</label>
        <Feedback error={error} />
      </div>
      <footer className="wb-sheet-actions"><Button type="button" className="wb-button" onClick={onClose} disabled={busy}>{t('取消')}</Button>
        <Button type="submit" className="wb-button wb-primary" disabled={busy || !allowed || !source.trim() || !license.trim() || !directory.trim() || !approver.trim()}>
          {busy ? t('正在导出…') : t('批准导出')}
        </Button></footer>
    </form>
  </Sheet>;
}
