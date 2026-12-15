import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '@data-governor/protocol';
import type { Project, ProjectSave } from '@data-governor/protocol/project';

const groups = ['views', 'metrics', 'analyses', 'automations'] as const;
const maxDraftBytes = 16 * 1024 * 1024;
const filename = /^[a-z0-9_-]{1,96}$/;
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function json(value: unknown) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function invalid(path: string, message: string) {
  return new AppError('INVALID_PROJECT_FILE', `${path}: ${message}`, 422);
}

function ensureFolder(root: string, name: string) {
  const path = join(root, name);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) mkdirSync(path);
  else if (!entry.isDirectory()) throw invalid(name, 'Expected a regular directory.');
  return path;
}

function filePath(root: string, name: string) {
  if (name === 'project.json') return join(root, name);
  const [group, file] = name.split('/');
  const stem = file?.slice(0, -5);
  if (!groups.some(item => item === group) || name !== `${group}/${stem}.json` || !filename.test(stem) || reserved.test(stem)) {
    throw invalid(name, 'Invalid project file reference.');
  }
  return join(ensureFolder(root, group), file);
}

function readDraft(root: string, name: string) {
  const path = filePath(root, name);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile() || entry.size > maxDraftBytes) throw invalid(name, 'Expected a regular file of at most 16 MiB.');
  return readFileSync(path, 'utf8');
}

function serialize(project: Project) {
  const { revision, id, createdAt: _createdAt, appliedRevision: _appliedRevision, origin: _origin, ...definition } = project;
  const files = new Map<string, string>();
  const manifest: Record<string, unknown> = { formatVersion: 1, id, revision, ...definition };
  for (const group of groups) {
    manifest[group] = definition[group].map(item => {
      const stem = filename.test(item.id) && !reserved.test(item.id) ? item.id : digest(item.id);
      const name = `${group}/${stem}.json`;
      if (files.has(name)) throw invalid(group, `Duplicate id ${item.id}.`);
      files.set(name, json(item));
      return name;
    });
  }
  files.set('project.json', json(manifest));
  return files;
}

export interface FileChange {
  name: string;
  previous: string | null;
  content: string | null;
}

export class ProjectFiles {
  readonly #root: string;

  constructor(workspace: string, id: string) {
    this.#root = ensureFolder(ensureFolder(workspace, 'projects'), id);
  }

  conflict(input: ProjectSave, message: string): never {
    const name = `${randomUUID()}.json`;
    writeFileSync(join(ensureFolder(this.#root, 'conflicts'), name), json(input), { flag: 'wx', flush: true });
    throw new AppError('REVISION_CONFLICT', `${message} Draft retained in conflicts/${name}.`, 409);
  }

  read(id: string, expectedRevision: number) {
    const originals = new Map<string, string>();
    let bytes = 0;
    const read = (name: string): unknown => {
      if (originals.has(name)) throw invalid(name, 'Duplicate project file.');
      const text = readDraft(this.#root, name);
      if (text === null) throw invalid(name, 'File missing.');
      bytes += Buffer.byteLength(text);
      if (bytes > maxDraftBytes) throw invalid(name, 'Project exceeds 16 MiB.');
      originals.set(name, text);
      try {
        return JSON.parse(text);
      } catch {
        throw invalid(name, 'Invalid JSON.');
      }
    };
    const manifest = read('project.json');
    if (!manifest || typeof manifest !== 'object') throw invalid('project.json', 'Expected a project manifest.');
    const { formatVersion, id: fileId, revision, ...definition } = manifest as Record<string, unknown>;
    if (formatVersion !== 1) throw invalid('project.json', 'Unsupported formatVersion.');
    if (fileId !== id || revision !== expectedRevision) {
      throw new AppError('REVISION_CONFLICT', 'The file identity or base revision changed. The draft is still on disk.', 409);
    }
    for (const group of groups) {
      const refs = definition[group];
      if (!Array.isArray(refs)) throw invalid('project.json', `Expected ${group} to list file references.`);
      definition[group] = refs.map(name => {
        if (typeof name !== 'string' || !name.startsWith(`${group}/`)) throw invalid('project.json', `Invalid ${group} reference.`);
        return read(name);
      });
    }
    return { draft: { ...definition, id, expectedRevision }, originals };
  }

  changes(project: Project, input: ProjectSave, prior?: Project, originals?: Map<string, string>, restoring = false) {
    const previous = originals ?? (prior ? serialize(prior) : new Map<string, string>());
    const next = serialize(project);
    const changes: FileChange[] = [];
    const recovered: Record<string, string> = {};
    let bytes = 0;
    for (const name of new Set([...previous.keys(), ...next.keys()])) {
      const existing = readDraft(this.#root, name);
      const content = next.get(name) ?? null;
      bytes += Buffer.byteLength(content ?? '');
      if (bytes > maxDraftBytes) throw invalid(name, 'Project exceeds 16 MiB.');
      if (existing === content) continue;
      if (existing !== (previous.get(name) ?? null)) {
        if (!restoring) this.conflict(input, `${name} has external changes.`);
        if (existing !== null) recovered[name] = existing;
      }
      changes.push({ name, previous: existing === null ? null : digest(existing), content });
    }
    if (Object.keys(recovered).length) {
      const path = join(ensureFolder(this.#root, 'conflicts'), `restore-${randomUUID()}.json`);
      writeFileSync(path, json({ revision: prior?.revision, files: recovered }), { flag: 'wx', flush: true });
    }
    return changes.sort((left, right) => Number(left.name === 'project.json') - Number(right.name === 'project.json'));
  }

  apply(changes: FileChange[]) {
    for (const { name, previous, content } of changes) {
      const current = readDraft(this.#root, name);
      if (current === content) continue;
      if ((current === null ? null : digest(current)) !== previous) {
        throw new AppError('REVISION_CONFLICT', `${name} changed during publication. The registered revision remains available.`, 409);
      }
      const path = filePath(this.#root, name);
      if (content === null) {
        unlinkSync(path);
      } else {
        const temporary = join(this.#root, `.${randomUUID()}.tmp`);
        try {
          writeFileSync(temporary, content, { flag: 'wx', flush: true });
          renameSync(temporary, path);
        } finally {
          rmSync(temporary, { force: true });
        }
      }
    }
  }
}
