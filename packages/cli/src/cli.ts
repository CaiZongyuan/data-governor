#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { copyAsset } from '@data-governor/asset';
import {
  cancelPythonRun,
  createWorkspace,
  executeQuery,
  formatResourceLink,
  getApprovedAsset,
  getDatasetProfile,
  getPipeline,
  getRun,
  getSavedQuery,
  getWorkspaceContents,
  importDataset,
  importSource,
  issueAgentToken,
  launchStudio,
  listSources,
  preparePython,
  previewSource,
  registerPipeline,
  registerSource,
  runSavedQuery,
  startDaemon,
  startPythonRun,
  statusDaemon,
  stopDaemon,
  submitFeedback,
  workspaceProjects,
} from '@data-governor/client';
import { AppError, datasetRefSchema, pipelineInputSchema, preparePythonSchema, queryInputSchema } from '@data-governor/protocol';
import { feedbackDraftSchema, piSessionIdSchema } from '@data-governor/protocol/feedback';
import { analyzeSchema, createProjectSchema, projectSaveSchema, projectSchema } from '@data-governor/protocol/project';

const help = `Data Governor

  open-data workspace create <path> [--json]
  open-data project list [--workspace <path>]
  open-data project create --name <name> [--template blank|data|northstar] [--description <text>] [--bindings <json-object>] [--workspace <path>]
  open-data project get <id> [--revision <n>] [--workspace <path>]
  open-data project analyze <id> --revision <n> --question <text> --kind <reconciliation|comparison|details|stores|metric|profile>
                            [--binding <name>] [--metric <id>] [--parent <id>] [--policy fixed|latest|as-of] [--as-of <ISO-date>] [--workspace <path>]
  open-data project save <draft.json> [--workspace <path>]
  open-data project register <id> --revision <n> [--workspace <path>]
  open-data dataset import <path> [--workspace <path>] [--format parquet] [--name <name>] [--json]
  open-data source register-http <url> --name <name> [--allow-local] [--workspace <path>]
  open-data source register-postgres <profile> --schema <schema> --table <table> --name <name> [--workspace <path>]
  open-data source register-s3 <profile> --key <key> --name <name> [--object-version <id>] [--workspace <path>]
  open-data source list [--workspace <path>]
  open-data source preview <sourceId> [--limit <n>] [--workspace <path>]
  open-data source import <sourceId> [--name <name>] [--pin] [--workspace <path>]
  open-data query run --dataset <datasetId>@<versionId> --file <sql> [--workspace <path>]
                      [--parameters <json-array>] [--limit <n>] [--offset <n>] [--json]
  open-data query saved <queryId> [--revision <n>] [--limit <n>] [--offset <n>] [--workspace <path>]
  open-data catalog list [--workspace <path>]
  open-data dataset profile <datasetId>@<versionId> [--workspace <path>]
  open-data resource register <pipeline.json|directory> [--workspace <path>]
  open-data run status <runId> [--workspace <path>]
  open-data python prepare <script.py> --python <python.exe> --script-sha256 <digest> --author <name>
                           [--uv <uv.exe> --lock-sha256 <digest>] [--workspace <path>]
  open-data python run <pipelineId> --revision <n> --author <name> [--idempotency-key <key>] [--workspace <path>]
  open-data python cancel <runId> [--workspace <path>]
  open-data asset download <assetId> --out <new-directory> [--workspace <path>]
  open-data show <dataset|pipeline|query|run|asset|project>:<id> [--revision <n>] [--version <id>] [--workspace <path>]
  open-data agent token [--workspace <path>] [--pi-session <id>]
  open-data feedback submit <dataset|pipeline|query>:<id> --pi-session <id> --author <name> --file <text>
                            [--revision <n> | --version <id>] [--anchor <text>] [--workspace <path>]
  open-data studio open [--workspace <path>]
  open-data daemon start|status|stop [--json]

The default --workspace is the current directory. Use --json for machine-readable
output. DG_HOME selects the daemon state directory. DG_AGENT_TOKEN supplies a
workspace-scoped Agent credential. DG_DUCKLAKE_EXTENSION enables managed writes
when the Daemon starts with the verified Windows x64 extension file.`;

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

