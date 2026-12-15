import { AppError, datasetVersionSchema, errorSchema } from '@data-governor/protocol';
import {
  analyzeSchema, createProjectSchema, projectIdentity, projectRoutes, projectSaveSchema, projectSchema, projectWorkspace,
} from '@data-governor/protocol/project';
import type { AnalyzeInput, ProjectSave } from '@data-governor/protocol/project';
import { projectImportSchema, type ProjectImport } from '@data-governor/protocol/project-package';
import { importSourceInputSchema, sourceRoutes } from '@data-governor/protocol/sources';
import { studioRoutes, workspaceContentsSchema } from '@data-governor/protocol/studio';

export { createProjectExtensions } from './project-extensions.ts';
export type { Connector, ExtensionGrant, ExtensionRef, IndustryTemplate, TemplateInstallation } from './project-extensions.ts';

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

type ProjectPost = <T>(path: string, body: unknown, response: Schema<T>) => Promise<T>;
type CreateInput = Omit<typeof createProjectSchema._output, 'workspacePath'>;
const getSchema = projectIdentity.extend({ revision: projectSchema.shape.revision.optional() });
const registerSchema = projectIdentity.extend({ expectedRevision: projectSchema.shape.revision });
const saveSchema = projectWorkspace.extend({ project: projectSaveSchema });
const projectsSchema = projectSchema.array();

function input<T>(schema: Schema<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError('INVALID_INPUT', 'Invalid project request.', 422);
  return parsed.data;
}

export function projectOperations(workspacePath: string, post: ProjectPost) {
  const workspace = input(projectWorkspace, { workspacePath });
  return {
    list: () => post(projectRoutes.list, workspace, projectsSchema),
    create: (request: CreateInput) => post(projectRoutes.create, input(createProjectSchema, { ...request, ...workspace }), projectSchema),
    get: (id: string, revision?: number) => post(projectRoutes.get, input(getSchema, { ...workspace, id, revision }), projectSchema),
    history: (id: string) => post(projectRoutes.history, input(projectIdentity, { ...workspace, id }), projectsSchema),
    async datasetVersions() {
      const contents = await post(studioRoutes.contents, workspace, workspaceContentsSchema);
      return contents.datasets.map(({ datasetId, id, name, version, createdAt }) => ({ datasetId, versionId: id, name, version, createdAt }));
    },
    async importSource(sourceId: string) {
      const version = await post(sourceRoutes.import, input(importSourceInputSchema, { ...workspace, sourceId }), datasetVersionSchema);
      return { datasetId: version.datasetId, versionId: version.id };
    },
    importPackage: (request: ProjectImport) => post(projectRoutes.import, { ...workspace, ...input(projectImportSchema, request) }, projectSchema),
    recalculate: (id: string, expectedRevision: number, approvedMetricIds: string[] = []) => post(projectRoutes.recalculate,
      { ...input(registerSchema, { ...workspace, id, expectedRevision }), approvedMetricIds }, projectSchema),
    analyze: (request: Omit<AnalyzeInput, 'workspacePath'>) => post(projectRoutes.analyze,
      input(analyzeSchema, { ...request, ...workspace }), projectSchema),
    save: (project: ProjectSave) => post(projectRoutes.save, input(saveSchema, { ...workspace, project }), projectSchema),
    register: (id: string, expectedRevision: number) => post(projectRoutes.register,
      input(registerSchema, { ...workspace, id, expectedRevision }), projectSchema),
  };
}

export function createProjectClient(options: { endpoint: string; workspacePath: string; fetch?: typeof fetch; token?: string }) {
  const endpoint = new URL(options.endpoint);
  if (!endpoint.pathname.endsWith('/')) endpoint.pathname += '/';
  const request = options.fetch ?? globalThis.fetch;
  const headers = new Headers({ Accept: 'application/json', 'Content-Type': 'application/json' });
  if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
  return projectOperations(options.workspacePath, async (path, body, schema) => {
    const response = await request(new URL(path.slice(1), endpoint), {
      method: 'POST', headers: new Headers(headers), body: JSON.stringify(body), redirect: 'error',
    });
    const result: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = errorSchema.safeParse(result);
      if (error.success) throw new AppError(error.data.code, error.data.message, response.status, error.data.retryable);
    } else {
      const parsed = schema.safeParse(result);
      if (parsed.success) return parsed.data;
    }
    throw new AppError('INVALID_DAEMON_RESPONSE', 'The project response did not match the API schema.', 502);
  });
}
