import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Health, ImportInput, DatasetVersion, QueryInput, QueryResult, Workspace } from '@data-governor/protocol';
import {
  AppError,
  datasetVersionSchema,
  errorSchema,
  healthSchema,
  importInputSchema,
  queryInputSchema,
  queryResultSchema,
  routes,
  workspaceInputSchema,
  workspaceSchema,
} from '@data-governor/protocol';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { z } from 'zod';

type MaybePromise<T> = T | Promise<T>;

export interface CatalogAccess {
  createWorkspace(path: string): MaybePromise<Workspace>;
  importDataset(input: ImportInput): MaybePromise<DatasetVersion>;
  resolveDatasetVersion(
    workspacePath: string,
    datasetId: string,
    versionId: string,
  ): MaybePromise<{ version: DatasetVersion; filePath: string }>;
  close(): MaybePromise<void>;
}

export interface DaemonDependencies {
  createCatalog(): CatalogAccess;
  runQuery(input: Pick<QueryInput, 'sql' | 'parameters' | 'limit' | 'offset'> & { filePath: string }): MaybePromise<QueryResult>;
}

async function readInput<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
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
  shutdown: AbortController;
  inFlight: Set<Promise<void>>;
}): Hono {
  const { health, token, authority, catalog, runQuery, shutdown, inFlight } = options;
  const credentials = Buffer.from(`Bearer ${token}`);
  const app = new Hono();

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
    const candidate = Buffer.from(c.req.header('Authorization') ?? '');
    if (candidate.length !== credentials.length || !timingSafeEqual(candidate, credentials)) {
      throw new AppError('UNAUTHORIZED', 'The request requires a valid daemon token.', 401);
    }
    if (shutdown.signal.aborted && c.req.path !== routes.stop) {
      throw new AppError('DAEMON_STOPPING', 'The daemon is shutting down.', 503, true);
    }
    c.header('Cache-Control', 'no-store');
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
  app.post(routes.createWorkspace, async c => {
    const { path } = await readInput(c, workspaceInputSchema);
    return c.json(workspaceSchema.parse(await catalog.createWorkspace(path)), 201);
  });
  app.post(routes.importDataset, async c => {
    const input = await readInput(c, importInputSchema);
    return c.json(datasetVersionSchema.parse(await catalog.importDataset(input)), 201);
  });
  app.post(routes.executeQuery, async c => {
    const { workspacePath, datasetId, versionId, ...query } = await readInput(c, queryInputSchema);
    const { filePath } = await catalog.resolveDatasetVersion(workspacePath, datasetId, versionId);
    return c.json(queryResultSchema.parse(await runQuery({ filePath, ...query })));
  });
  return app;
}
