import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from '@data-governor/protocol';
import type { DatasetVersion, Workspace } from '@data-governor/protocol';
import { analysisSchema, automationRunSchema } from '@data-governor/protocol/project';
import type { Analysis, Automation, AutomationRun, Project } from '@data-governor/protocol/project';
import { transaction } from './database.ts';
import type { Catalog } from './index.ts';

type Execute = (path: string, project: Project, task: Automation, triggerId: string) => Promise<string | Analysis>;

interface Trigger {
  key: string;
  scheduledAt: string;
  skip?: boolean;
  detail?: string;
  versionId?: string;
  baselineId?: string;
}

function nextTime(cursor: string, time: string) {
  const [hour, minute] = time.split(':').map(Number);
  const previous = new Date(cursor);
  const next = new Date(previous);
  next.setHours(hour, minute, 0, 0);
  if (next <= previous) {
    next.setDate(next.getDate() + 1);
    next.setHours(hour, minute, 0, 0);
  }
  return next;
}

function decode(value: unknown) {
  return automationRunSchema.parse(JSON.parse(String(value)));
}

function difference(before: number, after: number, threshold: number) {
  if (before === 0) return after !== 0;
  return Math.abs(after - before) * 100 > Math.abs(before) * threshold;
}

function identifier(name: string) {
  return `"${name.replaceAll('"', '""')}"`;
}

function unitChange(before: number, after: number) {
  if (!before || !after) return false;
  const ratio = Math.abs(after / before);
  return Math.abs(ratio - 100) <= 1 || Math.abs(ratio - 0.01) <= 0.0001;
}

async function stores(catalog: Catalog, path: string, before: DatasetVersion, after: DatasetVersion, key: string, amount?: string) {
  const column = identifier(key);
  const total = amount ? `SUM(${identifier(amount)})` : 'NULL';
  const group = (table: string) => `SELECT ${column} AS store_key, ${total} AS total FROM ${table}
    WHERE ${column} IS NOT NULL GROUP BY ${column}`;
  const page = await catalog.queryDataset({ workspacePath: path, datasetId: after.datasetId, versionId: after.id,
    inputs: [{ alias: 'prior_data', datasetId: before.datasetId, versionId: before.id }],
    sql: `WITH previous_stores AS (${group('prior_data')}), current_stores AS (${group('data')})
      SELECT past.store_key, current_stores.store_key IS NULL AS absent, past.total, current_stores.total
      FROM previous_stores AS past LEFT JOIN current_stores USING (store_key)
      WHERE current_stores.store_key IS NULL OR abs(current_stores.total / nullif(past.total, 0)) BETWEEN 99 AND 101
        OR abs(current_stores.total / nullif(past.total, 0)) BETWEEN 0.0099 AND 0.0101
      ORDER BY absent DESC, past.store_key`, parameters: [], limit: 20, offset: 0 });
  const changes = page.rows.map(([store, absent, previous, current]) => absent ? `门店 ${store} 漏报` :
    `门店 ${store} 的 ${amount} 从 ${previous} 变为 ${current}，请核对元与分`);
  if (page.hasMore) changes.push('仅列出前 20 项门店异常');
  return changes;
}

async function anomaly(catalog: Catalog, path: string, task: Automation, before: DatasetVersion, after: DatasetVersion) {
  const first = await catalog.profileDataset(path, before.datasetId, before.id);
  const last = await catalog.profileDataset(path, after.datasetId, after.id);
  const changes: string[] = [];
  if (difference(first.rowCount, last.rowCount, task.threshold)) changes.push(`rows ${first.rowCount} → ${last.rowCount}`);
  for (const prior of first.columns) {
    const current = last.columns.find(column => column.name === prior.name);
    if (!current) changes.push(`missing column ${prior.name}`);
    else if (current.missing > prior.missing) changes.push(`${prior.name} nulls ${prior.missing} → ${current.missing}`);
    else if ((task.storeColumn === prior.name || /store|门店/i.test(prior.name)) && current.distinct < prior.distinct) {
      changes.push(`${prior.name} distinct ${prior.distinct} → ${current.distinct}`);
    }
  }
  const present = (name: string) => first.columns.some(column => column.name === name) && last.columns.some(column => column.name === name);
  const store = task.storeColumn ?? first.columns.find(column => /^(store(_id)?|门店(编号)?)$/i.test(column.name))?.name;
  const amount = task.column && present(task.column) ? task.column : undefined;
  if (store && present(store)) changes.push(...await stores(catalog, path, before, after, store, amount));
  if (amount) {
    const quoted = identifier(amount);
    const total = async (version: DatasetVersion) => {
      const page = await catalog.queryDataset({ workspacePath: path, datasetId: version.datasetId, versionId: version.id,
        sql: `SELECT SUM(${quoted}) AS amount FROM data`, parameters: [], limit: 1, offset: 0 });
      return Number(page.rows[0]?.[0]);
    };
    const baseline = await total(before);
    const updated = await total(after);
    if (difference(baseline, updated, task.threshold)) changes.push(`${amount} ${baseline} → ${updated}`);
    if (unitChange(baseline, updated)) changes.push(`${amount} 变化约 100 倍，请核对元与分`);
  }
  return changes.join(', ');
}

