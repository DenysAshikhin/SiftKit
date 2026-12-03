import { z } from './zod.ts';
import { BenchPresetOverridesSchema, ModelPresetReferenceSchema, ReasoningEffortSchema, type ReasoningEffort } from '@siftkit/contracts';

/** The model an operation asks for; null fields inherit the operation preset or the applied model. */
export const ModelRequestIntentSchema = z.object({
  presetId: z.string().trim().min(1).nullable(),
  model: z.string().trim().min(1).nullable(),
  modelPresetId: ModelPresetReferenceSchema.optional(),
  modelPresetOverrides: BenchPresetOverridesSchema.optional(),
  /** Replaces the resolved model preset's reasoning effort in requests; the model's identity keeps its own. */
  reasoningEffort: ReasoningEffortSchema.optional(),
}).strict();
export type ModelRequestIntent = z.infer<typeof ModelRequestIntentSchema>;

/** A session's override as an intent field: null inherits the model preset's own effort, so it adds nothing. */
export function reasoningEffortIntent(override: ReasoningEffort | null): Pick<ModelRequestIntent, 'reasoningEffort'> {
  return override === null ? {} : { reasoningEffort: override };
}
