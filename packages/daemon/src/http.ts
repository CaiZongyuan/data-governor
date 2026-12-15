import { randomUUID } from 'node:crypto';
import { exportAsset, importAsset } from '@data-governor/asset';
import type { runDashboardQuery, runQuery } from '@data-governor/compute';
import type { Catalog } from '@data-governor/core';
import type { Health, QueryResult } from '@data-governor/protocol';
import {
  AppError,
  apiPrefix,
  assetManifestSchema,
  assetRightsSchema,
  datasetRefSchema,
  datasetVersionSchema,
  errorSchema,
  healthSchema,
  importInputSchema,
  pipelineRevisionIdentitySchema,
  preparePythonSchema,
  pythonRoutes,
  queryInputSchema,
  queryResultSchema,
  registerPipelineSchema,
  routes,
  runSchema,
  savedQuerySchema,
  saveQuerySchema,
  startRunSchema,
  workspaceInputSchema,
  workspaceSchema,
} from '@data-governor/protocol';
import {
  cancelDashboardQuerySchema, closeDashboardSessionSchema, dashboardArrowContentType, dashboardQuerySchema,
  dashboardRoutes, dashboardWorkspaceSchema, getDashboardSchema, openDashboardSessionSchema, saveDashboardSchema,
} from '@data-governor/protocol/dashboard';
import { feedbackReadSchema, feedbackRoutes, feedbackSubmitSchema, piSessionIdSchema, piSessionInputSchema } from '@data-governor/protocol/feedback';
import {
  approveHttpInputSchema, importSourceInputSchema, listSourcesInputSchema, previewSourceInputSchema,
  registerSourceInputSchema, sourceRoutes,
} from '@data-governor/protocol/sources';
import { studioRoutes } from '@data-governor/protocol/studio';
import { learningAction, learningCreate, learningWorkspace, learnRoutes } from '@data-governor/protocol/learn';
import { LearningService } from './learning.ts';
import { installProjects } from './project-api.ts';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { createAccess, requirePiSession, workspaceScope } from './access.ts';
import type { AccessEnv } from './access.ts';
import { DashboardSessions } from './dashboard.ts';
import { workspaceEvents } from './events.ts';
import { serveStudioFile } from './studio-files.ts';
import type { WorkspaceHistory } from './workspace-history.ts';

type MaybePromise<T> = T | Promise<T>;

export type CatalogAccess = Pick<Catalog,
  'createWorkspace' | 'getWorkspace' | 'listContents' | 'importDataset' | 'resolveDatasetVersion' | 'profileDataset' |
  'registerPipeline' | 'getPipeline' | 'startRun' | 'getRun' | 'cancelRun' | 'approveRun' | 'preparePython' |
  'saveQuery' | 'getSavedQuery' | 'runSavedQuery' | 'getAssetExportSource' | 'recordAssetRelease' |
  'getAssetRelease' | 'importAssetVersion' | 'verifyImportedAsset' | 'close' |
  'listDashboards' | 'getDashboard' | 'saveDashboard' |
  'listSources' | 'registerSource' | 'previewSource' | 'importSource' | 'queryDataset' |
  'attachPiSession' | 'submitFeedback' | 'feedbackInbox' | 'markFeedbackRead'
>;

export interface DaemonDependencies {
  createCatalog(): CatalogAccess;
  runQuery(input: Parameters<typeof runQuery>[0]): MaybePromise<QueryResult>;
}

const workspaceRequest = z.strictObject({ workspacePath: workspaceInputSchema.shape.path });
const runRequest = workspaceRequest.extend({ runId: runSchema.shape.id });
const queryRequest = workspaceRequest.extend({ queryId: savedQuerySchema.shape.id, revision: savedQuerySchema.shape.revision.optional() });
const assetRequest = workspaceRequest.extend({ assetId: assetManifestSchema.shape.id });

export async function readInput<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const contentType = c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new AppError('UNSUPPORTED_MEDIA_TYPE', 'Send an application/json body.', 415);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new AppError('INVALID_JSON', 'The request body is not valid JSON.', 400);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new AppError('INVALID_INPUT', 'The request body does not match the API schema.', 422);
  }
  return parsed.data;
}

