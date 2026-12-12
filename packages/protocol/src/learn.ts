import { z } from 'zod';
import { apiPrefix, contractSchema, datasetRefSchema, runSchema, workspaceInputSchema } from './index.ts';
import type { DatasetRef, PipelineRevision, QueryResult, Run, SavedQuery } from './index.ts';

export const learnRoutes = {
  create: `${apiPrefix}/learn/create`,
  state: `${apiPrefix}/learn/state`,
  act: `${apiPrefix}/learn/act`,
};

const chapter = z.number().int().min(1).max(20);
const mode = z.enum(['solo', 'coach', 'delegate']);
const path = workspaceInputSchema.shape.path;
export const learningWorkspace = z.strictObject({ workspacePath: path });
export const learningCreate = z.strictObject({
  requestId: z.uuid(), scale: z.enum(['mini', 'standard']), from: path.optional(), chapter: chapter.optional(),
});
export const learningAction = learningWorkspace.extend({
  chapter, revision: z.number().int().positive(),
  action: z.enum(['select', 'mode', 'practice', 'run', 'cancel', 'approve', 'verify', 'submit', 'feedback']),
  mode: mode.optional(), sql: z.string().trim().min(1).max(100_000).optional(), contract: contractSchema.optional(),
  answer: z.number().int().nonnegative().optional(), feedback: z.string().trim().min(1).max(2000).optional(),
});

const draftRef = z.object({ id: z.uuid(), revision: learningAction.shape.revision });
const runRef = z.object({ id: z.uuid(), status: runSchema.shape.status, report: runSchema.shape.report });
export const learningAgentState = z.object({
  chapter, revision: learningAction.shape.revision, mode,
  datasets: z.record(z.string(), datasetRefSchema),
  evidence: z.record(z.string(), z.object({
    query: draftRef.optional(), pipeline: draftRef.optional(), dashboard: draftRef.optional(),
    run: runRef.optional(), failedRun: runRef.optional(), asset: z.object({ assetId: z.uuid() }).optional(),
    feedback: z.string().optional(), passed: z.boolean(), agent: z.boolean().optional(),
  })),
});

export type LearningCreate = z.infer<typeof learningCreate>;
export type LearningAction = z.infer<typeof learningAction>;
export type LearningMode = z.infer<typeof mode>;

export interface LearningEvidence {
  query?: SavedQuery;
  result?: QueryResult;
  pipeline?: PipelineRevision;
  run?: Run;
  failedRun?: Run;
  dashboard?: { id: string; revision: number };
  asset?: { assetId: string; receiver: string; directory: string };
  answer?: number;
  feedback?: string;
  agent?: boolean;
  passed: boolean;
  message: string;
}

export interface LearningState {
  workspacePath: string;
  scale: LearningCreate['scale'];
  revision: number;
  chapter: number;
  unlocked: number;
  completed: number[];
  mode: LearningMode;
  datasets: Record<string, DatasetRef>;
  evidence: Record<number, LearningEvidence>;
  totals: { sales: number; duplicates: number; tests: number; cancelled: number; refunds: number; net: number };
}
