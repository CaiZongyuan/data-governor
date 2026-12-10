import { z } from 'zod';
import { apiPrefix, workspaceInputSchema, workspaceSchema } from './index.ts';
import { versionedResourceSchema } from './resource.ts';

export const feedbackRoutes = {
  attach: `${apiPrefix}/harness/pi/attach`,
  submit: `${apiPrefix}/feedback/submit`,
  inbox: `${apiPrefix}/feedback/inbox`,
  read: `${apiPrefix}/feedback/read`,
} as const;

export const piSessionIdSchema = z.uuid().toLowerCase();
export const piSessionSchema = z.strictObject({ workspaceId: workspaceSchema.shape.id, sessionId: piSessionIdSchema });
export const piSessionInputSchema = z.strictObject({ workspacePath: workspaceInputSchema.shape.path, sessionId: piSessionIdSchema });
export const feedbackDraftSchema = z.strictObject({
  resource: versionedResourceSchema,
  author: z.string().trim().min(1).max(255),
  text: z.string().min(1).max(8000).refine(text => text.trim().length > 0),
  anchor: z.string().trim().min(1).max(255).optional(),
});
export const feedbackSubmitSchema = piSessionInputSchema.extend(feedbackDraftSchema.shape);
export const feedbackSchema = piSessionSchema.extend({
  ...feedbackDraftSchema.shape,
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  readAt: z.iso.datetime().nullable(),
});
export const feedbackInboxSchema = z.strictObject({ feedback: z.array(feedbackSchema), hasMore: z.boolean() });
export const feedbackReadSchema = piSessionInputSchema.extend({ feedbackId: feedbackSchema.shape.id });

export type FeedbackDraft = z.infer<typeof feedbackDraftSchema>;
export type Feedback = z.infer<typeof feedbackSchema>;
export type PiSession = z.infer<typeof piSessionSchema>;
