import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Catalog } from '@data-governor/core';
import { AppError, apiPrefix } from '@data-governor/protocol';
import { isChart, projectIdentity, type Analysis, type Project, type ProjectView } from '@data-governor/protocol/project';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { AccessEnv } from './access.ts';
import { readWorkspace } from './http.ts';

const management = `${apiPrefix}/projects/live`;
const viewer = '/studio/live';
const liveRequest = projectIdentity.extend({
  revision: z.number().int().positive(), viewId: z.string().min(1).max(90), origin: z.string().trim().min(1).max(512),
});
const revokeRequest = projectIdentity.extend({ grantId: z.uuid() });
const lifetime = 10 * 60 * 1000;

interface Grant extends z.infer<typeof liveRequest> {
  grantId: string;
  label: string;
  secret: Buffer;
  expiresAt: number;
}

function forbidden(): never {
  throw new AppError('FORBIDDEN', '嵌入授权不可用，请核对宿主来源、页面和有效期。', 403);
}

function hostOrigin(value: string) {
  const url = URL.parse(value);
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.href !== `${url.origin}/` || !/^[a-z0-9.[\]:-]+$/i.test(url.hostname)) {
    throw new AppError('INVALID_INPUT', '请输入完整的 HTTPS 来源，或本机 HTTP 来源。仅填写协议、主机和端口。', 422);
  }
  return url.origin;
}

function shareInfo(grant: Grant) {
  const { grantId, label, revision, origin, expiresAt } = grant;
  return { grantId, label, revision, origin, expiresAt };
}

function visiblePage(project: Project, view: ProjectView, grantId: string): Project {
  const sources = new Map(project.analyses.flatMap(analysis => analysis.findings.map(finding => [finding.id, { analysis, finding }] as const)));
  const analyses: Analysis[] = [];
  const blocks = view.blocks.map(block => {
    const { id, title, width, type, field, dimension, unit, locked, filter } = block;
    const layout = { id, title, width, type, field, dimension, unit, locked };
    if (type === 'text') return { ...layout, text: block.text };
    const source = sources.get(block.findingId ?? '');
    if (!source) return layout;
    const { finding, analysis } = source;
    const { columns, rows, limit, offset, hasMore } = finding.result;
    const filterIndex = columns.findIndex(column => column.name === filter?.field);
    const filtered = filter ? rows.filter(row => filterIndex >= 0 && String(row[filterIndex]) === filter.value) : rows;
    const fields = type === 'metric' ? [field ?? columns[0]?.name] : isChart(type)
      ? [dimension ?? columns[0]?.name, field] : undefined;
    const indices = columns.flatMap((column, index) => !fields || fields.includes(column.name) ? [index] : []);
    const outputRows = type === 'evidence' ? [[]] : filtered.map(row => indices.map(index => row[index]));
    analyses.push({
      id, kind: analysis.kind, question: title, policy: 'fixed', bindings: {}, trace: [], createdAt: analysis.createdAt,
      findings: [{
        id, title, binding: 'published', sql: '', parameters: [], inputs: [], summary: type === 'evidence' ? finding.summary : '',
        result: { columns: type === 'evidence' ? [] : indices.map(index => columns[index]), rows: outputRows, limit, offset, hasMore },
      }],
    });
    return { ...layout, findingId: id };
  });
  return {
    id: grantId, name: project.name, revision: project.revision, appliedRevision: project.revision, createdAt: project.createdAt,
    description: '', bindings: {}, metrics: [], automations: [], analyses, views: [{ ...view, blocks }],
  };
}

export function installLiveViews(app: Hono<AccessEnv>, catalog: Catalog) {
  const grants = new Map<string, Grant>();
  function active(grantId: string) {
    const grant = grants.get(grantId);
    if (!grant || grant.expiresAt <= Date.now()) forbidden();
    return grant;
  }
  async function applied(input: z.infer<typeof liveRequest>) {
    const project = await catalog.getProject(input.workspacePath, input.id, input.revision);
    const view = project.views.find(page => page.id === input.viewId);
    if (!view || project.appliedRevision !== input.revision || project.revision !== input.revision) forbidden();
    return { project, view };
  }
  app.use(`${management}/*`, bodyLimit({ maxSize: 16 * 1024 }), async (context, next) => {
    if (!context.get('studioSession')) forbidden();
    for (const [id, grant] of grants) if (grant.expiresAt <= Date.now()) grants.delete(id);
    return next();
  });
  app.post(`${management}/create`, async context => {
    const input = await readWorkspace(context, liveRequest);
    const origin = hostOrigin(input.origin);
    const { view } = await applied(input);
    if (grants.size >= 256) throw new AppError('LIMIT_EXCEEDED', '请先撤销闲置的共享授权。', 429);
    const grant = { ...input, label: view.title, grantId: randomUUID(), origin, secret: randomBytes(32), expiresAt: Date.now() + lifetime };
    grants.set(grant.grantId, grant);
    const url = new URL(`${viewer}/${grant.grantId}`, context.req.url);
    url.hash = grant.secret.toString('hex');
    return context.json({ ...shareInfo(grant), url: url.href }, 201);
  });
  app.post(`${management}/list`, async context => {
    const input = await readWorkspace(context, projectIdentity);
    const scoped = [...grants.values()].filter(grant => grant.id === input.id && grant.workspacePath === input.workspacePath);
    return context.json(scoped.map(shareInfo));
  });
  app.post(`${management}/revoke`, async context => {
    const input = await readWorkspace(context, revokeRequest);
    const grant = grants.get(input.grantId);
    if (grant && (grant.id !== input.id || grant.workspacePath !== input.workspacePath)) forbidden();
    grants.delete(input.grantId);
    return context.body(null, 204);
  });
  app.get(`${viewer}/:grantId`, async context => {
    const grant = active(context.req.param('grantId'));
    const referer = URL.parse(context.req.header('Referer') ?? '');
    if (context.req.header('Sec-Fetch-Dest') !== 'iframe' || referer?.origin !== grant.origin) forbidden();
    const html = await readFile(new URL('../../../apps/studio/dist/index.html', import.meta.url), 'utf8');
    context.header('Content-Security-Policy', `default-src 'none'; frame-ancestors ${grant.origin}; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'`);
    context.header('Referrer-Policy', 'no-referrer');
    return context.html(html);
  });
  app.get(`${viewer}/:grantId/data`, async context => {
    const grant = active(context.req.param('grantId'));
    const key = context.req.header('X-DG-Live') ?? '';
    if (context.req.header('Sec-Fetch-Site') !== 'same-origin' || context.req.header('Cookie') ||
      !/^[a-f0-9]{64}$/.test(key) || !timingSafeEqual(grant.secret, Buffer.from(key, 'hex'))) forbidden();
    if (context.req.query('check') === '1') return context.body(null, 204);
    const { project, view } = await applied(grant);
    active(grant.grantId);
    return context.json({ expiresAt: grant.expiresAt, project: visiblePage(project, view, grant.grantId) });
  });
}
