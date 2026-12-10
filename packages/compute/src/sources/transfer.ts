import { createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '@data-governor/protocol';

export const sourceByteLimit = 32 * 1024 * 1024;
export const sourceRowLimit = 100_000;
export const sourceTimeLimit = 20_000;

export function sourceTooLarge(): AppError {
  return new AppError('SOURCE_TOO_LARGE', 'The remote source exceeds the 32 MiB staging limit.', 413);
}

export async function stageStream(input: Readable, path: string, signal: AbortSignal): Promise<void> {
  let bytes = 0;
  const bound = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > sourceByteLimit) callback(sourceTooLarge());
      else callback(null, chunk);
    },
  });
  await pipeline(input, bound, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
}
