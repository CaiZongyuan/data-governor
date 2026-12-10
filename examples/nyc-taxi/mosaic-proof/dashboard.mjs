import { Coordinator, Selection, createAPIContext } from '@uwdata/vgplot';

const errors = [];
const connector = {
  async query({ type, sql }, { signal } = {}) {
    if (type !== 'arrow') throw new Error(`Unsupported request type ${type}`);
    const response = await fetch('/query', { method: 'POST', body: sql, signal });
    if (!response.ok) throw new Error(await response.text());
    return new Uint8Array(await response.arrayBuffer());
  },
};
const coordinator = new Coordinator(connector, {
  cache: false,
  consolidate: false,
  preagg: { enabled: false },
  ipc: { useBigInt: true, useBigIntTimestamp: true, useDecimalInt: true },
  logger: { debug() {}, log() {}, info() {}, warn() {}, error: error => errors.push(String(error)) },
});
const vg = createAPIContext({ coordinator });
const selection = Selection.crossfilter();
const fields = ['tpep_pickup_datetime', 'VendorID', 'PULocationID', 'payment_type'];
const filters = vg.menu({
  as: selection,
  field: 'PULocationID',
  label: 'Pickup location',
  options: [{ value: '', label: 'All' }, 132, 161],
});
const preview = vg.table({
  from: 'data', filterBy: selection, columns: fields, rowBatch: 12,
  format: Object.fromEntries(fields.map(field => [field, String])),
});
const previewClient = Array.from(coordinator.clients).at(-1);
const previewQuery = previewClient.query.bind(previewClient);
previewClient.query = filter => previewQuery(filter).orderby(...fields);

function plot(field, extra = []) {
  return vg.plot(
    vg.barY(vg.from('data', { filterBy: selection }), { x: field, y: vg.cast(vg.count(), 'INTEGER') }),
    ...extra,
    vg.xScale('band'), vg.width(380), vg.height(240), vg.yLabel('Trips'),
  );
}

const vendor = plot('VendorID', [vg.toggleX({ as: selection })]);
const payment = plot('payment_type');
vendor.id = 'vendor';
payment.id = 'payment';
document.body.append(filters, preview, vendor, payment);
const [vendorMark, paymentMark] = Array.from(coordinator.clients).slice(-2);

async function settle() {
  await selection.pending('value');
  await Promise.all(Array.from(coordinator.clients, client => client.pending));
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (errors.length) throw new Error(errors.join('\n'));
}

function groups(mark, field) {
  const columns = mark.data.columns;
  return Array.from(columns[field], (category, index) => [Number(category), columns.y[index]]).sort((a, b) => a[0] - b[0]);
}

function snapshot() {
  return {
    preview: Array.from(preview.querySelectorAll('tbody tr'), row => Array.from(row.cells, cell => cell.innerText)),
    vendor: groups(vendorMark, 'VendorID'),
    payment: groups(paymentMark, 'payment_type'),
    bars: [vendor, payment].map(element => element.querySelectorAll('svg [data-index] rect').length),
  };
}

window.proof = {
  settle,
  snapshot,
  async filter(value) {
    const menu = filters.querySelector('select');
    const start = performance.now();
    menu.value = String(value);
    menu.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    return { ms: performance.now() - start, ...snapshot() };
  },
  async toggleVendor(value) {
    const categories = vendorMark.data.columns.VendorID;
    const bar = Array.from(vendor.querySelectorAll('svg [data-index] rect'))
      .find(rect => categories[rect.__data__] === value);
    if (!bar) throw new Error(`Vendor ${value} has no rendered bar`);
    const start = performance.now();
    bar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await settle();
    return { ms: performance.now() - start, ...snapshot() };
  },
  async exact(sql) {
    const table = await coordinator.query(sql);
    return Array.from(table, row => Object.values({ ...row }).map(value => typeof value === 'bigint' ? String(value) : value));
  },
  clear() {
    coordinator.clear();
    return coordinator.clients.size;
  },
};
