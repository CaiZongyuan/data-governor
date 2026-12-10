import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createCipheriv, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  AbortMultipartUploadCommand, GetObjectCommand, HeadObjectCommand, ListMultipartUploadsCommand,
  ListObjectsV2Command, ListPartsCommand, PutObjectCommand,
} from '@aws-sdk/client-s3';
import { s3, withFixture } from './fixture.mjs';
import { makeParquet } from './parquet.mjs';
import { digest, MiB, operator, partBytes, upload, writeOptions } from './transfer.mjs';

function startWorker(script, message) {
  const child = fork(fileURLToPath(new URL(script, import.meta.url)), {
    execArgv: [], windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  const result = Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(120000) }).then(([value]) => value),
    exited.then(status => { throw new Error(`${script} exited before sending its result (${status})`); }),
  ]);
  child.send(message);
  return { child, exited, result };
}

async function runWorker(script, message) {
  const { child, exited, result } = startWorker(script, message);
  try {
    const value = await result;
    assert.deepEqual(await exited, [0, null]);
    return value;
  } finally {
    child.kill();
    await exited;
  }
}

async function makeBinary(path, bytes) {
  const cipher = createCipheriv('aes-256-ctr', Buffer.alloc(32, 7), Buffer.alloc(16, 3));
  async function* blocks() {
    const zero = Buffer.alloc(MiB);
    for (let offset = 0; offset < bytes; offset += zero.length) yield zero;
  }
  await pipeline(blocks(), cipher, createWriteStream(path, { flags: 'wx' }));
}

async function verifyIndependent(client, Bucket, Key, path) {
  const object = await client.send(new GetObjectCommand({ Bucket, Key }));
  assert.equal(object.$metadata.httpStatusCode, 200);
  const file = await open(path, 'r');
  let bytes = 0;
  const sha256 = createHash('sha256');
  try {
    let actual = Buffer.alloc(MiB);
    for await (const chunk of object.Body) {
      if (actual.length < chunk.length) actual = Buffer.alloc(chunk.length);
      const { bytesRead } = await file.read(actual, 0, chunk.length, bytes);
      assert.equal(bytesRead, chunk.length);
      assert(actual.subarray(0, bytesRead).equals(chunk), `Byte comparison failed at offset ${bytes}`);
      sha256.update(chunk);
      bytes += bytesRead;
    }
    assert.equal(bytes, (await file.stat()).size);
    assert.equal(bytes, object.ContentLength);
    return { bytes, sha256: sha256.digest('hex') };
  } finally {
    await file.close();
  }
}

async function checkPrivacy(fixture, op, client) {
  const { bucket: Bucket, prefix } = fixture;
  const Key = `${prefix}private.txt`;
  const privateBody = 'private fixture';
  await op.write(Key, privateBody);
  assert.equal((await op.read(Key)).toString(), privateBody);
  const badCredentials = s3({ ...fixture, credentials: { ...fixture.credentials, secretAccessKey: 'wrong-fixture-secret' } });
  try {
    await assert.rejects(badCredentials.send(new HeadObjectCommand({ Bucket, Key })), error => error.$metadata?.httpStatusCode === 403);
  } finally {
    badCredentials.destroy();
  }
  const anonymous = await fetch(`${fixture.endpoint}/${Bucket}/${Key}`);
  assert.equal(anonymous.status, 403);
  await anonymous.body.cancel();
  await assert.rejects(client.send(new PutObjectCommand({ Bucket, Key: 'outside.txt', Body: 'denied' })),
    error => error.$metadata?.httpStatusCode === 403);
  const listed = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix }));
  assert.deepEqual(listed.Contents.map(({ Key: key }) => key), [Key]);
  await op.remove([Key]);
  console.log('privacy', JSON.stringify({ anonymous: 403, wrongSignature: 403, outsidePrefixPut: 403, scopedReadAndList: true }));
}

