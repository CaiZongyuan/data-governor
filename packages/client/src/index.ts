import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loopback, readDiscovery, runtimeDirectory } from '@data-governor/daemon/discovery';
import type { Discovery } from '@data-governor/daemon/discovery';
import {
  AppError,
  datasetVersionSchema,
  errorSchema,
  healthSchema,
  importInputSchema,
  datasetRefSchema,
  pipelineRevisionSchema,
  preparedPythonSchema,
  pythonRoutes,
  profileSchema,
  queryInputSchema,
  queryResultSchema,
  routes,
  runSchema,
  savedQuerySchema,
  workspaceInputSchema,
  workspaceSchema,
} from '@data-governor/protocol';
import type { DatasetRef, DatasetVersion, Health, ImportInput, PipelineInput, PreparePythonInput, QueryInput, QueryResult, StartRunInput, Workspace } from '@data-governor/protocol';
import { feedbackDraftSchema, feedbackInboxSchema, feedbackReadSchema, feedbackRoutes, feedbackSchema, piSessionInputSchema, piSessionSchema } from '@data-governor/protocol/feedback';
import type { FeedbackDraft } from '@data-governor/protocol/feedback';
import { learningAction, learningAgentState, learnRoutes } from '@data-governor/protocol/learn';
import type { LearningAction } from '@data-governor/protocol/learn';
import { exactResourceSchema } from '@data-governor/protocol/resource';
import type { ExactResource } from '@data-governor/protocol/resource';
import {
  approveHttpInputSchema, importSourceInputSchema, listSourcesInputSchema, previewSourceInputSchema, registerSourceInputSchema,
  remoteSourceSchema, remoteSourcesSchema, sourceRoutes,
} from '@data-governor/protocol/sources';
import type { RemoteSourceInput } from '@data-governor/protocol/sources';
import { assetReleaseSchema, studioRoutes, workspaceContentsSchema } from '@data-governor/protocol/studio';
import { projectOperations } from './projects.ts';

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

interface Connection {
  discovery: Discovery;
  health: Health;
}

const probeTimeout = 1_000;
const startupTimeout = 15_000;
const shutdownTimeout = 60_000;
const operationTimeout = 120_000;
const pollInterval = 100;
const starts = new Map<string, Promise<Connection>>();

class DaemonTransportError extends AppError {
  constructor(timedOut: boolean) {
    super(
      timedOut ? 'DAEMON_TIMEOUT' : 'DAEMON_UNAVAILABLE',
      timedOut ? 'The daemon request timed out.' : 'The daemon connection was interrupted.',
      timedOut ? 504 : 503,
    );
  }
}

function parseInput<T>(schema: Schema<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new AppError('INVALID_INPUT', 'The request does not match the API schema.', 422);
  return parsed.data;
}

function invalidResponse(): AppError {
  return new AppError('INVALID_DAEMON_RESPONSE', 'The daemon sent a response outside the API schema.', 502);
}

async function request(
  endpoint: Discovery,
  method: 'GET' | 'POST',
  path: string,
  timeout: number,
  input?: unknown,
): Promise<{ status: number; body: unknown }> {
  const body = input === undefined ? undefined : JSON.stringify(input);
  const headers: Record<string, string> = { Authorization: `Bearer ${endpoint.token}`, Accept: 'application/json' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(Buffer.byteLength(body));
  }

  const signal = AbortSignal.timeout(timeout);
  let response: { status: number; text: string };
  try {
    response = await new Promise((resolve, reject) => {
      const outgoing = httpRequest({ hostname: loopback, port: endpoint.port, method, path, headers, signal, agent: false });
      outgoing.once('error', reject);
      outgoing.once('response', incoming => {
        incoming.setEncoding('utf8');
        let text = '';
        incoming.on('data', chunk => { text += chunk; });
        incoming.once('error', reject);
        incoming.once('end', () => resolve({ status: incoming.statusCode ?? 0, text }));
      });
      outgoing.end(body);
    });
  } catch {
    throw new DaemonTransportError(signal.aborted);
  }

  if (response.status === 204 && response.text === '') return { status: 204, body: undefined };

  let value: unknown;
  try {
    value = JSON.parse(response.text);
  } catch {
    throw invalidResponse();
  }
  if (response.status < 200 || response.status >= 300) {
    const parsed = errorSchema.safeParse(value);
    if (!parsed.success) throw invalidResponse();
    const error = parsed.data;
    throw Object.assign(new AppError(error.code, error.message, response.status, error.retryable), error);
  }
  return { status: response.status, body: value };
}

