import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AppError, datasetVersionSchema } from '@data-governor/protocol';
import type { DatasetRef, DatasetVersion } from '@data-governor/protocol';
import { projectSchema } from '@data-governor/protocol/project';
import type { Project } from '@data-governor/protocol/project';
import { projectExportSchema, projectImportSchema, projectPackageSchema } from '@data-governor/protocol/project-package';
import type { ProjectExport, ProjectImport, ProjectPackage } from '@data-governor/protocol/project-package';
import type { LocalStorage } from '@data-governor/storage';
import { computeUnavailable } from './compute.ts';
import type { CatalogCompute } from './compute.ts';
import { digest } from './project-files.ts';
import type { WorkspaceSession } from './workspace.ts';

const manifestLimit = 64 * 1024 * 1024;

function invalid(message: string) {
  return new AppError('INVALID_PROJECT_PACKAGE', message, 422);
}

function references(project: Project) {
  const plans = project.views.flatMap(view => view.blocks.flatMap(block => block.restock ? [block.restock.items, block.restock.inventory] : []));
  return [...Object.values(project.bindings), ...project.analyses.flatMap(analysis => Object.values(analysis.bindings)), ...plans];
}

async function verify(path: string, expected: Pick<DatasetVersion, 'sha256' | 'bytes'>) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size !== expected.bytes) throw invalid('Unexpected dataset size or file type.');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== expected.sha256) throw invalid('Data does not match the recorded SHA-256.');
}

async function columns(session: WorkspaceSession, ref: DatasetRef, compute: CatalogCompute) {
  if (!compute.profileDataset) throw computeUnavailable();
  const { version, filePath } = await session.resolveDatasetVersion(ref.datasetId, ref.versionId);
  await verify(filePath, version);
  return (await compute.profileDataset(filePath)).columns.map(({ name, type }) => ({ name, type }));
}

async function makePackage(session: WorkspaceSession, project: Project, kind: ProjectExport['kind'], compute: CatalogCompute, staging: string) {
  const manifest: ProjectPackage = { formatVersion: 1, packageId: randomUUID(), kind, history: [project], requirements: {}, data: [] };
  if (kind === 'template') {
    for (const [name, ref] of Object.entries(project.bindings)) manifest.requirements[name] = await columns(session, ref, compute);
    const recipes = new Map(project.origin?.recipes?.map(recipe => [recipe.findingId, recipe]));
    for (const analysis of project.analyses) {
      for (const finding of analysis.findings) {
        const metric = finding.metric ?? project.metrics.find(item => item.binding === finding.binding && item.sql === finding.sql);
        recipes.set(finding.id, {
          analysisId: analysis.id, parentId: analysis.parentId, findingId: finding.id, kind: analysis.kind,
          binding: finding.binding, metricId: metric?.id, metricRevision: metric?.revision,
        });
      }
    }
    const linked = new Set(project.views.flatMap(view => view.blocks.map(block => block.findingId)));
    manifest.recipes = [...recipes.values()].filter(recipe => linked.has(recipe.findingId));
    delete project.origin;
    project.bindings = {};
    project.analyses = [];
  }
  if (kind === 'full') {
    manifest.history = session.projects.history(project.id).filter(item => item.revision <= project.revision).reverse();
    const seen = new Set<string>();
    for (const { datasetId, versionId } of manifest.history.flatMap(references)) {
      if (seen.has(versionId)) continue;
      const { version, filePath } = await session.resolveDatasetVersion(datasetId, versionId);
      const { workspaceId: _workspace, sourcePath: _source, sourceEvidence: _evidence, backing: _backing, ...metadata } = version;
      const destination = join(staging, `${version.id}.parquet`);
      await copyFile(filePath, destination, constants.COPYFILE_EXCL);
      await verify(destination, metadata);
      manifest.data.push(metadata);
      seen.add(versionId);
    }
  }
  // Query, dashboard and asset IDs are local to the source workspace.
  for (const revision of manifest.history) {
    for (const view of revision.views) {
      for (const block of view.blocks) {
        delete block.resource;
        if (kind === 'template' && block.restock) {
          delete block.restock;
          block.text = '在决策实验室中选择商品，使用接收方的数据重新训练和模拟。';
        }
      }
    }
  }
  return manifest;
}

