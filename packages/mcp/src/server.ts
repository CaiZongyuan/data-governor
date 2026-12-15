import { readFile } from 'node:fs/promises';
import {
  actOnLearning, executeQuery, getLearningStatus, getRun, getWorkspaceContents, inspectDataset, resourceLink, runSavedQuery, workspaceProjects,
} from '@data-governor/client';
import { AppError, datasetRefSchema, queryInputSchema, runSchema, savedQuerySchema } from '@data-governor/protocol';
import { learningAction } from '@data-governor/protocol/learn';
import { lessons } from '@data-governor/protocol/lessons';
import { exercises } from '@data-governor/protocol/northstar';
import { analyzeSchema, projectSaveSchema, projectSchema } from '@data-governor/protocol/project';
import { exactResourceSchema } from '@data-governor/protocol/resource';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

const readOnly = { readOnlyHint: true, openWorldHint: false };
const learningWrite = { readOnlyHint: false, openWorldHint: false };
const pagination = queryInputSchema.pick({ limit: true, offset: true });
const projectApp = 'ui://data-governor/project.html';
const projectUI = { ui: { resourceUri: projectApp } };

function currentLesson(state: Awaited<ReturnType<typeof getLearningStatus>>) {
  if (!state) throw new AppError('NOT_FOUND', 'This Workspace has no learning session.', 404);
  const { chapter, revision, mode } = state;
  const { title, goal, question, review } = lessons[chapter - 1];
  const { table, joins = [], output } = exercises[chapter - 1];
  const inputs = [table, ...joins].map((name, index) => ({
    table: name, alias: index === 0 ? 'data' : name, ...state.datasets[name],
  }));
  const kind = output ? 'pipeline' : chapter === 16 ? 'dashboard' : chapter === 20 ? 'asset' : 'query';
  return {
    title, goal, chapter, revision, mode, tasks: { kind, output, question, review },
    inputs, evidence: state.evidence[chapter] ?? null,
  };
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
  const projects = workspaceProjects(workspacePath);
  const mimeType = 'text/html;profile=mcp-app';
  const metadata = { ui: { csp: { connectDomains: [], resourceDomains: [] } } };
  server.registerResource('project-view', projectApp, { mimeType, title: 'Data Governor', _meta: metadata }, async uri => ({
    contents: [{ uri: uri.href, mimeType, _meta: metadata, text: await readFile(new URL('./project-app.html', import.meta.url), 'utf8') }],
  }));

  server.registerTool('project_list', {
    description: 'List project identities, latest revisions and applied revisions in the granted Workspace.',
    inputSchema: z.strictObject({}),
    annotations: readOnly,
  }, () => toolResult(async () => ({ projects: (await projects.list()).map(({ id, name, revision, appliedRevision }) =>
    ({ id, name, revision, appliedRevision })) })));

  server.registerTool('project_get', {
    _meta: projectUI,
    description: 'Read a project with its saved findings, inputs and view definitions. Omit revision to read the latest draft.',
    inputSchema: projectSchema.pick({ id: true, revision: true }).partial({ revision: true }),
    annotations: readOnly,
  }, ({ id, revision }) => toolResult(() => projects.get(id, revision)));

  server.registerTool('project_analyze', {
    _meta: projectUI,
    description: 'Run a project analysis and save its findings in a draft using the latest expectedRevision.',
    inputSchema: analyzeSchema.omit({ workspacePath: true }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, input => toolResult(() => projects.analyze(input)));

  server.registerTool('project_save', {
    _meta: projectUI,
    description: 'Save an existing project draft. Include the definition from project_get, its id and expectedRevision. Publication requires operator review.',
    inputSchema: projectSaveSchema.required(),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, input => toolResult(() => projects.save(input)));

  server.registerTool('learn_status', {
    description: 'Read the active Northstar lesson, its pinned input versions and current evidence. Use its chapter and revision for writes.',
    inputSchema: z.strictObject({}),
    annotations: readOnly,
  }, () => toolResult(async () => currentLesson(await getLearningStatus(workspacePath))));

  server.registerTool('learn_feedback', {
    description: 'Leave coaching feedback for the current lesson in Studio, using the latest chapter and revision.',
    inputSchema: learningAction.pick({ chapter: true, revision: true, feedback: true }).required(),
    annotations: learningWrite,
  }, input => toolResult(async () => currentLesson(await actOnLearning(workspacePath, { ...input, action: 'feedback' }))));

  server.registerTool('learn_practice', {
    description: 'Prepare the current lesson for learner review in delegate mode. Use the input aliases from learn_status. The learner approves in Studio.',
    inputSchema: learningAction.pick({ chapter: true, revision: true, sql: true, contract: true }),
    annotations: learningWrite,
  }, input => toolResult(async () => currentLesson(await actOnLearning(workspacePath, { ...input, action: 'practice' }))));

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
    description: 'Resolve an existing resource to its exact open-data URI and local Studio URL. Provide a versionId for datasets or a revision for Pipelines, Queries and Projects.',
    inputSchema: z.strictObject({ resource: exactResourceSchema }),
    annotations: readOnly,
  }, ({ resource }) => toolResult(() => resourceLink(workspacePath, resource)));

  return server;
}
