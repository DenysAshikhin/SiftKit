import { z } from 'zod';

/** Why the task loop stopped. Only a finish can establish completion. */
export const TASK_END_REASONS = [
  'finish',
  'max_turns',
  'invalid_response_limit',
  'forced_finish_attempt_limit',
  'mock_responses_exhausted',
  'context_overflow',
] as const;
export const TaskEndReasonSchema = z.enum(TASK_END_REASONS);
export type TaskEndReason = z.infer<typeof TaskEndReasonSchema>;

/**
 * Canonical operation identity of a run. `kind` (`run_kind`) stays the coarse dashboard grouping;
 * this field preserves the original operation before that grouping collapses `repo-agent` into
 * `repo_search`. Null means "not recorded" (legacy row or a non-operation run kind), never a default.
 *
 * Lives on its own so throughput contracts can name an operation without importing `runs.ts`,
 * which imports the throughput record. Assistant, passthrough and evaluation are model-carrying
 * operations that are not dashboard run kinds.
 */
export const RunOperationTypeSchema = z.enum([
  'summary',
  'repo-search',
  'repo-agent',
  'plan',
  'chat',
  'assistant',
  'passthrough',
  'evaluation',
  'orchestrator',
]);
export type RunOperationType = z.infer<typeof RunOperationTypeSchema>;

/** SSE frame names shared by every streamed operation. */
export const OPERATION_STREAM_EVENTS = {
  progress: 'progress',
  result: 'result',
  error: 'error',
} as const;