function datasetRef(text: string | undefined) {
  const [datasetId, versionId, ...extra] = required(text, 'Dataset version').split('@');
  const parsed = datasetRefSchema.safeParse({ datasetId, versionId });
  if (extra.length || !parsed.success) usage('Expected <datasetId>@<versionId>');
  return parsed.data;
}

function integerOption(input: string | undefined, option: string, min = 1): number | undefined {
  if (input === undefined) return undefined;
  const number = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(number) || number < min) usage(`--${option} must be an integer of at least ${min}`);
  return number;
}

async function readProject(path: string) {
  let input: unknown;
  try {
    input = JSON.parse((await readFile(resolve(path), 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    usage('Expected a readable JSON project file');
  }
  const project = projectSchema.safeParse(input);
  if (project.success) {
    const { revision, appliedRevision: _applied, createdAt: _created, origin: _origin, ...draft } = project.data;
    return { ...draft, expectedRevision: revision };
  }
  const draft = projectSaveSchema.required().safeParse(input);
  if (!draft.success) usage(draft.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '));
  return draft.data;
}

async function readPipeline(path: string) {
  const target = await realpath(resolve(path));
  const manifestPath = (await stat(target)).isDirectory() ? join(target, 'pipeline.json') : target;
  const root = dirname(manifestPath);
  const manifest = await realpath(manifestPath);
  if (dirname(manifest) !== root) usage('pipeline.json must belong to the selected resource directory');
  let input: unknown;
  try {
    input = JSON.parse(await readFile(manifest, 'utf8'));
  } catch {
    usage('The Pipeline manifest must contain valid JSON');
  }
  if (input && typeof input === 'object' && 'sqlFile' in input) {
    const { sqlFile, ...fields } = input;
    if (typeof sqlFile !== 'string' || !sqlFile.trim() || isAbsolute(sqlFile) || 'sql' in fields) usage('Provide one relative sqlFile or inline sql');
    const sqlPath = await realpath(resolve(root, sqlFile));
    const child = relative(root, sqlPath);
    if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) usage('sqlFile must belong to the resource directory');
    input = { ...fields, sql: await readSql(sqlPath) };
  }
  const parsed = pipelineInputSchema.safeParse(input);
  if (!parsed.success) usage(parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '));
  return parsed.data;
}

async function showResource(workspacePath: string, reference: string, versionId?: string, revision?: number) {
  const [kind, id, ...rest] = reference.split(':');
  if (!id || rest.length || (kind !== 'dataset' && kind !== 'query' && kind !== 'pipeline' && kind !== 'run' && kind !== 'asset' && kind !== 'project')) {
    usage('Expected <resource-kind>:<id>');
  }
  if ((versionId !== undefined && kind !== 'dataset') || (revision !== undefined && kind !== 'pipeline' && kind !== 'query' && kind !== 'project')) {
    usage('Use --version for datasets and --revision for Pipelines, Queries and Projects');
  }
  const contents = await getWorkspaceContents(workspacePath);
  let data: unknown;
  switch (kind) {
    case 'project': {
      const project = await workspaceProjects(workspacePath).get(id, revision);
      data = project;
      revision = project.revision;
      break;
    }
    case 'dataset': {
      const versions = contents.datasets.filter(item => item.datasetId === id);
      const version = versionId ? versions.find(item => item.id === versionId) : versions.reduce<typeof versions[number] | undefined>(
        (current, item) => !current || item.version > current.version ? item : current, undefined,
      );
      data = version;
      versionId = version?.id;
      break;
    }
    case 'query': {
      const query = await getSavedQuery(workspacePath, id, revision);
      data = query;
      revision = query.revision;
      break;
    }
    case 'pipeline': {
      const pipeline = await getPipeline(workspacePath, id, revision);
      data = pipeline;
      revision = pipeline.revision;
      break;
    }
    case 'run':
      data = await getRun(workspacePath, id);
      break;
    case 'asset':
      data = contents.exports.find(item => item.manifest.id === id)?.manifest ?? contents.imports.find(item => item.assetId === id);
      break;
  }
  if (!data) throw new AppError('NOT_FOUND', 'The requested resource is absent from this workspace.', 404);
  return { ...await formatResourceLink({ ...contents.workspace, path: workspacePath }, kind, id, versionId, revision), resource: data };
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
        description: { type: 'string' }, template: { type: 'string' }, bindings: { type: 'string' },
        question: { type: 'string' }, kind: { type: 'string' }, binding: { type: 'string' },
        metric: { type: 'string' }, parent: { type: 'string' }, policy: { type: 'string' }, 'as-of': { type: 'string' },
        dataset: { type: 'string' }, file: { type: 'string' }, parameters: { type: 'string' },
        limit: { type: 'string' }, offset: { type: 'string' }, out: { type: 'string' },
        revision: { type: 'string' }, version: { type: 'string' },
        'pi-session': { type: 'string' }, author: { type: 'string' }, anchor: { type: 'string' },
        python: { type: 'string' }, uv: { type: 'string' }, 'script-sha256': { type: 'string' },
        'lock-sha256': { type: 'string' }, 'idempotency-key': { type: 'string' },
        'allow-local': { type: 'boolean' }, schema: { type: 'string' }, table: { type: 'string' },
        key: { type: 'string' }, 'object-version': { type: 'string' }, pin: { type: 'boolean' },
      },
    });
    if (values.help || !positionals.length) {
      console.log(help);
      return;
    }

    const [group, command, path, ...extra] = positionals;
    if (extra.length) usage('Too many positional arguments');
    const workspacePath = resolve(values.workspace ?? process.cwd());
    const name = group === 'show' ? 'show' : `${group} ${command}`;
    const allowed: Record<string, string[]> = {
      'workspace create': [],
      'project list': ['workspace'], 'project get': ['workspace', 'revision'],
      'project create': ['workspace', 'name', 'description', 'template', 'bindings'],
      'project save': ['workspace'], 'project register': ['workspace', 'revision'],
      'project analyze': ['workspace', 'revision', 'question', 'kind', 'binding', 'metric', 'parent', 'policy', 'as-of'],
      'dataset import': ['workspace', 'format', 'name'],
      'source register-http': ['workspace', 'name', 'allow-local'],
      'source register-postgres': ['workspace', 'name', 'schema', 'table'],
      'source register-s3': ['workspace', 'name', 'key', 'object-version'],
      'source list': ['workspace'], 'source preview': ['workspace', 'limit'], 'source import': ['workspace', 'name', 'pin'],
      'query run': ['workspace', 'dataset', 'file', 'parameters', 'limit', 'offset'],
      'query saved': ['workspace', 'revision', 'limit', 'offset'],
      'catalog list': ['workspace'], 'dataset profile': ['workspace'], 'resource register': ['workspace'],
      'run status': ['workspace'], 'asset download': ['workspace', 'out'],
      'python prepare': ['workspace', 'python', 'uv', 'script-sha256', 'lock-sha256', 'author'],
      'python run': ['workspace', 'revision', 'author', 'idempotency-key'], 'python cancel': ['workspace'],
      'studio open': ['workspace'], 'agent token': ['workspace', 'pi-session'], show: ['workspace', 'revision', 'version'],
      'feedback submit': ['workspace', 'pi-session', 'author', 'file', 'anchor', 'revision', 'version'],
      'daemon start': [], 'daemon status': [], 'daemon stop': [],
    };
    if (!Object.hasOwn(allowed, name)) usage('Unknown command. Use --help to see available commands.');
    for (const key of Object.keys(values)) {
      if (key !== 'json' && !allowed[name].includes(key)) usage(`--${key} is not supported by ${name}`);
    }
    const takesPath = ['workspace create', 'dataset import', 'dataset profile', 'resource register', 'run status', 'query saved', 'asset download', 'feedback submit',
      'python prepare', 'python run', 'python cancel',
      'project get', 'project analyze', 'project save', 'project register',
      'source register-http', 'source register-postgres', 'source register-s3', 'source preview', 'source import'];
    if (path !== undefined && !takesPath.includes(name)) {
      usage(`Unexpected positional argument for ${name}`);
    }

    switch (name) {
      case 'workspace create':
        writeResult(await createWorkspace(resolve(required(path, 'Workspace path'))), json);
        break;
      case 'project list':
        writeResult(await workspaceProjects(workspacePath).list(), json);
        break;
      case 'project create': {
        let bindings: unknown;
        try {
          if (values.bindings !== undefined) bindings = JSON.parse(values.bindings);
        } catch {
          usage('--bindings must be a JSON object');
        }
        const request = createProjectSchema.safeParse({ workspacePath, name: required(values.name, '--name'),
          description: values.description, template: values.template, bindings });
        if (!request.success) usage(request.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '));
        writeResult(await workspaceProjects(workspacePath).create(request.data), json);
        break;
      }
      case 'project get':
        writeResult(await workspaceProjects(workspacePath).get(required(path, 'Project ID'), integerOption(values.revision, 'revision')), json);
        break;
      case 'project save':
        writeResult(await workspaceProjects(workspacePath).save(await readProject(required(path, 'Project draft'))), json);
        break;
      case 'project register':
        writeResult(await workspaceProjects(workspacePath).register(required(path, 'Project ID'),
          integerOption(required(values.revision, '--revision'), 'revision')!), json);
        break;
      case 'project analyze': {
        const request = analyzeSchema.safeParse({ workspacePath, id: required(path, 'Project ID'),
          expectedRevision: integerOption(values.revision, 'revision'), kind: values.kind, question: values.question,
          binding: values.binding, parentId: values.parent, metricId: values.metric, policy: values.policy, asOf: values['as-of'] });
        if (!request.success) usage(request.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '));
        writeResult(await workspaceProjects(workspacePath).analyze(request.data), json);
        break;
      }
      case 'dataset import':
        if (values.format !== undefined && values.format !== 'parquet') usage('The supported format is parquet');
        writeResult(await importDataset({
          workspacePath, sourcePath: resolve(required(path, 'Parquet path')), name: values.name,
        }), json);
        break;
      case 'source register-http':
        writeResult(await registerSource(workspacePath, {
          kind: 'http', name: required(values.name, '--name'), url: required(path, 'URL'),
        }, values['allow-local']), json);
        break;
      case 'source register-postgres':
        writeResult(await registerSource(workspacePath, {
          kind: 'postgres', name: required(values.name, '--name'), profile: required(path, 'Profile'),
          schema: required(values.schema, '--schema'), table: required(values.table, '--table'),
        }), json);
        break;
      case 'source register-s3':
        writeResult(await registerSource(workspacePath, {
          kind: 's3', name: required(values.name, '--name'), profile: required(path, 'S3 profile'),
          key: required(values.key, '--key'), objectVersion: values['object-version'],
        }), json);
        break;
      case 'source list':
        writeResult(await listSources(workspacePath), json);
        break;
      case 'source preview':
        writeResult(await previewSource(workspacePath, required(path, 'Source ID'), integerOption(values.limit, 'limit')), json);
        break;
      case 'source import':
        writeResult(await importSource(workspacePath, required(path, 'Source ID'), values.name, values.pin ? 'pin' : undefined), json);
        break;
      case 'query run': {
        const input = queryInputSchema.safeParse({
          workspacePath, ...datasetRef(values.dataset),
          sql: await readSql(required(values.file, '--file')),
          parameters: readParameters(values.parameters),
          limit: values.limit === undefined ? undefined : Number(values.limit),
          offset: values.offset === undefined ? undefined : Number(values.offset),
        });
        if (!input.success) usage(input.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '));
        writeResult(await executeQuery(input.data), json);
        break;
      }
      case 'query saved':
        writeResult(await runSavedQuery(workspacePath, required(path, 'Query ID'), {
          revision: integerOption(values.revision, 'revision'), limit: integerOption(values.limit, 'limit'), offset: integerOption(values.offset, 'offset', 0),
        }), json);
        break;
      case 'catalog list':
        writeResult(await getWorkspaceContents(workspacePath), json);
        break;
      case 'dataset profile':
        writeResult(await getDatasetProfile(workspacePath, datasetRef(path)), json);
        break;
      case 'resource register':
        writeResult(await registerPipeline(workspacePath, await readPipeline(required(path, 'Pipeline resource path'))), json);
        break;
      case 'run status':
        writeResult(await getRun(workspacePath, required(path, 'Run ID')), json);
        break;
      case 'python prepare': {
        const dependencies = values.uv !== undefined || values['lock-sha256'] !== undefined ? {
          uvPath: resolve(required(values.uv, '--uv')), lockSha256: required(values['lock-sha256'], '--lock-sha256'),
        } : undefined;
        const input = preparePythonSchema.safeParse({
          scriptPath: resolve(required(path, 'Python script')), interpreterPath: resolve(required(values.python, '--python')),
          scriptSha256: required(values['script-sha256'], '--script-sha256'), preparedBy: required(values.author, '--author'), dependencies,
        });
        if (!input.success) usage('Provide valid Python preparation paths, SHA-256 digests and an author.');
        writeResult(await preparePython(workspacePath, input.data), json);
        break;
      }
      case 'python run':
        writeResult(await startPythonRun(workspacePath, {
          pipelineId: required(path, 'Pipeline ID'), revision: integerOption(required(values.revision, '--revision'), 'revision')!,
          authorizedBy: required(values.author, '--author'), idempotencyKey: values['idempotency-key'] ?? randomUUID(),
        }), json);
        break;
      case 'python cancel':
        writeResult(await cancelPythonRun(workspacePath, required(path, 'Run ID')), json);
        break;
      case 'asset download': {
        const directory = resolve(required(values.out, '--out'));
        const release = await getApprovedAsset(workspacePath, required(path, 'Asset ID'));
        const manifest = await copyAsset(release.directory, directory, release.manifest);
        writeResult({ manifest, directory }, json);
        break;
      }
      case 'agent token': {
        const session = piSessionIdSchema.optional().safeParse(values['pi-session']);
        if (!session.success) usage('--pi-session must be a Pi session UUID');
        writeResult(await issueAgentToken(workspacePath, session.data), json);
        break;
      }
      case 'feedback submit': {
        const [kind, id, ...extra] = required(path, 'Resource reference').split(':');
        const session = piSessionIdSchema.safeParse(values['pi-session']);
        if (!session.success) usage('--pi-session must be a Pi session UUID');
        const revision = integerOption(values.revision, 'revision');
        const resource = feedbackDraftSchema.shape.resource.safeParse({
          kind, id,
          ...(values.version === undefined ? {} : { versionId: values.version }),
          ...(revision === undefined ? {} : { revision }),
        });
        if (extra.length || !resource.success) usage('Provide dataset:<id> with --version or pipeline:<id> or query:<id> with --revision');
        const text = await readFile(resolve(required(values.file, '--file')), 'utf8');
        const draft = feedbackDraftSchema.safeParse({ resource: resource.data, author: required(values.author, '--author'), text, anchor: values.anchor });
        if (!draft.success) usage('Invalid feedback. Provide 1 to 8000 characters of text and an author.');
        writeResult(await submitFeedback(workspacePath, session.data, draft.data), json);
        break;
      }
      case 'studio open':
        writeResult(await launchStudio(values.workspace), json);
        break;
      case 'show':
        writeResult(await showResource(workspacePath, required(command, 'Resource reference'), values.version, integerOption(values.revision, 'revision')), json);
        break;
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
