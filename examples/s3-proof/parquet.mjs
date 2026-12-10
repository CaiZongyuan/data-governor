import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { DuckDBInstance, quotedString } from '@duckdb/node-api';

const extensionSha256 = '2f4247808e48205d769945ccb7d99a65f94482f188c8a1606b030f249cf0558c';

function fileLiteral(path) {
  return quotedString(path.replaceAll('\\', '/'));
}

async function withConnection(run) {
  const instance = await DuckDBInstance.create(':memory:', {
    enable_external_access: 'true',
    allow_unsigned_extensions: 'false',
    allow_community_extensions: 'false',
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
    allow_persistent_secrets: 'false',
    threads: '2',
  });
  const connection = await instance.connect();
  try {
    return await run(connection);
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

async function rows(connection, query) {
  return (await connection.runAndReadAll(query)).getRowsJS();
}

function sampleQuery(path) {
  return `SELECT count(amount), sum(amount) FROM read_parquet(${path}) WHERE id BETWEEN 130001 AND 132000`;
}

export async function makeParquet(path) {
  return withConnection(async connection => {
    await connection.run(`COPY (
      SELECT i AS id, i * 3 + 7 AS amount, repeat(md5(i::VARCHAR), 8) AS pad
      FROM range(1, 200001) r(i) ORDER BY i
    ) TO ${fileLiteral(path)} (FORMAT parquet, COMPRESSION uncompressed, ROW_GROUP_SIZE 16384)`);
    const expected = ['2000', '786017000'];
    const [[count, sum]] = await rows(connection, sampleQuery(fileLiteral(path)));
    assert.deepEqual([String(count), String(sum)], expected);
    return expected;
  });
}

async function queryParquet({ fixture, key, directory, artifact, expected }) {
  const extensionBinary = gunzipSync(await readFile(artifact));
  assert.equal(createHash('sha256').update(extensionBinary).digest('hex'), extensionSha256, 'Unexpected httpfs binary');
  const installed = join(directory, 'httpfs.duckdb_extension');
  await writeFile(installed, extensionBinary);
  const uri = `s3://${fixture.bucket}/${key}`;
  const { host } = new URL(fixture.endpoint);
  return withConnection(async connection => {
    const engine = await rows(connection, 'PRAGMA version');
    assert.equal(engine[0][0], 'v1.4.5');
    assert.deepEqual(await rows(connection, 'PRAGMA platform'), [['windows_amd64']]);
    await connection.run(`LOAD ${fileLiteral(installed)}`);
    const extension = await rows(connection, `SELECT extension_version, loaded FROM duckdb_extensions() WHERE extension_name = 'httpfs'`);
    assert.equal(extension[0][1], true);
    const secret = `CREATE TEMPORARY SECRET fixture_s3 (
      TYPE s3, PROVIDER config, REGION ${quotedString(fixture.region)}, ENDPOINT ${quotedString(host)},
      URL_STYLE 'path', USE_SSL false, SCOPE ${quotedString(`s3://${fixture.bucket}/${fixture.prefix}`)},
      KEY_ID ${quotedString(fixture.credentials.accessKeyId)}, SECRET ${quotedString(fixture.credentials.secretAccessKey)}
    )`;
    try {
      await connection.run(secret);
    } catch {
      throw new Error('DuckDB failed to configure the temporary fixture secret');
    }
    const [[count, sum]] = await rows(connection, sampleQuery(quotedString(uri)));
    const result = [String(count), String(sum)];
    assert.deepEqual(result, expected);
    return {
      engine: engine[0], extension: extension[0][0], extensionBytes: extensionBinary.length,
      extensionSha256, result,
    };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.once('message', async message => {
    try {
      const result = await queryParquet(message);
      await new Promise(resolve => process.send(result, resolve));
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      process.disconnect();
    }
  });
}
