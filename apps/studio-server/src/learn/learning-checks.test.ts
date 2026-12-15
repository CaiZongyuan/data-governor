import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Catalog } from '@data-governor/core';
import type { QualityRule, QueryResult, Run } from '@data-governor/protocol';
import type { LearningEvidence, LearningState } from '@data-governor/protocol/learn';
import { exercises } from '@data-governor/protocol/northstar';
import { assessRun, resultMismatch } from './learning-checks.ts';

test('lesson comparisons preserve numeric values across integer widths and reject strings or lists in amount fields', () => {
  const result = (type: string, value: QueryResult['rows'][number][number]): QueryResult => ({
    columns: [{ name: 'net', type }], rows: [[value]], limit: 100, offset: 0, hasMore: false,
  });
  const expected = result('BIGINT', '100');
  assert.equal(resultMismatch(result('INTEGER', 100), expected), undefined);
  assert.match(resultMismatch(result('VARCHAR', '100'), expected) ?? '', /net/);
  assert.match(resultMismatch(result('INTEGER[]', [100]), expected) ?? '', /net/);
  assert.ok(resultMismatch(result('HUGEINT', '9007199254740993'), result('BIGINT', '9007199254740992')));
});

test('incident checkpoints require both error-level gap checks, and successful manual publication cannot pass the quarantine exercise', async context => {
  const catalog = new Catalog();
  context.after(() => catalog.close());
  const input = { datasetId: randomUUID(), versionId: randomUUID() };
  const createdAt = new Date().toISOString();
  const state: LearningState = {
    chapter: 18, revision: 1, unlocked: 18, completed: [], mode: 'solo', workspacePath: '', scale: 'mini',
    datasets: {}, evidence: {}, totals: { sales: 0, duplicates: 0, tests: 0, cancelled: 0, refunds: 0, net: 0 },
  };
  async function assess(chapter: number, contract: QualityRule[], failures: number[]) {
    const pipeline = {
      id: randomUUID(), revision: 1, input, sql: 'SELECT * FROM data', parameters: [], name: 'test',
      output: { kind: 'new', name: 'candidate' } as const, contract, sha256: '0'.repeat(64),
    };
    const evidence: LearningEvidence = { pipeline, passed: false, message: '' };
    const passed = failures.every(value => value === 0);
    const run: Run = {
      id: randomUUID(), pipelineId: pipeline.id, revision: 1, input, createdAt, authorizedBy: 'Studio',
      targetDatasetId: randomUUID(), targetVersionId: null, status: passed ? 'succeeded' : 'failed',
      report: { rowCount: 4, passed, results: contract.map((rule, index) => ({
        ruleId: rule.id, severity: rule.severity, checked: 4, failed: failures[index],
      })) },
    };
    if (passed) {
      run.output = { datasetId: run.targetDatasetId, id: randomUUID(), workspaceId: randomUUID(), name: 'candidate',
        sourcePath: 'test.parquet', createdAt, version: 1, bytes: 100, sha256: '0'.repeat(64) };
    } else run.error = { code: 'QUALITY_CHECK_FAILED', message: 'failed', retryable: false };
    await assessRun(catalog, state, exercises[chapter - 1], evidence, run);
    return evidence;
  }
  const contract = exercises[17].contract!;
  assert.equal((await assess(18, contract, [0, 1, 0])).failedRun, undefined);
  assert.equal((await assess(18, contract.slice(0, 2), [0, 1])).failedRun, undefined);
  assert.equal((await assess(18, contract.with(1, { ...contract[1], severity: 'warning' }), [0, 1, 1])).failedRun, undefined);
  assert.equal((await assess(18, contract.with(2, { ...contract[2], kind: 'range', min: -5, max: 5 }), [0, 1, 1])).failedRun, undefined);
  assert.ok((await assess(18, contract.map(rule => ({ ...rule, id: randomUUID() })), [0, 1, 1])).failedRun);
  const published = await assess(8, exercises[7].contract!, [0]);
  assert.equal(published.passed, false);
  assert.match(published.message, /订单号/);
});