async function checkConditions(fixture, op, client, path, expected) {
  const { bucket: Bucket, prefix } = fixture;
  const cap = op.capability();
  const capabilities = Object.fromEntries([
    'read', 'readWithIfMatch', 'readWithSuffix', 'write', 'writeCanMulti', 'writeWithIfNotExists', 'writeWithIfMatch',
    'writeWithIfNoneMatch', 'copy', 'copyWithIfNotExists', 'rename', 'list', 'delete',
  ].map(name => [name, cap[name]]));
  console.log('capabilities', JSON.stringify({ ...capabilities, writeMultiMinSize: String(cap.writeMultiMinSize) }));
  assert.equal(cap.writeWithIfNotExists, true);
  const Key = `${prefix}conditional.txt`;
  const attempted = ['first', 'second'];
  const contenders = await Promise.allSettled(attempted.map(body => op.write(Key, body, { ifNotExists: true })));
  const winners = contenders.filter(result => result.status === 'fulfilled');
  const losers = contenders.filter(result => result.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.match(losers[0].reason.message, /ConditionNotMatch/);
  await assert.rejects(op.write(Key, 'duplicate', { ifNotExists: true }), /ConditionNotMatch/);
  const initial = await client.send(new GetObjectCommand({ Bucket, Key }));
  assert.equal(await initial.Body.transformToString(), attempted[contenders.indexOf(winners[0])]);
  assert(initial.ETag);
  if (cap.writeWithIfMatch) {
    await op.write(Key, 'replacement', { ifMatch: initial.ETag });
    await assert.rejects(op.write(Key, 'stale', { ifMatch: initial.ETag }), /ConditionNotMatch/);
    const replacement = await client.send(new GetObjectCommand({ Bucket, Key }));
    assert.equal(await replacement.Body.transformToString(), 'replacement');
  } else {
    await assert.rejects(op.write(Key, 'replacement', { ifMatch: initial.ETag }), /Unsupported/);
  }

  const streamed = `${prefix}conditional-multipart.bin`;
  const options = { ...writeOptions, ifNotExists: true };
  await upload(op, streamed, path, options);
  const { ETag } = await client.send(new HeadObjectCommand({ Bucket, Key: streamed }));
  assert(ETag);
  if (cap.writeWithIfMatch) await upload(op, streamed, path, { ...writeOptions, ifMatch: ETag });

  await rejectMultipart(op, streamed, options);
  if (cap.writeWithIfMatch) await rejectMultipart(op, streamed, { ...writeOptions, ifMatch: '"stale-etag"' });
  assert.deepEqual(await verifyIndependent(client, Bucket, streamed, path), expected);
  assert.deepEqual(await incomplete(client, Bucket, streamed), []);
  await op.remove([Key, streamed]);
  console.log('conditions', JSON.stringify({ putCreateOnly: true, concurrentWinners: winners.length, putETag: cap.writeWithIfMatch,
    multipartCreateOnly: true, multipartETag: cap.writeWithIfMatch }));
}

async function rejectMultipart(op, key, options) {
  // A different payload would replace the visible object if the completion condition were dropped.
  const writer = await op.writer(key, options);
  await assert.rejects(async () => {
    try {
      for (let index = 0; index < 3; index++) await writer.write(Buffer.alloc(partBytes, 95));
      await writer.close();
    } catch (error) {
      await writer.abort();
      throw error;
    }
  }, /ConditionNotMatch/);
}

async function checkRange(fixture, op, client, key, path, length) {
  const ranges = [[partBytes - 137, 4097], [length - 513, 513]];
  const local = await open(path, 'r');
  const etag = (await op.stat(key)).etag;
  assert(etag);
  try {
    for (const [start, size] of ranges) {
      const end = start + size - 1;
      const ranged = await client.send(new GetObjectCommand({
        Bucket: fixture.bucket, Key: key, Range: `bytes=${start}-${end}`, IfMatch: etag,
      }));
      assert.equal(ranged.$metadata.httpStatusCode, 206);
      assert.equal(ranged.ContentRange, `bytes ${start}-${end}/${length}`);
      const expected = Buffer.alloc(size);
      assert.equal((await local.read(expected, 0, size, start)).bytesRead, size);
      assert.deepEqual(Buffer.from(await ranged.Body.transformToByteArray()), expected);
      assert.deepEqual(await op.read(key, { offset: BigInt(start), size: BigInt(size), ifMatch: etag }), expected);
    }
    await assert.rejects(op.read(key, { offset: 0n, size: 1n, ifMatch: '"stale-etag"' }), /ConditionNotMatch/);
  } finally {
    await local.close();
  }
  console.log('ranges', JSON.stringify({ ranges, staleETagRejected: true }));
}

async function incomplete(client, Bucket, Key) {
  const response = await client.send(new ListMultipartUploadsCommand({ Bucket, Prefix: Key }));
  assert(!response.IsTruncated);
  return (response.Uploads ?? []).filter(upload => upload.Key === Key);
}

async function uploadedParts(client, Bucket, Key) {
  const uploads = await incomplete(client, Bucket, Key);
  assert.equal(uploads.length, 1);
  const { UploadId } = uploads[0];
  assert(UploadId);
  const output = await client.send(new ListPartsCommand({ Bucket, Key, UploadId }));
  const parts = output.Parts.map(({ PartNumber, Size }) => [PartNumber, Size]);
  assert(parts.length >= 1 && parts.every(([, size]) => size === partBytes));
  return { UploadId, parts };
}

async function checkInterruption(fixture, op, client, path, expected) {
  const { bucket: Bucket, prefix } = fixture;
  const aborted = `${prefix}abort.bin`;
  const writer = await op.writer(aborted, writeOptions);
  for (let index = 0; index < 3; index++) await writer.write(Buffer.alloc(partBytes, index));
  const { parts: abortedParts } = await uploadedParts(client, Bucket, aborted);
  await writer.abort();
  assert.deepEqual(await incomplete(client, Bucket, aborted), []);
  await assert.rejects(client.send(new HeadObjectCommand({ Bucket, Key: aborted })), error => error.$metadata?.httpStatusCode === 404);

  const Key = `${prefix}interrupted.bin`;
  const { child, exited, result } = startWorker('./transfer.mjs', { fixture, mode: 'interrupt', key: Key });
  let pending;
  try {
    assert.deepEqual(await result, { ready: true });
    pending = await uploadedParts(client, Bucket, Key);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  await assert.rejects(client.send(new HeadObjectCommand({ Bucket, Key })), error => error.$metadata?.httpStatusCode === 404);
  assert.deepEqual(await uploadedParts(client, Bucket, Key), pending);
  await upload(op, Key, path, { ...writeOptions, ifNotExists: true });
  assert.deepEqual(await verifyIndependent(client, Bucket, Key, path), expected);
  assert.deepEqual(await uploadedParts(client, Bucket, Key), pending);
  await client.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId: pending.UploadId }));
  assert.deepEqual(await incomplete(client, Bucket, Key), []);
  assert.deepEqual(await verifyIndependent(client, Bucket, Key, path), expected);
  await op.remove([Key]);
  console.log('interruption', JSON.stringify({ abortedParts, killedParts: pending.parts, retryVerified: true, remainingUploads: 0 }));
}

