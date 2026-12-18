import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);

export const ProjectionBindingSchema = z.strictObject({
  strength: z.number().positive().max(1),
  digest,
});
export type ProjectionBinding = z.infer<typeof ProjectionBindingSchema>;

const target = z.strictObject({
  presetId: z.string().min(1),
  modelPath: z.string().min(1),
});
export const ProjectionRequestSchema = z.discriminatedUnion('action', [
  target.extend({ action: z.enum(['status', 'generate']) }),
  target.extend({ action: z.enum(['regenerate', 'delete']), expectedMap: digest }),
]);
export type ProjectionRequest = z.infer<typeof ProjectionRequestSchema>;

export const ProjectionStatusSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('unsupported'), reason: z.string() }),
  z.strictObject({ state: z.literal('missing') }),
  z.strictObject({ state: z.literal('invalid'), reason: z.string(), digest }),
  z.strictObject({ state: z.literal('ready'), digest, bytes: z.int().positive(), layers: z.int().positive(), rank: z.int().positive() }),
  z.strictObject({ state: z.literal('busy'), phase: z.string() }),
]);
export type ProjectionStatus = z.infer<typeof ProjectionStatusSchema>;