async function probe(directory: string): Promise<Connection | null> {
  const discovery = await readDiscovery(directory);
  if (!discovery) return null;
  try {
    const response = await request(discovery, 'GET', routes.health, probeTimeout);
    const parsed = healthSchema.safeParse(response.body);
    if (response.status !== 200 || !parsed.success) return null;
    const health = parsed.data;
    return health.instanceId === discovery.instanceId && health.pid === discovery.pid ? { discovery, health } : null;
  } catch (error) {
    if (error instanceof AppError) return null;
    throw error;
  }
}

async function startConnection(directory: string): Promise<Connection> {
  const deadline = performance.now() + startupTimeout;
  let child: ReturnType<typeof spawn> | undefined;
  let spawnFailed = false;

  while (performance.now() < deadline) {
    const connection = await probe(directory);
    if (connection) return connection;
    if (spawnFailed || (child?.exitCode != null && child.exitCode !== 0)) {
      throw new AppError('DAEMON_START_FAILED', 'The daemon process exited before it became ready.', 503);
    }
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      const entry = fileURLToPath(import.meta.resolve('@data-governor/daemon/main'));
      child = spawn(process.execPath, [entry], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, DG_HOME: dirname(directory) },
      });
      child.once('error', () => { spawnFailed = true; });
      child.unref();
    }
    await delay(pollInterval);
  }
  throw new AppError('DAEMON_START_TIMEOUT', 'The daemon did not become ready in time.', 504, true);
}

function connect(): Promise<Connection> {
  const directory = runtimeDirectory();
  const existing = starts.get(directory);
  if (existing) return existing;
  const start = startConnection(directory).finally(() => starts.delete(directory));
  starts.set(directory, start);
  return start;
}

function agentToken(): string | undefined {
  const credential = process.env.DG_AGENT_TOKEN?.trim();
  if (credential === '') throw new AppError('UNAUTHORIZED', 'DG_AGENT_TOKEN is empty.', 401);
  return credential;
}

async function getEndpoint(): Promise<Discovery> {
  const restricted = agentToken();
  if (restricted === undefined) return (await connect()).discovery;
  const discovery = await readDiscovery(runtimeDirectory());
  if (!discovery) throw new AppError('DAEMON_UNAVAILABLE', 'Start the daemon as a local operator before connecting an Agent.', 503);
  if (restricted === discovery.token) throw new AppError('FORBIDDEN', 'DG_AGENT_TOKEN requires a workspace-scoped Agent token.', 403);
  return { ...discovery, token: restricted };
}

function operatorOnly(): void {
  if (agentToken() !== undefined) throw new AppError('FORBIDDEN', 'This command requires the local operator.', 403);
}

export async function startDaemon(): Promise<Health> {
  operatorOnly();
  return (await connect()).health;
}

export async function statusDaemon(): Promise<Health | null> {
  if (agentToken() !== undefined) {
    const discovery = await getEndpoint();
    const response = await request(discovery, 'GET', routes.health, probeTimeout);
    return parseReply(healthSchema, response.body);
  }
  return (await probe(runtimeDirectory()))?.health ?? null;
}

export async function stopDaemon(): Promise<boolean> {
  operatorOnly();
  const directory = runtimeDirectory();
  const connection = await probe(directory);
  if (!connection) return false;

  const { discovery } = connection;
  const response = await request(discovery, 'POST', routes.stop, probeTimeout);
  if (response.status !== 204) throw invalidResponse();

  const deadline = performance.now() + shutdownTimeout;
  while (performance.now() < deadline) {
    const current = await readDiscovery(directory);
    if (current?.instanceId !== discovery.instanceId) return true;
    await delay(pollInterval);
  }
  throw new AppError('DAEMON_STOP_TIMEOUT', 'The daemon did not finish shutting down in time.', 504, true);
}

async function post<T>(path: string, input: unknown, schema: Schema<T>, timeout = operationTimeout): Promise<T> {
  const { body } = await request(await getEndpoint(), 'POST', path, timeout, input);
  return parseReply(schema, body);
}

function parseReply<T>(schema: Schema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalidResponse();
  return parsed.data;
}

export async function createWorkspace(path: string): Promise<Workspace> {
  const input = parseInput(workspaceInputSchema, { path });
  return post(routes.createWorkspace, { path: resolve(input.path) }, workspaceSchema);
}

export async function importDataset(input: ImportInput): Promise<DatasetVersion> {
  const parsed = parseInput(importInputSchema, input);
  return post(routes.importDataset, {
    ...parsed,
    workspacePath: resolve(parsed.workspacePath),
    sourcePath: resolve(parsed.sourcePath),
  }, datasetVersionSchema);
}

export function listSources(workspacePath: string) {
  return post(sourceRoutes.list, parseInput(listSourcesInputSchema, { workspacePath }), remoteSourcesSchema);
}

