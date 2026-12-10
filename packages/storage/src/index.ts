import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, open, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError, datasetVersionSchema } from '@data-governor/protocol';

const parquetMagic = Buffer.from('PAR1');
const parquetEnvelopeBytes = 12;
type StagedParquet = 'candidate' | 'snapshot';

async function statIfPresent(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function prepareDirectory(path: string): Promise<void> {
  try {
    await mkdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!(await lstat(path)).isDirectory()) {
      throw new AppError('INVALID_WORKSPACE_LAYOUT', 'A managed workspace directory is not a regular directory.', 422);
    }
  }
}

async function openSource(path: string) {
  try {
    return await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT':
      case 'ENOTDIR':
        throw new AppError('SOURCE_NOT_FOUND', 'The source file could not be found.', 404);
      case 'EACCES':
      case 'EPERM':
        throw new AppError('SOURCE_ACCESS_DENIED', 'The source file could not be opened for reading.', 403);
      default:
        throw error;
    }
  }
}

function invalidParquet() {
  return new AppError('INVALID_PARQUET', 'The source must have a valid Parquet header and footer.', 422);
}

function parquetFilename(id: string): string {
  if (!datasetVersionSchema.shape.id.safeParse(id).success) {
    throw new AppError('INVALID_INPUT', 'The version ID must be a UUID.', 422);
  }
  return `${id}.parquet`;
}

async function verifyParquetEnvelope(path: string, bytes: number): Promise<void> {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(4);
    const footer = Buffer.alloc(8);
    const head = await file.read(header, 0, header.length, 0);
    const tail = await file.read(footer, 0, footer.length, bytes - footer.length);
    const footerBytes = footer.readUInt32LE(0);
    // This checks the envelope only. The query engine decodes the footer and data pages.
    if (head.bytesRead !== header.length || tail.bytesRead !== footer.length ||
        !header.equals(parquetMagic) || !footer.subarray(4).equals(parquetMagic) ||
        footerBytes === 0 || footerBytes > bytes - parquetEnvelopeBytes) {
      throw invalidParquet();
    }
  } finally {
    await file.close();
  }
}

export class LocalStorage {
  readonly catalogPath: string;
  readonly lockPath: string;
  readonly #root: string;
  readonly #metadata: string;
  readonly #staging: string;
  readonly #imports: string;
  readonly #data: string;
  readonly #objects: string;

