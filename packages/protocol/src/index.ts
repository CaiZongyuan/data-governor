import { z } from 'zod';
import { sourceEvidenceSchema } from './sources.ts';
import { s3BackingSchema, s3ProfileSchema } from './s3.ts';

export const protocolVersion = 1;
export const apiPrefix = '/api/v1';
export const routes = {
  health: `${apiPrefix}/health`,
  stop: `${apiPrefix}/daemon/stop`,
  createWorkspace: `${apiPrefix}/workspaces`,
  importDataset: `${apiPrefix}/datasets/import`,
  executeQuery: `${apiPrefix}/queries/execute`,
} as const;

const id = z.uuid();
const path = z.string().min(1).refine(value => !value.includes('\0'), 'Invalid path');
const name = z.string().trim().min(1).max(255);

export const workspaceInputSchema = z.strictObject({ path });
export const workspaceSchema = z.strictObject({ id, path });

export const importInputSchema = z.strictObject({
  workspacePath: path,
  sourcePath: path,
  name: name.optional(),
});

export const duckLakeSnapshotIdSchema = z.string().regex(/^(0|[1-9][0-9]{0,19})$/)
  .refine(value => value.length < 20 || value <= '18446744073709551615', 'Invalid DuckLake snapshot ID');
export const duckLakeBackingSchema = z.strictObject({
  kind: z.literal('ducklake'), catalogId: id, schema: z.literal('main'),
  table: z.string().regex(/^dataset_[0-9a-f]{32}$/), snapshotId: duckLakeSnapshotIdSchema,
});
export type DuckLakeBacking = z.infer<typeof duckLakeBackingSchema>;

export type DuckLakeCommit = {
  runId: string;
  candidateId: string;
  candidateSha256: string;
  datasetId: string;
  baseSnapshot: string;
};

export const datasetVersionSchema = z.strictObject({
  workspaceId: id,
  datasetId: id,
  id,
  version: z.number().int().positive(),
  name,
  sourcePath: path,
  sha256: z.hash('sha256'),
  bytes: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  backing: z.union([duckLakeBackingSchema, s3BackingSchema]).optional(),
  sourceEvidence: sourceEvidenceSchema.optional(),
});

export const datasetRefSchema = z.strictObject({ datasetId: id, versionId: id });
const namedInputSchema = z.strictObject({
  alias: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/),
  datasetId: id.toLowerCase(), versionId: id.toLowerCase(),
});
export const namedInputsSchema = z.array(namedInputSchema).max(32).refine(
  inputs => new Set(['data', ...inputs.map(input => input.alias.toLowerCase())]).size === inputs.length + 1,
  'Input aliases must be unique and may not use data',
);
export type NamedInput = z.infer<typeof namedInputSchema>;

export const queryInputSchema = z.strictObject({
  workspacePath: path,
  ...datasetRefSchema.shape,
  inputs: namedInputsSchema.optional(),
  sql: z.string().trim().min(1).max(1_000_000),
  parameters: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(1024).default([]),
  limit: z.number().int().min(1).max(1000).default(100),
  offset: z.number().int().nonnegative().default(0),
});

export const queryResultSchema = z.strictObject({
  columns: z.array(z.strictObject({ name: z.string(), type: z.string() })),
  rows: z.array(z.array(z.json())),
  limit: z.number().int().min(1).max(1000),
  offset: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});

export const healthSchema = z.strictObject({
  protocolVersion: z.literal(protocolVersion),
  instanceId: id,
  pid: z.number().int().positive(),
});

export const errorSchema = z.strictObject({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  details: z.json().optional(),
  requestId: z.string().optional(),
});

export type Workspace = z.infer<typeof workspaceSchema>;
export type ImportInput = z.infer<typeof importInputSchema>;
export type DatasetVersion = z.infer<typeof datasetVersionSchema>;
export type QueryInput = z.infer<typeof queryInputSchema>;
export type QueryResult = z.infer<typeof queryResultSchema>;
export type Health = z.infer<typeof healthSchema>;
export type ErrorResponse = z.infer<typeof errorSchema>;
export type Parameter = QueryInput['parameters'][number];

export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;

  constructor(code: string, message: string, status = 400, retryable = false) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

