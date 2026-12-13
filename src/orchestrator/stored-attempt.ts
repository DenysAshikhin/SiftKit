import { OrchestratorAttemptSchema, TaskEndReasonSchema, type OrchestratorAttempt } from '@siftkit/contracts';
import { parseJsonText } from '../lib/json.ts';
import { z } from '../lib/zod.ts';

// Only older attempts need the scorecard. Avoid fetching the full generation record on every parent update.
export const STORED_ATTEMPT_COLUMNS = `
  a.attempt_json,
  CASE WHEN json_extract(a.attempt_json, '$.result.endReason') IS NULL AND json_type(a.attempt_json, '$.result') = 'object'
    THEN (SELECT json_extract(l.repo_search_json, '$.scorecard.tasks[0].reason')
          FROM run_logs l WHERE l.run_id = a.child_run_id AND json_valid(l.repo_search_json))
  END AS historical_reason`;

export const StoredAttemptRowSchema = z.object({ attempt_json: z.string(), historical_reason: z.string().nullable() });

export function parseStoredOrchestratorAttempt(row: z.infer<typeof StoredAttemptRowSchema>): OrchestratorAttempt {
  const attempt = parseJsonText(row.attempt_json, OrchestratorAttemptSchema);
  if (attempt.result === null || attempt.result.endReason !== undefined || row.historical_reason === null) return attempt;
  const endReason = TaskEndReasonSchema.safeParse(row.historical_reason).data;
  return endReason === undefined ? attempt : { ...attempt, result: { ...attempt.result, endReason } };
}
