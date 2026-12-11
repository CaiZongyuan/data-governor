import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';
import { sample } from './fixture.ts';

export async function writeSample(path: string): Promise<void> {
  const engine = await DuckDBInstance.create(':memory:');
  try {
    const connection = await engine.connect();
    try {
      const rows = sample.rows.map(([id, label]) => `(${id}, ${label === null ? 'NULL' : quotedString(label)})`);
      await connection.run(`COPY (
        SELECT * FROM (VALUES ${rows.join(', ')}) AS sample(id, label)
      ) TO ${quotedString(path.replaceAll('\\', '/'))} (FORMAT PARQUET)`);
    } finally {
      connection.closeSync();
    }
  } finally {
    engine.closeSync();
  }
}

if (import.meta.main) {
  const directory = await mkdtemp(join(tmpdir(), 'data-governor-trial-'));
  const path = join(directory, 'synthetic.parquet');
  await writeSample(path);
  console.log(path);
}
