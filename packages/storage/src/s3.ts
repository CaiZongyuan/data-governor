import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '@data-governor/protocol';
import type { DatasetVersion } from '@data-governor/protocol';
import { s3IdentitySchema, s3ObjectVersionSchema, s3ProfileSchema } from '@data-governor/protocol/s3';
import type { S3Backing, S3Identity } from '@data-governor/protocol/s3';
import type { Operator, Writer } from 'opendal';
import { z } from 'zod';

const chunkBytes = 8 * 1024 ** 2;
const streamBytes = 1024 ** 2;
const credential = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
const profileConfig = z.strictObject({
  endpoint: z.url(), bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  region: z.string().regex(/^[a-z0-9-]{1,63}$/), prefix: z.string().regex(/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)+$/),
  accessKeyId: credential, secretAccessKey: credential, sessionToken: credential.optional(),
  managed: z.boolean().default(false), writeOnce: z.boolean().default(false),
});

type Fingerprint = Pick<DatasetVersion, 'bytes' | 'sha256'>;
type S3Config = z.output<typeof profileConfig> & { namespace: string };
export type S3Object = S3Identity & { bytes: number };
export type NativeS3 = Pick<z.output<typeof profileConfig>, 'endpoint' | 'region' | 'accessKeyId' | 'secretAccessKey' | 'sessionToken'> & { uri: string };

function providerError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const kind = error instanceof Error ? error.message.split(/[^a-zA-Z]/, 1)[0] : '';
  if (kind === 'NotFound') return new AppError('S3_OBJECT_NOT_FOUND', 'The S3 object or version is unavailable.', 404);
  if (kind === 'PermissionDenied') return new AppError('S3_ACCESS_DENIED', 'The configured S3 profile does not have access to the object.', 403);
  if (kind === 'ConditionNotMatch' || kind === 'AlreadyExists') {
    return new AppError('S3_OBJECT_CHANGED', 'The S3 object failed an identity or create-only condition.', 409);
  }
  return new AppError('S3_OPERATION_FAILED', 'The S3 operation failed. Check the configured profile and provider.', 502, true);
}

