import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CreateBucketCommand, ListBucketsCommand, PutBucketVersioningCommand, S3Client } from '@aws-sdk/client-s3';

const region = 'us-east-1';

function credentials() {
  return {
    accessKeyId: `proof${randomBytes(8).toString('hex')}`,
    secretAccessKey: randomBytes(24).toString('hex'),
  };
}

export function s3({ endpoint, credentials }) {
  return new S3Client({
    endpoint, credentials, region, forcePathStyle: true, maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
}

async function localPort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  socket.close();
  await once(socket, 'close');
  return port;
}

export async function withFixture(directory, { rustfs, mc, versioned = false }, run) {
  const volume = join(directory, 'volume');
  await mkdir(volume);
  const bootstrap = credentials();
  const scoped = credentials();
  const address = `127.0.0.1:${await localPort()}`;
  const endpoint = `http://${address}`;
  const bucket = `p503-${randomBytes(8).toString('hex')}`;
  const prefix = 'proof/';
  const server = spawn(rustfs, ['server', '--address', address, volume], {
    cwd: directory,
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot,
      TEMP: directory,
      TMP: directory,
      RUSTFS_ACCESS_KEY: bootstrap.accessKeyId,
      RUSTFS_SECRET_KEY: bootstrap.secretAccessKey,
      RUSTFS_REGION: region,
      RUSTFS_CONSOLE_ENABLE: 'false',
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  const exited = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('exit', resolve);
  });
  const admin = s3({ endpoint, credentials: bootstrap });
  try {
    let initialState;
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await Promise.race([
        exited.then(code => { throw new Error(`RustFS exited during startup (${code})`); }),
        admin.send(new ListBucketsCommand(), { abortSignal: AbortSignal.timeout(1000) })
          .catch(error => error),
      ]);
      if (response.$metadata?.httpStatusCode === 200) {
        initialState = response;
        break;
      }
      await setTimeout(100);
    }
    assert(initialState, 'RustFS did not accept its disposable bootstrap identity');
    assert.deepEqual(initialState.Buckets ?? [], []);
    await admin.send(new CreateBucketCommand({ Bucket: bucket }));
    if (versioned) await admin.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }));

    const bucketArn = `arn:aws:s3:::${bucket}`;
    const policy = join(directory, 'fixture-policy.json');
    await writeFile(policy, JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: ['s3:GetBucketLocation', 's3:ListBucketMultipartUploads'], Resource: [bucketArn] },
        {
          Effect: 'Allow', Action: ['s3:ListBucket'], Resource: [bucketArn],
          Condition: { StringLike: { 's3:prefix': [`${prefix}*`] } },
        },
        {
          Effect: 'Allow',
          Action: ['s3:GetObject', 's3:GetObjectVersion', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
          Resource: [`${bucketArn}/${prefix}*`],
        },
      ],
    }));
    const runMc = async (...args) => {
      try {
        await promisify(execFile)(mc, ['--config-dir', join(directory, 'mc'), '--disable-pager', ...args], {
          cwd: directory,
          windowsHide: true,
          timeout: 15000,
          env: {
            SystemRoot: process.env.SystemRoot,
            MC_HOST_fixture: `http://${bootstrap.accessKeyId}:${bootstrap.secretAccessKey}@${address}`,
          },
        });
      } catch (error) {
        const message = String(error.stderr ?? '');
        throw new Error(`Fixture administration failed (${args.slice(0, 3).join(' ')}): ${message
          .replaceAll(bootstrap.accessKeyId, '[redacted]').replaceAll(bootstrap.secretAccessKey, '[redacted]')
          .replaceAll(scoped.accessKeyId, '[redacted]').replaceAll(scoped.secretAccessKey, '[redacted]')}`);
      }
    };
    await runMc('admin', 'user', 'add', 'fixture', scoped.accessKeyId, scoped.secretAccessKey);
    await runMc('admin', 'policy', 'create', 'fixture', 'fixture-policy', policy);
    await runMc('admin', 'policy', 'attach', 'fixture', 'fixture-policy', '--user', scoped.accessKeyId);
    return await run({ endpoint, bucket, prefix, region, credentials: scoped });
  } finally {
    admin.destroy();
    server.kill();
    await exited;
  }
}
