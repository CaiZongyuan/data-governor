import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError, datasetVersionSchema, qualityReportSchema, runSchema } from '@data-governor/protocol';
import type { DatasetVersion, PipelineRevision, QualityReport, Run, StartRunInput } from '@data-governor/protocol';
import type { LocalStorage } from '@data-governor/storage';
import { computeUnavailable } from './compute.ts';
import type { CatalogCompute } from './compute.ts';
import { transaction } from './database.ts';
import type { WorkspaceSession } from './workspace.ts';

type RunCatalog = Pick<WorkspaceSession, 'workspace' | 'getPipeline' | 'currentVersion' | 'resolveDatasetVersion' | 'insertDatasetVersion'>;

function validateReport(value: QualityReport, contract: PipelineRevision['contract']): QualityReport {
  const report = qualityReportSchema.parse(value);
  const rules = new Map(contract.map(rule => [rule.id, rule.severity]));
  for (const { ruleId, severity, checked, failed } of report.results) {
    if (rules.get(ruleId) !== severity || failed > checked || checked > report.rowCount) {
      throw new AppError('INVALID_QUALITY_REPORT', 'The verifier returned results inconsistent with the registered contract.', 500);
    }
    rules.delete(ruleId);
  }
  const passed = !report.results.some(result => result.severity === 'error' && result.failed > 0);
  if (rules.size || passed !== report.passed) {
    throw new AppError('INVALID_QUALITY_REPORT', 'The verifier returned a verdict inconsistent with the registered contract.', 500);
  }
  return report;
}

function interrupted(run: Run): Run {
  return { ...run, status: 'interrupted', error: {
    code: 'RUN_INTERRUPTED', message: 'The catalog stopped before the Run completed.', retryable: true,
  } };
}

export class RunStore {
  readonly #db: DatabaseSync;
  readonly #storage: LocalStorage;
  readonly #catalog: RunCatalog;
  readonly #executions = new Map<string, AbortController>();
  readonly #approvals = new Map<string, Promise<Run>>();

  constructor(db: DatabaseSync, storage: LocalStorage, catalog: RunCatalog) {
    this.#db = db;
    this.#storage = storage;
    this.#catalog = catalog;
  }

