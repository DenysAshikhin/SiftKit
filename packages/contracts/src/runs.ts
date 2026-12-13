import { z } from 'zod';
import { InferenceBackendIdSchema } from './config.ts';
import { JsonDataSchema, JsonObjectSchema } from './primitives.ts';
import { RunOperationTypeSchema } from './operation-types.ts';
import { InferenceThroughputSchema } from './inference-throughput.ts';
import { AttemptOutcomeSchema } from './orchestrator-outcomes.ts';

export const RunGroupFilterSchema = z.enum(['', 'summary', 'repo_search', 'planner', 'chat', 'other']);
export type RunGroupFilter = z.infer<typeof RunGroupFilterSchema>;

export const RunLogDeleteTypeSchema = z.enum(['all', 'summary', 'repo_search', 'planner', 'chat', 'other']);
export type RunLogDeleteType = z.infer<typeof RunLogDeleteTypeSchema>;

export const RunLogDeleteCriteriaSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('count'), type: RunLogDeleteTypeSchema, count: z.number() }),
  z.object({ mode: z.literal('before_date'), type: RunLogDeleteTypeSchema, beforeDate: z.string() }),
]);
export type RunLogDeleteCriteria = z.infer<typeof RunLogDeleteCriteriaSchema>;

export const RunLogDeletePreviewResponseSchema = z.object({ ok: z.boolean(), matchCount: z.number() });
export type RunLogDeletePreviewResponse = z.infer<typeof RunLogDeletePreviewResponseSchema>;

export const RunLogDeleteResponseSchema = z.object({
  ok: z.boolean(), deletedCount: z.number(), deletedRunIds: z.array(z.string()),
});
export type RunLogDeleteResponse = z.infer<typeof RunLogDeleteResponseSchema>;

export const RunRecordSchema = z.object({
  id: z.string(), kind: z.string(), status: z.string(),
  /** Derived only for a run that is recorded as an orchestrator attempt. */
  attemptOutcome: AttemptOutcomeSchema.nullable().optional(),
  operationType: RunOperationTypeSchema.nullable(),
  operationPresetId: z.string().nullable(), modelPresetId: z.string().nullable(),
  operationPresetJson: z.string().nullable(), modelPresetJson: z.string().nullable(),
  startedAtUtc: z.string().nullable(), finishedAtUtc: z.string().nullable(),
  title: z.string(), model: z.string().nullable(), backend: InferenceBackendIdSchema.nullable(),
  inputTokens: z.number().nullable(), outputTokens: z.number().nullable(), thinkingTokens: z.number().nullable(),
  toolTokens: z.number().nullable(), promptCacheTokens: z.number().nullable(), promptEvalTokens: z.number().nullable(),
  promptEvalDurationMs: z.number().nullable(), generationDurationMs: z.number().nullable(),
  speculativeAcceptedTokens: z.number().nullable(), speculativeGeneratedTokens: z.number().nullable(),
  durationMs: z.number().nullable(), providerDurationMs: z.number().nullable(), wallDurationMs: z.number().nullable(),
  /** Canonical fold of the run's model requests; null for runs recorded before it existed. */
  throughput: InferenceThroughputSchema.nullable(),
  /** Prompt-cache breaks recorded for this run. */
  promptCacheBreakCount: z.number().int().nonnegative(),
  rawPaths: JsonObjectSchema,
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const RunEventSchema = z.object({ kind: z.string(), at: z.string().nullable(), payload: JsonDataSchema });
export type RunEvent = z.infer<typeof RunEventSchema>;

export const RunDetailResponseSchema = z.object({ run: RunRecordSchema, events: z.array(RunEventSchema) });
export type RunDetailResponse = z.infer<typeof RunDetailResponseSchema>;

export const RunsResponseSchema = z.object({ runs: z.array(RunRecordSchema), total: z.number() });
export type RunsResponse = z.infer<typeof RunsResponseSchema>;
