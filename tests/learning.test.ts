import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { learnRoutes } from '@data-governor/protocol/learn';
import type { LearningAction, LearningState } from '@data-governor/protocol/learn';
import { lessons } from '@data-governor/protocol/lessons';
import { exercises } from '@data-governor/protocol/northstar';
import { studioRoutes } from '@data-governor/protocol/studio';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/src/cli.ts', import.meta.url));

test('Northstar completes twenty chapters through Studio with durable checkpoints and scoped Agent assistance', { timeout: 180_000 }, async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'data-governor-learning-'));
  const ordinary = join(root, 'ordinary');
  async function command(...args: string[]) {
    const result = await run(process.execPath, [cli, '--json', ...args], {
      env: { ...process.env, DG_HOME: join(root, 'runtime-home'), DG_AGENT_TOKEN: undefined }, windowsHide: true, timeout: 30_000,
    });
    return JSON.parse(result.stdout);
  }

  async function openStudio(workspacePath: string) {
    const launch = new URL((await command('studio', 'open', '--workspace', workspacePath)).url);
    const ticket = new URLSearchParams(launch.hash.slice(1)).get('ticket');
    assert.ok(ticket);
    const post = (path: string, body: unknown, headers: Record<string, string>) => fetch(new URL(path, launch.origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: launch.origin, ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    const response = await post(studioRoutes.session, { ticket }, {});
    assert.ok(response.ok);
    const cookie = response.headers.get('Set-Cookie')?.split(';', 1)[0];
    assert.ok(cookie);
    return async (path: string, body: unknown, token?: string, expectedError?: number) => {
      const response = await post(path, body, token ? { Authorization: `Bearer ${token}` } : { Cookie: cookie });
      const value = await response.json();
      assert.ok(expectedError ? response.status === expectedError : response.ok,
        `${path} returned ${response.status}: ${JSON.stringify(value).slice(0, 500)}`);
      return value;
    };
  }

  try {
    await command('workspace', 'create', ordinary);
    let request = await openStudio(ordinary);
    assert.equal(await request(learnRoutes.state, { workspacePath: ordinary }), null);
    const create = { scale: 'mini', requestId: randomUUID() };
    let state: LearningState = await request(learnRoutes.create, create);
    const { workspacePath } = state;
    assert.notEqual(workspacePath, ordinary);
    assert.equal(state.unlocked, 1);
    assert.equal(state.completed.length, 0);
    assert.equal((await request(learnRoutes.create, create)).workspacePath, workspacePath);
    const reload = (): Promise<LearningState> => request(learnRoutes.state, { workspacePath });
    const action = (chapter: number, action: LearningAction['action']): LearningAction => ({
      workspacePath, chapter, action, revision: state.revision,
    });
    async function act(input: LearningAction, token?: string) {
      const next = await request(learnRoutes.act, input, token);
      state = token ? await reload() : next;
      if (input.action === 'select') assert.equal(state.chapter, input.chapter);
      return state.evidence[input.chapter];
    }

    await request(learnRoutes.act, action(21, 'select'), undefined, 422);
    assert.deepEqual(await reload(), state);
    let agent: string | undefined;
    for (const exercise of exercises) {
      const { chapter } = exercise;
      const step = (kind: LearningAction['action']) => action(chapter, kind);
      await act(step('select'));
      if (chapter === 5) {
        agent = (await command('agent', 'token', '--workspace', workspacePath)).token;
        assert.ok(agent);
        await request(learnRoutes.create, create, agent, 403);
        await request(learnRoutes.state, { workspacePath: ordinary }, agent, 403);
        await request(learnRoutes.act, step('practice'), agent, 403);
        const feedback = 'Check both valid repeat purchases.';
        await request(learnRoutes.act, { ...step('feedback'), feedback }, agent, 403);
        const stale = step('practice');
        await act({ ...step('mode'), mode: 'coach' });
        await request(learnRoutes.act, stale, undefined, 409);
        await request(learnRoutes.act, step('practice'), agent, 403);
        const scoped = await request(learnRoutes.state, { workspacePath }, agent);
        assert.equal(scoped.workspacePath, undefined);
        assert.equal(scoped.totals, undefined);
        const coached = await act({ ...step('feedback'), feedback }, agent);
        assert.equal(coached.feedback, feedback);
        const sql = `SELECT * REPLACE (1 AS retained_repeat_orders) FROM (${exercise.sql})`;
        const incorrect = await act({ ...step('practice'), sql });
        assert.equal(incorrect.passed, false);
        assert.ok(incorrect.message);
        assert.equal(state.unlocked, chapter);
        await act({ ...step('mode'), mode: 'delegate' });
      }
      const delegated = chapter === 5 || chapter === 8;
      if (chapter === 8) await act({ ...step('mode'), mode: 'delegate' });
      let evidence = await act(step('practice'), delegated ? agent : undefined);
      if (delegated) {
        assert.equal(evidence.agent, true);
        await request(learnRoutes.act, { ...step('submit'), answer: lessons[chapter - 1].answer }, agent, 403);
        if (chapter === 8) await request(learnRoutes.act, step('run'), agent, 403);
        await act({ ...step('mode'), mode: 'solo' });
      }
      if (exercise.contract) {
        assert.ok(evidence.pipeline, `Missing Pipeline for chapter ${chapter}`);
        evidence = await act(step('run'));
        if (chapter === 9) {
          const candidate = evidence.run;
          assert.equal(candidate?.status, 'awaiting_approval');
          await request(learnRoutes.act, step('practice'), undefined, 422);
          const cancelled = await act(step('cancel'));
          assert.equal(cancelled.run?.status, 'cancelled');
          const newDraft = await act(step('practice'));
          assert.equal(newDraft.pipeline?.id, candidate.pipelineId);
          assert.equal(newDraft.pipeline?.revision, candidate.revision + 1);
          evidence = await act(step('run'));
          assert.notEqual(evidence.run?.id, candidate.id);
        }
        if (chapter === 18) {
          const failure = evidence.failedRun;
          assert.equal(failure?.status, 'failed');
          assert.equal(failure.report?.passed, false);
          await act(step('practice'));
          evidence = await act(step('run'));
          assert.equal(evidence.failedRun?.id, failure.id);
        }
        if (chapter === 8) {
          assert.equal(evidence.run?.status, 'failed');
          assert.equal(evidence.run.report?.passed, false);
          assert.equal(evidence.run.output, undefined);
        } else {
          assert.equal(evidence.run?.status, 'awaiting_approval');
          evidence = await act(step('approve'));
          assert.equal(evidence.run?.status, 'succeeded');
          assert.equal(evidence.run.report?.passed, true);
          assert.ok(evidence.run.output);
        }
      }
      if (chapter === 10) {
        const split = evidence.result?.rows.find(row => row[0] === 'split');
        assert.ok(split);
        assert.deepEqual(split.slice(1, 4).map(Number), [1, 2, 2]);
        assert.equal(Number(split[4]), Number(split[5]));
        assert.equal(Number(split[7]), Number(split[5]) - Number(split[6]));
      }
      if (chapter === 16) assert.ok(evidence.dashboard?.revision);
      if (chapter === 20) {
        evidence = await act(step('verify'));
        assert.ok(evidence.asset?.assetId);
        assert.notEqual(evidence.asset.receiver, workspacePath);
        const verified = await request(studioRoutes.verifyAsset, {
          workspacePath: evidence.asset.receiver, assetId: evidence.asset.assetId,
        });
        assert.equal(verified.report.passed, true);
        assert.deepEqual(verified.result.rows, evidence.result?.rows);
      }
      assert.equal(evidence.passed, true, `Chapter ${chapter}: ${evidence.message}`);
      await act({ ...step('submit'), answer: lessons[chapter - 1].answer });
      assert.ok(state.completed.includes(chapter));
      assert.equal(state.unlocked, Math.min(chapter + 1, 20));
      if (chapter === 4) {
        const saved = state.evidence[chapter].query;
        assert.ok(saved);
        await command('daemon', 'stop');
        request = await openStudio(workspacePath);
        assert.deepEqual(await reload(), state);
        const replay = await request(studioRoutes.runSavedQuery, { workspacePath, queryId: saved.id, revision: saved.revision });
        assert.deepEqual(replay.rows, state.evidence[chapter].result?.rows);
      }
    }
    assert.deepEqual((await reload()).completed, Array.from({ length: 20 }, (_, index) => index + 1));
    const replay: LearningState = await request(learnRoutes.create, { ...create, requestId: randomUUID(), from: workspacePath, chapter: 18 });
    assert.notEqual(replay.workspacePath, workspacePath);
    assert.equal(replay.chapter, 18);
    assert.equal(replay.unlocked, 18);
    assert.equal(replay.evidence[12].run?.output?.version, 2);
    assert.notEqual(replay.datasets.gold.datasetId, state.datasets.gold.datasetId);
    assert.equal(replay.evidence[18], undefined);
    assert.deepEqual(await reload(), state);
  } finally {
    await command('daemon', 'stop').catch(() => {});
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
