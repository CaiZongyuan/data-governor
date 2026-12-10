#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { AppError } from '@data-governor/protocol';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.ts';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { workspace: { type: 'string' } } });
  if (!values.workspace?.trim() || values.workspace.includes('\0')) {
    throw new AppError('INVALID_ARGUMENT', 'Pass --workspace <path> to select the granted Workspace.');
  }
  if (!process.env.DG_AGENT_TOKEN?.trim()) {
    throw new AppError('UNAUTHORIZED', 'Set DG_AGENT_TOKEN to a workspace-scoped Agent token issued by the local operator.', 401);
  }
  const server = createServer(resolve(values.workspace));
  server.server.onerror = () => console.error('MCP_PROTOCOL_ERROR The stdio transport received an invalid message or encountered an I/O error.');
  await server.connect(new StdioServerTransport());
}

try {
  await main();
} catch (error) {
  if (error instanceof AppError) console.error(`${error.code} ${error.message}`);
  else if (error instanceof TypeError && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS_')) {
    console.error('INVALID_ARGUMENT Expected --workspace <path>.');
  } else console.error('MCP_START_FAILED Could not start the Data Governor stdio server.');
  process.exitCode = 1;
}
