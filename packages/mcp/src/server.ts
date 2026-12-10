import { executeQuery, getDatasetProfile, getRun, getWorkspaceContents, runSavedQuery, studioAddress } from '@data-governor/client';
import { AppError, assetManifestSchema, datasetRefSchema, pipelineRevisionSchema, queryInputSchema, runSchema, savedQuerySchema } from '@data-governor/protocol';
import type { DatasetRef, DatasetVersion } from '@data-governor/protocol';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

const readOnly = { readOnlyHint: true, openWorldHint: false };
const pagination = queryInputSchema.pick({ limit: true, offset: true });

const resourceReference = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('dataset'), id: datasetRefSchema.shape.datasetId, versionId: datasetRefSchema.shape.versionId }),
  z.strictObject({ kind: z.literal('pipeline'), id: pipelineRevisionSchema.shape.id, revision: pipelineRevisionSchema.shape.revision }),
  z.strictObject({ kind: z.literal('query'), id: savedQuerySchema.shape.id, revision: savedQuerySchema.shape.revision }),
  z.strictObject({ kind: z.literal('run'), id: runSchema.shape.id }),
  z.strictObject({ kind: z.literal('asset'), id: assetManifestSchema.shape.id }),
]);

function findVersion(versions: DatasetVersion[], { datasetId, versionId }: DatasetRef): DatasetVersion {
  const version = versions.find(item => item.datasetId === datasetId.toLowerCase() && item.id === versionId.toLowerCase());
  if (!version) throw new AppError('DATASET_VERSION_NOT_FOUND', 'The dataset version could not be found in this workspace.', 404);
  return version;
}

async function toolResult(operation: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const data = await operation();
    const result: CallToolResult = { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
    // Both structured and text content travel on one line. Leave room for the JSON-RPC envelope in stdio clients.
    if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024) {
      throw new AppError('MCP_RESULT_TOO_LARGE', 'The result exceeds the stdio response limit. For queries, request a smaller page.', 413);
    }
    return result;
  } catch (error) {
    const failure = error instanceof AppError ? error : new AppError('INTERNAL_ERROR', 'Data Governor could not complete the request.', 500);
    const data = { code: failure.code, message: failure.message, retryable: failure.retryable };
    return { isError: true, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
  }
}

export function createServer(workspacePath: string): McpServer {
  const server = new McpServer({ name: 'data-governor', version: '0.1.0' });

  server.registerTool('catalog_list', {
    description: 'List the granted Workspace catalog, including Dataset Versions, Pipeline and Query revisions, Runs, and Assets.',
    inputSchema: z.strictObject({}),
    annotations: readOnly,
  }, () => toolResult(() => getWorkspaceContents(workspacePath)));

  server.registerTool('dataset_inspect', {
    description: 'Inspect metadata and profile statistics for a committed Dataset Version. Requires both IDs from the catalog.',
    inputSchema: datasetRefSchema,
    annotations: readOnly,
  }, dataset => toolResult(async () => {
    const { datasets } = await getWorkspaceContents(workspacePath);
    const version = findVersion(datasets, dataset);
    return { version, profile: await getDatasetProfile(workspacePath, dataset) };
  }));

  server.registerTool('query_sql', {
    description: 'Execute a single read-only SELECT or WITH against a fixed Dataset Version via the data view. Supports bound parameters and pagination.',
    inputSchema: queryInputSchema.omit({ workspacePath: true }),
    annotations: readOnly,
  }, input => toolResult(() => executeQuery({ ...input, workspacePath })));

  server.registerTool('query_saved', {
    description: 'Run an exact saved Query revision against its pinned Dataset Version. Supports pagination.',
    inputSchema: pagination.extend({ queryId: savedQuerySchema.shape.id, revision: savedQuerySchema.shape.revision }),
    annotations: readOnly,
  }, ({ queryId, ...page }) => toolResult(() => runSavedQuery(workspacePath, queryId, page)));

  server.registerTool('run_status', {
    description: 'Get the current status and available quality evidence for an existing Run.',
    inputSchema: z.strictObject({ runId: runSchema.shape.id }),
    annotations: readOnly,
  }, ({ runId }) => toolResult(() => getRun(workspacePath, runId)));

  server.registerTool('resource_link', {
    description: 'Resolve an existing catalog resource to its exact open-data URI and local Studio URL. Provide a versionId for datasets or a revision for Pipelines and Queries.',
    inputSchema: z.strictObject({ resource: resourceReference }),
    annotations: readOnly,
  }, ({ resource }) => toolResult(async () => {
    const { kind } = resource;
    const id = resource.id.toLowerCase();
    const contents = await getWorkspaceContents(workspacePath);
    const versionId = 'versionId' in resource ? resource.versionId.toLowerCase() : undefined;
    const revision = 'revision' in resource ? resource.revision : undefined;
    let exists: boolean;
    switch (kind) {
      case 'dataset':
        findVersion(contents.datasets, { datasetId: id, versionId: resource.versionId });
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
    const uri = new URL(`open-data://workspace/${contents.workspace.id}/${kind}/${id}`);
    if (versionId) uri.searchParams.set('version', versionId);
    if (revision !== undefined) uri.searchParams.set('revision', String(revision));
    const view = kind === 'query' ? 'queries' : `${kind}s`;
    return { uri: uri.href, url: await studioAddress(contents.workspace.path, view, id, versionId, revision) };
  }));

  return server;
}
