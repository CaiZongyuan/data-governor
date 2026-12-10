import { z } from 'zod';

const sourcePrefix = '/api/v1/sources';
export const sourceRoutes = {
  list: `${sourcePrefix}/list`,
  register: `${sourcePrefix}/register`,
  approveLocalHttp: `${sourcePrefix}/approve-local-http`,
  preview: `${sourcePrefix}/preview`,
  import: `${sourcePrefix}/import`,
} as const;

const name = z.string().trim().min(1).max(255);
const url = z.string().trim().min(1).max(2048);
const workspacePath = z.string().min(1).refine(value => !value.includes('\0'));
const id = z.uuid();
export const postgresProfileSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,47}$/);
const identifier = z.string().min(1).refine(value => !value.includes('\0') && new TextEncoder().encode(value).length <= 63);
export const postgresTableSchema = z.strictObject({ schema: identifier, table: identifier });

const httpSourceInput = z.strictObject({ kind: z.literal('http'), name, url });
const postgresSourceInput = postgresTableSchema.extend({ kind: z.literal('postgres'), name, profile: postgresProfileSchema });
export const remoteSourceInputSchema = z.discriminatedUnion('kind', [httpSourceInput, postgresSourceInput]);
const sourceIdentity = { id, createdAt: z.iso.datetime() };
export const remoteSourceSchema = z.discriminatedUnion('kind', [
  httpSourceInput.extend({ ...sourceIdentity, localApproved: z.boolean() }),
  postgresSourceInput.extend(sourceIdentity),
]);
export const remoteSourcesSchema = z.array(remoteSourceSchema);

export const listSourcesInputSchema = z.strictObject({ workspacePath });
export const registerSourceInputSchema = listSourcesInputSchema.extend({ source: remoteSourceInputSchema });
export const approveHttpInputSchema = listSourcesInputSchema.extend({ source: httpSourceInput });
const sourceRequest = listSourcesInputSchema.extend({ sourceId: id });
export const previewSourceInputSchema = sourceRequest.extend({ limit: z.number().int().min(1).max(100).default(25) });
export const importSourceInputSchema = sourceRequest.extend({ name: name.optional() });

const readEvidence = { sourceId: id, readAt: z.iso.datetime() };
export const sourceEvidenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...readEvidence, kind: z.literal('http'), url, finalUrl: url, etag: z.string().max(1024).optional(),
    lastModified: z.iso.datetime().optional(),
  }),
  postgresTableSchema.extend({
    ...readEvidence, kind: z.literal('postgres'), profile: postgresProfileSchema, rowCount: z.number().int().nonnegative(),
  }),
]);

export type RemoteSourceInput = z.infer<typeof remoteSourceInputSchema>;
export type RemoteSource = z.infer<typeof remoteSourceSchema>;
export type SourceEvidence = z.infer<typeof sourceEvidenceSchema>;
