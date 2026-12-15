import { z } from 'zod';
import { datasetVersionSchema, queryResultSchema, workspaceInputSchema } from './index.ts';
import { exportKindSchema, projectDefinitionSchema, projectSchema, templateRecipesSchema } from './project.ts';

export const projectExportSchema = z.strictObject({
  id: z.uuid(), revision: projectSchema.shape.revision, kind: exportKindSchema, directory: workspaceInputSchema.shape.path,
});
export const projectImportSchema = z.strictObject({
  directory: workspaceInputSchema.shape.path, bindings: projectDefinitionSchema.shape.bindings.optional(),
});
export const projectPackageSchema = z.strictObject({
  formatVersion: z.literal(1), packageId: z.uuid(), kind: exportKindSchema,
  history: z.array(projectSchema).min(1),
  recipes: templateRecipesSchema.optional(),
  requirements: z.record(projectDefinitionSchema.shape.bindings.keyType, queryResultSchema.shape.columns),
  data: z.array(datasetVersionSchema.omit({ workspaceId: true, sourcePath: true, sourceEvidence: true, backing: true })),
});

export type ProjectPackage = z.infer<typeof projectPackageSchema>;
export type ProjectExport = z.infer<typeof projectExportSchema>;
export type ProjectImport = z.infer<typeof projectImportSchema>;
