import { z } from 'zod';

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
});

export const queryInputSchema = z.strictObject({
  workspacePath: path,
  datasetId: id,
  versionId: id,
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
