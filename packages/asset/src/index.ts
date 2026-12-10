import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError, assetManifestSchema, assetRightsSchema, workspaceInputSchema } from '@data-governor/protocol';
import type { AssetExportSource, AssetManifest, AssetRights, ImportedAsset } from '@data-governor/protocol';

const manifestFilename = 'manifest.json';
const dataFilename = 'data.parquet';
const maxManifestBytes = 8 * 1024 * 1024;

interface VerifiedAsset {
  manifest: AssetManifest;
  manifestSha256: string;
  filePath: string;
}

export interface AssetCatalog {
  getAssetExportSource(workspacePath: string, queryId: string, revision: number): Promise<AssetExportSource>;
  // The Catalog checks the fingerprint of its staged copy before committing it.
  importAssetVersion(workspacePath: string, input: VerifiedAsset): Promise<ImportedAsset>;
}

function invalidPackage(message: string) {
  return new AppError('INVALID_ASSET_PACKAGE', message, 422);
}

function contentMismatch() {
  return new AppError('ASSET_CONTENT_MISMATCH', 'The asset data does not match its recorded SHA-256 and byte count.', 422);
}

function destinationExists() {
  return new AppError('ASSET_DESTINATION_EXISTS', 'The asset export destination is already occupied.', 409);
}

function packagePath(directory: string): string {
  if (!workspaceInputSchema.shape.path.safeParse(directory).success) {
    throw new AppError('INVALID_INPUT', 'Invalid asset directory path.', 422);
  }
  return resolve(directory);
}

async function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
}

function sameEntry(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino;
}

async function readRegularFile<T>(path: string, read: (file: FileHandle, size: bigint) => Promise<T>): Promise<T> {
  const before = await statIfPresent(path);
  if (!before?.isFile()) throw invalidPackage('An asset file is missing or is not a regular file.');

  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || !sameEntry(before, opened)) throw invalidPackage('An asset file changed before it could be read.');

    const result = await read(file, opened.size);
    const after = await statIfPresent(path);
    if (!after?.isFile() || !sameEntry(opened, after) || opened.size !== after.size ||
        opened.mtimeNs !== after.mtimeNs || opened.ctimeNs !== after.ctimeNs) {
      throw invalidPackage('An asset file changed while it was being read.');
    }
    return result;
  } finally {
    await file.close();
  }
}

function checkManifestSize(bytes: bigint) {
  if (bytes > BigInt(maxManifestBytes)) {
    throw new AppError('ASSET_MANIFEST_TOO_LARGE', 'The asset manifest exceeds 8 MiB.', 422);
  }
}

function parseManifest(input: unknown): AssetManifest {
  const parsed = assetManifestSchema.safeParse(input);
  if (!parsed.success) throw new AppError('INVALID_ASSET_MANIFEST', 'The asset manifest does not match the package schema.', 422);
  return parsed.data;
}

