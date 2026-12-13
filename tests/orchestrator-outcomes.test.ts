import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OrchestratorAttemptSchema,
  OrchestratorChildWorkSchema,
  OrchestratorTaskStateSchema,
  deriveAttemptOutcome,
  summarizeOrchestratorOutcomes,
  attemptOutcomeLabel,
  type OrchestratorAttempt,
  type OrchestratorAttemptResult,
  type OrchestratorTaskState,
} from '@siftkit/contracts';

const CHILD_RUN_ID = '11111111-1111-4111-8111-111111111111';
const RESERVED_AT = '2026-12-13T12:00:00.000Z';
const COMMAND_CHECK = { kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 } as const;

const WORK = OrchestratorChildWorkSchema.parse({
  kind: 'implementation', planPath: 'plan.md', planHash: 'hash',
  task: {
    id: 'build', title: 'Build', why: 'Need the build.', dependsOn: [], workerPresetId: 'preset',
    readPaths: [], writePaths: ['src/build.ts'], steps: [{ instruction: 'Build it.', expectedResult: 'It builds.' }],
    verification: [{ kind: 'command', command: 'npm test' }], acceptance: ['Build passes.'], temporaryPaths: [],
  },
});
const EVIDENCE_WORK = OrchestratorChildWorkSchema.parse({
  ...WORK,
  task: { ...WORK.task, verification: [{ kind: 'evidence', instruction: 'Inspect the change.', paths: ['src/build.ts'] }] },
});

function result(overrides: Partial<OrchestratorAttemptResult> = {}): OrchestratorAttemptResult {
  return {
    taskId: 'build', purpose: 'implementation', attempt: 1, childRunId: CHILD_RUN_ID,
    workerStatus: 'completed', workerOutput: 'done', report: { status: 'completed', deviations: [] },
    outcome: 'passed', submissions: 1, passed: true,
    checks: [{ check: COMMAND_CHECK, executed: true, exitCode: 0, timedOut: false, output: 'ok', digest: null }],
    findings: [], changedPaths: [], changeDigest: null,
    ...overrides,
  };
}

function attempt(overrides: Partial<OrchestratorAttempt> = {}): OrchestratorAttempt {
  return OrchestratorAttemptSchema.parse({
    taskId: 'build', purpose: 'implementation', attempt: 1, childRunId: CHILD_RUN_ID,
    work: WORK, status: 'settled', result: result(), reservedAtUtc: RESERVED_AT,
    ...overrides,
  });
}

function task(overrides: Partial<OrchestratorTaskState> = {}): OrchestratorTaskState {
  return OrchestratorTaskStateSchema.parse({ taskId: 'build', status: 'completed', review: null, approach: 1, ...overrides });
}

test('derives terminal outcomes in recorded-evidence precedence order', () => {
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ workerStatus: 'aborted' }) })), 'cancelled');
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ endReason: 'execution_error' }) })), 'execution_failed');
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ workerStatus: 'aborted', endReason: 'execution_error' }) }), undefined, 'aborted'), 'execution_failed');
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ workerStatus: 'approval_timeout' }) })), 'approval_timeout');
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ report: { status: 'incomplete', deviations: [] } }) })), 'incomplete');
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ checks: [{
    check: COMMAND_CHECK, executed: true, exitCode: 1, timedOut: false, output: 'failed', digest: 'digest',
  }] }) })), 'verification_failed');
  assert.equal(deriveAttemptOutcome(attempt({ review: { attempt: 1, purpose: 'implementation', verdict: 'fail', criteria: [], findings: [] } })), 'review_failed');
});

test('distinguishes pending checks, pending review, success, and unknown historical evidence', () => {
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ checks: [{
    check: COMMAND_CHECK, executed: false, exitCode: null, timedOut: false, output: '', digest: null,
  }] }) }), undefined, 'verifying'), 'pending_verification');
  assert.equal(deriveAttemptOutcome(attempt({ work: EVIDENCE_WORK, result: result({ checks: [] }) }), task({ review: null }), 'verifying'), 'pending_review');
  assert.equal(deriveAttemptOutcome(attempt({ review: {
    attempt: 1, purpose: 'implementation', verdict: 'pass', criteria: [], findings: [],
  } }), task({ review: null })), 'successful');
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ checks: [] }) })), 'unknown');
  assert.equal(deriveAttemptOutcome(attempt({ status: 'abandoned', result: null }), undefined, 'interrupted'), 'unknown');
});