export function registerSource(workspacePath: string, source: RemoteSourceInput, localApproved = false) {
  const schema = localApproved ? approveHttpInputSchema : registerSourceInputSchema;
  return post(localApproved ? sourceRoutes.approveLocalHttp : sourceRoutes.register, parseInput(schema, { workspacePath, source }), remoteSourceSchema);
}

export function previewSource(workspacePath: string, sourceId: string, limit?: number) {
  return post(sourceRoutes.preview, parseInput(previewSourceInputSchema, { workspacePath, sourceId, limit }), queryResultSchema);
}

export function importSource(workspacePath: string, sourceId: string, name?: string, mode?: 'copy' | 'pin') {
  return post(sourceRoutes.import, parseInput(importSourceInputSchema, { workspacePath, sourceId, name, mode }), datasetVersionSchema);
}

export async function executeQuery(input: QueryInput): Promise<QueryResult> {
  const parsed = parseInput(queryInputSchema, input);
  return post(routes.executeQuery, { ...parsed, workspacePath: resolve(parsed.workspacePath) }, queryResultSchema);
}

export function getWorkspaceContents(workspacePath: string) {
  return post(studioRoutes.contents, { workspacePath: resolve(workspacePath) }, workspaceContentsSchema);
}

export function workspaceProjects(workspacePath: string) {
  return projectOperations(resolve(workspacePath), post);
}

export function getLearningStatus(workspacePath: string) {
  return post(learnRoutes.state, { workspacePath: resolve(workspacePath) }, learningAgentState.nullable());
}

type AgentLearningAction = Pick<LearningAction, 'chapter' | 'revision'> & (
  { action: 'feedback'; feedback: string } | ({ action: 'practice' } & Pick<LearningAction, 'sql' | 'contract'>)
);

export function actOnLearning(workspacePath: string, action: AgentLearningAction) {
  const input = parseInput(learningAction, { ...action, workspacePath: resolve(workspacePath) });
  return post(learnRoutes.act, input, learningAgentState);
}

export function getDatasetProfile(workspacePath: string, dataset: DatasetRef) {
  return post(studioRoutes.profile, { workspacePath: resolve(workspacePath), ...parseInput(datasetRefSchema, dataset) }, profileSchema);
}

function findDatasetVersion(versions: DatasetVersion[], { datasetId, versionId }: DatasetRef): DatasetVersion {
  const version = versions.find(item => item.datasetId === datasetId.toLowerCase() && item.id === versionId.toLowerCase());
  if (!version) throw new AppError('DATASET_VERSION_NOT_FOUND', 'The dataset version could not be found in this workspace.', 404);
  return version;
}

export async function inspectDataset(workspacePath: string, dataset: DatasetRef) {
  const { datasets } = await getWorkspaceContents(workspacePath);
  const version = findDatasetVersion(datasets, dataset);
  return { version, profile: await getDatasetProfile(workspacePath, dataset) };
}

export function registerPipeline(workspacePath: string, input: PipelineInput) {
  return post(studioRoutes.registerPipeline, { workspacePath: resolve(workspacePath), ...input }, pipelineRevisionSchema);
}

export function getPipeline(workspacePath: string, pipelineId: string, revision?: number) {
  return post(studioRoutes.getPipeline, { workspacePath: resolve(workspacePath), pipelineId, revision }, pipelineRevisionSchema);
}

export function getRun(workspacePath: string, runId: string) {
  return post(studioRoutes.getRun, { workspacePath: resolve(workspacePath), runId }, runSchema);
}

export function preparePython(workspacePath: string, input: PreparePythonInput) {
  operatorOnly();
  return post(pythonRoutes.prepare, { workspacePath: resolve(workspacePath), ...input }, preparedPythonSchema, 300_000);
}

export function startPythonRun(workspacePath: string, input: Omit<StartRunInput, 'executor'>) {
  operatorOnly();
  return post(pythonRoutes.start, { workspacePath: resolve(workspacePath), ...input }, runSchema);
}

export function cancelPythonRun(workspacePath: string, runId: string) {
  operatorOnly();
  return post(pythonRoutes.cancel, { workspacePath: resolve(workspacePath), runId }, runSchema);
}

export function getSavedQuery(workspacePath: string, queryId: string, revision?: number) {
  return post(studioRoutes.getQuery, { workspacePath: resolve(workspacePath), queryId, revision }, savedQuerySchema);
}

export function runSavedQuery(workspacePath: string, queryId: string, options: { revision?: number; limit?: number; offset?: number }) {
  return post(studioRoutes.runSavedQuery, { workspacePath: resolve(workspacePath), queryId, ...options }, queryResultSchema);
}

export function getApprovedAsset(workspacePath: string, assetId: string) {
  return post(studioRoutes.downloadAsset, { workspacePath: resolve(workspacePath), assetId }, assetReleaseSchema);
}