const revision = z.number().int().positive();
const count = z.number().int().nonnegative();
const severity = z.enum(['error', 'warning']);
const value = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const ruleBase = { id: name, column: name, severity };
export const qualityRuleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...ruleBase, kind: z.literal('not-null') }),
  z.strictObject({ ...ruleBase, kind: z.literal('unique') }),
  z.strictObject({ ...ruleBase, kind: z.literal('range'), min: z.number(), max: z.number() }),
  z.strictObject({ ...ruleBase, kind: z.literal('accepted-values'), values: z.array(value).min(1).max(1024) }),
]).refine(rule => rule.kind !== 'range' || rule.min <= rule.max, 'Range minimum must not exceed maximum');
export const contractSchema = z.array(qualityRuleSchema).min(1).max(100).refine(
  rules => new Set(rules.map(rule => rule.id)).size === rules.length, 'Rule identifiers must be unique',
);
export const qualityReportSchema = z.strictObject({
  rowCount: count,
  passed: z.boolean(),
  results: z.array(z.strictObject({ ruleId: name, severity, checked: count, failed: count })),
});
const columnSchema = z.strictObject({ name: z.string().min(1), type: z.string().min(1) });
export const profileSchema = z.strictObject({
  rowCount: count,
  columns: z.array(columnSchema.extend({ missing: count, distinct: count })),
});

const outputStorage = { storage: z.enum(['ducklake', 's3']).optional(), s3Profile: s3ProfileSchema.optional() };
const outputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('existing'), datasetId: id, ...outputStorage }),
  z.strictObject({ kind: z.literal('new'), name, ...outputStorage }),
]).refine(value => (value.storage === 's3') === (value.s3Profile !== undefined), 'S3 output requires a named profile');
const sqlInput = queryInputSchema.pick({ sql: true, parameters: true, inputs: true });
const sha256 = z.hash('sha256').transform(digest => digest.toLowerCase());
export const pythonEnvironmentRefSchema = z.strictObject({
  environmentId: id.transform(value => value.toLowerCase()), scriptSha256: sha256, environmentSha256: sha256,
});
const pythonPipelineSchema = pythonEnvironmentRefSchema.extend({
  timeoutMs: z.number().int().min(100).max(600_000).default(60_000), seed: z.number().int().min(0).max(0xffffffff).optional(),
});
const pythonRuntimeSchema = z.strictObject({
  ...pythonEnvironmentRefSchema.shape, pythonVersion: z.string().min(1).max(255), interpreterSha256: sha256,
  lockSha256: sha256.optional(), uvVersion: z.string().min(1).max(255).optional(), uvSha256: sha256.optional(),
  platform: z.literal('win32'), architecture: z.literal('x64'), preparedBy: name, preparedAt: z.iso.datetime(),
});
export const preparedPythonSchema = pythonRuntimeSchema;
export const preparePythonSchema = z.strictObject({
  scriptPath: path, scriptSha256: sha256, interpreterPath: path, preparedBy: name,
  dependencies: z.strictObject({ uvPath: path, lockSha256: sha256 }).optional(),
});
export const pythonDiagnosticsSchema = z.strictObject({
  exitCode: count, stdoutBytes: count, stderrBytes: count, outcome: z.enum(['exit', 'timeout', 'cancelled']),
});
export const pythonRoutes = {
  prepare: `${apiPrefix}/python/prepare`, start: `${apiPrefix}/python/start`, cancel: `${apiPrefix}/python/cancel`,
} as const;
const pipelineBase = z.strictObject({
  id: id.optional(), expectedRevision: revision.optional(), name,
  input: datasetRefSchema, output: outputSchema, contract: contractSchema,
});
const sqlPipeline = sqlInput.extend({ ...pipelineBase.shape, python: z.never().optional() });
const pythonPipeline = pipelineBase.extend({
  python: pythonPipelineSchema, sql: z.never().optional(), parameters: z.never().optional(), inputs: z.never().optional(),
});
export const pipelineInputSchema = z.union([sqlPipeline, pythonPipeline]);
export const registerPipelineSchema = z.union([
  sqlPipeline.extend({ workspacePath: path }), pythonPipeline.extend({ workspacePath: path }),
]);
export const pipelineRevisionIdentitySchema = z.strictObject({ id, revision, sha256: z.hash('sha256') });
export const pipelineRevisionSchema = z.union([
  sqlPipeline.omit({ expectedRevision: true }).extend(pipelineRevisionIdentitySchema.shape),
  pythonPipeline.omit({ expectedRevision: true }).extend(pipelineRevisionIdentitySchema.shape),
]);
export const startRunSchema = z.strictObject({
  pipelineId: id, revision, authorizedBy: name, idempotencyKey: name, executor: z.literal('python').optional(),
});
export const runSchema = z.strictObject({
  id, pipelineId: id, revision, input: datasetRefSchema, inputs: namedInputsSchema.optional(), targetDatasetId: id,
  targetVersionId: id.nullable(), authorizedBy: name, createdAt: z.iso.datetime(),
  status: z.enum(['running', 'validating', 'awaiting_approval', 'succeeded', 'failed', 'cancelled', 'interrupted', 'conflicted']),
  report: qualityReportSchema.optional(), output: datasetVersionSchema.optional(),
  approvedBy: name.optional(), error: errorSchema.optional(),
  python: z.strictObject({
    ...pythonPipelineSchema.shape, pipelineSha256: sha256, inputSha256: sha256, inputBytes: count,
    runtime: pythonRuntimeSchema.optional(), diagnostics: pythonDiagnosticsSchema.optional(),
    candidate: z.strictObject({ sha256, bytes: count, rowCount: count }).optional(),
  }).optional(),
});
export const saveQuerySchema = sqlInput.extend({
  id: id.optional(), expectedRevision: revision.optional(), name, dataset: datasetRefSchema,
});
export const savedQuerySchema = saveQuerySchema.omit({ expectedRevision: true }).extend({ id, revision });