export class AutomationScheduler {
  readonly #db: DatabaseSync;
  readonly #catalog: Catalog;
  readonly #execute: Execute;
  readonly #active = new Map<string, Promise<AutomationRun>>();
  #timer?: NodeJS.Timeout;
  #tick?: Promise<void>;
  #closing?: Promise<void>;

  constructor(root: string, catalog: Catalog, execute: Execute) {
    this.#catalog = catalog;
    this.#execute = execute;
    mkdirSync(root, { recursive: true });
    this.#db = new DatabaseSync(join(root, 'automations.sqlite'));
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS activations (
        workspace TEXT NOT NULL, path TEXT NOT NULL, project TEXT NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY (workspace, project)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS cursors (
        workspace TEXT NOT NULL, project TEXT NOT NULL, task TEXT NOT NULL, definition TEXT NOT NULL, cursor TEXT NOT NULL,
        PRIMARY KEY (workspace, project, task)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS executions (
        workspace TEXT NOT NULL, project TEXT NOT NULL, task TEXT NOT NULL, event TEXT NOT NULL,
        trigger TEXT NOT NULL, snapshot TEXT NOT NULL,
        PRIMARY KEY (workspace, project, task, event)
      ) STRICT;`);
  }

  start() {
    if (this.#timer || this.#closing) return;
    const wake = () => this.tick().catch(error => process.emitWarning(String(error)));
    this.#timer = setInterval(wake, 30_000);
    this.#timer.unref();
    void wake();
  }

  async #published(path: string, projectId: string) {
    const project = await this.#catalog.getProject(path, projectId);
    if (!project.appliedRevision) throw new AppError('PROJECT_NOT_PUBLISHED', 'Publish the project before activating automations.', 409);
    return project.appliedRevision === project.revision ? project : this.#catalog.getProject(path, projectId, project.appliedRevision);
  }

  async activate(path: string, projectId: string, now = new Date()) {
    const workspace = await this.#catalog.getWorkspace(path);
    const project = await this.#published(workspace.path, projectId);
    const enabled = project.automations.filter(task => task.enabled);
    const keys = [workspace.id, project.id];
    transaction(this.#db, () => {
      const prior = this.#db.prepare('SELECT * FROM cursors WHERE workspace = ? AND project = ?').all(...keys);
      this.#db.prepare('DELETE FROM cursors WHERE workspace = ? AND project = ?').run(...keys);
      this.#db.prepare('INSERT OR REPLACE INTO activations (workspace, project, path, revision) VALUES (?, ?, ?, ?)')
        .run(...keys, workspace.path, project.revision);
      for (const task of enabled) {
        const ref = project.bindings[task.binding];
        const definition = JSON.stringify([task.trigger, task.time, task.binding, ref.datasetId]);
        const existing = prior.find(row => row.task === task.id && row.definition === definition);
        const cursor = existing?.cursor ?? (task.trigger === 'daily' ? now.toISOString() : ref.versionId);
        this.#db.prepare('INSERT INTO cursors (workspace, project, task, definition, cursor) VALUES (?, ?, ?, ?, ?)')
          .run(...keys, task.id, definition, cursor);
      }
    });
  }

  async history(path: string, projectId: string) {
    const workspace = await this.#catalog.getWorkspace(path);
    const project = await this.#catalog.getProject(path, projectId);
    return this.#db.prepare('SELECT snapshot FROM executions WHERE workspace = ? AND project = ? ORDER BY rowid DESC')
      .all(workspace.id, project.id).map(row => decode(row.snapshot));
  }

  async runNow(path: string, projectId: string, automationId: string, key: string = randomUUID()) {
    const workspace = await this.#catalog.getWorkspace(path);
    const project = await this.#published(workspace.path, projectId);
    const task = project.automations.find(item => item.id === automationId && item.enabled);
    if (!task) throw new AppError('AUTOMATION_NOT_FOUND', 'Enabled automation not found.', 404);
    return this.#dispatch(workspace, project, task, { key: `manual:${key}`, scheduledAt: new Date().toISOString() });
  }

  tick(now = new Date()): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#tick ??= this.#scan(now).finally(() => { this.#tick = undefined; });
    return this.#tick;
  }

  async #scan(now: Date) {
    for (const row of this.#db.prepare('SELECT * FROM activations').all()) {
      try {
        const workspace = await this.#catalog.getWorkspace(String(row.path));
        if (workspace.id !== row.workspace) continue;
        const project = await this.#published(workspace.path, String(row.project));
        if (project.revision !== row.revision) await this.activate(workspace.path, project.id, now);
        const pending = this.#db.prepare(`SELECT * FROM executions WHERE workspace = ? AND project = ?
          AND json_extract(snapshot, '$.status') = 'running'`).all(workspace.id, project.id);
        for (const entry of pending) {
          const run = decode(entry.snapshot);
          const task = project.automations.find(item => item.id === run.automationId && item.enabled);
          if (task && run.revision === project.revision) {
            await this.#dispatch(workspace, project, task, JSON.parse(String(entry.trigger)));
          } else {
            this.#finish(workspace.id, String(entry.event), run, 'skipped', 'Published automation changed before recovery.');
          }
        }
        for (const task of project.automations.filter(item => item.enabled)) {
          await this.#due(workspace, project, task, now);
        }
      } catch (error) {
        if (!(error instanceof AppError && ['WORKSPACE_NOT_FOUND', 'WORKSPACE_LOCKED', 'PROJECT_NOT_FOUND'].includes(error.code))) {
          process.emitWarning(String(error));
        }
      }
    }
  }

  async #due(workspace: Workspace, project: Project, task: Automation, now: Date) {
    const keys = [workspace.id, project.id, task.id];
    const state = this.#db.prepare('SELECT cursor FROM cursors WHERE workspace = ? AND project = ? AND task = ?').get(...keys);
    if (!state) return;
    const advance = (cursor: string) => this.#db.prepare('UPDATE cursors SET cursor = ? WHERE workspace = ? AND project = ? AND task = ?')
      .run(cursor, ...keys);
    const missed = (date: Date) => task.missed === 'skip' && now.getTime() - date.getTime() >= 60_000;
    if (task.trigger === 'daily') {
      let next = nextTime(String(state.cursor), task.time);
      while (next <= now && !this.#closing) {
        const scheduledAt = next.toISOString();
        await this.#dispatch(workspace, project, task, { key: `daily:${scheduledAt}`, scheduledAt, skip: missed(next) });
        advance(scheduledAt);
        next = nextTime(scheduledAt, task.time);
      }
      return;
    }
    const { datasetId } = project.bindings[task.binding];
    const versions = await this.#catalog.datasetVersions(workspace.path, datasetId);
    const baseline = versions.findIndex(version => version.id === state.cursor);
    if (baseline < 0) throw new AppError('DATASET_VERSION_NOT_FOUND', 'Missing automation baseline.', 404);
    for (let index = baseline + 1; index < versions.length; index++) {
      const version = versions[index];
      const skip = missed(new Date(version.createdAt));
      const detail = task.trigger === 'anomaly' && !skip
        ? await anomaly(this.#catalog, workspace.path, task, versions[index - 1], version) : undefined;
      if (detail !== '') {
        await this.#dispatch(workspace, project, task, { key: `${task.trigger}:${version.id}`, scheduledAt: version.createdAt,
          versionId: version.id, baselineId: versions[index - 1].id, detail, skip });
      }
      advance(version.id);
    }
  }

  async #dispatch(workspace: Workspace, project: Project, task: Automation, event: Trigger): Promise<AutomationRun> {
    const keys = [workspace.id, project.id, task.id, event.key];
    const binding = project.bindings[task.binding];
    if (!event.versionId && !event.skip) {
      const versions = await this.#catalog.datasetVersions(workspace.path, binding.datasetId);
      event.versionId = versions.findLast(version => Date.parse(version.createdAt) <= Date.parse(event.scheduledAt))?.id ?? binding.versionId;
    }
    const existing = this.#db.prepare('SELECT snapshot, trigger FROM executions WHERE workspace = ? AND project = ? AND task = ? AND event = ?').get(...keys);
    if (existing) event = JSON.parse(String(existing.trigger));
    const metric = project.metrics.find(item => item.id === task.metricId && item.binding === task.binding);
    const run: AutomationRun = existing ? decode(existing.snapshot) : {
      id: randomUUID(), projectId: project.id, revision: project.revision, automationId: task.id, trigger: event.key,
      scheduledAt: event.scheduledAt, ...(!event.skip && { startedAt: new Date().toISOString() }), status: 'running',
      bindings: { ...project.bindings, [task.binding]: { ...binding, versionId: event.versionId ?? binding.versionId } },
      ...(task.metricId && { metricId: task.metricId, metricRevision: task.metricRevision ?? metric?.revision }),
      ...(event.detail && { alert: event.detail }),
      ...(event.baselineId && { baseline: { datasetId: binding.datasetId, versionId: event.baselineId } }),
    };
    if (run.status !== 'running') return run;
    const pending = this.#active.get(run.id);
    if (pending) return pending;
    if (!existing) this.#db.prepare('INSERT INTO executions (workspace, project, task, event, trigger, snapshot) VALUES (?, ?, ?, ?, ?, ?)')
      .run(...keys, JSON.stringify(event), JSON.stringify(run));
    if (event.skip) return this.#finish(workspace.id, event.key, run, 'skipped', 'Skipped according to the missed schedule policy.');
    const execute = async () => {
      try {
        const current = await this.#published(workspace.path, project.id);
        if (current.revision !== run.revision) return this.#finish(workspace.id, event.key, run, 'skipped', 'Published revision changed.');
        if (run.metricId && (!metric || metric.revision !== run.metricRevision)) {
          throw new AppError('METRIC_REVISION_CONFLICT', '任务引用的指标或修订已经变化，请重新选择指标并应用项目。', 409);
        }
        if (run.bindings) current.bindings = structuredClone(run.bindings);
        else if (event.versionId) current.bindings[task.binding].versionId = event.versionId;
        const selected = run.metricId ? { ...task, metricId: run.metricId, metricRevision: run.metricRevision } : task;
        const result = await this.#execute(workspace.path, current, selected, run.id);
        if (typeof result === 'string') {
          return this.#finish(workspace.id, event.key, run, 'succeeded', [event.detail, result].filter(Boolean).join('\n'));
        }
        const analysis = analysisSchema.parse(result);
        const resolved = analysis.bindings[task.binding];
        const expected = current.bindings[task.binding];
        if (resolved?.datasetId !== expected.datasetId || resolved.versionId !== expected.versionId) {
          throw new AppError('AUTOMATION_INPUT_CHANGED', '实际分析输入与触发时固定的版本不符。', 409);
        }
        if (run.metricId && !analysis.findings.some(item => item.metric?.id === run.metricId && item.metric?.revision === run.metricRevision)) {
          throw new AppError('METRIC_REVISION_CONFLICT', '分析结果未包含任务指定的指标修订。', 409);
        }
        const completed = { ...run, analysis, bindings: analysis.bindings };
        return this.#finish(workspace.id, event.key, completed, 'succeeded', analysis.findings.map(item => item.summary).join('\n'));
      } catch (error) {
        return this.#finish(workspace.id, event.key, run, 'failed', error instanceof Error ? error.message : String(error));
      }
    };
    const execution = execute().finally(() => this.#active.delete(run.id));
    this.#active.set(run.id, execution);
    return execution;
  }

  #finish(workspace: string, event: string, run: AutomationRun, status: AutomationRun['status'], result: string) {
    const completed = { ...run, status, result, completedAt: new Date().toISOString() };
    this.#db.prepare('UPDATE executions SET snapshot = ? WHERE workspace = ? AND project = ? AND task = ? AND event = ?')
      .run(JSON.stringify(completed), workspace, run.projectId, run.automationId, event);
    return completed;
  }

  close() {
    clearInterval(this.#timer);
    this.#closing ??= Promise.allSettled([this.#tick, ...this.#active.values()]).then(() => this.#db.close());
    return this.#closing;
  }
}
