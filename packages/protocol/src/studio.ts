import { z } from 'zod';
import { apiPrefix, assetManifestSchema, datasetVersionSchema, importedAssetSchema, pipelineRevisionSchema, runSchema, savedQuerySchema, workspaceSchema } from './index.ts';

export const studioRoutes = {
  launch: `${apiPrefix}/studio/launch`, session: `${apiPrefix}/studio/session`, events: `${apiPrefix}/studio/events`,
  agentToken: `${apiPrefix}/agent/tokens`, contents: `${apiPrefix}/workspaces/contents`,
  workspaceHistory: `${apiPrefix}/workspaces/history`, discoverWorkspaces: `${apiPrefix}/workspaces/discover`,
  profile: `${apiPrefix}/datasets/profile`,
  registerPipeline: `${apiPrefix}/pipelines/register`, getPipeline: `${apiPrefix}/pipelines/get`,
  startRun: `${apiPrefix}/runs/start`, getRun: `${apiPrefix}/runs/get`,
  cancelRun: `${apiPrefix}/runs/cancel`, approveRun: `${apiPrefix}/runs/approve`,
  saveQuery: `${apiPrefix}/queries/save`, getQuery: `${apiPrefix}/queries/get`, runSavedQuery: `${apiPrefix}/queries/run`,
  exportAsset: `${apiPrefix}/assets/export`, importAsset: `${apiPrefix}/assets/import`,
  verifyAsset: `${apiPrefix}/assets/verify`, downloadAsset: `${apiPrefix}/assets/download`,
} as const;

export const assetReleaseSchema = z.strictObject({ manifest: assetManifestSchema, directory: z.string().min(1) });
export const workspaceContentsSchema = z.strictObject({
  workspace: workspaceSchema, datasets: z.array(datasetVersionSchema), pipelines: z.array(pipelineRevisionSchema),
  queries: z.array(savedQuerySchema), runs: z.array(runSchema), exports: z.array(assetReleaseSchema), imports: z.array(importedAssetSchema),
});
export type AssetRelease = z.infer<typeof assetReleaseSchema>;
export type WorkspaceContents = z.infer<typeof workspaceContentsSchema>;

export interface WorkspaceDiscovery {
  workspaces: z.infer<typeof workspaceSchema>[];
  truncated: boolean;
}
