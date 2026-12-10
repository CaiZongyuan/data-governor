import { once } from 'node:events';
import { Catalog } from '@data-governor/core';
import { DuckLakeManagedTables } from '@data-governor/compute';

const [workspace, runId, extension, phase] = process.argv.slice(2);

const tables = new DuckLakeManagedTables(extension, async boundary => {
  if (phase !== boundary) return;
  process.send?.(phase);
  await once(process, 'disconnect');
});

const catalog = new Catalog({}, tables);
try {
  await catalog.approveRun(workspace, runId, 'crash reviewer');
} finally {
  await catalog.close();
}
