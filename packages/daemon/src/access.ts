import { randomBytes, timingSafeEqual } from 'node:crypto';
import { relative, resolve } from 'node:path';
import { AppError, pythonRoutes, routes } from '@data-governor/protocol';
import { dashboardRoutes } from '@data-governor/protocol/dashboard';
import { learnRoutes } from '@data-governor/protocol/learn';
import { projectRoutes } from '@data-governor/protocol/project';
import { feedbackRoutes } from '@data-governor/protocol/feedback';
import { sourceRoutes } from '@data-governor/protocol/sources';
import { studioRoutes } from '@data-governor/protocol/studio';
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';

const sessionCookie = 'dg_studio_api';
const ticketLifetime = 120_000;
const operatorOnly = new Set<string>([
  routes.health, routes.stop, studioRoutes.launch, studioRoutes.agentToken, feedbackRoutes.submit,
  sourceRoutes.approveLocalHttp, ...Object.values(pythonRoutes),
]);
const studioOnly = new Set<string>([
  projectRoutes.compile,
  ...Object.values(learnRoutes),
  studioRoutes.startRun, studioRoutes.approveRun, studioRoutes.cancelRun, studioRoutes.exportAsset, studioRoutes.importAsset,
  ...Object.values(dashboardRoutes),
]);
const agentPosts = new Set<string>([
  projectRoutes.get, projectRoutes.list, projectRoutes.analyze, projectRoutes.save, projectRoutes.validate,
  learnRoutes.state, learnRoutes.act,
  routes.executeQuery, studioRoutes.contents, studioRoutes.profile, studioRoutes.registerPipeline, studioRoutes.getPipeline,
  studioRoutes.getRun, studioRoutes.getQuery, studioRoutes.runSavedQuery, studioRoutes.verifyAsset, studioRoutes.downloadAsset,
  feedbackRoutes.attach, feedbackRoutes.inbox, feedbackRoutes.read,
]);

interface AgentGrant {
  workspacePath: string;
  issuedPath: string;
  piSessionId?: string;
}

export type AccessEnv = { Variables: { agentGrant?: AgentGrant; studioSession?: AbortSignal } };

export function isStudioPageRequest({ method, path }: Context['req']): boolean {
  return (method === 'GET' || method === 'HEAD') && (path === '/studio' || path.startsWith('/studio/'));
}

export function workspaceScope(c: Context<AccessEnv>, workspacePath: string): string {
  const grant = c.get('agentGrant');
  if (!grant) return workspacePath;
  // Compare paths before accessing the filesystem, then use the workspace that was opened at issuance.
  if (relative(grant.workspacePath, workspacePath) && relative(grant.issuedPath, workspacePath)) {
    throw new AppError('FORBIDDEN', 'The agent token is scoped to a different workspace.', 403);
  }
  return grant.workspacePath;
}

export function requirePiSession(c: Context<AccessEnv>, sessionId: string): void {
  if (c.get('agentGrant')?.piSessionId !== sessionId) {
    throw new AppError('FORBIDDEN', 'This operation requires an Agent token bound to this Pi session.', 403);
  }
}

function requireOrigin(c: Context, origin: string): void {
  if (c.req.header('Origin') !== origin) {
    throw new AppError('FORBIDDEN', 'A Studio POST requires the daemon origin.', 403);
  }
}

export function createAccess(operatorToken: string) {
  const operator = Buffer.from(`Bearer ${operatorToken}`);
  const agents = new Map<string, AgentGrant>();
  const tickets = new Map<string, number>();
  const sessions = new Map<string, AbortController>();

  return {
    authorize(c: Context<AccessEnv>, origin: string): void {
      if (isStudioPageRequest(c.req)) return;

      const { method, path } = c.req;
      const redemption = method === 'POST' && path === studioRoutes.session;
      const authorization = c.req.header('Authorization');
      if (authorization !== undefined) {
        const candidate = Buffer.from(authorization);
        if (candidate.length === operator.length && timingSafeEqual(candidate, operator)) {
          if (studioOnly.has(path) || path.startsWith('/api/assistant/')) throw new AppError('FORBIDDEN', 'This operation requires a Studio session.', 403);
          if (redemption) requireOrigin(c, origin);
          return;
        }
        const grant = agents.get(authorization);
        if (grant) {
          if (!(method === 'POST' && agentPosts.has(path)) && !(method === 'GET' && path === studioRoutes.events)) {
            throw new AppError('FORBIDDEN', 'The agent token does not grant this operation.', 403);
          }
          c.set('agentGrant', grant);
          return;
        }
      } else if (redemption) {
        requireOrigin(c, origin);
        return;
      } else {
        const cookie = getCookie(c, sessionCookie);
        const session = cookie && sessions.get(cookie);
        if (session) {
          if (operatorOnly.has(path)) throw new AppError('FORBIDDEN', 'This operation requires the operator token.', 403);
          if (method === 'POST') requireOrigin(c, origin);
          c.set('studioSession', session.signal);
          return;
        }
      }
      throw new AppError('UNAUTHORIZED', 'The request requires a valid daemon token or Studio session.', 401);
    },

    issueAgent(workspacePath: string, issuedPath: string, piSessionId?: string): string {
      const token = randomBytes(32).toString('hex');
      agents.set(`Bearer ${token}`, { workspacePath, issuedPath: resolve(issuedPath), piSessionId });
      return token;
    },

    launch(origin: string): string {
      const now = performance.now();
      for (const [ticket, expires] of tickets) {
        if (expires <= now) tickets.delete(ticket);
      }
      const ticket = randomBytes(32).toString('hex');
      tickets.set(ticket, now + ticketLifetime);
      return `${origin}/studio/#ticket=${ticket}`;
    },

    redeem(c: Context<AccessEnv>, ticket: string): void {
      const expires = tickets.get(ticket);
      tickets.delete(ticket);
      if (expires === undefined || expires <= performance.now()) {
        throw new AppError('UNAUTHORIZED', 'The Studio launch ticket is invalid, expired, or already used.', 401);
      }
      const existing = getCookie(c, sessionCookie);
      if (existing) {
        sessions.get(existing)?.abort(new AppError('UNAUTHORIZED', 'The Studio session has been replaced.', 401));
        sessions.delete(existing);
      }
      const session = randomBytes(32).toString('hex');
      sessions.set(session, new AbortController());
      setCookie(c, sessionCookie, session, { path: '/api', httpOnly: true, sameSite: 'Strict' });
    },
  };
}