export async function exportProject(session: WorkspaceSession, input: ProjectExport, compute: CatalogCompute) {
  const parsed = projectExportSchema.safeParse(input);
  if (!parsed.success) throw new AppError('INVALID_INPUT', 'Invalid project export request.', 422);
  const { id, revision, kind } = parsed.data;
  const project = session.projects.get(id, revision);
  if (project.origin?.kind === 'snapshot' && kind !== 'snapshot') throw invalid('A snapshot can only be exported as a snapshot.');
  const directory = resolve(parsed.data.directory);
  const exists = await lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (exists) throw new AppError('PROJECT_DESTINATION_EXISTS', 'The export destination is occupied.', 409);
  await mkdir(dirname(directory), { recursive: true });
  const staging = await mkdtemp(join(dirname(directory), '.project-'));
  try {
    const manifest = await makePackage(session, project, kind, compute, staging);
    const text = JSON.stringify(manifest);
    if (Buffer.byteLength(text) > manifestLimit) throw invalid('Project manifest exceeds 64 MiB.');
    await writeFile(join(staging, 'manifest.json'), text, { flag: 'wx', flush: true });
    await writeFile(join(staging, 'manifest.sha256'), digest(text), { flag: 'wx', flush: true });
    await rename(staging, directory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
  return { id: project.id, revision, kind, directory };
}

async function readPackage(directory: string) {
  async function text(name: string, limit: number) {
    const path = join(directory, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > limit) throw invalid(`Invalid ${name}.`);
    return readFile(path, 'utf8');
  }
  if (!(await lstat(directory)).isDirectory()) throw invalid('Expected a regular project package directory.');
  const content = await text('manifest.json', manifestLimit);
  const sha256 = await text('manifest.sha256', 64);
  if (digest(content) !== sha256) throw invalid('The manifest checksum changed.');
  let manifest: ProjectPackage;
  try {
    manifest = projectPackageSchema.parse(JSON.parse(content));
  } catch {
    throw invalid('Invalid project manifest or format version.');
  }
  const { history, data, requirements, kind } = manifest;
  if (kind === 'full') {
    if (history.some((project, index) => project.id !== history[0].id || project.revision !== index + 1)) {
      throw invalid('Project revisions must have one identity and continuous history.');
    }
    const refs = new Map<string, string>();
    for (const { datasetId, versionId } of history.flatMap(references)) {
      if (refs.has(versionId) && refs.get(versionId) !== datasetId) throw invalid('Conflicting data references.');
      refs.set(versionId, datasetId);
    }
    for (const version of data) {
      if (refs.get(version.id) !== version.datasetId) throw invalid('Unreferenced or duplicate dataset.');
      refs.delete(version.id);
      await verify(join(directory, `${version.id}.parquet`), version);
    }
    if (refs.size) throw invalid('Missing dataset version.');
  } else if (history.length !== 1 || data.length) {
    throw invalid('Only a full project can contain data and history.');
  }
  if (kind === 'template' && (history[0].analyses.length || Object.keys(history[0].bindings).length)) {
    throw invalid('Template must omit source data bindings and analyses.');
  }
  if (manifest.recipes) {
    if (kind !== 'template') throw invalid('Only a template may include analysis recipes.');
    const findings = new Set<string>();
    for (const recipe of manifest.recipes) {
      if (findings.has(recipe.findingId)) throw invalid('Duplicate template finding.');
      if (!Object.hasOwn(requirements, recipe.binding)) throw invalid(`Missing requirement for ${recipe.binding}.`);
      findings.add(recipe.findingId);
    }
  }
  if (kind !== 'template' && Object.keys(requirements).length) throw invalid('Unexpected template requirements.');
  return { manifest, sha256 };
}

async function stageData(session: WorkspaceSession, storage: LocalStorage, db: DatabaseSync, directory: string,
  manifest: ProjectPackage, staged: string[]) {
  const datasets = new Map<string, { id: string; version: number }>();
  const versions = new Map<string, DatasetVersion>();
  for (const source of manifest.data.toSorted((left, right) => left.version - right.version)) {
    const id = randomUUID();
    db.prepare('INSERT INTO import_intents (version_id) VALUES (?)').run(id);
    staged.push(id);
    const result = await storage.stageParquet(join(directory, `${source.id}.parquet`), id);
    if (result.sha256 !== source.sha256 || result.bytes !== source.bytes) throw invalid('Dataset changed during import.');
    const local = datasets.get(source.datasetId) ?? { id: randomUUID(), version: 0 };
    local.version++;
    datasets.set(source.datasetId, local);
    const version = datasetVersionSchema.parse({ ...source, id, workspaceId: session.workspace.id,
      datasetId: local.id, version: local.version, sourcePath: `project:${manifest.packageId}/${source.id}` });
    versions.set(source.id, version);
    await storage.publishParquet(id);
  }
  return versions;
}

function remap(manifest: ProjectPackage, versions: Map<string, DatasetVersion>, bindings: Project['bindings']) {
  const id = randomUUID();
  const source = manifest.history[manifest.history.length - 1];
  const origin = { kind: manifest.kind, id: source.id, revision: source.revision,
    ...(manifest.recipes?.length && { recipes: manifest.recipes }) };
  return manifest.history.map((project, index) => {
    if (manifest.kind === 'template') project.bindings = bindings;
    if (manifest.kind === 'full') {
      for (const ref of references(project)) {
        const local = versions.get(ref.versionId);
        if (!local) throw invalid('Missing local mapping.');
        ref.datasetId = local.datasetId;
        ref.versionId = local.id;
      }
    }
    delete project.appliedRevision;
    return projectSchema.parse({ ...project, id, origin, revision: index + 1 });
  });
}

export async function importProject(session: WorkspaceSession, storage: LocalStorage, db: DatabaseSync, input: ProjectImport, compute: CatalogCompute) {
  const parsed = projectImportSchema.safeParse(input);
  if (!parsed.success) throw new AppError('INVALID_INPUT', 'Invalid project import request.', 422);
  const directory = resolve(parsed.data.directory);
  const { manifest, sha256 } = await readPackage(directory).catch(error => {
    if (error instanceof AppError) throw error;
    throw invalid('Missing or unreadable package file.');
  });
  const bindings = parsed.data.bindings ?? {};
  const names = Object.keys(bindings).sort();
  const required = Object.keys(manifest.requirements).sort();
  if (names.length !== required.length || names.some((name, index) => required[index] !== name)) {
    throw invalid(`Expected mappings for [${required.join(', ')}].`);
  }
  for (const name of names) {
    const schema = await columns(session, bindings[name], compute);
    for (const column of manifest.requirements[name]) {
      if (!schema.some(item => item.name === column.name && item.type === column.type)) {
        throw invalid(`Binding ${name} requires ${column.name} (${column.type}).`);
      }
    }
  }
  const mappings = JSON.stringify(names.map(name => [name, bindings[name]]));
  const identity = { packageId: manifest.packageId, mappings, sha256 };
  const replay = session.projects.replay(identity);
  if (replay) return replay;
  const staged: string[] = [];
  try {
    const versions = await stageData(session, storage, db, directory, manifest, staged);
    const history = remap(manifest, versions, bindings);
    return session.projects.install(identity, history, [...versions.values()]);
  } finally {
    for (const id of staged) {
      const committed = Boolean(db.prepare('SELECT 1 FROM dataset_versions WHERE id = ?').get(id));
      await storage.settleImport(id, committed);
      db.prepare('DELETE FROM import_intents WHERE version_id = ?').run(id);
    }
  }
}
