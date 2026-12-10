#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  createWorkspace,
  executeQuery,
  importDataset,
  startDaemon,
  statusDaemon,
  stopDaemon,
} from '@data-governor/client';
import { AppError, queryInputSchema } from '@data-governor/protocol';

const help = `Data Governor

  open-data workspace create <path> [--json]
  open-data dataset import <path> [--workspace <path>] [--format parquet] [--name <name>] [--json]
  open-data query run --dataset <datasetId>@<versionId> --file <sql> [--workspace <path>]
                      [--parameters <json-array>] [--limit <n>] [--offset <n>] [--json]
  open-data daemon start|status|stop [--json]

The default --workspace is the current directory. DG_HOME selects the daemon's
private state directory when running an isolated local instance.`;

function usage(message: string): never {
  throw new AppError('INVALID_ARGUMENT', message);
}

function required(value: string | undefined, field: string): string {
  if (!value?.trim()) usage(`${field} is required`);
  return value;
}

async function readSql(file: string): Promise<string> {
  try {
    return await readFile(resolve(file), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new AppError('SQL_FILE_UNREADABLE', `Cannot read the SQL file${code ? ` (${code})` : ''}`);
  }
}

function readParameters(value: string | undefined): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    usage('--parameters must be a JSON array');
  }
}

function writeResult(value: unknown, json: boolean): void {
  console.log(JSON.stringify(value, null, json ? undefined : 2));
}

async function main(args: string[]): Promise<void> {
  const json = args.includes('--json');
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
        workspace: { type: 'string' }, format: { type: 'string' }, name: { type: 'string' },
        dataset: { type: 'string' }, file: { type: 'string' }, parameters: { type: 'string' },
        limit: { type: 'string' }, offset: { type: 'string' },
      },
    });
    if (values.help || !positionals.length) {
      console.log(help);
      return;
    }

    const [group, command, path, ...extra] = positionals;
    if (extra.length) usage('Too many positional arguments');
    const workspacePath = resolve(values.workspace ?? process.cwd());
    const name = `${group} ${command}`;
    const allowed: Record<string, string[]> = {
      'workspace create': [],
      'dataset import': ['workspace', 'format', 'name'],
      'query run': ['workspace', 'dataset', 'file', 'parameters', 'limit', 'offset'],
      'daemon start': [], 'daemon status': [], 'daemon stop': [],
    };
    if (!Object.hasOwn(allowed, name)) usage('Unknown command. Use --help to see available commands.');
    for (const key of Object.keys(values)) {
      if (key !== 'json' && !allowed[name].includes(key)) usage(`--${key} is not supported by ${name}`);
    }
    if (path !== undefined && name !== 'workspace create' && name !== 'dataset import') {
      usage(`Unexpected positional argument for ${name}`);
    }

    switch (name) {
      case 'workspace create':
        writeResult(await createWorkspace(resolve(required(path, 'Workspace path'))), json);
        break;
      case 'dataset import':
        if (values.format !== undefined && values.format !== 'parquet') usage('The supported format is parquet');
        writeResult(await importDataset({
          workspacePath, sourcePath: resolve(required(path, 'Parquet path')), name: values.name,
        }), json);
        break;
      case 'query run': {
        const [datasetId, versionId, ...extraParts] = required(values.dataset, '--dataset').split('@');
        if (!datasetId || !versionId || extraParts.length) usage('--dataset must be <datasetId>@<versionId>');
        const input = queryInputSchema.safeParse({
          workspacePath, datasetId, versionId,
          sql: await readSql(required(values.file, '--file')),
          parameters: readParameters(values.parameters),
          limit: values.limit === undefined ? undefined : Number(values.limit),
          offset: values.offset === undefined ? undefined : Number(values.offset),
        });
        if (!input.success) usage(input.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '));
        writeResult(await executeQuery(input.data), json);
        break;
      }
      case 'daemon start':
        writeResult({ running: true, ...await startDaemon() }, json);
        break;
      case 'daemon status': {
        const status = await statusDaemon();
        writeResult(status ? { running: true, ...status } : { running: false }, json);
        break;
      }
      case 'daemon stop':
        writeResult({ stopped: await stopDaemon() }, json);
        break;
    }
  } catch (error) {
    const isArgumentError = error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS_');
    const failure = error instanceof AppError ? error : isArgumentError
      ? new AppError('INVALID_ARGUMENT', error.message)
      : new AppError('CLI_ERROR', error instanceof Error ? error.message : 'Unknown CLI error', 500);
    const output = { code: failure.code, message: failure.message, retryable: failure.retryable };
    console.error(json ? JSON.stringify(output) : `${output.code} ${output.message}`);
    process.exitCode = failure.code === 'INVALID_ARGUMENT' ? 2 : 1;
  }
}

await main(process.argv.slice(2));
