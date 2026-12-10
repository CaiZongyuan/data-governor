import { executeQuery, getRun, getWorkspaceContents, inspectDataset, resourceLink, runSavedQuery } from '@data-governor/client';
import { AppError, datasetRefSchema, queryInputSchema, runSchema, savedQuerySchema } from '@data-governor/protocol';
import { exactResourceSchema } from '@data-governor/protocol/resource';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

const readOnly = { readOnlyHint: true, openWorldHint: false };
const pagination = queryInputSchema.pick({ limit: true, offset: true });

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
  }, dataset => toolResult(() => inspectDataset(workspacePath, dataset)));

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
    inputSchema: z.strictObject({ resource: exactResourceSchema }),
    annotations: readOnly,
  }, ({ resource }) => toolResult(() => resourceLink(workspacePath, resource)));

  return server;
}