async function readManifest(file: FileHandle, size: bigint): Promise<Buffer> {
  checkManifestSize(size);
  const chunks: Buffer[] = [];
  // Bound the read even if the file grows after the size check.
  for await (const chunk of file.createReadStream({ autoClose: false, start: 0, end: maxManifestBytes })) {
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  checkManifestSize(BigInt(bytes.length));
  return bytes;
}

async function verifyData(path: string, expected: AssetManifest['data'], copyTo?: string): Promise<void> {
  await readRegularFile(path, async (file, size) => {
    if (size !== BigInt(expected.bytes)) throw contentMismatch();

    const hash = createHash('sha256');
    let bytes = 0;
    const fingerprint = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    const destination = copyTo ? createWriteStream(copyTo, { flags: 'wx', flush: true }) : new Writable({
      write(_chunk, _encoding, callback) { callback(); },
    });
    await pipeline(file.createReadStream({ autoClose: false, start: 0, end: expected.bytes }), fingerprint, destination);
    if (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256.toLowerCase()) throw contentMismatch();
  });
}

async function publishPackage(staged: string, destination: string): Promise<void> {
  try {
    await mkdir(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw destinationExists();
    throw error;
  }

  const publishedData = join(destination, dataFilename);
  let linkedData = false;
  try {
    await link(join(staged, dataFilename), publishedData);
    linkedData = true;
    // Publishing the manifest last makes it the commit marker for readers.
    await link(join(staged, manifestFilename), join(destination, manifestFilename));
  } catch (error) {
    if (linkedData) await unlink(publishedData);
    await rmdir(destination);
    throw error;
  }
}

export async function exportAsset(catalog: Pick<AssetCatalog, 'getAssetExportSource'>, input: {
  workspacePath: string;
  queryId: string;
  revision: number;
  directory: string;
  approvedBy: string;
  rights: AssetRights;
}): Promise<AssetManifest> {
  const destination = packagePath(input.directory);
  const rights = assetRightsSchema.safeParse(input.rights);
  const approval = assetManifestSchema.shape.approvedBy.safeParse(input.approvedBy);
  if (!rights.success || !approval.success) {
    throw new AppError('INVALID_INPUT', 'Asset export requires an approver, source, license, and permission to redistribute.', 422);
  }
  if (await statIfPresent(destination)) throw destinationExists();

  const source = await catalog.getAssetExportSource(input.workspacePath, input.queryId, input.revision);
  const { sourcePath: _sourcePath, backing: _backing, ...version } = source.version;
  const manifest = parseManifest({
    schemaVersion: 1,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    approvedBy: approval.data,
    data: { ...version, file: dataFilename },
    schema: source.schema,
    lineage: source.lineage,
    contract: source.contract,
    report: source.report,
    query: source.query,
    rights: rights.data,
  });
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  checkManifestSize(BigInt(manifestBytes.length));

  const staged = await mkdtemp(join(dirname(destination), '.asset-'));
  try {
    await verifyData(source.filePath, manifest.data, join(staged, dataFilename));
    await writeFile(join(staged, manifestFilename), manifestBytes, { flag: 'wx', flush: true });
    await publishPackage(staged, destination);
    return manifest;
  } finally {
    // A temporary cleanup failure does not change the result of publication.
    await rm(staged, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

async function inspectAsset(directory: string): Promise<VerifiedAsset & { manifestBytes: Buffer }> {
  const root = packagePath(directory);
  const before = await statIfPresent(root);
  if (!before?.isDirectory()) throw invalidPackage('The asset package must be a directory.');

  const verified = await readRegularFile(join(root, manifestFilename), async (file, size) => {
    const manifestBytes = await readManifest(file, size);
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
    } catch {
      throw new AppError('INVALID_ASSET_MANIFEST', 'The asset manifest must contain valid UTF-8 JSON.', 422);
    }
    const manifest = parseManifest(json);
    const filePath = join(root, dataFilename);
    await verifyData(filePath, manifest.data);
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    return { manifest, manifestSha256, filePath, manifestBytes };
  });
  const after = await statIfPresent(root);
  if (!after?.isDirectory() || !sameEntry(before, after)) throw invalidPackage('The asset directory changed while it was being read.');
  return verified;
}

export async function readAsset(directory: string): Promise<VerifiedAsset> {
  const { manifest, manifestSha256, filePath } = await inspectAsset(directory);
  return { manifest, manifestSha256, filePath };
}

export async function copyAsset(source: string, target: string, expected: AssetManifest): Promise<AssetManifest> {
  const destination = packagePath(target);
  if (await statIfPresent(destination)) throw destinationExists();
  const verified = await inspectAsset(source);
  if (JSON.stringify(verified.manifest) !== JSON.stringify(expected)) {
    throw new AppError('ASSET_RELEASE_MISMATCH', 'The approved Asset differs from the package on disk.', 409);
  }
  const staged = await mkdtemp(join(dirname(destination), '.asset-'));
  try {
    await verifyData(verified.filePath, verified.manifest.data, join(staged, dataFilename));
    await writeFile(join(staged, manifestFilename), verified.manifestBytes, { flag: 'wx', flush: true });
    await publishPackage(staged, destination);
    return verified.manifest;
  } finally {
    await rm(staged, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

export async function importAsset(catalog: Pick<AssetCatalog, 'importAssetVersion'>, input: {
  workspacePath: string;
  directory: string;
}): Promise<ImportedAsset> {
  const verified = await readAsset(input.directory);
  return catalog.importAssetVersion(input.workspacePath, verified);
}
