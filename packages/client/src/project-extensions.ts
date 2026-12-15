import { AppError, datasetRefSchema, workspaceInputSchema } from '@data-governor/protocol';
import type { DatasetRef } from '@data-governor/protocol';
import { projectDefinitionSchema } from '@data-governor/protocol/project';
import type { projectOperations } from './projects.ts';

type Client = ReturnType<typeof projectOperations>;
type ConnectorPermission = 'datasets.read' | 'sources.import';
type TemplatePermission = 'projects.import' | 'projects.recalculate';

export interface ExtensionRef {
  id: string;
  version: string;
}

export interface Connector extends ExtensionRef {
  permissions: readonly ConnectorPermission[];
  resolve(context: Pick<Client, 'datasetVersions' | 'importSource'>, binding: string): Promise<DatasetRef>;
}

export interface IndustryTemplate extends ExtensionRef {
  permissions: readonly TemplatePermission[];
  directory: string;
  dependencies: Record<string, ExtensionRef>;
}

export type ExtensionGrant = ExtensionRef & (
  | { kind: 'connector'; permission: ConnectorPermission; binding: string; sourceId?: string }
  | { kind: 'template'; permission: TemplatePermission; directory: string }
);

export interface TemplateInstallation {
  template: ExtensionRef;
  dependencies: Record<string, ExtensionRef>;
  projectId: string;
  revision: number;
}

function key(ref: ExtensionRef) {
  if (typeof ref?.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,89}$/.test(ref.id) ||
      typeof ref.version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(ref.version)) {
    throw new AppError('INVALID_EXTENSION', 'Provide an extension ID and an exact major.minor.patch version.', 422);
  }
  return `${ref.id}@${ref.version}`;
}

function register<T extends ExtensionRef>(registry: Map<string, T>, extension: T) {
  const identity = key(extension);
  if (registry.has(identity)) throw new AppError('EXTENSION_CONFLICT', `${identity} is already registered.`, 409);
  registry.set(identity, extension);
  return () => {
    if (registry.get(identity) === extension) registry.delete(identity);
  };
}

function unavailable(ref: ExtensionRef) {
  return new AppError('EXTENSION_UNAVAILABLE', `${key(ref)} is unavailable.`, 409);
}