export const assetRightsSchema = z.strictObject({
  source: z.string().trim().min(1), license: z.string().trim().min(1), redistribution: z.literal('allowed'),
});
export const assetManifestSchema = z.strictObject({
  schemaVersion: z.literal(1), id, createdAt: z.iso.datetime(), approvedBy: name,
  data: datasetVersionSchema.omit({ sourcePath: true, backing: true, sourceEvidence: true }).extend({ file: z.literal('data.parquet') }),
  schema: z.array(columnSchema).min(1),
  lineage: z.strictObject({ runId: id, pipelineId: id, revision, input: datasetRefSchema, inputs: namedInputsSchema.optional() }),
  contract: contractSchema, report: qualityReportSchema,
  query: savedQuerySchema.refine(query => !query.inputs?.length, 'An Asset query must use only the delivered dataset'),
  rights: assetRightsSchema,
}).refine(manifest => manifest.query.dataset.datasetId === manifest.data.datasetId &&
  manifest.query.dataset.versionId === manifest.data.id, 'Query must reference the delivered data version');
export const importedAssetSchema = z.strictObject({ assetId: id, version: datasetVersionSchema, query: savedQuerySchema });

export type DatasetRef = z.infer<typeof datasetRefSchema>;
export type DatasetProfile = z.infer<typeof profileSchema>;
export type QualityRule = z.infer<typeof qualityRuleSchema>;
export type QualityReport = z.infer<typeof qualityReportSchema>;
export type PipelineInput = z.input<typeof pipelineInputSchema>;
export type PipelineRevision = z.infer<typeof pipelineRevisionSchema>;
export type PythonEnvironmentRef = z.infer<typeof pythonEnvironmentRefSchema>;
export type PreparedPython = z.infer<typeof preparedPythonSchema>;
export type PreparePythonInput = z.infer<typeof preparePythonSchema>;
export type PythonDiagnostics = z.infer<typeof pythonDiagnosticsSchema>;
export type StartRunInput = z.infer<typeof startRunSchema>;
export type Run = z.infer<typeof runSchema>;
export type SaveQueryInput = z.input<typeof saveQuerySchema>;
export type SavedQuery = z.infer<typeof savedQuerySchema>;
export type AssetRights = z.infer<typeof assetRightsSchema>;
export type AssetManifest = z.infer<typeof assetManifestSchema>;
export type ImportedAsset = z.infer<typeof importedAssetSchema>;

export interface AssetExportSource {
  version: DatasetVersion;
  filePath: string;
  schema: AssetManifest['schema'];
  lineage: AssetManifest['lineage'];
  contract: QualityRule[];
  report: QualityReport;
  query: SavedQuery;
}
