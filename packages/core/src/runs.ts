import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError, datasetVersionSchema, duckLakeSnapshotIdSchema, qualityReportSchema, runSchema } from '@data-governor/protocol';
import type { DatasetVersion, DuckLakeBacking, DuckLakeCommit, PipelineRevision, QualityReport, Run, StartRunInput } from '@data-governor/protocol';
import type { LocalStorage } from '@data-governor/storage';
import type { S3Storage } from '@data-governor/storage/s3';
import { computeUnavailable } from './compute.ts';
import type { CatalogCompute, ManagedTables } from './compute.ts';
import { transaction } from './database.ts';
import type { WorkspaceSession } from './workspace.ts';

type RunCatalog = Pick<WorkspaceSession, 'workspace' | 'getPipeline' | 'currentVersion' | 'datasetVersionMetadata' | 'resolveDatasetFiles' | 'insertDatasetVersion'>;
type ApprovalIntent = DuckLakeCommit & { candidateBytes: number; approvedBy: string };
type Fingerprint = Pick<DatasetVersion, 'sha256' | 'bytes'>;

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

function requireTargetStorage(head: DatasetVersion | undefined, output: PipelineRevision['output']): void {
  if (head?.backing?.kind === 'ducklake' && output.storage !== 'ducklake') {
    throw new AppError('DUCKLAKE_TARGET_REQUIRES_OPT_IN', 'The target Dataset requires a Pipeline output with DuckLake storage enabled.', 409);
  }
  if (head?.backing?.kind === 's3' && (output.storage !== 's3' || head.backing.profile !== output.s3Profile)) {
    throw new AppError('S3_TARGET_REQUIRES_OPT_IN', 'The target Dataset requires output to its configured S3 profile.', 409);
  }
}

export class RunStore {
  readonly #db: DatabaseSync;
  readonly #storage: LocalStorage;
  readonly #catalog: RunCatalog;
  readonly #tables?: ManagedTables;
  readonly #s3?: S3Storage;
  readonly #executions = new Map<string, AbortController>();
  readonly #pythonTasks = new Map<string, Promise<void>>();
  readonly #approvals = new Map<string, Promise<Run>>();
  #approvalTail = Promise.resolve();

  constructor(db: DatabaseSync, storage: LocalStorage, catalog: RunCatalog, tables?: ManagedTables, s3?: S3Storage) {
    this.#db = db;
    this.#storage = storage;
    this.#catalog = catalog;
    this.#tables = tables;
    this.#s3 = s3;
  }

