import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, rmdir, stat } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { runQuery } from '@data-governor/compute';
import { DuckDBInstance, version } from '@duckdb/node-api';
import source from '../../../examples/nyc-taxi/source-lock.json' with { type: 'json' };

const filePath = fileURLToPath(new URL(`../../../examples/nyc-taxi/data/${source.fileName}`, import.meta.url));
const hash = createHash('sha256');
for await (const chunk of createReadStream(filePath)) hash.update(chunk);
const sha256 = hash.digest('hex');
assert.equal(sha256, source.sha256);
const { size: bytes } = await stat(filePath);
assert.equal(bytes, source.bytes);

const parameters = [2.5];
const limit = 1;
const offset = 1;
const projection = 'VendorID, count(*) AS trips, min(tpep_pickup_datetime) AS first_pickup';
const filter = 'WHERE trip_distance >= ? GROUP BY VendorID ORDER BY VendorID';

const instance = await DuckDBInstance.create();
let rows: number;
let page: Awaited<ReturnType<typeof runQuery>>;
try {
  const connection = await instance.connect();
  try {
    const directCount = await connection.run('SELECT count(*) FROM read_parquet(?)', [filePath]);
    rows = Number((await directCount.getRowsJson())[0][0]);
    assert.equal(rows, source.rows);

    const directPage = await connection.run(
      `SELECT ${projection} FROM read_parquet(?) ${filter} LIMIT ? OFFSET ?`,
      [filePath, ...parameters, limit + 1, offset],
    );
    const expectedRows = await directPage.getRowsJson();
    page = await runQuery({ filePath, sql: `SELECT ${projection} FROM data ${filter}`, parameters, limit, offset });
    assert.deepEqual(page, {
      columns: directPage.columnNames().map((name, index) => ({ name, type: directPage.columnType(index).toString() })),
      rows: expectedRows.slice(0, limit),
      limit,
      offset,
      hasMore: expectedRows.length > limit,
    });
  } finally {
    connection.closeSync();
  }
} finally {
  instance.closeSync();
}

const record = { sha256, bytes, rows, url: source.url };
const directory = await mkdtemp(join(tmpdir(), 'data-governor-runtime-'));
const catalogPath = join(directory, 'catalog.sqlite');
try {
  const catalog = new DatabaseSync(catalogPath);
  try {
    catalog.exec('CREATE TABLE sample (sha256 TEXT PRIMARY KEY, bytes INTEGER, rows INTEGER, url TEXT)');
    catalog.prepare('INSERT INTO sample VALUES (?, ?, ?, ?)').run(sha256, bytes, rows, source.url);
  } finally {
    catalog.close();
  }

  const reopened = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const catalog = new DatabaseSync(process.argv[1], { readOnly: true });
    try {
      console.log(JSON.stringify(catalog.prepare('SELECT * FROM sample').get()));
    } finally {
      catalog.close();
    }
  `, catalogPath], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(reopened), record);
} finally {
  await rm(catalogPath, { force: true });
  await rmdir(directory);
}

console.log(JSON.stringify({
  platform: process.platform,
  arch: process.arch,
  osRelease: release(),
  node: process.version,
  duckdb: version(),
  sqlite: process.versions.sqlite,
  filePath,
  ...record,
  page,
  sqliteReopenedInFreshProcess: true,
}, null, 2));
