import { z } from 'zod';
import { assetManifestSchema, datasetRefSchema, pipelineRevisionIdentitySchema, runSchema, savedQuerySchema } from './index.ts';

export const versionedResourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('dataset'), id: datasetRefSchema.shape.datasetId, versionId: datasetRefSchema.shape.versionId }),
  z.strictObject({ kind: z.literal('pipeline'), id: pipelineRevisionIdentitySchema.shape.id, revision: pipelineRevisionIdentitySchema.shape.revision }),
  z.strictObject({ kind: z.literal('query'), id: savedQuerySchema.shape.id, revision: savedQuerySchema.shape.revision }),
]);
export const exactResourceSchema = z.discriminatedUnion('kind', [
  ...versionedResourceSchema.options,
  z.strictObject({ kind: z.literal('project'), id: savedQuerySchema.shape.id, revision: savedQuerySchema.shape.revision }),
  z.strictObject({ kind: z.literal('run'), id: runSchema.shape.id }),
  z.strictObject({ kind: z.literal('asset'), id: assetManifestSchema.shape.id }),
]);

export type ExactResource = z.infer<typeof exactResourceSchema>;