  start(input: StartRunInput, compute: CatalogCompute, shutdown: AbortSignal): { run: Run; task?: Promise<void> } {
    const existing = this.#db.prepare('SELECT snapshot FROM runs WHERE idempotency_key = ?').get(input.idempotencyKey);
    if (existing) {
      const run = runSchema.parse(JSON.parse(String(existing.snapshot)));
      if (run.pipelineId !== input.pipelineId || run.revision !== input.revision || run.authorizedBy !== input.authorizedBy ||
          Boolean(run.python) !== (input.executor === 'python')) {
        throw new AppError('IDEMPOTENCY_CONFLICT', 'The idempotency key already identifies a different Run request.', 409);
      }
      return { run };
    }

    const { pipeline, derivedDatasetId } = this.#catalog.getPipeline(input.pipelineId, input.revision);
    if (Boolean(pipeline.python) !== (input.executor === 'python')) {
      throw new AppError('EXECUTOR_AUTHORIZATION_REQUIRED', 'Explicit Python authorization must match the registered Pipeline executor.', 422);
    }
    if (!compute.verifyDataset || (!pipeline.python && !compute.transformDataset)) throw computeUnavailable();
    if (pipeline.python && !compute.python) throw new AppError('PYTHON_UNAVAILABLE', 'Python execution requires a Windows x64 Daemon.', 503);
    if (pipeline.output.storage === 'ducklake') this.#managedTables();
    if (pipeline.output.s3Profile) this.#managedS3().managedNamespace(pipeline.output.s3Profile);
    const targetDatasetId = pipeline.output.kind === 'existing' ? pipeline.output.datasetId : derivedDatasetId;
    if (!targetDatasetId) throw new Error('A derived Dataset identity is missing.');
    const head = this.#catalog.currentVersion(targetDatasetId);
    requireTargetStorage(head, pipeline.output);
    const run: Run = {
      id: randomUUID(), pipelineId: pipeline.id, revision: pipeline.revision, input: pipeline.input,
      ...(pipeline.inputs && { inputs: pipeline.inputs }),
      targetDatasetId, targetVersionId: head?.id ?? null,
      authorizedBy: input.authorizedBy, createdAt: new Date().toISOString(), status: 'running',
    };
    if (pipeline.python) {
      const version = this.#catalog.datasetVersionMetadata(pipeline.input);
      run.python = { ...pipeline.python, pipelineSha256: pipeline.sha256, inputSha256: version.sha256, inputBytes: version.bytes };
    }
    const candidateId = randomUUID();
    this.#db.prepare(`
      INSERT INTO runs (id, pipeline_id, revision, idempotency_key, snapshot, candidate_id) VALUES (?, ?, ?, ?, ?, ?)
    `).run(run.id, pipeline.id, pipeline.revision, input.idempotencyKey, JSON.stringify(run), candidateId);

    const controller = new AbortController();
    this.#executions.set(run.id, controller);
    const signal = AbortSignal.any([controller.signal, shutdown]);
    const task = this.#execute(structuredClone(run), pipeline, candidateId, compute, signal);
    if (pipeline.python) {
      this.#pythonTasks.set(run.id, task);
      const remove = () => this.#pythonTasks.delete(run.id);
      void task.then(remove, remove);
    }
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
    if (run.status === 'cancelled') {
      await this.#pythonTasks.get(id);
      return this.get(id);
    }
    if (this.#approvals.has(id) || this.#pendingIntent()?.runId === id ||
        !['running', 'validating', 'awaiting_approval'].includes(run.status)) {
      throw new AppError('RUN_NOT_CANCELLABLE', 'The Run cannot be cancelled in its current state.', 409);
    }
    const cancelled: Run = { ...run, status: 'cancelled' };
    transaction(this.#db, () => {
      this.#save(cancelled);
      this.#db.prepare('DELETE FROM s3_approval_intents WHERE run_id = ?').run(id);
    });
    const execution = this.#executions.get(id);
    if (execution) execution.abort();
    else await this.#settleCandidate(cancelled, String(this.#row(id).candidate_id)).catch(() => {});
    await this.#pythonTasks.get(id);
    return this.get(id);
  }

  async approve(id: string, approvedBy: string, signal: AbortSignal): Promise<Run> {
    const pending = this.#approvals.get(id);
    if (pending) return pending;
    const approval = this.#approvalTail.then(() => this.#publish(id, approvedBy, signal));
    this.#approvalTail = approval.then(() => {}, () => {});
    this.#approvals.set(id, approval);
    try {
      return await approval;
    } finally {
      this.#approvals.delete(id);
    }
  }

  async recover(): Promise<void> {
    const pending = this.#pendingIntent();
    if (pending && this.#tables) {
      // Leave inconclusive evidence pending so the Workspace can still serve other datasets.
      await this.#reconcile(pending).catch(() => {});
    }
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
    compute: CatalogCompute, signal: AbortSignal): Promise<void> {
    let run = initial;
    try {
      signal.throwIfAborted();
      const files = await this.#catalog.resolveDatasetFiles(run.input, run.inputs, signal);
      signal.throwIfAborted();
      const outputPath = this.#storage.stagedParquetPath(candidateId);
      if (run.python) {
        const provenance = run.python;
        await compute.python!.execute({
          workspace: this.#catalog.workspace, runId: run.id, filePath: files.filePath, outputPath, provenance, signal,
          record: evidence => {
            const current = this.get(run.id);
            run = { ...current, python: { ...current.python!, ...evidence } };
            this.#save(run);
          },
        });
      } else {
        await compute.transformDataset!({ ...files, outputPath, sql: pipeline.sql!, parameters: pipeline.parameters!, signal });
      }
      signal.throwIfAborted();
      run = { ...run, status: 'validating' };
      this.#save(run);
      const fingerprint = await this.#storage.fingerprintStagedParquet(candidateId, signal);
      signal.throwIfAborted();
      const report = validateReport(await compute.verifyDataset!({ filePath: outputPath, contract: pipeline.contract, signal }), pipeline.contract);
      const candidate = run.python?.candidate;
      if (run.python && (!candidate || candidate.sha256 !== fingerprint.sha256 || candidate.bytes !== fingerprint.bytes || candidate.rowCount !== report.rowCount)) {
        throw new AppError('PYTHON_CANDIDATE_MISMATCH', 'The Python manifest disagrees with the independently verified Parquet candidate.', 422);
      }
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

  async #publish(id: string, approvedBy: string, signal: AbortSignal): Promise<Run> {
    let run = this.get(id);
    if (run.status === 'succeeded') return run;
    if (run.status === 'conflicted') {
      throw new AppError('TARGET_VERSION_CONFLICT', run.error?.message ?? 'The target Dataset head has changed.', 409);
    }
    if (run.status !== 'awaiting_approval' || !run.report?.passed) {
      throw new AppError('RUN_NOT_APPROVABLE', 'Only a verified candidate awaiting approval can be published.', 409);
    }

    const { pipeline } = this.#catalog.getPipeline(run.pipelineId, run.revision);
    const managed = pipeline.output.storage === 'ducklake';
    const pending = this.#pendingIntent();
    if (pending && (managed || pending.datasetId === run.targetDatasetId)) {
      await this.#reconcile(pending);
      run = this.get(id);
      if (run.status === 'succeeded') return run;
    }

    const head = this.#catalog.currentVersion(run.targetDatasetId);
    const row = this.#row(id);
    const candidateId = datasetVersionSchema.shape.id.parse(row.candidate_id);
    const fingerprint = await this.#verifiedCandidate(candidateId, row.candidate_sha256, row.candidate_bytes);
    if ((head?.id ?? null) !== run.targetVersionId) {
      const conflict = this.#recordConflict(run, approvedBy, head);
      if (pipeline.output.s3Profile) this.#db.prepare('DELETE FROM s3_approval_intents WHERE run_id = ?').run(id);
      throw new AppError('TARGET_VERSION_CONFLICT', conflict.error!.message, 409);
    }
    requireTargetStorage(head, pipeline.output);
    if (managed) {
      return this.#publishManaged(this.#managedTables(), run, approvedBy, candidateId, fingerprint, head?.backing?.kind === 'ducklake' ? head.backing : undefined);
    }
    if (pipeline.output.s3Profile) {
      return this.#publishS3(run, approvedBy, candidateId, fingerprint, pipeline.output.s3Profile, head, signal);
    }

    await this.#storage.discardPublication(candidateId);
    let settled: Run;
    try {
      await this.#storage.publishParquet(candidateId);
      settled = transaction(this.#db, () => {
        const head = this.#catalog.currentVersion(run.targetDatasetId);
        if ((head?.id ?? null) !== run.targetVersionId) {
          return this.#recordConflict(run, approvedBy, head);
        }
        return this.#recordOutput(run, approvedBy, candidateId, fingerprint, head);
      });
    } finally {
      if (!this.#db.isTransaction) await this.#settleCandidate(this.get(id), candidateId).catch(() => {});
    }
    if (settled.status === 'conflicted') throw new AppError('TARGET_VERSION_CONFLICT', settled.error!.message, 409);
    return settled;
  }

  async #verifiedCandidate(id: string, sha256: unknown, bytes: unknown): Promise<Fingerprint> {
    const fingerprint = await this.#storage.fingerprintStagedParquet(id);
    if (fingerprint.sha256 !== sha256 || fingerprint.bytes !== bytes) {
      throw new AppError('CANDIDATE_CHANGED', 'The candidate no longer matches its verified fingerprint.', 409);
    }
    return fingerprint;
  }

  #managedTables(): ManagedTables {
    if (!this.#tables) throw new AppError('DUCKLAKE_DISABLED', 'The Daemon operator must enable managed DuckLake tables.', 503);
    return this.#tables;
  }

  #managedS3(): S3Storage {
    if (!this.#s3) throw new AppError('S3_UNAVAILABLE', 'Managed S3 is unavailable in this catalog.', 503);
    return this.#s3;
  }

  async #publishS3(run: Run, approvedBy: string, candidateId: string, fingerprint: Fingerprint, profile: string,
    head: DatasetVersion | undefined, signal: AbortSignal): Promise<Run> {
    const s3 = this.#managedS3();
    const namespace = s3.managedNamespace(profile);
    if (head?.backing?.kind === 's3' && head.backing.namespace !== namespace) {
      throw new AppError('S3_PROFILE_CHANGED', 'The S3 profile no longer identifies the target Dataset namespace.', 409);
    }
    const intent = transaction(this.#db, () => {
      const existing = this.#db.prepare('SELECT namespace, approved_by FROM s3_approval_intents WHERE run_id = ?').get(run.id);
      if (existing) return { namespace: String(existing.namespace), approvedBy: String(existing.approved_by) };
      this.#db.prepare('INSERT INTO s3_approval_intents (run_id, namespace, approved_by) VALUES (?, ?, ?)').run(run.id, namespace, approvedBy);
      return { namespace, approvedBy };
    });
    try {
      const backing = await s3.publish(profile, intent.namespace, this.#catalog.workspace.id, candidateId,
        this.#storage.stagedParquetPath(candidateId), fingerprint, AbortSignal.any([signal, AbortSignal.timeout(600_000)]));
      signal.throwIfAborted();
      const result = transaction(this.#db, () => {
        const result = this.#recordOutput(run, intent.approvedBy, candidateId, fingerprint, head, backing);
        this.#db.prepare('DELETE FROM s3_approval_intents WHERE run_id = ?').run(run.id);
        return result;
      });
      await this.#settleCandidate(result, candidateId).catch(() => {});
      return result;
    } catch (error) {
      const failure = error instanceof AppError ? error : new AppError('S3_APPROVAL_PENDING', 'Retry approval to reconcile the managed S3 candidate.', 503, true);
      this.#save({ ...run, error: { code: failure.code, message: failure.message, retryable: failure.retryable } });
      throw failure;
    }
  }

  #pendingIntent(): ApprovalIntent | undefined {
    const row = this.#db.prepare('SELECT * FROM ducklake_approval_intent WHERE singleton = 1').get();
    if (!row) return;
    return {
      runId: runSchema.shape.id.parse(row.run_id),
      datasetId: datasetVersionSchema.shape.datasetId.parse(row.dataset_id),
      candidateId: datasetVersionSchema.shape.id.parse(row.candidate_id),
      candidateSha256: datasetVersionSchema.shape.sha256.parse(row.candidate_sha256),
      candidateBytes: datasetVersionSchema.shape.bytes.parse(row.candidate_bytes),
      baseSnapshot: duckLakeSnapshotIdSchema.parse(row.base_snapshot),
      approvedBy: runSchema.shape.approvedBy.unwrap().parse(row.approved_by),
    };
  }

  async #publishManaged(tables: ManagedTables, run: Run, approvedBy: string, candidateId: string,
    fingerprint: Fingerprint, previous?: DuckLakeBacking): Promise<Run> {
    const workspace = this.#catalog.workspace;
    const latest = this.#db.prepare('SELECT snapshot_id FROM ducklake_backings ORDER BY length(snapshot_id) DESC, snapshot_id DESC LIMIT 1').get();
    const baseSnapshot = duckLakeSnapshotIdSchema.parse(await tables.prepare(workspace, Boolean(latest)));
    if (baseSnapshot !== (latest?.snapshot_id ?? '1')) {
      throw new AppError('DUCKLAKE_RECONCILIATION_REQUIRED', 'The managed catalog head differs from the last published snapshot.', 409, true);
    }
    const intent = {
      runId: run.id, datasetId: run.targetDatasetId, candidateId, candidateSha256: fingerprint.sha256,
      candidateBytes: fingerprint.bytes, baseSnapshot, approvedBy,
    };
    transaction(this.#db, () => {
      this.#db.prepare(`INSERT INTO ducklake_approval_intent
        (singleton, run_id, dataset_id, candidate_id, candidate_sha256, candidate_bytes, base_snapshot, approved_by)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?)`)
        .run(run.id, intent.datasetId, candidateId, fingerprint.sha256, fingerprint.bytes, baseSnapshot, approvedBy);
      this.#save({ ...run, error: {
        code: 'DUCKLAKE_APPROVAL_PENDING', message: 'The managed commit is pending. Retry approval to reconcile it.', retryable: true,
      } });
    });
    try {
      await tables.commit(workspace, intent, this.#storage.stagedParquetPath(candidateId), previous);
    } catch (error) {
      const recovered = await this.#reconcile(intent).catch(() => undefined);
      if (recovered) return recovered;
      throw error;
    }
    const committed = await this.#reconcile(intent);
    if (!committed) throw new AppError('DUCKLAKE_COMMIT_MISSING', 'DuckLake did not record the approved candidate.', 500, true);
    return committed;
  }

  async #reconcile(intent: ApprovalIntent): Promise<Run | undefined> {
    const tables = this.#managedTables();
    try {
      return await this.#settleManaged(tables, intent);
    } catch (error) {
      const run = this.get(intent.runId);
      if (run.status === 'awaiting_approval') {
        const message = error instanceof AppError ? error.message : 'The managed commit could not be verified or published. Retry approval to reconcile it.';
        this.#save({ ...run, error: { code: 'DUCKLAKE_RECONCILIATION_REQUIRED', message, retryable: true } });
      }
      throw error;
    }
  }

  async #settleManaged(tables: ManagedTables, intent: ApprovalIntent): Promise<Run | undefined> {
    const { runId, candidateId } = intent;
    const run = this.get(runId);
    const head = this.#catalog.currentVersion(intent.datasetId);
    const row = this.#row(runId);
    if (run.status !== 'awaiting_approval' || !run.report?.passed || intent.datasetId !== run.targetDatasetId ||
        row.candidate_id !== candidateId || row.candidate_sha256 !== intent.candidateSha256 ||
        row.candidate_bytes !== intent.candidateBytes || (head?.id ?? null) !== run.targetVersionId) {
      throw new AppError('DUCKLAKE_RECONCILIATION_REQUIRED', 'The managed intent no longer matches the approved candidate or Dataset head.', 409, true);
    }

    await this.#storage.settleImport(candidateId, false, 'snapshot');
    const backing = await tables.reconcile(this.#catalog.workspace, intent, this.#storage.stagedParquetPath(candidateId),
      this.#storage.stagedParquetPath(candidateId, 'snapshot'));
    if (!backing) {
      transaction(this.#db, () => {
        this.#save({ ...run, error: undefined });
        this.#db.prepare('DELETE FROM ducklake_approval_intent WHERE run_id = ?').run(runId);
      });
      return;
    }

    await this.#verifiedCandidate(candidateId, intent.candidateSha256, intent.candidateBytes);
    const fingerprint = await this.#storage.fingerprintStagedParquet(candidateId, undefined, 'snapshot');
    await this.#storage.publishParquet(candidateId, 'snapshot');
    const committed = transaction(this.#db, () => {
      const output = this.#recordOutput(run, intent.approvedBy, candidateId, fingerprint, head, backing);
      this.#db.prepare('DELETE FROM ducklake_approval_intent WHERE run_id = ?').run(runId);
      return output;
    });
    await this.#settleCandidate(committed, candidateId).catch(() => {});
    return committed;
  }

  #recordOutput(run: Run, approvedBy: string, id: string, fingerprint: Fingerprint, head?: DatasetVersion, backing?: DatasetVersion['backing']): Run {
    const { pipeline } = this.#catalog.getPipeline(run.pipelineId, run.revision);
    const output = datasetVersionSchema.parse({
      workspaceId: this.#catalog.workspace.id, datasetId: run.targetDatasetId, id,
      version: (head?.version ?? 0) + 1, name: head?.name ?? (pipeline.output.kind === 'new' ? pipeline.output.name : undefined),
      sourcePath: `run:${run.id}`, ...fingerprint, createdAt: new Date().toISOString(), ...(backing && { backing }),
    });
    this.#catalog.insertDatasetVersion(output);
    const { error: _error, ...reviewed } = run;
    const committed: Run = { ...reviewed, approvedBy, output, status: 'succeeded' };
    this.#db.prepare('UPDATE runs SET snapshot = ?, output_version_id = ? WHERE id = ?')
      .run(JSON.stringify(committed), output.id, run.id);
    return committed;
  }

  #recordConflict(run: Run, approvedBy: string, head?: DatasetVersion): Run {
    const conflict: Run = { ...run, approvedBy, status: 'conflicted', error: {
      code: 'TARGET_VERSION_CONFLICT',
      message: `The target Dataset head changed from ${run.targetVersionId ?? 'empty'} to ${head?.id ?? 'empty'}.`,
      retryable: false,
    } };
    this.#save(conflict);
    return conflict;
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
    if (run.output?.backing?.kind === 'ducklake') await this.#storage.settleImport(id, true, 'snapshot');
    await this.#storage.settleImport(id, run.status === 'succeeded');
    this.#db.prepare('UPDATE runs SET candidate_id = NULL WHERE id = ?').run(run.id);
  }
}