export function createProjectExtensions(client: Client, authorize: (grant: ExtensionGrant) => boolean) {
  const connectors = new Map<string, Connector>();
  const templates = new Map<string, IndustryTemplate>();

  function check(extension: Connector | IndustryTemplate, grant: ExtensionGrant) {
    const registry = grant.kind === 'connector' ? connectors : templates;
    if (registry.get(key(extension)) !== extension) throw unavailable(extension);
    const permissions: readonly string[] = extension.permissions;
    if (!permissions.includes(grant.permission) || authorize(grant) !== true) {
      throw new AppError('EXTENSION_FORBIDDEN', `${key(extension)} needs ${grant.permission}.`, 403);
    }
  }

  function resolveTemplate(ref: ExtensionRef, permission: TemplatePermission) {
    const template = templates.get(key(ref));
    if (!template) throw unavailable(ref);
    const { id, version, directory } = template;
    check(template, { kind: 'template', id, version, directory, permission });
    const dependencies = Object.entries(template.dependencies).map(([binding, dependency]) => {
      const connector = connectors.get(key(dependency));
      if (!connector) throw unavailable(dependency);
      return { binding, connector };
    });
    return { template, dependencies };
  }

  function checkInstallation(installation: TemplateInstallation) {
    const { dependencies } = resolveTemplate(installation.template, 'projects.recalculate');
    if (dependencies.length !== Object.keys(installation.dependencies).length || dependencies.some(({ binding, connector }) =>
      !Object.hasOwn(installation.dependencies, binding) || key(installation.dependencies[binding]) !== key(connector))) {
      throw new AppError('EXTENSION_CONFLICT', 'The installed connector dependencies changed.', 409);
    }
  }

  async function connect(ref: ExtensionRef, binding: string) {
    const connector = connectors.get(key(ref));
    if (!connector) throw unavailable(ref);
    const { id, version } = connector;
    let active = true;
    const allow = (permission: ConnectorPermission, sourceId?: string) => {
      if (!active) throw unavailable(connector);
      check(connector, { id, version, kind: 'connector', binding, permission, sourceId });
    };
    const granted = new Map<string, DatasetRef>();
    try {
      const { resolve } = connector;
      const resolved = await resolve({
        async datasetVersions() {
          allow('datasets.read');
          const versions = await client.datasetVersions();
          allow('datasets.read');
          for (const item of versions) granted.set(item.versionId, { datasetId: item.datasetId, versionId: item.versionId });
          return versions;
        },
        async importSource(sourceId) {
          allow('sources.import', sourceId);
          const version = await client.importSource(sourceId);
          allow('sources.import', sourceId);
          granted.set(version.versionId, { ...version });
          return version;
        },
      }, binding);
      if (connectors.get(key(ref)) !== connector) throw unavailable(ref);
      const exact = granted.get(resolved?.versionId);
      if (!exact || exact.datasetId !== resolved.datasetId || !datasetRefSchema.safeParse(exact).success) {
        throw new AppError('EXTENSION_INVALID_BINDING', `Connector did not resolve an authorized version for ${binding}.`, 422);
      }
      return exact;
    } finally {
      active = false;
    }
  }

  return {
    registerConnector(connector: Connector) {
      const { id, version, permissions, resolve } = connector;
      if (typeof resolve !== 'function' || !permissions?.length || permissions.some(item => !['datasets.read', 'sources.import'].includes(item))) {
        throw new AppError('INVALID_EXTENSION', 'A connector needs a resolver and valid data permissions.', 422);
      }
      return register(connectors, { id, version, resolve, permissions: [...permissions] });
    },
    registerTemplate(template: IndustryTemplate) {
      const { id, version, permissions, directory } = template;
      if (!workspaceInputSchema.shape.path.safeParse(directory).success || !permissions?.length ||
        permissions.some(item => !['projects.import', 'projects.recalculate'].includes(item))) {
        throw new AppError('INVALID_EXTENSION', 'A template needs a package directory and valid project permissions.', 422);
      }
      const dependencies: Record<string, ExtensionRef> = {};
      for (const [binding, dependency] of Object.entries(template.dependencies)) {
        if (!projectDefinitionSchema.shape.bindings.keyType.safeParse(binding).success) {
          throw new AppError('INVALID_EXTENSION', 'Invalid template binding name.', 422);
        }
        key(dependency);
        dependencies[binding] = { id: dependency.id, version: dependency.version };
      }
      return register(templates, { id, version, directory, permissions: [...permissions], dependencies });
    },
    connect,
    async install(ref: ExtensionRef): Promise<TemplateInstallation> {
      const { template, dependencies } = resolveTemplate(ref, 'projects.import');
      const bindings: Record<string, DatasetRef> = {};
      for (const { binding, connector } of dependencies) bindings[binding] = await connect(connector, binding);
      const current = resolveTemplate(ref, 'projects.import');
      if (template !== current.template || dependencies.some(({ connector }) => connectors.get(key(connector)) !== connector)) {
        throw unavailable(ref);
      }
      const project = await client.importPackage({ directory: template.directory, bindings });
      if (project.origin?.kind !== 'template') throw new AppError('INVALID_PROJECT_PACKAGE', 'Expected an industry template.', 422);
      return { template: { id: template.id, version: template.version }, dependencies: structuredClone(template.dependencies),
        projectId: project.id, revision: project.revision };
    },
    async recalculate(installation: TemplateInstallation, approvedMetricIds: string[] = []): Promise<TemplateInstallation> {
      checkInstallation(installation);
      const project = await client.recalculate(installation.projectId, installation.revision, approvedMetricIds);
      return { ...installation, revision: project.revision };
    },
    async review(installation: TemplateInstallation) {
      const project = await client.get(installation.projectId, installation.revision);
      let reason: string | undefined;
      try {
        checkInstallation(installation);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        reason = error.message;
      }
      return { project, reason };
    },
  };
}