async function readStringReply(path: string, body: unknown, field: string): Promise<string> {
  const response = await request(await getEndpoint(), 'POST', path, operationTimeout, body);
  const value = response.body;
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, field)) throw invalidResponse();
  const member = (value as Record<string, unknown>)[field];
  if (typeof member !== 'string' || !member.length) throw invalidResponse();
  return member;
}

export async function issueAgentToken(workspacePath: string, piSessionId?: string): Promise<{ token: string }> {
  operatorOnly();
  return { token: await readStringReply(studioRoutes.agentToken, { workspacePath: resolve(workspacePath), piSessionId }, 'token') };
}

function piSessionInput(workspacePath: string, sessionId: string) {
  if (!agentToken()) throw new AppError('UNAUTHORIZED', 'Set DG_AGENT_TOKEN to a grant bound to this Pi session.', 401);
  return parseInput(piSessionInputSchema, { workspacePath: resolve(workspacePath), sessionId });
}

export function attachPiSession(workspacePath: string, sessionId: string) {
  return post(feedbackRoutes.attach, piSessionInput(workspacePath, sessionId), piSessionSchema);
}

export function submitFeedback(workspacePath: string, sessionId: string, draft: FeedbackDraft) {
  operatorOnly();
  const session = parseInput(piSessionInputSchema, { workspacePath: resolve(workspacePath), sessionId });
  return post(feedbackRoutes.submit, { ...session, ...parseInput(feedbackDraftSchema, draft) }, feedbackSchema);
}

export function getFeedbackInbox(workspacePath: string, sessionId: string) {
  return post(feedbackRoutes.inbox, piSessionInput(workspacePath, sessionId), feedbackInboxSchema);
}

export function markFeedbackRead(workspacePath: string, sessionId: string, feedbackId: string) {
  const session = piSessionInput(workspacePath, sessionId);
  return post(feedbackRoutes.read, parseInput(feedbackReadSchema, { ...session, feedbackId }), feedbackSchema);
}

export async function launchStudio(workspacePath?: string): Promise<{ url: string }> {
  operatorOnly();
  const url = new URL(await readStringReply(studioRoutes.launch, {}, 'url'));
  if (url.protocol !== 'http:' || url.hostname !== loopback || url.pathname !== '/studio/') throw invalidResponse();
  if (workspacePath !== undefined) url.searchParams.set('workspace', resolve(workspacePath));
  return { url: url.href };
}

export async function studioAddress(workspacePath: string, view: string, id: string, versionId?: string, revision?: number): Promise<string> {
  const discovery = await getEndpoint();
  const url = new URL(`http://${loopback}:${discovery.port}/studio/`);
  url.searchParams.set('workspace', resolve(workspacePath));
  url.searchParams.set('view', view);
  url.searchParams.set('id', id);
  if (versionId !== undefined) url.searchParams.set('version', versionId);
  if (revision !== undefined) url.searchParams.set('revision', String(revision));
  return url.href;
}

export async function resourceLink(workspacePath: string, reference: ExactResource): Promise<{ uri: string; url: string }> {
  const resource = parseInput(exactResourceSchema, reference);
  const { kind } = resource;
  const id = resource.id.toLowerCase();
  const contents = await getWorkspaceContents(workspacePath);
  const versionId = 'versionId' in resource ? resource.versionId.toLowerCase() : undefined;
  const revision = 'revision' in resource ? resource.revision : undefined;
  let exists: boolean;
  switch (kind) {
    case 'project':
      await workspaceProjects(workspacePath).get(id, revision);
      exists = true;
      break;
    case 'dataset':
      findDatasetVersion(contents.datasets, { datasetId: id, versionId: resource.versionId });
      exists = true;
      break;
    case 'pipeline':
      exists = contents.pipelines.some(item => item.id === id && item.revision === revision);
      break;
    case 'query':
      exists = contents.queries.some(item => item.id === id && item.revision === revision);
      break;
    case 'run':
      exists = contents.runs.some(item => item.id === id);
      break;
    case 'asset':
      exists = contents.exports.some(item => item.manifest.id === id) || contents.imports.some(item => item.assetId === id);
      break;
  }
  if (!exists) throw new AppError('NOT_FOUND', 'The requested resource is absent from this workspace.', 404);
  return formatResourceLink(contents.workspace, kind, id, versionId, revision);
}

export async function formatResourceLink(workspace: Workspace, kind: ExactResource['kind'], id: string, versionId?: string, revision?: number) {
  const uri = new URL(`open-data://workspace/${workspace.id}/${kind}/${id}`);
  if (versionId) uri.searchParams.set('version', versionId);
  if (revision !== undefined) uri.searchParams.set('revision', String(revision));
  const view = kind === 'query' ? 'queries' : `${kind}s`;
  return { uri: uri.href, url: await studioAddress(workspace.path, view, id, versionId, revision) };
}