  constructor(workspacePath: string) {
    this.#root = workspacePath;
    this.#metadata = join(this.#root, '.opendata');
    this.#staging = join(this.#metadata, 'staging');
    this.#imports = join(this.#staging, 'imports');
    this.#data = join(this.#root, 'data');
    this.#objects = join(this.#data, 'objects');
    this.catalogPath = join(this.#metadata, 'catalog.sqlite');
    this.lockPath = join(this.#metadata, 'writer.sqlite');
  }

  async prepareCatalog(create: boolean): Promise<void> {
    if (create) await prepareDirectory(this.#metadata);
    const metadata = await statIfPresent(this.#metadata);
    if (metadata && !metadata.isDirectory()) {
      throw new AppError('INVALID_WORKSPACE_LAYOUT', 'The workspace metadata path is not a regular directory.', 422);
    }
    const catalog = await statIfPresent(this.catalogPath);
    if (!catalog && !create) {
      throw new AppError('WORKSPACE_NOT_FOUND', 'The workspace has not been initialized.', 404);
    }
    const lock = await statIfPresent(this.lockPath);
    if ((catalog && !catalog.isFile()) || (lock && !lock.isFile())) {
      throw new AppError('INVALID_WORKSPACE_LAYOUT', 'Workspace database paths must be regular files.', 422);
    }
  }

  async prepareStorage(): Promise<void> {
    for (const directory of [this.#staging, this.#imports, this.#data, this.#objects]) {
      await prepareDirectory(directory);
    }
  }

  async recoverPythonScratch(): Promise<void> {
    const root = join(this.#staging, 'python');
    const info = await statIfPresent(root);
    if (!info) return;
    if (!info.isDirectory()) throw new AppError('INVALID_WORKSPACE_LAYOUT', 'The Python staging path must be a regular directory.', 422);
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !datasetVersionSchema.shape.id.safeParse(entry.name).success) continue;
      const scratch = join(root, entry.name);
      // An old supervisor keeps the lease open until its job is empty after Daemon death.
      for (let attempt = 0; ; attempt++) {
        try {
          await unlinkIfPresent(join(scratch, '.supervisor'));
          break;
        } catch (error) {
          if (attempt >= 50 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          await delay(100);
        }
      }
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  async hasWorkspaceManifest(): Promise<boolean> {
    return Boolean(await statIfPresent(join(this.#root, 'workspace.json')));
  }

  async ensureWorkspaceManifest(id: string): Promise<void> {
    const temporary = join(this.#staging, 'workspace.json.tmp');
    await unlinkIfPresent(temporary);
    if (await this.hasWorkspaceManifest()) return;

    try {
      await writeFile(temporary, `${JSON.stringify({ id }, null, 2)}\n`, { flag: 'wx', flush: true });
      await link(temporary, join(this.#root, 'workspace.json'));
    } finally {
      await unlinkIfPresent(temporary);
    }
  }

  async stageParquet(sourcePath: string, id: string): Promise<{ sha256: string; bytes: number }> {
    const source = await openSource(sourcePath);
    try {
      const before = await source.stat();
      if (!before.isFile()) {
        throw new AppError('INVALID_SOURCE', 'The source must be a regular file.', 422);
      }
      if (before.size <= parquetEnvelopeBytes) throw invalidParquet();

      const sha256 = createHash('sha256');
      let bytes = 0;
      const fingerprint = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          sha256.update(chunk);
          bytes += chunk.length;
          callback(null, chunk);
        },
      });
      const staged = this.stagedParquetPath(id);
      await pipeline(
        source.createReadStream({ autoClose: false, start: 0, end: before.size - 1 }),
        fingerprint,
        createWriteStream(staged, { flags: 'wx', flush: true }),
      );
      const after = await source.stat();
      if (bytes !== before.size || after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
        throw new AppError('SOURCE_CHANGED', 'The source file changed while it was being imported.', 409, true);
      }
      await verifyParquetEnvelope(staged, bytes);
      return { sha256: sha256.digest('hex'), bytes };
    } finally {
      await source.close();
    }
  }

  async publishParquet(id: string, kind?: StagedParquet): Promise<void> {
    // An atomic hard link publishes the flushed copy and refuses to replace an existing object.
    await link(this.stagedParquetPath(id, kind), this.#objectPath(id));
  }

  async fingerprintStagedParquet(id: string, signal?: AbortSignal, kind?: StagedParquet): Promise<{ sha256: string; bytes: number }> {
    const path = this.stagedParquetPath(id, kind);
    if (!(await statIfPresent(path))?.isFile()) throw invalidParquet();
    const file = await open(path, 'r+');
    try {
      const before = await file.stat();
      if (!before.isFile() || before.size <= parquetEnvelopeBytes) throw invalidParquet();
      await verifyParquetEnvelope(path, before.size);

      const sha256 = createHash('sha256');
      let bytes = 0;
      for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
        sha256.update(chunk);
        bytes += chunk.length;
      }
      const after = await file.stat();
      if (bytes !== before.size || after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
        throw new AppError('SOURCE_CHANGED', 'The candidate changed while its fingerprint was being checked.', 409, true);
      }
      await file.sync();
      return { sha256: sha256.digest('hex'), bytes };
    } finally {
      await file.close();
    }
  }

  async discardPublication(id: string, kind?: StagedParquet): Promise<void> {
    const staged = await statIfPresent(this.stagedParquetPath(id, kind));
    const objectPath = this.#objectPath(id);
    const object = await statIfPresent(objectPath);
    // The staging link identifies the object owned by this operation after a process crash.
    if (staged?.isFile() && object?.isFile() && staged.dev === object.dev && staged.ino === object.ino) {
      await unlinkIfPresent(objectPath);
    }
  }

  async settleImport(id: string, committed: boolean, kind?: StagedParquet): Promise<void> {
    if (!committed) await this.discardPublication(id, kind);
    await unlinkIfPresent(this.stagedParquetPath(id, kind));
  }

  async resolveParquet(id: string, bytes: number): Promise<string> {
    const path = this.#objectPath(id);
    const file = await statIfPresent(path);
    if (!file?.isFile() || file.size !== BigInt(bytes)) {
      throw new AppError('MANAGED_FILE_UNAVAILABLE', 'The managed Parquet file is missing or has changed size.', 500);
    }
    return path;
  }

  stagedParquetPath(id: string, kind: StagedParquet = 'candidate'): string {
    const filename = parquetFilename(id);
    return join(this.#imports, kind === 'snapshot' ? `snapshot-${filename}` : filename);
  }

  remoteSourceScratch(): { csv: string; parquet: string } {
    return { csv: join(this.#imports, 'remote-source.csv'), parquet: join(this.#imports, 'remote-source.parquet') };
  }

  async clearRemoteSourceScratch(): Promise<void> {
    const { csv, parquet } = this.remoteSourceScratch();
    await unlinkIfPresent(csv);
    await unlinkIfPresent(parquet);
  }

  #objectPath(id: string): string {
    return join(this.#objects, parquetFilename(id));
  }
}
