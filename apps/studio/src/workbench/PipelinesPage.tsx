import { t } from '@data-governor/ui/locale';
import { Button } from '@ui-sdk/react/button';
import { Input } from '@ui-sdk/react/input';
import { useRef, useState } from 'react';
import { contractSchema, pipelineInputSchema } from '@data-governor/protocol';
import type { PipelineRevision, Run, StartRunInput } from '@data-governor/protocol';
import { request, studioRoutes } from '../api.ts';
import type { WorkbenchProps } from '../api.ts';
import { SqlEditor } from './SqlEditor.tsx';
import { inputFacts, NamedInputs, readInputs } from './NamedInputs.tsx';
import {
  Badge, DatasetSelect, Facts, Feedback, Heading, Loading, Panel, ParameterField, Sheet,
  datasetLabel, errorMessage, parseJson, readParameters, sameParameters, useAction, useResource,
} from './shared.tsx';

export function PipelinesPage(props: WorkbenchProps) {
  const [draftKey, setDraftKey] = useState(0);
  const pipelineId = props.versionId ? undefined : props.resourceId;
  const pipeline = useResource<PipelineRevision>(studioRoutes.getPipeline, props.workspacePath, 'pipelineId', pipelineId, props.revision);
  const openDraft = () => {
    if (props.resourceId || props.versionId) props.navigate('pipelines');
    else setDraftKey(key => key + 1);
  };

  return pipelineId && !pipeline.value ? <>
    <Heading title={t('治理流程')} actions={<Button className="wb-button" onClick={openDraft}>{t('新建流程')}</Button>} />
    <Loading error={pipeline.error} retry={pipeline.retry} />
  </> : <PipelineEditor key={draftKey} {...props} initial={pipeline.value} openDraft={openDraft} />;
}

