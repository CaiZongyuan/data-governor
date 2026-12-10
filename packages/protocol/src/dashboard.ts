import { z } from 'zod';
import { apiPrefix, datasetRefSchema, workspaceInputSchema } from './index.ts';

export const dashboardRoutes = {
  list: `${apiPrefix}/dashboards/list`,
  get: `${apiPrefix}/dashboards/get`,
  save: `${apiPrefix}/dashboards/save`,
  openSession: `${apiPrefix}/dashboards/sessions/open`,
  query: `${apiPrefix}/dashboard-sessions/query`,
  cancelQuery: `${apiPrefix}/dashboard-sessions/cancel`,
  closeSession: `${apiPrefix}/dashboard-sessions/close`,
} as const;

export const dashboardArrowContentType = 'application/vnd.apache.arrow.stream';
export const dashboardLimits = { rows: 1000, columns: 32, valueBytes: 64 * 1024, bytes: 256 * 1024 } as const;

const id = z.uuid();
const revision = z.number().int().positive();
const title = z.string().trim().min(1).max(255);
const viewId = z.string().min(1).max(128);
const column = z.string().min(1).max(1024).refine(value => !value.includes('\0'));

const viewBase = { id: viewId, title: title.optional() };
const tableView = z.strictObject({
  ...viewBase, kind: z.literal('table'),
  columns: z.array(column).min(1).max(dashboardLimits.columns).refine(columns => new Set(columns).size === columns.length),
});
const chartView = z.strictObject({
  ...viewBase, kind: z.enum(['bar', 'line']), dimension: column,
  aggregate: z.enum(['count', 'sum', 'avg', 'min', 'max']), measure: column.optional(),
}).refine(view => view.aggregate === 'count' || view.measure !== undefined, 'This aggregate requires a measure');
export const dashboardViewSchema = z.discriminatedUnion('kind', [tableView, chartView]);

const date = z.iso.date().optional();
export const dashboardFilterSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('eq'), column, value: z.union([z.string().max(4096), z.number(), z.boolean(), z.null()]) }),
  z.strictObject({ op: z.literal('dateRange'), column, from: date, to: date }).refine(
    ({ from, to }) => (from !== undefined || to !== undefined) && (!from || !to || from < to),
    'Use at least one date bound and an exclusive upper bound after the lower bound',
  ),
]);
const filters = z.array(dashboardFilterSchema).max(32);

// The daemon stores native Mosaic JSON as a manifest field. Only the typed layout
// and filters are compiled into data operations.
const nativeSpec = z.record(z.string(), z.unknown()).refine(spec => {
  const pending: { value: unknown; depth: number }[] = [{ value: spec, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (depth > 32 || ++nodes > 16_384) return false;
    if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) continue;
    if (typeof value !== 'object' || value === null ||
        (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))) return false;
    for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
  }
  return new TextEncoder().encode(JSON.stringify(spec)).byteLength <= 64 * 1024;
}, 'The Mosaic Spec must be a JSON object of at most 64 KiB');

export const dashboardDefinitionSchema = z.strictObject({
  name: title,
  dataset: datasetRefSchema,
  spec: nativeSpec,
  layout: z.array(dashboardViewSchema).max(16).refine(layout => new Set(layout.map(view => view.id)).size === layout.length),
  filters,
});
export const saveDashboardSchema = dashboardDefinitionSchema.extend({ id: id.optional(), expectedRevision: revision.optional() });
export const savedDashboardSchema = dashboardDefinitionSchema.extend({ id, revision });

export const dashboardWorkspaceSchema = z.strictObject({ workspacePath: workspaceInputSchema.shape.path });
export const getDashboardSchema = dashboardWorkspaceSchema.extend({ id, revision: revision.optional() });
export const openDashboardSessionSchema = z.union([
  dashboardWorkspaceSchema.extend({ id, revision }),
  dashboardWorkspaceSchema.extend({ draft: dashboardDefinitionSchema }),
]);
export const dashboardSessionSchema = z.strictObject({
  sessionId: id, dataset: datasetRefSchema,
  columns: z.array(z.strictObject({ name: column, type: z.string().min(1) })),
  id: id.optional(), revision: revision.optional(),
});

export const closeDashboardSessionSchema = dashboardWorkspaceSchema.extend({ sessionId: id });
const requestId = z.string().min(1).max(128);
export const cancelDashboardQuerySchema = closeDashboardSessionSchema.extend({ requestId });
const operation = cancelDashboardQuerySchema.extend({ generation: z.number().int().nonnegative(), viewId, filters: filters.optional() });
const limit = z.number().int().min(1).max(dashboardLimits.rows).optional();
export const dashboardQuerySchema = z.discriminatedUnion('op', [
  operation.extend({ op: z.literal('describe') }),
  operation.extend({ op: z.literal('page'), limit, offset: z.number().int().nonnegative().optional() }),
  operation.extend({ op: z.literal('aggregate'), limit }),
  operation.extend({ op: z.literal('distinct'), limit, column }),
]);

export type DashboardView = z.infer<typeof dashboardViewSchema>;
export type DashboardFilter = z.infer<typeof dashboardFilterSchema>;
export type DashboardDefinition = z.infer<typeof dashboardDefinitionSchema>;
export type SaveDashboardInput = z.infer<typeof saveDashboardSchema>;
export type SavedDashboard = z.infer<typeof savedDashboardSchema>;
export type DashboardSession = z.infer<typeof dashboardSessionSchema>;
export type DashboardQueryInput = z.infer<typeof dashboardQuerySchema>;
