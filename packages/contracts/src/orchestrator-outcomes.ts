import { z } from 'zod';

import {
  isOrchestratorTerminalPhase,
  type OrchestratorAttempt,
  orchestratorCheckFailure,
  type OrchestratorPhase,
  type OrchestratorReviewRecord,
  type OrchestratorRunState,
  type OrchestratorTaskState,
} from './orchestrator.ts';

export const AttemptOutcomeSchema = z.enum([
  'cancelled', 'execution_failed', 'approval_timeout', 'incomplete', 'verification_failed',
  'review_failed', 'pending_verification', 'pending_review', 'successful', 'unknown',
]);
export type AttemptOutcome = z.infer<typeof AttemptOutcomeSchema>;

const ATTEMPT_OUTCOME_LABELS: Record<AttemptOutcome, string> = {
  cancelled: 'Cancelled',
  execution_failed: 'Execution failed',
  approval_timeout: 'Approval timeout',
  incomplete: 'Incomplete',
  verification_failed: 'Verification failed',
  review_failed: 'Review failed',
  pending_verification: 'Pending verification',
  pending_review: 'Pending review',
  successful: 'Successful',
  unknown: 'Unknown',
};

export function attemptOutcomeLabel(outcome: AttemptOutcome): string {
  return ATTEMPT_OUTCOME_LABELS[outcome];
}

function matchesReview(attempt: OrchestratorAttempt, review: OrchestratorReviewRecord | null | undefined): review is OrchestratorReviewRecord {
  return review !== null && review !== undefined
    && review.attempt === attempt.attempt && review.purpose === attempt.purpose;
}

export function reviewForAttempt(attempt: OrchestratorAttempt, task: OrchestratorTaskState | undefined): OrchestratorReviewRecord | null {
  if (matchesReview(attempt, attempt.review)) return attempt.review;
  if (task?.taskId === attempt.taskId && matchesReview(attempt, task.review)) return task.review;
  return null;
}

export function deriveAttemptOutcome(
  attempt: OrchestratorAttempt,
  task?: OrchestratorTaskState,
  phase?: OrchestratorPhase,
): AttemptOutcome {
  const result = attempt.result;
  if (attempt.status === 'abandoned' && phase === 'aborted') return 'cancelled';
  if (result === null) return 'unknown';
  if (result.endReason === 'execution_error') return 'execution_failed';
  if (result.workerStatus === 'aborted') return 'cancelled';
  if (result.workerStatus === 'approval_timeout') return 'approval_timeout';
  if ((result.endReason !== undefined && result.endReason !== 'finish')
    || result.outcome === 'incomplete' || result.report?.status === 'incomplete') return 'incomplete';

  if (result.checks.some((check) => check.executed && orchestratorCheckFailure(check) !== null)) return 'verification_failed';
  const review = reviewForAttempt(attempt, task);
  if (review?.verdict === 'fail') return 'review_failed';

  const active = phase !== undefined && !isOrchestratorTerminalPhase(phase);
  const outstanding = attempt.work.task.verification.some((required) => required.kind === 'command'
    && !result.checks.some(({ check, executed }) => executed && check.kind === 'command'
      && check.command === required.command && check.cwd === required.cwd && check.expectedExitCode === required.expectedExitCode));
  if (outstanding) return active ? 'pending_verification' : 'unknown';
  if (result.outcome === 'checks_failed') return 'verification_failed';
  if (result.workerStatus !== 'completed' || result.report?.status !== 'completed'
    || result.outcome !== 'passed' || !result.passed) return 'unknown';
  if (review === null) return active ? 'pending_review' : 'unknown';
  return 'successful';
}

export function summarizeOrchestratorOutcomes(state: Pick<OrchestratorRunState, 'tasks' | 'attempts' | 'phase'>) {
  const tasks = new Map(state.tasks.map((task) => [task.taskId, task]));
  const latest = new Map<string, AttemptOutcome>();
  let firstAttemptSuccesses = 0;
  let infrastructureFailures = 0;
  for (const attempt of state.attempts) {
    const outcome = deriveAttemptOutcome(attempt, tasks.get(attempt.taskId), state.phase);
    if (!latest.has(attempt.taskId) && outcome === 'successful') firstAttemptSuccesses++;
    if (outcome === 'execution_failed') infrastructureFailures++;
    latest.set(attempt.taskId, outcome);
  }
  const eventualSuccesses = [...latest.values()].filter((outcome) => outcome === 'successful').length;
  return { firstAttemptSuccesses, eventualSuccesses, infrastructureFailures, attemptedTasks: latest.size };
}