export class S3Storage {
  readonly #env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.#env = env;
  }

  #profile(profile: string): S3Config {
    if (!s3ProfileSchema.safeParse(profile).success) throw new AppError('INVALID_S3_PROFILE', 'Invalid S3 profile name.', 422);
    try {
      const config = profileConfig.parse(JSON.parse(this.#env[`DG_S3_${profile}`] ?? 'null'));
      const endpoint = new URL(config.endpoint);
      const local = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
      if ((endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:')) ||
          endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) throw new Error();
      const namespace = createHash('sha256').update(JSON.stringify([endpoint.origin, config.bucket, config.prefix])).digest('hex');
      return { ...config, endpoint: endpoint.origin, namespace };
    } catch {
      throw new AppError('S3_PROFILE_UNAVAILABLE', 'The Daemon operator must configure this S3 profile.', 503);
    }
  }

  #bound(ref: Pick<S3Identity, 'profile' | 'key'> & { namespace?: string }) {
    const config = this.#profile(ref.profile);
    if (!s3IdentitySchema.shape.key.safeParse(ref.key).success || !ref.key.startsWith(config.prefix)) {
      throw new AppError('S3_KEY_OUTSIDE_PROFILE', 'The exact Parquet key must be under the configured S3 prefix.', 422);
    }
    if (ref.namespace && config.namespace !== ref.namespace) {
      throw new AppError('S3_PROFILE_CHANGED', 'The S3 profile no longer identifies the registered namespace.', 409);
    }
    return config;
  }

  async #operator(config: S3Config): Promise<Operator> {
    try {
      const { Operator, TimeoutLayer } = await import('opendal');
      const timeout = new TimeoutLayer();
      timeout.timeout = 15_000;
      timeout.ioTimeout = 15_000;
      return new Operator('s3', {
        endpoint: config.endpoint, bucket: config.bucket, region: config.region, access_key_id: config.accessKeyId,
        secret_access_key: config.secretAccessKey, ...(config.sessionToken && { session_token: config.sessionToken }),
        disable_config_load: 'true', disable_ec2_metadata: 'true', enable_versioning: 'true',
      }).layer(timeout.build());
    } catch (error) {
      throw providerError(error);
    }
  }

  async inspect(ref: Pick<S3Identity, 'profile' | 'key' | 'objectVersion'> & { namespace?: string; etag?: string }): Promise<S3Object> {
    const config = this.#bound(ref);
    try {
      const op = await this.#operator(config);
      const meta = await op.stat(ref.key, { version: ref.objectVersion, ifMatch: ref.etag });
      const objectVersion = s3ObjectVersionSchema.safeParse(meta.version);
      const identity = s3IdentitySchema.safeParse({
        profile: ref.profile, key: ref.key, namespace: config.namespace, etag: meta.etag,
        objectVersion: objectVersion.success ? objectVersion.data : undefined,
      });
      const bytes = Number(meta.contentLength);
      if (!identity.success || !meta.isFile() || !Number.isSafeInteger(bytes)) {
        throw new AppError('INVALID_S3_OBJECT', 'The S3 object must have a valid size and strong ETag.', 422);
      }
      if ((ref.objectVersion !== undefined && ref.objectVersion !== identity.data.objectVersion) ||
          (ref.etag !== undefined && ref.etag !== identity.data.etag)) {
        throw new AppError('S3_OBJECT_CHANGED', 'The provider returned a different object identity.', 409);
      }
      return { ...identity.data, bytes };
    } catch (error) {
      throw providerError(error);
    }
  }

  backing(object: S3Object, managed = false, explicitVersion = false): S3Backing {
    const config = this.#bound(object);
    const identity = s3IdentitySchema.parse({
      profile: object.profile, key: object.key, namespace: object.namespace, etag: object.etag, objectVersion: object.objectVersion,
    });
    if (!config.writeOnce && !object.objectVersion) {
      throw new AppError('S3_IMMUTABLE_IDENTITY_REQUIRED', 'Pinning requires a provider version ID or an operator-configured write-once prefix.', 422);
    }
    return { ...identity, kind: 's3', immutable: config.writeOnce && !explicitVersion ? 'write-once' : 'version', managed };
  }

  async check(backing: S3Backing, bytes: number): Promise<S3Object> {
    if (backing.immutable === 'write-once' && !this.#bound(backing).writeOnce) {
      throw new AppError('S3_PROFILE_CHANGED', 'The S3 profile must still designate a write-once prefix.', 409);
    }
    const object = await this.inspect(backing.immutable === 'version' ? backing : { ...backing, objectVersion: undefined });
    if (object.bytes !== bytes || object.objectVersion !== backing.objectVersion) {
      throw new AppError('S3_OBJECT_CHANGED', 'The S3 object identity has changed.', 409);
    }
    return object;
  }

  native(object: S3Object): NativeS3 | undefined {
    const { writeOnce, bucket, endpoint, region, accessKeyId, secretAccessKey, sessionToken } = this.#bound(object);
    if (!writeOnce) return;
    return { uri: `s3://${bucket}/${object.key}`, endpoint, region, accessKeyId, secretAccessKey, sessionToken };
  }

  async *#ranges(object: S3Object, signal: AbortSignal) {
    try {
      const op = await this.#operator(this.#bound(object));
      for (let offset = 0; offset < object.bytes; offset += chunkBytes) {
        signal.throwIfAborted();
        const size = Math.min(chunkBytes, object.bytes - offset);
        const data = await op.read(object.key, { offset: BigInt(offset), size: BigInt(size), ifMatch: object.etag, version: object.objectVersion });
        if (data.length !== size) throw new AppError('S3_OBJECT_CHANGED', 'The S3 provider returned an unexpected range length.', 409);
        yield data;
      }
      signal.throwIfAborted();
    } catch (error) {
      signal.throwIfAborted();
      throw providerError(error);
    }
  }

  async fingerprint(object: S3Object, signal: AbortSignal, filePath?: string): Promise<Fingerprint> {
    const sha256 = createHash('sha256');
    let bytes = 0;
    const stream = this.#ranges(object, signal);
    if (filePath) {
      const hash = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          bytes += chunk.length;
          sha256.update(chunk);
          done(null, chunk);
        },
      });
      await pipeline(Readable.from(stream, { highWaterMark: 1 }), hash, createWriteStream(filePath, { flags: 'wx', flush: true }), { signal });
    } else {
      for await (const chunk of stream) {
        bytes += chunk.length;
        sha256.update(chunk);
      }
    }
    return { bytes, sha256: sha256.digest('hex') };
  }

  managedNamespace(profile: string): string {
    const config = this.#profile(profile);
    if (!config.managed) throw new AppError('S3_MANAGED_DISABLED', 'The S3 profile is not enabled for managed writes.', 422);
    return config.namespace;
  }

  async publish(profile: string, namespace: string, workspaceId: string, versionId: string, filePath: string, expected: Fingerprint, signal: AbortSignal): Promise<S3Backing> {
    signal.throwIfAborted();
    if (this.managedNamespace(profile) !== namespace) {
      throw new AppError('S3_PROFILE_CHANGED', 'The S3 profile no longer identifies the approved destination.', 409);
    }
    const config = this.#profile(profile);
    const key = `${config.prefix}managed/${workspaceId}/${versionId}.parquet`;
    let object: S3Object;
    try {
      object = await this.inspect({ profile, key });
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'S3_OBJECT_NOT_FOUND') throw error;
      const op = await this.#operator(config);
      if (!op.capability().writeCanMulti || !op.capability().writeWithIfNotExists) {
        throw new AppError('S3_CONDITIONAL_WRITE_REQUIRED', 'Managed writes require create-only multipart support.', 422);
      }
      let writer: Writer | undefined;
      try {
        writer = await op.writer(key, { chunk: BigInt(chunkBytes), concurrent: 1, ifNotExists: true });
        for await (const chunk of createReadStream(filePath, { highWaterMark: streamBytes, signal })) await writer.write(chunk);
        signal.throwIfAborted();
        await writer.close();
      } catch (writeError) {
        await writer?.abort().catch(() => {});
        signal.throwIfAborted();
        const recovered = await this.inspect({ profile, key }).catch(() => undefined);
        if (!recovered) throw providerError(writeError);
        object = recovered;
      }
      object ??= await this.inspect({ profile, key });
    }
    const backing = this.backing(object, true);
    if (object.bytes !== expected.bytes) throw managedFingerprintMismatch();
    const actual = await this.fingerprint(object, signal);
    if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) {
      throw managedFingerprintMismatch();
    }
    await this.check(backing, expected.bytes);
    return backing;
  }
}

function managedFingerprintMismatch() {
  return new AppError('S3_FINGERPRINT_MISMATCH', 'The managed S3 object does not match the approved candidate fingerprint.', 409);
}