export async function readWorkspace<T extends { workspacePath: string }>(c: Context<AccessEnv>, schema: z.ZodType<T>): Promise<T> {
  const input = await readInput(c, schema);
  return { ...input, workspacePath: workspaceScope(c, input.workspacePath) };
}

function studioSession(c: Context<AccessEnv>): AbortSignal {
  const session = c.get('studioSession');
  if (!session) throw new AppError('FORBIDDEN', 'This operation requires a Studio session.', 403);
  return session;
}

function errorResponse(error: AppError): Response {
  return Response.json(errorSchema.parse({
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    requestId: randomUUID(),
  }), { status: error.status, headers: { 'Cache-Control': 'no-store' } });
}

export function createApp(options: {
  health: Health;
  token: string;
  authority: () => string;
  catalog: CatalogAccess;
  runQuery: DaemonDependencies['runQuery'];
  runDashboardQuery?: typeof runDashboardQuery;
  shutdown: AbortController;
  inFlight: Set<Promise<void>>;
  studioDirectory?: string;
  workspaceHistory?: WorkspaceHistory;
  learningDirectory?: string;
  platform?: Catalog;
  runtimeDirectory?: string;
  onClose?(close: () => Promise<void>): void;
}): Hono<AccessEnv> {
  const { health, token, authority, catalog, runQuery, shutdown, inFlight, studioDirectory, workspaceHistory } = options;
  const access = createAccess(token);
  const dashboards = new DashboardSessions(catalog, shutdown.signal, options.runDashboardQuery);
  const learning = new LearningService(catalog, options.learningDirectory, workspaceHistory, shutdown.signal);
  const app = new Hono<AccessEnv>();

  app.onError(error => {
    if (error instanceof AppError) return errorResponse(error);
    console.error(error);
    return errorResponse(new AppError('INTERNAL_ERROR', 'The daemon could not complete the request.', 500));
  });
  app.notFound(() => errorResponse(new AppError('NOT_FOUND', 'Unknown daemon endpoint.', 404)));

  app.use('*', async (c, next) => {
    const host = authority();
    const allowedOrigin = `http://${host}`;
    const origin = c.req.header('Origin');
    if (!host || c.req.header('Host') !== host || new URL(c.req.url).origin !== allowedOrigin ||
      (origin !== undefined && origin !== allowedOrigin)) {
      throw new AppError('FORBIDDEN', 'The request Host or Origin is not allowed.', 403);
    }
    access.authorize(c, allowedOrigin);
    if (shutdown.signal.aborted && c.req.path !== routes.stop) {
      throw new AppError('DAEMON_STOPPING', 'The daemon is shutting down.', 503, true);
    }
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    const request = next();
    inFlight.add(request);
    try {
      await request;
    } finally {
      inFlight.delete(request);
    }
  });

  app.get(routes.health, c => c.json(healthSchema.parse(health)));
  app.post(routes.stop, c => {
    shutdown.abort();
    return c.body(null, 204);
  });
  if (options.platform && options.runtimeDirectory) {
    options.onClose?.(installProjects(app, options.platform, options.runtimeDirectory, learning));
  }
  app.post(routes.createWorkspace, async c => {
    const { path } = await readInput(c, workspaceInputSchema);
    const workspace = workspaceSchema.parse(await catalog.createWorkspace(path));
    workspaceHistory?.remember(workspace);
    return c.json(workspace, 201);
  });
  app.get(studioRoutes.workspaceHistory, async c => c.json(await workspaceHistory?.list() ?? []));
  app.use(`${apiPrefix}/learn/*`, bodyLimit({ maxSize: 256 * 1024 }));
  app.post(learnRoutes.create, async c => {
    const input = await readInput(c, learningCreate);
    return c.json(await learning.create(input), 201);
  });
  app.post(learnRoutes.state, async c => {
    const { workspacePath } = await readWorkspace(c, learningWorkspace);
    return c.json(await learning.state(workspacePath, !!c.get('agentGrant')));
  });
  app.post(learnRoutes.act, async c => {
    const input = await readWorkspace(c, learningAction);
    return c.json(await learning.act(input, !!c.get('agentGrant')));
  });
  app.post(studioRoutes.discoverWorkspaces, async c => {
    const { path } = await readInput(c, workspaceInputSchema);
    if (!workspaceHistory) throw new AppError('WORKSPACE_HISTORY_UNAVAILABLE', '工作区历史暂不可用。', 503);
    return c.json(await workspaceHistory.discover(path));
  });
  app.post(routes.importDataset, async c => {
    const input = await readInput(c, importInputSchema);
    return c.json(datasetVersionSchema.parse(await catalog.importDataset(input)), 201);
  });
  app.post(routes.executeQuery, async c => {
    const input = await readWorkspace(c, queryInputSchema);
    return c.json(queryResultSchema.parse(await catalog.queryDataset(input, async query => runQuery(query))));
  });

  app.use('/api/v1/sources/*', bodyLimit({
    maxSize: 16 * 1024,
    onError: () => errorResponse(new AppError('SOURCE_REQUEST_TOO_LARGE', 'The source request exceeds 16 KiB.', 413)),
  }));
  app.post(sourceRoutes.list, async c => {
    const { workspacePath } = await readWorkspace(c, listSourcesInputSchema);
    return c.json(await catalog.listSources(workspacePath));
  });
  app.post(sourceRoutes.register, async c => {
    const { workspacePath, source } = await readWorkspace(c, registerSourceInputSchema);
    return c.json(await catalog.registerSource(workspacePath, source), 201);
  });
  app.post(sourceRoutes.approveLocalHttp, async c => {
    const { workspacePath, source } = await readWorkspace(c, approveHttpInputSchema);
    return c.json(await catalog.registerSource(workspacePath, source, true), 201);
  });
  app.post(sourceRoutes.preview, async c => {
    const { workspacePath, sourceId, limit } = await readWorkspace(c, previewSourceInputSchema);
    return c.json(await catalog.previewSource(workspacePath, sourceId, limit));
  });
  app.post(sourceRoutes.import, async c => {
    const { workspacePath, sourceId, name, mode } = await readWorkspace(c, importSourceInputSchema);
    return c.json(await catalog.importSource(workspacePath, sourceId, name, mode), 201);
  });

  app.get('/studio', c => serveStudioFile(c, studioDirectory));
  app.get('/studio/*', c => serveStudioFile(c, studioDirectory));
  app.post(studioRoutes.launch, async c => {
    await readInput(c, z.strictObject({}));
    return c.json({ url: access.launch(`http://${authority()}`) });
  });
  app.post(studioRoutes.session, async c => {
    const { ticket } = await readInput(c, z.strictObject({ ticket: z.string().regex(/^[a-f0-9]{64}$/) }));
    access.redeem(c, ticket);
    return c.body(null, 204);
  });
  app.post(studioRoutes.agentToken, async c => {
    const { workspacePath, piSessionId } = await readInput(c, workspaceRequest.extend({ piSessionId: piSessionIdSchema.optional() }));
    const workspace = await catalog.getWorkspace(workspacePath);
    return c.json({ token: access.issueAgent(workspace.path, workspacePath, piSessionId) });
  });
  app.post(feedbackRoutes.attach, async c => {
    const { workspacePath, sessionId } = await readWorkspace(c, piSessionInputSchema);
    requirePiSession(c, sessionId);
    return c.json(await catalog.attachPiSession(workspacePath, sessionId));
  });
  app.post(feedbackRoutes.submit, async c => {
    const { workspacePath, sessionId, ...draft } = await readInput(c, feedbackSubmitSchema);
    return c.json(await catalog.submitFeedback(workspacePath, sessionId, draft), 201);
  });
  app.post(feedbackRoutes.inbox, async c => {
    const { workspacePath, sessionId } = await readWorkspace(c, piSessionInputSchema);
    requirePiSession(c, sessionId);
    return c.json(await catalog.feedbackInbox(workspacePath, sessionId));
  });
  app.post(feedbackRoutes.read, async c => {
    const { workspacePath, sessionId, feedbackId } = await readWorkspace(c, feedbackReadSchema);
    requirePiSession(c, sessionId);
    return c.json(await catalog.markFeedbackRead(workspacePath, sessionId, feedbackId));
  });
  app.get(studioRoutes.events, c => {
    if (c.req.method !== 'GET') return c.body(null, 405, { Allow: 'GET' });
    const parsed = workspaceRequest.safeParse({ workspacePath: c.req.query('workspacePath') });
    if (!parsed.success) throw new AppError('INVALID_INPUT', 'The events endpoint requires a workspacePath.', 422);
    const workspacePath = workspaceScope(c, parsed.data.workspacePath);
    return workspaceEvents(c, shutdown.signal, () => catalog.listContents(workspacePath));
  });
  app.post(studioRoutes.contents, async c => {
    const { workspacePath } = await readWorkspace(c, workspaceRequest);
    const contents = await catalog.listContents(workspacePath);
    if (!c.get('agentGrant')) workspaceHistory?.remember(contents.workspace);
    return c.json(contents);
  });
  app.post(studioRoutes.profile, async c => {
    const { workspacePath, datasetId, versionId } = await readWorkspace(c, workspaceRequest.extend(datasetRefSchema.shape));
    return c.json(await catalog.profileDataset(workspacePath, datasetId, versionId));
  });
  app.post(studioRoutes.registerPipeline, async c => {
    const { workspacePath, ...input } = await readWorkspace(c, registerPipelineSchema);
    return c.json(await catalog.registerPipeline(workspacePath, input), 201);
  });
  app.post(studioRoutes.getPipeline, async c => {
    const { workspacePath, pipelineId, revision } = await readWorkspace(c, workspaceRequest.extend({
      pipelineId: pipelineRevisionIdentitySchema.shape.id, revision: pipelineRevisionIdentitySchema.shape.revision.optional(),
    }));
    return c.json(await catalog.getPipeline(workspacePath, pipelineId, revision));
  });
  app.post(studioRoutes.startRun, async c => {
    const { workspacePath, ...input } = await readWorkspace(c, startRunSchema.extend(workspaceRequest.shape));
    return c.json(await catalog.startRun(workspacePath, input), 202);
  });
  app.post(pythonRoutes.prepare, async c => {
    const { workspacePath, ...input } = await readWorkspace(c, preparePythonSchema.extend(workspaceRequest.shape));
    return c.json(await catalog.preparePython(workspacePath, input, shutdown.signal), 201);
  });
  app.post(pythonRoutes.start, async c => {
    const { workspacePath, ...input } = await readWorkspace(c, startRunSchema.omit({ executor: true }).extend(workspaceRequest.shape));
    return c.json(await catalog.startRun(workspacePath, { ...input, executor: 'python' }), 202);
  });
  app.post(pythonRoutes.cancel, async c => {
    const { workspacePath, runId } = await readWorkspace(c, runRequest);
    if (!(await catalog.getRun(workspacePath, runId)).python) {
      throw new AppError('PYTHON_RUN_REQUIRED', 'This command requires a Python Run.', 422);
    }
    return c.json(await catalog.cancelRun(workspacePath, runId));
  });
  app.post(studioRoutes.getRun, async c => {
    const { workspacePath, runId } = await readWorkspace(c, runRequest);
    return c.json(await catalog.getRun(workspacePath, runId));
  });
  app.post(studioRoutes.cancelRun, async c => {
    const { workspacePath, runId } = await readWorkspace(c, runRequest);
    return c.json(await catalog.cancelRun(workspacePath, runId));
  });
  app.post(studioRoutes.approveRun, async c => {
    const { workspacePath, runId, approvedBy } = await readWorkspace(c, runRequest.extend({ approvedBy: runSchema.shape.approvedBy.unwrap() }));
    return c.json(await catalog.approveRun(workspacePath, runId, approvedBy));
  });
  app.post(studioRoutes.saveQuery, async c => {
    const { workspacePath, ...input } = await readWorkspace(c, saveQuerySchema.extend(workspaceRequest.shape));
    return c.json(await catalog.saveQuery(workspacePath, input), 201);
  });
  app.post(studioRoutes.getQuery, async c => {
    const { workspacePath, queryId, revision } = await readWorkspace(c, queryRequest);
    return c.json(await catalog.getSavedQuery(workspacePath, queryId, revision));
  });
  app.post(studioRoutes.runSavedQuery, async c => {
    const { workspacePath, queryId, revision, ...page } = await readWorkspace(c, queryRequest.extend({
      limit: queryInputSchema.shape.limit, offset: queryInputSchema.shape.offset,
    }));
    return c.json(await catalog.runSavedQuery(workspacePath, queryId, revision, page));
  });

  const limitDashboardBody = bodyLimit({
    maxSize: 256 * 1024,
    onError: () => errorResponse(new AppError('REQUEST_TOO_LARGE', 'The Dashboard request exceeds 256 KiB.', 413)),
  });
  for (const path of Object.values(dashboardRoutes)) app.use(path, limitDashboardBody);
  app.post(dashboardRoutes.list, async c => {
    const { workspacePath } = await readWorkspace(c, dashboardWorkspaceSchema);
    return c.json(await catalog.listDashboards(workspacePath));
  });
  app.post(dashboardRoutes.get, async c => {
    const { workspacePath, id, revision } = await readWorkspace(c, getDashboardSchema);
    return c.json(await catalog.getDashboard(workspacePath, id, revision));
  });
  app.post(dashboardRoutes.save, async c => {
    const { workspacePath, ...input } = await readWorkspace(c, saveDashboardSchema.extend(dashboardWorkspaceSchema.shape));
    return c.json(await dashboards.save(workspacePath, studioSession(c), input, c.req.raw.signal), 201);
  });
  app.post(dashboardRoutes.openSession, async c => {
    const { workspacePath, ...input } = await readWorkspace(c, openDashboardSessionSchema);
    return c.json(await dashboards.open(workspacePath, studioSession(c), input, c.req.raw.signal));
  });
  app.post(dashboardRoutes.query, async c => {
    const input = await readWorkspace(c, dashboardQuerySchema);
    const ipc = await dashboards.query(input, studioSession(c), c.req.raw.signal);
    return c.body(ipc, 200, { 'Content-Type': dashboardArrowContentType });
  });
  app.post(dashboardRoutes.cancelQuery, async c => {
    const { workspacePath, sessionId, requestId } = await readWorkspace(c, cancelDashboardQuerySchema);
    await dashboards.cancel(sessionId, workspacePath, studioSession(c), requestId);
    return c.body(null, 204);
  });
  app.post(dashboardRoutes.closeSession, async c => {
    const { workspacePath, sessionId } = await readWorkspace(c, closeDashboardSessionSchema);
    await dashboards.close(sessionId, workspacePath, studioSession(c));
    return c.body(null, 204);
  });
  app.post(studioRoutes.exportAsset, async c => {
    const input = await readWorkspace(c, queryRequest.extend({
      revision: savedQuerySchema.shape.revision,
      directory: workspaceInputSchema.shape.path,
      approvedBy: assetManifestSchema.shape.approvedBy,
      rights: assetRightsSchema,
    }));
    const { workspacePath, directory } = input;
    const manifest = await exportAsset(catalog, input);
    return c.json(await catalog.recordAssetRelease(workspacePath, { manifest, directory }), 201);
  });
  app.post(studioRoutes.importAsset, async c => {
    const input = await readWorkspace(c, workspaceRequest.extend({ directory: workspaceInputSchema.shape.path }));
    return c.json(await importAsset(catalog, input), 201);
  });
  app.post(studioRoutes.verifyAsset, async c => {
    const { workspacePath, assetId } = await readWorkspace(c, assetRequest);
    return c.json(await catalog.verifyImportedAsset(workspacePath, assetId));
  });
  app.post(studioRoutes.downloadAsset, async c => {
    const { workspacePath, assetId } = await readWorkspace(c, assetRequest);
    return c.json(await catalog.getAssetRelease(workspacePath, assetId));
  });
  return app;
}
