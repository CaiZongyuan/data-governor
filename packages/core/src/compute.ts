import { AppError } from '@data-governor/protocol';
import type {
  DatasetProfile, DuckLakeBacking, DuckLakeCommit, Parameter, QualityReport, QualityRule, QueryInput, QueryResult, Workspace,
} from '@data-governor/protocol';

export interface ManagedTables {
  prepare(workspace: Workspace, existingCatalog: boolean): Promise<string>;
  commit(workspace: Workspace, intent: DuckLakeCommit, candidatePath: string, previous?: DuckLakeBacking): Promise<void>;
  reconcile(workspace: Workspace, intent: DuckLakeCommit, candidatePath: string, snapshotPath: string): Promise<DuckLakeBacking | null>;
}

export interface CatalogCompute {
  transformDataset?(input: {
    filePath: string;
    outputPath: string;
    sql: string;
    parameters: Parameter[];
    signal?: AbortSignal;
  }): Promise<void>;
  verifyDataset?(input: { filePath: string; contract: QualityRule[]; signal?: AbortSignal }): Promise<QualityReport>;
  profileDataset?(filePath: string): Promise<DatasetProfile>;
  runQuery?(input: Pick<QueryInput, 'sql' | 'parameters' | 'limit' | 'offset'> & { filePath: string }): Promise<QueryResult>;
}

export function computeUnavailable() {
  return new AppError('COMPUTE_UNAVAILABLE', 'The catalog has no compute adapter for this operation.', 503);
}