test('treats explicit parent cancellation and failed command evidence distinctly from missing evidence', () => {
  assert.equal(deriveAttemptOutcome(attempt({ status: 'abandoned', result: null }), task({ status: 'aborted' }), 'aborted'), 'cancelled');
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ checks: [{
    check: COMMAND_CHECK, executed: true, exitCode: 0, timedOut: false, output: 'ok', digest: 'old', evidenceProblem: 'stale evidence',
  }] }) })), 'verification_failed');
  assert.equal(deriveAttemptOutcome(attempt({ work: EVIDENCE_WORK, result: result({ checks: [] }) }), undefined, 'verifying'), 'pending_review');
});

test('does not let a review mask missing command evidence or generic failed status', () => {
  const review = { attempt: 1, purpose: 'implementation' as const, verdict: 'pass' as const, criteria: [], findings: [] };
  assert.equal(deriveAttemptOutcome(attempt({ review, result: result({ checks: [{
    check: COMMAND_CHECK, executed: false, exitCode: null, timedOut: false, output: '', digest: null,
  }] }) }), undefined, 'verifying'), 'pending_verification');
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ workerStatus: 'failed', report: null, outcome: 'report_invalid', passed: false, checks: [] }) }), undefined, 'completed'), 'unknown');
});

test('classifies response limits as incomplete and a recorded failed command before pending evidence', () => {
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ endReason: 'invalid_response_limit', report: null, outcome: 'report_invalid', passed: false, checks: [] }) })), 'incomplete');
  assert.equal(deriveAttemptOutcome(attempt({ result: result({ checks: [
    { check: COMMAND_CHECK, executed: false, exitCode: null, timedOut: false, output: '', digest: null },
    { check: COMMAND_CHECK, executed: true, exitCode: 1, timedOut: false, output: 'failed', digest: 'digest' },
  ] }) }), undefined, 'verifying'), 'verification_failed');
});

test('matches the task review to the same attempt and purpose', () => {
  const review = { attempt: 1, purpose: 'implementation' as const, verdict: 'pass' as const, criteria: [], findings: [] };
  assert.equal(deriveAttemptOutcome(attempt(), task({ review }), 'completed'), 'successful');
  assert.equal(deriveAttemptOutcome(attempt({ purpose: 'fix', work: { ...WORK, kind: 'fix' } }), task({ review }), 'completed'), 'unknown');
});

test('labels every outcome for human-facing surfaces', () => {
  assert.deepEqual([
    attemptOutcomeLabel('cancelled'), attemptOutcomeLabel('execution_failed'), attemptOutcomeLabel('approval_timeout'),
    attemptOutcomeLabel('incomplete'), attemptOutcomeLabel('verification_failed'), attemptOutcomeLabel('review_failed'),
    attemptOutcomeLabel('pending_verification'), attemptOutcomeLabel('pending_review'), attemptOutcomeLabel('successful'),
    attemptOutcomeLabel('unknown'),
  ], [
    'Cancelled', 'Execution failed', 'Approval timeout', 'Incomplete', 'Verification failed', 'Review failed',
    'Pending verification', 'Pending review', 'Successful', 'Unknown',
  ]);
});

test('summarizes first-attempt success, eventual success, infrastructure failures, and attempted tasks', () => {
  const first = attempt();
  const failed = attempt({
    childRunId: '22222222-2222-4222-8222-222222222222', status: 'settled',
    result: result({ childRunId: '22222222-2222-4222-8222-222222222222', endReason: 'execution_error', outcome: 'report_invalid', passed: false }),
  });
  const eventual = attempt({
    childRunId: '33333333-3333-4333-8333-333333333333', attempt: 2, status: 'settled',
    result: result({ childRunId: '33333333-3333-4333-8333-333333333333', attempt: 2, passed: true }),
    review: { attempt: 2, purpose: 'implementation', verdict: 'pass', criteria: [], findings: [] },
  });
  const state = { phase: 'completed' as const, tasks: [task()], attempts: [first, failed, eventual] };
  assert.deepEqual(summarizeOrchestratorOutcomes(state), {
    firstAttemptSuccesses: 0, eventualSuccesses: 1, infrastructureFailures: 1, attemptedTasks: 1,
  });
});
