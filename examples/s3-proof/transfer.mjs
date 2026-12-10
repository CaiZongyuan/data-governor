import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Operator } from 'opendal';

export const MiB = 1024 ** 2;
export const partBytes = 8 * MiB;
export const writeOptions = { chunk: BigInt(partBytes), concurrent: 1 };

export function operator({ endpoint, bucket, region, credentials }) {
  return new Operator('s3', {
    endpoint,
    bucket,
    region,
    access_key_id: credentials.accessKeyId,
    secret_access_key: credentials.secretAccessKey,
    disable_config_load: 'true',
    disable_ec2_metadata: 'true',
  });
}

export async function upload(op, key, path, options = writeOptions) {
  const writer = await op.writer(key, options);
  await pipeline(createReadStream(path, { highWaterMark: MiB }), writer.createWriteStream({ highWaterMark: MiB }));
}

export async function digest(stream) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function runTransfer({ fixture, mode, key, path, expected }) {
  const op = operator(fixture);
  if (mode === 'interrupt') {
    const writer = await op.writer(key, writeOptions);
    for (let part = 1; part <= 3; part++) await writer.write(Buffer.alloc(partBytes, part));
    await new Promise(resolve => process.send({ ready: true }, resolve));
    // The parent inspects uploaded parts and terminates this process before close or abort.
    await new Promise(resolve => process.once('disconnect', resolve));
    return;
  }

  const baselineRss = process.memoryUsage.rss();
  let sampledPeakRss = baselineRss;
  const sample = () => { sampledPeakRss = Math.max(sampledPeakRss, process.memoryUsage.rss()); };
  const timer = setInterval(sample, 20);
  const start = performance.now();
  try {
    if (mode === 'write') {
      await upload(op, key, path);
      assert.equal((await op.stat(key)).contentLength, BigInt(expected.bytes));
    } else {
      assert.equal(mode, 'read');
      const reader = await op.reader(key, { chunk: partBytes, concurrent: 1, prefetch: 0 });
      const stream = Readable.toWeb(reader.createReadStream({ highWaterMark: MiB }), {
        strategy: { highWaterMark: MiB, size: chunk => chunk.byteLength },
      });
      assert.deepEqual(await digest(stream), expected);
    }
    sample();
    return {
      mode, bytes: expected.bytes, ms: Math.round(performance.now() - start),
      baselineRss, sampledPeakRss, osPeakRss: process.resourceUsage().maxRSS * 1024,
    };
  } finally {
    clearInterval(timer);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.once('message', async message => {
    try {
      const result = await runTransfer(message);
      if (result) await new Promise(resolve => process.send(result, resolve));
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      if (process.connected) process.disconnect();
    }
  });
}