function PipelineEditor({ workspacePath, data, resourceId, versionId, navigate, refresh, initial, openDraft }: WorkbenchProps & {
  initial?: PipelineRevision; openDraft: () => void;
}) {
  const preset = data.datasets.find(dataset => dataset.datasetId === resourceId && dataset.id === versionId);
  const [registered, setRegistered] = useState(initial);
  const [name, setName] = useState(initial?.name ?? '');
  const [sourceId, setSourceId] = useState(initial?.input.versionId ?? preset?.id ?? '');
  const [inputs, setInputs] = useState(initial?.inputs ?? []);
  const [kind, setKind] = useState<'existing' | 'new'>(initial?.output.kind ?? 'existing');
  const [targetId, setTargetId] = useState(initial?.output.kind === 'existing' ? initial.output.datasetId : preset?.datasetId ?? '');
  const [targetName, setTargetName] = useState(initial?.output.kind === 'new' ? initial.output.name : '');
  const [outputStorage, setOutputStorage] = useState<'parquet' | 'ducklake' | 's3'>(initial?.output.storage ?? 'parquet');
  const [s3Profile, setS3Profile] = useState(initial?.output.s3Profile ?? '');
  const [sql, setSql] = useState(initial?.sql ?? 'SELECT * FROM data');
  const [parameters, setParameters] = useState(JSON.stringify(initial?.parameters ?? []));
  const [executor, setExecutor] = useState<'sql' | 'python'>(initial?.python ? 'python' : 'sql');
  const [environmentId, setEnvironmentId] = useState(initial?.python?.environmentId ?? '');
  const [scriptSha256, setScriptSha256] = useState(initial?.python?.scriptSha256 ?? '');
  const [environmentSha256, setEnvironmentSha256] = useState(initial?.python?.environmentSha256 ?? '');
  const [timeoutMs, setTimeoutMs] = useState(String(initial?.python?.timeoutMs ?? 60_000));
  const [seed, setSeed] = useState(initial?.python?.seed?.toString() ?? '');
  const [contract, setContract] = useState(JSON.stringify(initial?.contract ?? [], null, 2));
  const [contractEdited, setContractEdited] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  const [author, setAuthor] = useState('');
  const startKey = useRef<{ author: string; key: string } | null>(null);
  const [status, setStatus] = useState('');
  const { act, busy, error, clearError, mounted } = useAction();

  const latestTargets = new Map<string, typeof data.datasets[number]>();
  for (const version of data.datasets) {
    const current = latestTargets.get(version.datasetId);
    if (!current || current.version < version.version) latestTargets.set(version.datasetId, version);
  }
  const source = data.datasets.find(dataset => dataset.id === sourceId);
  const input = source ? { datasetId: source.datasetId, versionId: source.id } : registered?.input.versionId === sourceId ? registered.input : null;
  const storage = outputStorage === 's3' ? { storage: outputStorage, s3Profile: s3Profile.trim() } :
    outputStorage === 'ducklake' ? { storage: outputStorage } : {};
  const output = kind === 'existing' ? { kind, datasetId: targetId, ...storage } : { kind, name: targetName.trim(), ...storage };
  const currentTarget = output.kind === 'existing' ? latestTargets.get(output.datasetId) : undefined;
  const revisionLabel = registered ? t('已登记 r{0}', registered.revision) : t('流程草稿');
  const catalogRevisions = data.pipelines.filter(item => item.id === registered?.id);
  const newerRevision = catalogRevisions.some(item => registered && item.revision > registered.revision);

  const parsedContract = readContract(contract);
  const sqlParameters = readParameters(parameters);
  const python = executor === 'python' ? {
    environmentId: environmentId.trim(), scriptSha256: scriptSha256.trim().toLowerCase(),
    environmentSha256: environmentSha256.trim().toLowerCase(), timeoutMs: Number(timeoutMs),
    seed: seed.trim() ? Number(seed) : undefined,
  } : undefined;
  const changedExecutor = python ? !registered?.python || Object.entries(python).some(([key, value]) =>
    value !== registered.python?.[key as keyof typeof python]) : Boolean(registered?.python) || registered?.sql !== sql.trim() ||
    JSON.stringify(registered?.inputs ?? []) !== JSON.stringify(inputs) ||
    !sqlParameters || !sameParameters(registered?.parameters ?? [], sqlParameters);
  const dirty = !registered || registered.name !== name.trim() || registered.input.versionId !== sourceId ||
    JSON.stringify(registered.output) !== JSON.stringify(output) || changedExecutor ||
    !parsedContract.rules || JSON.stringify(registered.contract) !== JSON.stringify(parsedContract.rules);

  function register() {
    void act(async () => {
      setStatus('');
      setContractEdited(true);
      if (!input) throw new Error(t('请选择输入数据版本。'));
      if (!parsedContract.rules) throw new Error(parsedContract.error);
      const validated = pipelineInputSchema.safeParse({
        id: registered?.id, expectedRevision: registered?.revision, name, input, output, contract: parsedContract.rules,
        ...(python ? { python } : { sql, inputs: readInputs(inputs), parameters: parseJson(parameters, t('SQL 参数')) }),
      });
      if (!validated.success) throw new Error(python ? t('请检查流程名称、输出目标、Python 环境 ID、SHA-256 和运行设置。') :
        t('请填写流程名称、SQL 和输出目标，并检查 SQL 参数数组。'));
      const saved = await request<PipelineRevision>(studioRoutes.registerPipeline, { workspacePath, ...validated.data });
      if (mounted.current) {
        setRegistered(saved);
        setStatus(t('已登记修订 r{0}。', saved.revision));
      }
      await refresh();
    });
  }

  function authorize() {
    if (!registered) return;
    void act(async () => {
      const authorizedBy = author.trim();
      if (!authorizedBy) throw new Error(t('请填写授权人。'));
      if (startKey.current?.author !== authorizedBy) startKey.current = { author: authorizedBy, key: crypto.randomUUID() };
      const payload: StartRunInput = {
        pipelineId: registered.id, revision: registered.revision, authorizedBy, idempotencyKey: startKey.current.key,
        executor: registered.python ? 'python' : undefined,
      };
      const run = await request<Run>(studioRoutes.startRun, { workspacePath, ...payload });
      if (mounted.current) navigate('runs', run.id);
      await refresh();
    });
  }

  function openAuthorize() {
    clearError();
    startKey.current = null;
    setAuthorizing(true);
  }

  function closeAuthorize() {
    if (busy) return;
    clearError();
    setAuthorizing(false);
  }

  return <>
    <Heading title={registered?.name ?? t('治理流程')} description={`Pipeline · ${revisionLabel}`} actions={<>
      <Button className="wb-button" onClick={register} disabled={busy || !dirty}>{t('登记修订')}</Button>
      <Button className="wb-button wb-primary" onClick={openAuthorize} disabled={!registered || dirty || busy}>{t('授权执行')}</Button>
    </>} />
    <Feedback error={authorizing ? undefined : error} status={status} />
    {(data.pipelines.length > 0 || registered) && <div className="wb-toolbar">
      {data.pipelines.length > 0 && <label className="wb-inline-field">{t('已登记流程')}
        <select value={registered ? `${registered.id}:${registered.revision}` : ''} disabled={busy} onChange={event => {
          const selected = data.pipelines.find(item => `${item.id}:${item.revision}` === event.target.value);
          if (selected) navigate('pipelines', selected.id, undefined, selected.revision);
        }}>
          <option value="" disabled>{t('选择修订')}</option>
          {registered && !catalogRevisions.some(item => item.revision === registered.revision) &&
            <option value={`${registered.id}:${registered.revision}`}>{registered.name} · r{registered.revision}</option>}
          {data.pipelines.map(item => <option key={`${item.id}:${item.revision}`} value={`${item.id}:${item.revision}`}>{item.name} · r{item.revision}</option>)}
        </select>
      </label>}
      {registered && <Button className="wb-button" disabled={busy} onClick={openDraft}>{t('新建流程')}</Button>}
      {newerRevision && <Button className="wb-button" disabled={busy} onClick={() => navigate('pipelines', registered?.id)}>{t('打开最新修订')}</Button>}
    </div>}
    <div className="wb-editor-grid">
      {executor === 'sql' ? <Panel title={t('转换 SQL')} description={t('使用 data 访问固定输入版本。')}>
        <NamedInputs datasets={data.datasets} inputs={inputs} onChange={setInputs} disabled={busy} />
        <SqlEditor value={sql} label={t('转换 SQL')} disabled={busy} onChange={setSql} />
        <ParameterField value={parameters} onChange={setParameters} disabled={busy} />
      </Panel> : <Panel title={t('Python 环境')} description={t('在 Windows 上通过 open-data python prepare 审阅并准备本地脚本，然后填入返回的环境信息。')}>
        <div className="wb-body wb-fields">
          <label className="wb-field">{t('Python 环境 ID')}<Input value={environmentId} onValueChange={setEnvironmentId} maxLength={36} disabled={busy} /></label>
          <label className="wb-field">{t('脚本 SHA-256')}<Input value={scriptSha256} onValueChange={setScriptSha256} maxLength={64} disabled={busy} /></label>
          <label className="wb-field">{t('环境 SHA-256')}<Input value={environmentSha256} onValueChange={setEnvironmentSha256} maxLength={64} disabled={busy} /></label>
          <label className="wb-field">{t('超时（毫秒）')}<Input value={timeoutMs} onValueChange={setTimeoutMs} inputMode="numeric" disabled={busy} /></label>
          <label className="wb-field">{t('随机种子（可选）')}<Input value={seed} onValueChange={setSeed} inputMode="numeric" disabled={busy} /></label>
        </div>
      </Panel>}
      <Panel title={t('执行设置')}>
        <div className="wb-body wb-fields">
          <label className="wb-field">{t('执行器')}
            <select value={executor} onChange={event => setExecutor(event.target.value === 'python' ? 'python' : 'sql')} disabled={busy}>
              <option value="sql">SQL</option><option value="python">{t('Python（本地 Windows）')}</option>
            </select>
          </label>
          <label className="wb-field">{t('流程名称')}<Input value={name} onValueChange={setName} maxLength={255} disabled={busy} /></label>
          <DatasetSelect datasets={data.datasets} value={sourceId} onChange={setSourceId} label={t('输入版本')} disabled={busy} />
          <label className="wb-field">{t('输出类型')}
            <select value={kind} onChange={event => setKind(event.target.value === 'new' ? 'new' : 'existing')} disabled={busy}>
              <option value="existing">{t('现有数据集')}</option><option value="new">{t('派生数据集')}</option>
            </select>
          </label>
          {kind === 'existing' ? <label className="wb-field">{t('目标数据集')}
            <select value={targetId} onChange={event => setTargetId(event.target.value)} disabled={busy || !latestTargets.size}>
              <option value="">{latestTargets.size ? t('选择数据集') : t('暂无数据集')}</option>
              {Array.from(latestTargets.values(), dataset => <option key={dataset.datasetId} value={dataset.datasetId}>{datasetLabel(dataset)}</option>)}
            </select>
          </label> : <label className="wb-field">{t('派生数据集名称')}
            <Input value={targetName} onValueChange={setTargetName} maxLength={255} disabled={busy} />
          </label>}
          <label className="wb-field">{t('输出存储')}
            <select value={outputStorage} onChange={event => {
              const selected = event.target.value;
              setOutputStorage(selected === 'ducklake' || selected === 's3' ? selected : 'parquet');
            }} disabled={busy}>
              <option value="parquet">Parquet</option><option value="ducklake">DuckLake</option><option value="s3">S3 Parquet</option>
            </select>
          </label>
          {outputStorage === 's3' && <label className="wb-field">{t('S3 连接配置名称')}
            <Input value={s3Profile} onValueChange={setS3Profile} pattern="[A-Z][A-Z0-9_]{0,47}" maxLength={48} disabled={busy} />
          </label>}
        </div>
      </Panel>
    </div>
    <Panel title={t('质量规则')} description={t('运行时对候选结果执行已登记的规则。')}
      actions={parsedContract.rules && <Badge>{parsedContract.rules.length} {t('条规则')}</Badge>}>
      <div className="wb-body wb-fields">
        <label className="wb-field">{t('Contract（JSON 数组）')}
          <textarea className="wb-code-input" rows={Math.min(14, Math.max(4, contract.split('\n').length))} spellCheck={false}
            value={contract} onChange={event => { setContract(event.target.value); setContractEdited(true); }} disabled={busy}
            aria-invalid={contractEdited && Boolean(parsedContract.error)} aria-describedby="wb-contract-format" />
        </label>
        <p id="wb-contract-format" className="wb-help">{t('每条规则包含')} <code>id</code>、<code>kind</code>、<code>column</code> {t('和')} <code>severity</code>（<code>error</code> {t('或')} <code>warning</code>{t('）。支持')} <code>not-null</code>、<code>unique</code>、<code>range</code>（<code>min</code>、<code>max</code>{t('）和')} <code>accepted-values</code>（<code>values</code>）。</p>
        {contractEdited && parsedContract.error && <p className="wb-inline-error">{parsedContract.error}</p>}
      </div>
    </Panel>
    {authorizing && registered && <Sheet title={t('授权执行')} onClose={closeAuthorize}>
      <form className="wb-sheet-form" onSubmit={event => { event.preventDefault(); authorize(); }}>
        <div className="wb-sheet-body wb-fields">
          <Facts facts={[
            [t('流程修订'), <code>{registered.name} @ r{registered.revision}</code>],
            ...inputFacts(data.datasets, registered),
            [t('输出目标'), registered.output.kind === 'new' ? registered.output.name : currentTarget ? datasetLabel(currentTarget) : registered.output.datasetId],
            ...(registered.output.storage ? [[t('存储'), registered.output.storage === 's3' ? `S3 · ${registered.output.s3Profile}` : 'DuckLake'] as [string, string]] : []),
            [t('质量规则'), t('{0} 条', registered.contract.length)],
          ]} />
          {registered.python && <Facts facts={[
            [t('Python 环境 ID'), <code>{registered.python.environmentId}</code>],
            [t('脚本 SHA-256'), <code>{registered.python.scriptSha256}</code>],
            [t('环境 SHA-256'), <code>{registered.python.environmentSha256}</code>],
          ]} />}
          <p className="wb-help">{t('运行开始时记录目标数据集的当前版本。通过质量检查后，候选结果等待人工批准。')}</p>
          <label className="wb-field">{t('授权人')}<Input required maxLength={255} value={author} onValueChange={setAuthor} disabled={busy} /></label>
          <Feedback error={error} />
        </div>
        <footer className="wb-sheet-actions"><Button type="button" className="wb-button" onClick={closeAuthorize} disabled={busy}>{t('取消')}</Button>
          <Button type="submit" className="wb-button wb-primary" disabled={busy || !author.trim()}
            data-agent-confirm={registered.python ? t('以当前 Windows 用户身份执行已准备的本地 Python 脚本') : undefined}>
            {busy ? t('正在授权…') : t('确认并执行')}</Button></footer>
      </form>
    </Sheet>}
  </>;
}

function readContract(text: string) {
  try {
    const parsed = contractSchema.safeParse(parseJson(text, 'Contract'));
    if (parsed.success) return { rules: parsed.data, error: '' };
    const issue = parsed.error.issues[0];
    return { error: `Contract ${issue.path.join('.')} ${issue.message}` };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}
