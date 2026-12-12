import { AppError } from '@data-governor/protocol';
import type {
  DatasetProfile, DuckLakeBacking, DuckLakeCommit, Parameter, PreparedPython, PreparePythonInput,
  QualityReport, QualityRule, QueryInput, QueryResult, Run, Workspace,
} from '@data-governor/protocol';
import type { RemoteSourceAdapter } from './sources.ts';
import type { NativeS3, S3Storage } from '@data-governor/storage/s3';

export interface ManagedTables {
  prepare(workspace: Workspace, existingCatalog: boolean): Promise<string>;
  commit(workspace: Workspace, intent: DuckLakeCommit, candidatePath: string, previous?: DuckLakeBacking): Promise<void>;
  reconcile(workspace: Workspace, intent: DuckLakeCommit, candidatePath: string, snapshotPath: string): Promise<DuckLakeBacking | null>;
}

export interface PythonExecutor {
  prepare(workspace: Workspace, input: PreparePythonInput, signal: AbortSignal): Promise<PreparedPython>;
  execute(input: {
    workspace: Workspace;
    runId: string;
    provenance: NonNullable<Run['python']>;
    filePath: string;
    outputPath: string;
    signal: AbortSignal;
    record(evidence: Partial<Pick<NonNullable<Run['python']>, 'runtime' | 'diagnostics' | 'candidate'>>): void;
  }): Promise<void>;
}

export interface DatasetFiles {
  filePath: string;
  inputs?: { alias: string; filePath: string }[];
}

export interface CatalogCompute {
  python?: PythonExecutor;
  remoteSources?: RemoteSourceAdapter;
  s3Storage?: S3Storage;
  queryS3?(source: NativeS3, input: Pick<QueryInput, 'sql' | 'parameters' | 'limit' | 'offset'> & { signal?: AbortSignal }): Promise<QueryResult | undefined>;
  transformDataset?(input: DatasetFiles & {
    outputPath: string;
    sql: string;
    parameters: Parameter[];
    signal?: AbortSignal;
  }): Promise<void>;
  verifyDataset?(input: { filePath: string; contract: QualityRule[]; signal?: AbortSignal }): Promise<QualityReport>;
  profileDataset?(filePath: string): Promise<DatasetProfile>;
  runQuery?(input: Pick<QueryInput, 'sql' | 'parameters' | 'limit' | 'offset'> & DatasetFiles): Promise<QueryResult>;
}

export function computeUnavailable() {
  return new AppError('COMPUTE_UNAVAILABLE', 'The catalog has no compute adapter for this operation.', 503);
}
