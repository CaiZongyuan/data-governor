import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { exportAsset, importAsset } from '@data-governor/asset';
import { AppError } from '@data-governor/protocol';
import { learningAgentState } from '@data-governor/protocol/learn';
import type { LearningAction, LearningCreate, LearningEvidence, LearningState } from '@data-governor/protocol/learn';
import { lessons } from '@data-governor/protocol/lessons';
import { exercises, incidentSql } from '@data-governor/protocol/northstar';
import type { CatalogAccess } from '../../../../packages/daemon/src/http.ts';
import { assessRun, referenceResult, requiredRulesMismatch, resultMismatch, sourceRefs } from './learning-checks.ts';
import type { WorkspaceHistory } from '../../../../packages/daemon/src/workspace-history.ts';

function invalid(message: string): never {
  throw new AppError('LESSON_INVALID_STEP', message, 422);
}

function snapshot(path: string) {
  return join(path, '.opendata', 'northstar.json');
}

async function readState(workspacePath: string): Promise<LearningState | null> {
  try {
    const state = JSON.parse(await readFile(snapshot(workspacePath), 'utf8')) as LearningState;
    return { ...state, workspacePath };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function persist(state: LearningState) {
  const target = snapshot(state.workspacePath);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(state), { flag: 'wx', flush: true });
  await rename(temporary, target);
}

function presentation(state: LearningState, agent: boolean) {
  if (!agent) return state;
  const current = state.evidence[state.chapter];
  return learningAgentState.parse({ ...state, evidence: current ? { [state.chapter]: current } : {} });
}

function requireAgentMode(state: LearningState, action: LearningAction['action']) {
  if (action === 'feedback' && state.mode !== 'solo') return;
  if (action === 'practice' && state.mode === 'delegate') return;
  throw new AppError('FORBIDDEN', '当前学习模式未授权 Agent 执行此操作。', 403);
}

export class LearningService {
  readonly #catalog: CatalogAccess;
  readonly #directory?: string;
  readonly #history?: WorkspaceHistory;
  readonly #signal: AbortSignal;
  readonly #busy = new Set<string>();

  constructor(catalog: CatalogAccess, directory: string | undefined, history: WorkspaceHistory | undefined, signal: AbortSignal) {
    this.#catalog = catalog;
    this.#directory = directory;
    this.#history = history;
    this.#signal = signal;
  }

  async #exclusive<T>(key: string, operation: () => Promise<T>) {
    if (this.#busy.has(key)) throw new AppError('LESSON_BUSY', '正在处理上一项操作，请稍后刷新。', 409, true);
    this.#busy.add(key);
    try {
      return await operation();
    } finally {
      this.#busy.delete(key);
    }
  }

  async create(input: LearningCreate) {
    const root = this.#directory;
    if (!root) throw new AppError('LEARNING_UNAVAILABLE', '缺少教学工作区目录。', 503);
    const chapter = input.chapter ?? 1;
    if (input.from) {
      const source = await this.#catalog.getWorkspace(input.from);
      const previous = await readState(source.path);
      if (!previous || previous.scale !== input.scale || chapter > previous.unlocked) invalid('请从原工作区选择已解锁章节。');
    } else if (chapter !== 1) invalid('首次学习请从第一章开始。');
    return this.#exclusive(input.requestId, async () => {
      const path = join(root, `北辰零售-${input.requestId}`);
      const ready = await readState(path);
      if (ready) {
        if (ready.scale !== input.scale) invalid('该请求已创建另一规模的工作区。');
        return ready;
      }
      const workspace = await this.#catalog.createWorkspace(path);
      const { generateNorthstar } = await import('@data-governor/compute/northstar');
      const generated = await generateNorthstar(join(path, 'sources', randomUUID()), input.scale, 202603);
      const state: LearningState = {
        workspacePath: workspace.path, chapter, revision: 1, scale: input.scale, mode: 'solo', unlocked: chapter,
        completed: [], datasets: {}, totals: generated.totals, evidence: {},
      };
      const contents = await this.#catalog.listContents(path);
      for (const [name, sourcePath] of Object.entries(generated.files)) {
        this.#signal.throwIfAborted();
        const version = contents.datasets.find(item => item.name === name) ??
          await this.#catalog.importDataset({ workspacePath: path, sourcePath, name });
        state.datasets[name] = { datasetId: version.datasetId, versionId: version.id };
      }
      for (const prerequisite of [9, 11, 12, 17, 18]) {
        if (chapter <= prerequisite) break;
        const saved = contents.runs.find(run => run.status === 'succeeded' && run.authorizedBy === `教学检查点 ${prerequisite}`);
        if (saved?.output) {
          const pipeline = await this.#catalog.getPipeline(path, saved.pipelineId, saved.revision);
          state.evidence[prerequisite] = { pipeline, passed: false, message: '' };
          await assessRun(this.#catalog, state, exercises[prerequisite - 1], state.evidence[prerequisite], saved);
        } else {
          await this.#preparePipeline(state, prerequisite, {}, true);
          await this.#run(state, prerequisite, `教学检查点 ${prerequisite}`);
          await this.#approve(state, prerequisite, '教学检查点');
        }
        if (!state.evidence[prerequisite].passed) invalid('前置检查点未通过完整性检查。');
      }
      await persist(state);
      this.#history?.remember(workspace);
      return state;
    });
  }

  async state(path: string, agent: boolean) {
    const workspace = await this.#catalog.getWorkspace(path);
    const state = await readState(workspace.path);
    if (!state) return null;
    const evidence = state.evidence[state.chapter];
    const saved = evidence?.run;
    if (!agent && saved && ['running', 'validating', 'awaiting_approval'].includes(saved.status) && !this.#busy.has(workspace.id)) {
      return this.#exclusive(workspace.id, async () => {
        const fresh = await readState(workspace.path);
        if (!fresh || fresh.revision !== state.revision) return fresh;
        const run = await this.#catalog.getRun(workspace.path, saved.id);
        if (run.status !== saved.status) {
          await assessRun(this.#catalog, state, exercises[state.chapter - 1], evidence, run);
          state.revision++;
          await persist(state);
        }
        return state;
      });
    }
    return presentation(state, agent);
  }

  async act(input: LearningAction, agent: boolean) {
    const workspace = await this.#catalog.getWorkspace(input.workspacePath);
    return this.#exclusive(workspace.id, async () => {
      const state = await readState(workspace.path);
      if (!state) throw new AppError('NOT_FOUND', '当前工作区没有教学记录。', 404);
      const { chapter, action } = input;
      if (agent) requireAgentMode(state, action);
      if (state.revision !== input.revision || (action !== 'select' && chapter !== state.chapter)) {
        throw new AppError('REVISION_CONFLICT', '学习进度已更新，请刷新后继续。', 409);
      }
      if (chapter > state.unlocked) invalid('请先完成前一章。');
      if (state.completed.includes(chapter) && !['select', 'mode', 'feedback'].includes(action)) {
        invalid('本章已完成。请在新工作区重练，原始证据将保留。');
      }
      const exercise = exercises[chapter - 1];
      const evidence = state.evidence[chapter];
      switch (action) {
        case 'select': state.chapter = chapter; break;
        case 'mode': state.mode = input.mode ?? invalid('请选择学习方式。'); break;
        case 'feedback': {
          const entry = evidence ?? { passed: false, message: '' };
          entry.feedback = input.feedback ?? invalid('请填写反馈。');
          state.evidence[chapter] = entry;
          break;
        }
        case 'practice':
          if (evidence?.run?.status === 'awaiting_approval') invalid('请先处理当前候选。');
          if (exercise.output) await this.#preparePipeline(state, chapter, input, false);
          else await this.#practiceQuery(state, chapter, input.sql ?? exercise.sql);
          state.evidence[chapter].agent = agent;
          break;
        case 'run': await this.#run(state, chapter, 'Studio'); break;
        case 'cancel': {
          if (!evidence?.run) invalid('请先选择已有运行。');
          evidence.run = await this.#catalog.cancelRun(workspace.path, evidence.run.id);
          evidence.message = '已退回候选，可以修改 SQL 或规则后重新登记。';
          evidence.passed = false;
          break;
        }
        case 'approve': await this.#approve(state, chapter, 'Studio'); break;
        case 'verify': await this.#verify(state); break;
        case 'submit': {
          if (!evidence?.passed) invalid('请先完成本章实操并通过检查。');
          if (input.answer === undefined || input.answer >= lessons[chapter - 1].options.length) invalid('请完成业务自评。');
          evidence.answer = input.answer;
          if (!state.completed.includes(chapter)) state.completed.push(chapter);
          state.unlocked = Math.max(state.unlocked, Math.min(lessons.length, chapter + 1));
          break;
        }
      }
      state.revision++;
      await persist(state);
      return presentation(state, agent);
    });
  }

  async #practiceQuery(state: LearningState, chapter: number, sql: string) {
    const exercise = exercises[chapter - 1];
    const { dataset, inputs } = sourceRefs(state, exercise);
    const { workspacePath } = state;
    const name = `北辰零售 · ${lessons[chapter - 1].title}`;
    const expected = await referenceResult(this.#catalog, state, exercise);
    const result = await this.#catalog.queryDataset({ workspacePath, ...dataset, inputs, sql, parameters: [], limit: 1000, offset: 0 });
    const mismatch = resultMismatch(result, expected);
    const query = await this.#catalog.saveQuery(workspacePath, { name, dataset, inputs, sql, parameters: [] });
    const evidence: LearningEvidence = {
      query, result: { ...result, rows: result.rows.slice(0, 100), hasMore: result.hasMore || result.rows.length > 100 },
      passed: !mismatch && chapter !== 20, message: mismatch ?? '查询结果与固定版本的核对数据一致。',
      feedback: state.evidence[chapter]?.feedback,
    };
    if (!mismatch && chapter === 16) {
      const { checkStoreDashboard } = await import('@data-governor/compute/northstar');
      const dashboard = await this.#catalog.saveDashboard(workspacePath, {
        name, dataset, filters: [{ op: 'eq', column: 'store_id', value: 1 }],
        spec: {
          params: { filters: { select: 'crossfilter' } },
          vconcat: [
            { ariaLabel: '各门店净销售额（分）', xScale: 'band', plot: [
              { mark: 'barY', data: { from: 'data', filterBy: '$filters' }, x: 'store_id', y: { sum: 'net' } },
              { select: 'toggleX', as: '$filters' },
            ] },
            { input: 'table', from: 'data', filterBy: '$filters', columns: ['store_id', 'channel', 'net'] },
          ],
        },
        layout: [
          { id: 'net', title: '各门店净销售额（分）', kind: 'bar', dimension: 'store_id', measure: 'net', aggregate: 'sum' },
          { id: 'details', title: '门店明细', kind: 'table', columns: ['store_id', 'channel', 'net'] },
        ],
      });
      const { filePath } = await this.#catalog.resolveDatasetVersion(workspacePath, dataset.datasetId, dataset.versionId);
      evidence.dashboard = { id: dashboard.id, revision: dashboard.revision };
      evidence.passed = await checkStoreDashboard(workspacePath, filePath, dashboard, expected.rows[0], this.#signal);
      evidence.message = evidence.passed ? '门店 1 的图表、明细和查询净额一致。' : '请核对看板筛选后的门店、渠道和净额。';
    }
    if (!mismatch && chapter === 20) evidence.message = '查询已核对。请确认导出教学样本，在接收工作区独立复核。';
    state.evidence[chapter] = evidence;
  }

  async #preparePipeline(state: LearningState, chapter: number, input: Pick<LearningAction, 'sql' | 'contract'>, restore: boolean) {
    const exercise = exercises[chapter - 1];
    const prior = state.evidence[chapter];
    if (prior?.run && ['running', 'validating'].includes(prior.run.status)) invalid('请等待运行结束。');
    const { dataset, inputs } = sourceRefs(state, exercise);
    const name = exercise.output ?? invalid('该任务没有治理输出。');
    const target = state.datasets[name];
    const mismatch = requiredRulesMismatch(exercise, input.contract ?? exercise.contract);
    if (mismatch) invalid(mismatch);
    const faulty = chapter === 18 && !prior?.failedRun && !restore;
    const pipeline = chapter === 12 ? state.evidence[11]?.pipeline : await this.#catalog.registerPipeline(state.workspacePath, {
      id: prior?.pipeline?.id, expectedRevision: prior?.pipeline?.revision,
      name: `北辰零售 · ${lessons[chapter - 1].title}`, input: dataset, inputs,
      output: target ? { kind: 'existing', datasetId: target.datasetId } : { kind: 'new', name },
      sql: input.sql ?? (faulty ? incidentSql : exercise.sql), parameters: [],
      contract: input.contract ?? exercise.contract ?? invalid('缺少质量规则。'),
    });
    if (!pipeline) invalid('请先完成上月对账。');
    state.evidence[chapter] = {
      pipeline, passed: false, message: '已登记治理定义。请检查输入、规则和输出，再授权运行。',
      feedback: prior?.feedback, failedRun: prior?.failedRun,
    };
  }

  async #run(state: LearningState, chapter: number, authorizedBy: string) {
    const evidence = state.evidence[chapter];
    const pipeline = evidence?.pipeline;
    if (!pipeline) invalid('请先登记治理流程。');
    if (evidence.run?.status === 'awaiting_approval') invalid('已有待批准候选。');
    let run = await this.#catalog.startRun(state.workspacePath, {
      pipelineId: pipeline.id, revision: pipeline.revision, authorizedBy,
      idempotencyKey: `lesson-${chapter}-${state.revision}-${pipeline.id}-${pipeline.revision}`,
    });
    const deadline = Date.now() + 25_000;
    while (['running', 'validating'].includes(run.status) && Date.now() < deadline && !this.#signal.aborted) {
      await delay(60);
      run = await this.#catalog.getRun(state.workspacePath, run.id);
    }
    await assessRun(this.#catalog, state, exercises[chapter - 1], evidence, run);
  }

  async #approve(state: LearningState, chapter: number, approvedBy: string) {
    const evidence = state.evidence[chapter];
    if (evidence?.run?.status !== 'awaiting_approval' || chapter === 8) invalid('请先执行并核对待批准候选。');
    if (chapter === 18 && !evidence.failedRun && approvedBy === 'Studio') invalid('请先保留事故批次的失败报告。');
    let run = await this.#catalog.getRun(state.workspacePath, evidence.run.id);
    if (run.status === 'awaiting_approval') run = await this.#catalog.approveRun(state.workspacePath, run.id, approvedBy);
    await assessRun(this.#catalog, state, exercises[chapter - 1], evidence, run);
  }

  async #verify(state: LearningState) {
    const evidence = state.evidence[20];
    if (state.chapter !== 20 || !evidence?.query || !evidence.result) invalid('请先保存交付查询。');
    const expected = await referenceResult(this.#catalog, state, exercises[19]);
    if (resultMismatch(evidence.result, expected)) invalid('请先核对交付查询。');
    if (evidence.asset && evidence.passed) return;
    const workspacePath = state.workspacePath;
    const { id: queryId, revision } = evidence.query;
    const contents = await this.#catalog.listContents(workspacePath);
    const previous = contents.exports.find(item => item.manifest.query.id === queryId &&
      item.manifest.query.revision === revision && item.manifest.rights.source === '北辰零售合成教学数据');
    const directory = previous?.directory ?? join(workspacePath, 'delivery', randomUUID());
    if (!previous) {
      await mkdir(join(workspacePath, 'delivery'), { recursive: true });
      const manifest = await exportAsset(this.#catalog, {
        workspacePath, directory, queryId, revision, approvedBy: 'Studio',
        rights: { source: '北辰零售合成教学数据', license: 'CC0-1.0', redistribution: 'allowed' },
      });
      await this.#catalog.recordAssetRelease(workspacePath, { manifest, directory });
    }
    const recipient = await this.#catalog.createWorkspace(join(workspacePath, 'receiver'));
    const imported = await importAsset(this.#catalog, { workspacePath: recipient.path, directory });
    const verified = await this.#catalog.verifyImportedAsset(recipient.path, imported.assetId);
    const mismatch = resultMismatch(verified.result, expected);
    evidence.asset = { assetId: imported.assetId, receiver: recipient.path, directory };
    evidence.passed = verified.report.passed && !mismatch;
    evidence.message = mismatch ?? (verified.report.passed ? '接收方已独立复跑，质量规则及逐项对账结果均通过。' : '接收方质量规则未通过。');
    this.#history?.remember(recipient);
  }
}
