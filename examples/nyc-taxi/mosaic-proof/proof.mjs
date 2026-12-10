import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { arch, cpus, release, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { withDataset } from '../../../packages/compute/src/runtime.ts';
import { queryIPC } from './arrow.mjs';
import { checkBounds, checkCancellation, checkTypes, exactSQL, probeNanoarrow } from './checks.mjs';

if (process.argv[2] === '--nanoarrow') {
  await probeNanoarrow();
  process.exit(0);
}

const [input, executablePath] = process.argv.slice(2);
assert.ok(input && executablePath, 'Usage: node proof.mjs <pinned-parquet> <chrome-or-edge-exe>');
const startupNodeRssBytes = process.memoryUsage.rss();
const filePath = resolve(input);
const lock = JSON.parse(await readFile(new URL('../source-lock.json', import.meta.url), 'utf8'));
assert.equal((await stat(filePath)).size, lock.bytes);
const digest = createHash('sha256');
for await (const chunk of createReadStream(filePath)) digest.update(chunk);
assert.equal(digest.digest('hex'), lock.sha256);

const fixture = await withDataset({ filePath }, async connection => {
  const [[version, count]] = (await connection.runAndReadAll('SELECT version(), count(*) FROM data')).getRows();
  assert.equal(count, BigInt(lock.rows));
  return { version, rows: Number(count), bytes: lock.bytes, sha256: lock.sha256 };
});
const exact = await checkTypes(filePath);
const bounds = await checkBounds(filePath);
const interruptionMs = await checkCancellation(filePath);
const preBrowserPeakKiB = process.resourceUsage().maxRSS;

async function baseline(pickup, vendor) {
  const onlyPickup = pickup === null ? 'TRUE' : 'PULocationID = $1';
  const pickupParams = pickup === null ? [] : [pickup];
  const both = vendor === null ? onlyPickup : `${onlyPickup} AND VendorID = $${pickupParams.length + 1}`;
  const bothParams = vendor === null ? pickupParams : [...pickupParams, vendor];
  return withDataset({ filePath }, async connection => {
    const start = performance.now();
    const preview = (await connection.runAndReadAll(`
      SELECT epoch_us(tpep_pickup_datetime), VendorID, PULocationID, payment_type
      FROM data WHERE ${both} ORDER BY tpep_pickup_datetime, VendorID, PULocationID, payment_type LIMIT 12
    `, bothParams)).getRows().map(row => row.map(value => value === null ? '' : String(value)));
    const vendorCounts = (await connection.runAndReadAll(`
      SELECT VendorID, count(*) FROM data WHERE ${onlyPickup} GROUP BY 1 ORDER BY 1
    `, pickupParams)).getRows().map(row => row.map(Number));
    const payment = (await connection.runAndReadAll(`
      SELECT payment_type, count(*) FROM data WHERE ${both} GROUP BY 1 ORDER BY 1
    `, bothParams)).getRows().map(row => row.map(Number));
    return { ms: performance.now() - start, preview, vendor: vendorCounts, payment };
  });
}

function checkViews(actual, expected) {
  assert.deepEqual(actual.preview, expected.preview, 'preview differs from SQL');
  assert.deepEqual(actual.vendor, expected.vendor, 'vendor plot differs from SQL');
  assert.deepEqual(actual.payment, expected.payment, 'payment plot differs from SQL');
  assert.deepEqual(actual.bars, [expected.vendor.length, expected.payment.length], 'rendered bar counts differ');
}

function summary(samples) {
  const ms = samples.map(sample => Math.round(sample * 10) / 10);
  const sorted = ms.toSorted((a, b) => a - b);
  return { ms, p50: sorted[Math.ceil(sorted.length * 0.50) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('./dashboard.mjs', import.meta.url))],
  bundle: true, write: false, platform: 'browser', format: 'iife',
});
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const page = await browser.newPage();
  const failures = [];
  const queries = [];
  page.on('pageerror', error => failures.push(String(error)));
  // The browser origin exists only inside Playwright. No HTTP server accepts SQL.
  await page.route('http://mosaic-proof.invalid/**', async route => {
    if (new URL(route.request().url()).pathname === '/') {
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>Mosaic proof</title>' });
      return;
    }
    const sql = route.request().postData();
    const stats = {};
    try {
      const ipc = await queryIPC(filePath, sql, { stats });
      queries.push({ sql, ...stats });
      await route.fulfill({ contentType: 'application/vnd.apache.arrow.stream', body: Buffer.from(ipc.buffer, ipc.byteOffset, ipc.byteLength) });
    } catch (error) {
      failures.push(`${sql}\n${error}`);
      await route.fulfill({ status: 400, body: String(error) });
    }
  });
  await page.goto('http://mosaic-proof.invalid/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => window.proof.settle());
  const initial = await page.evaluate(() => window.proof.snapshot());
  checkViews(initial, await baseline(null, null));
  const exactInMosaic = await page.evaluate(sql => window.proof.exact(sql), exactSQL);
  assert.deepEqual(exactInMosaic, exact.expected.map(([n, pickup, utc, amount, large, label]) => [
    n, pickup?.toString() ?? null, utc?.toString() ?? null, amount?.replace('.', '') ?? null, large, label,
  ]));

  const filterMs = [];
  const sqlMs = [];
  const counts = [];
  for (const pickup of [132, 161, 132, 161, 132, 161, 132, 161, 132, 161]) {
    const actual = await page.evaluate(value => window.proof.filter(value), pickup);
    const expected = await baseline(pickup, null);
    checkViews(actual, expected);
    filterMs.push(actual.ms);
    sqlMs.push(expected.ms);
    counts.push(actual.vendor.reduce((sum, [, count]) => sum + count, 0));
  }

  const toggleMs = [];
  const toggleCounts = [];
  for (const vendor of [1, null, 1, null, 1, null]) {
    const actual = await page.evaluate(() => window.proof.toggleVendor(1));
    checkViews(actual, await baseline(161, vendor));
    toggleMs.push(actual.ms);
    toggleCounts.push(actual.payment.reduce((sum, [, count]) => sum + count, 0));
  }
  checkViews(await page.evaluate(() => window.proof.filter('')), await baseline(null, null));
  assert.equal(await page.evaluate(() => window.proof.clear()), 0);
  assert.deepEqual(failures, []);
  assert.ok(queries.every(query => query.streaming));

  console.log(JSON.stringify({
    runtime: { node: process.version, os: release(), arch: arch(), cpu: cpus()[0].model, ramBytes: totalmem(), browser: browser.version() },
    fixture, exact: { ...exact.stats, mosaicRows: exactInMosaic }, bounds, interruptionMs,
    initialCounts: { vendor: initial.vendor, payment: initial.payment },
    filter: { ...summary(filterMs), counts, directSQL: summary(sqlMs) },
    toggle: { ...summary(toggleMs), counts: toggleCounts },
    connector: { queries: queries.length, maxRows: Math.max(...queries.map(query => query.rows)), maxBytes: Math.max(...queries.map(query => query.bytes)) },
    memory: { startupNodeRssBytes, preBrowserPeakKiB, peakNodeKiB: process.resourceUsage().maxRSS, endingNodeRssBytes: process.memoryUsage.rss() },
  }, null, 2));
} finally {
  await browser.close();
}