async function measure(fixture, key, path, expected, repetitions) {
  // Each measurement has a fresh Node process and the same server and disk caches.
  for (let iteration = 1; iteration <= repetitions; iteration++) {
    for (const mode of ['write', 'read']) {
      const measurement = await runWorker('./transfer.mjs', { fixture, mode, key, path, expected });
      console.log('transfer', JSON.stringify({ iteration, ...measurement }));
    }
  }
}

async function run(fixture, directory, httpfs, repetitions) {
  const op = operator(fixture);
  const client = s3(fixture);
  try {
    await checkPrivacy(fixture, op, client);
    for (const bytes of [64 * MiB, 1024 * MiB]) {
      const path = join(directory, `source-${bytes}.bin`);
      const key = `${fixture.prefix}stream-${bytes}.bin`;
      await makeBinary(path, bytes);
      const expected = await digest(createReadStream(path));
      assert.equal(expected.bytes, bytes);
      console.log('source', JSON.stringify(expected));
      await measure(fixture, key, path, expected, repetitions);
      assert.deepEqual(await verifyIndependent(client, fixture.bucket, key, path), expected);
      if (bytes === 64 * MiB) {
        await checkRange(fixture, op, client, key, path, bytes);
        await checkConditions(fixture, op, client, path, expected);
        await checkInterruption(fixture, op, client, path, expected);
      }
      await op.remove([key]);
    }
    const parquetPath = join(directory, 'source.parquet');
    const parquetKey = `${fixture.prefix}source.parquet`;
    const expectedRows = await makeParquet(parquetPath);
    await upload(op, parquetKey, parquetPath);
    const expectedBytes = await digest(createReadStream(parquetPath));
    assert.deepEqual(await verifyIndependent(client, fixture.bucket, parquetKey, parquetPath), expectedBytes);
    await rm(parquetPath);
    // A fresh process loads only Neo and the signed extension. On Windows the DLL is held until process exit.
    const query = await runWorker('./parquet.mjs', { fixture, key: parquetKey, directory, artifact: httpfs, expected: expectedRows });
    console.log('parquet', JSON.stringify({ ...expectedBytes, ...query }));
    await op.remove([parquetKey]);
    assert.deepEqual((await client.send(new ListObjectsV2Command({ Bucket: fixture.bucket, Prefix: fixture.prefix }))).Contents ?? [], []);
    assert.deepEqual((await client.send(new ListMultipartUploadsCommand({ Bucket: fixture.bucket, Prefix: fixture.prefix }))).Uploads ?? [], []);
  } finally {
    client.destroy();
  }
}

const [serverPath, mcPath, extensionPath, runs = '5'] = process.argv.slice(2);
assert(serverPath && mcPath && extensionPath && /^[1-9]\d*$/.test(runs), 'Usage: node proof.mjs <rustfs.exe> <mc.exe> <httpfs.gz> [repetitions]');
assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
const base = await realpath(tmpdir());
const directory = await mkdtemp(join(base, 'p503-s3-'));
console.log('node', JSON.stringify({ version: process.version, platform: process.platform, arch: process.arch, napi: process.versions.napi }));
try {
  await withFixture(directory, { rustfs: resolve(serverPath), mc: resolve(mcPath) },
    fixture => run(fixture, directory, resolve(extensionPath), Number(runs)));
} finally {
  const target = await realpath(directory);
  assert.equal(dirname(target), base);
  assert.equal(target, directory);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log('P5-03 S3 proof passed');
