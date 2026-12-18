import { z } from 'zod';

export const ProjectionBindingSchema = z.strictObject({
  strength: z.number().positive().max(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type ProjectionBinding = z.infer<typeof ProjectionBindingSchema>;

export const ProjectionRequestSchema = z.strictObject({
  presetId: z.string().min(1),
  modelPath: z.string().min(1),
  action: z.enum(['status', 'generate', 'regenerate', 'delete']),
  expectedMap: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});
export type ProjectionRequest = z.infer<typeof ProjectionRequestSchema>;

export const ProjectionStatusSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('unsupported'), reason: z.string() }),
  z.strictObject({ state: z.literal('missing') }),
  z.strictObject({ state: z.literal('invalid'), reason: z.string(), digest: z.string() }),
  z.strictObject({ state: z.literal('ready'), digest: z.string(), bytes: z.int().positive(), layers: z.int().positive(), rank: z.int().positive() }),
  z.strictObject({ state: z.literal('busy'), phase: z.string() }),
]);
export type ProjectionStatus = z.infer<typeof ProjectionStatusSchema>;