  start(input: StartRunInput, compute: CatalogCompute, shutdown: AbortSignal): { run: Run; task?: Promise<void> } {
    const existing = this.#db.prepare('SELECT snapshot FROM runs WHERE idempotency_key = ?').get(input.idempotencyKey);
    if (existing) {
      const run = runSchema.parse(JSON.parse(String(existing.snapshot)));
      if (run.pipelineId !== input.pipelineId || run.revision !== input.revision || run.authorizedBy !== input.authorizedBy) {
        throw new AppError('IDEMPOTENCY_CONFLICT', 'The idempotency key already identifies a different Run request.', 409);
      }
      return { run };
    }

    if (!compute.transformDataset || !compute.verifyDataset) throw computeUnavailable();
    const { pipeline, derivedDatasetId } = this.#catalog.getPipeline(input.pipelineId, input.revision);
    const targetDatasetId = pipeline.output.kind === 'existing' ? pipeline.output.datasetId : derivedDatasetId;
    if (!targetDatasetId) throw new Error('A derived Dataset identity is missing.');
    const run: Run = {
      id: randomUUID(), pipelineId: pipeline.id, revision: pipeline.revision, input: pipeline.input,
      targetDatasetId, targetVersionId: this.#catalog.currentVersion(targetDatasetId)?.id ?? null,
      authorizedBy: input.authorizedBy, createdAt: new Date().toISOString(), status: 'running',
    };
    const candidateId = randomUUID();
    this.#db.prepare(`
      INSERT INTO runs (id, pipeline_id, revision, idempotency_key, snapshot, candidate_id) VALUES (?, ?, ?, ?, ?, ?)
    `).run(run.id, pipeline.id, pipeline.revision, input.idempotencyKey, JSON.stringify(run), candidateId);

    const controller = new AbortController();
    this.#executions.set(run.id, controller);
    const signal = AbortSignal.any([controller.signal, shutdown]);
    const task = this.#execute(structuredClone(run), pipeline, candidateId, {
      transformDataset: compute.transformDataset.bind(compute), verifyDataset: compute.verifyDataset.bind(compute),
    }, signal);
    return { run, task };
  }

  get(id: string): Run {
    return runSchema.parse(JSON.parse(String(this.#row(id).snapshot)));
  }

  list(): Run[] {
    return this.#db.prepare('SELECT snapshot FROM runs ORDER BY rowid DESC').all()
      .map(row => runSchema.parse(JSON.parse(String(row.snapshot))));
  }

  forOutput(versionId: string): Run | undefined {
    const row = this.#db.prepare('SELECT snapshot FROM runs WHERE output_version_id = ?').get(versionId);
    return row && runSchema.parse(JSON.parse(String(row.snapshot)));
  }

  async cancel(id: string): Promise<Run> {
    const run = this.get(id);
    if (run.status === 'cancelled') return run;
    if (this.#approvals.has(id) || !['running', 'validating', 'awaiting_approval'].includes(run.status)) {
      throw new AppError('RUN_NOT_CANCELLABLE', 'The Run cannot be cancelled in its current state.', 409);
    }
    const cancelled: Run = { ...run, status: 'cancelled' };
    this.#save(cancelled);
    const execution = this.#executions.get(id);
    if (execution) execution.abort();
    else await this.#settleCandidate(cancelled, String(this.#row(id).candidate_id)).catch(() => {});
    return cancelled;
  }

  async approve(id: string, approvedBy: string): Promise<Run> {
    const pending = this.#approvals.get(id);
    if (pending) return pending;
    const approval = this.#publish(id, approvedBy);
    this.#approvals.set(id, approval);
    try {
      return await approval;
    } finally {
      this.#approvals.delete(id);
    }
  }

  async recover(): Promise<void> {
    const rows = this.#db.prepare('SELECT snapshot, candidate_id FROM runs WHERE candidate_id IS NOT NULL').all();
    for (const row of rows) {
      let run = runSchema.parse(JSON.parse(String(row.snapshot)));
      if (run.status === 'running' || run.status === 'validating') {
        run = interrupted(run);
        this.#save(run);
      }
      await this.#settleCandidate(run, String(row.candidate_id));
    }
  }

  async #execute(initial: Run, pipeline: PipelineRevision, candidateId: string,
    compute: Required<Pick<CatalogCompute, 'transformDataset' | 'verifyDataset'>>, signal: AbortSignal): Promise<void> {
    let run = initial;
    try {
      signal.throwIfAborted();
      const { filePath } = await this.#catalog.resolveDatasetVersion(run.input.datasetId, run.input.versionId);
      signal.throwIfAborted();
      const outputPath = this.#storage.stagedParquetPath(candidateId);
      await compute.transformDataset({ filePath, outputPath, sql: pipeline.sql, parameters: pipeline.parameters, signal });
      signal.throwIfAborted();
      run = { ...run, status: 'validating' };
      this.#save(run);
      const fingerprint = await this.#storage.fingerprintStagedParquet(candidateId, signal);
      signal.throwIfAborted();
      const report = validateReport(await compute.verifyDataset({ filePath: outputPath, contract: pipeline.contract, signal }), pipeline.contract);
      signal.throwIfAborted();
      if (report.passed) {
        run = { ...run, report, status: 'awaiting_approval' };
        this.#db.prepare('UPDATE runs SET snapshot = ?, candidate_sha256 = ?, candidate_bytes = ? WHERE id = ?')
          .run(JSON.stringify(run), fingerprint.sha256, fingerprint.bytes, run.id);
      } else {
        run = { ...run, report, status: 'failed', error: {
          code: 'QUALITY_CHECK_FAILED', message: 'The candidate failed one or more error-level quality rules.', retryable: false,
        } };
        this.#save(run);
      }
    } catch (error) {
      run = this.get(run.id);
      if (run.status !== 'cancelled') {
        const failure = error instanceof AppError ? error : new AppError('RUN_FAILED', 'The Run could not complete.', 500);
        run = signal.aborted ? interrupted(run) : { ...run, status: 'failed', error: {
          code: failure.code, message: failure.message, retryable: failure.retryable,
        } };
        this.#save(run);
      }
    } finally {
      this.#executions.delete(run.id);
      if (run.status !== 'awaiting_approval') await this.#settleCandidate(run, candidateId).catch(() => {});
    }
  }

  async #publish(id: string, approvedBy: string): Promise<Run> {
    const row = this.#row(id);
    const run = runSchema.parse(JSON.parse(String(row.snapshot)));
    if (run.status === 'succeeded') return run;
    if (run.status === 'conflicted') {
      throw new AppError('TARGET_VERSION_CONFLICT', run.error?.message ?? 'The target Dataset head has changed.', 409);
    }
    if (run.status !== 'awaiting_approval' || !run.report?.passed) {
      throw new AppError('RUN_NOT_APPROVABLE', 'Only a verified candidate awaiting approval can be published.', 409);
    }

    const candidateId = datasetVersionSchema.shape.id.parse(row.candidate_id);
    const { pipeline } = this.#catalog.getPipeline(run.pipelineId, run.revision);
    const fingerprint = await this.#storage.fingerprintStagedParquet(candidateId);
    if (fingerprint.sha256 !== row.candidate_sha256 || fingerprint.bytes !== row.candidate_bytes) {
      throw new AppError('CANDIDATE_CHANGED', 'The candidate no longer matches its verified fingerprint.', 409);
    }

    await this.#storage.discardPublication(candidateId);
    let settled: Run;
    try {
      await this.#storage.publishParquet(candidateId);
      settled = transaction(this.#db, () => {
        const head = this.#catalog.currentVersion(run.targetDatasetId);
        if ((head?.id ?? null) !== run.targetVersionId) {
          const conflict: Run = { ...run, approvedBy, status: 'conflicted', error: {
            code: 'TARGET_VERSION_CONFLICT',
            message: `The target Dataset head changed from ${run.targetVersionId ?? 'empty'} to ${head?.id ?? 'empty'}.`,
            retryable: false,
          } };
          this.#save(conflict);
          return conflict;
        }
        const output: DatasetVersion = datasetVersionSchema.parse({
          workspaceId: this.#catalog.workspace.id, datasetId: run.targetDatasetId, id: candidateId,
          version: (head?.version ?? 0) + 1, name: head?.name ?? (pipeline.output.kind === 'new' ? pipeline.output.name : undefined),
          sourcePath: `run:${run.id}`, ...fingerprint, createdAt: new Date().toISOString(),
        });
        this.#catalog.insertDatasetVersion(output);
        const committed: Run = { ...run, approvedBy, output, status: 'succeeded' };
        this.#db.prepare('UPDATE runs SET snapshot = ?, output_version_id = ? WHERE id = ?')
          .run(JSON.stringify(committed), output.id, id);
        return committed;
      });
    } finally {
      if (!this.#db.isTransaction) await this.#settleCandidate(this.get(id), candidateId).catch(() => {});
    }
    if (settled.status === 'conflicted') throw new AppError('TARGET_VERSION_CONFLICT', settled.error!.message, 409);
    return settled;
  }

  #row(id: string) {
    const row = this.#db.prepare('SELECT snapshot, candidate_id, candidate_sha256, candidate_bytes FROM runs WHERE id = ?').get(id);
    if (!row) throw new AppError('RUN_NOT_FOUND', 'The Run could not be found in this workspace.', 404);
    return row;
  }

  #save(run: Run): void {
    this.#db.prepare('UPDATE runs SET snapshot = ? WHERE id = ?').run(JSON.stringify(run), run.id);
  }

  async #settleCandidate(run: Run, id: string): Promise<void> {
    if (run.status === 'awaiting_approval' || run.status === 'conflicted') {
      await this.#storage.discardPublication(id);
      return;
    }
    await this.#storage.settleImport(id, run.status === 'succeeded');
    this.#db.prepare('UPDATE runs SET candidate_id = NULL WHERE id = ?').run(run.id);
  }
}
