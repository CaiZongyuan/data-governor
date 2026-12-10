import { z } from 'zod';

export const s3ProfileSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,47}$/);
export const s3KeySchema = z.string().max(1024).regex(/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.parquet$/i);
export const s3ObjectVersionSchema = z.string().min(1).max(1024).regex(/^[\x21-\x7e]+$/).refine(value => value !== 'null');
export const s3IdentitySchema = z.strictObject({
  profile: s3ProfileSchema, key: s3KeySchema, namespace: z.hash('sha256'),
  etag: z.string().regex(/^"[A-Za-z0-9+/=_-]{1,256}"$/), objectVersion: s3ObjectVersionSchema.optional(),
});
export const s3BackingSchema = s3IdentitySchema.extend({
  kind: z.literal('s3'), immutable: z.enum(['version', 'write-once']), managed: z.boolean(),
}).refine(value => value.immutable !== 'version' || value.objectVersion !== undefined);

export type S3Identity = z.infer<typeof s3IdentitySchema>;
export type S3Backing = z.infer<typeof s3BackingSchema>;
