import assert from 'node:assert/strict';
import test from 'node:test';

import { OrchestratorAttemptSchema } from '@siftkit/contracts';
import { renderOrchestratorResult } from '../src/cli/run-orchestrator.ts';
import { parseJsonText } from '../src/lib/json.ts';
import { z } from '../src/lib/zod.ts';
import {
  makeOrchestratorPlan, makeOrchestratorRequest, makeOrchestratorRunState, makeOrchestratorTask, makeTaskState,
} from './helpers/orchestrator-plan.ts';

const AT = '2026-11-21T10:00:00.000Z';

/** The parts of the printed result this test reads; other keys are dropped by the parse. */
const ResultSchema = z.object({
  summary: z.string().nullable(),
  budget: z.object({ minutes: z.number(), minutesUsed: z.number(), dispatches: z.number(), dispatchesUsed: z.number() }),
  approaches: z.array(z.object({ number: z.number(), title: z.string(), outcome: z.string(), lesson: z.string().nullable() })),
  tasks: z.array(z.object({ taskId: z.string(), approach: z.number() })),
  retiredTasks: z.array(z.object({ taskId: z.string(), approach: z.number(), status: z.string(), reason: z.string() })),
  outcomeSummary: z.object({ firstAttemptSuccesses: z.number(), eventualSuccesses: z.number(), infrastructureFailures: z.number(), attemptedTasks: z.number() }),
  attempts: z.array(z.object({ taskId: z.string(), purpose: z.string(), attempt: z.number(), childRunId: z.string(),
    outcome: z.string().nullable(), outcomeLabel: z.string().nullable(), submissionOutcome: z.string().nullable() })),
});

test('the printed result states the budget used, every approach with its lesson, and the retired tasks', () => {
  const task = makeOrchestratorTask();
  const state = makeOrchestratorRunState({
    request: makeOrchestratorRequest({ budget: { minutes: 90, dispatches: 12 } }),
    phase: 'completed', summary: 'Cached the index.', createdAtUtc: AT, updatedAtUtc: '2026-11-21T10:14:02.000Z',
    planPath: 'plan.md', planHash: 'h', plan: makeOrchestratorPlan([task]), tasks: [makeTaskState(task.id, 'completed', { approach: 2 })],
    approaches: [
      { number: 1, title: 'Initial plan', startedAtUtc: AT,
        outcome: { kind: 'rolled_back', lesson: 'Response caching cannot see headers.', endedAtUtc: AT } },
      { number: 2, title: 'Cache the index', startedAtUtc: AT, outcome: null }],
    retiredTasks: [{ taskId: 'cache', title: 'Cache responses', approach: 1, status: 'failed', reason: 'Out of attempts.', retiredAtUtc: AT }],
  });

  const result = parseJsonText(renderOrchestratorResult(state, Date.parse(AT) + 999 * 60_000), ResultSchema);

  assert.deepEqual(result, {
    summary: 'Cached the index.',
    budget: { minutes: 90, minutesUsed: 14, dispatches: 12, dispatchesUsed: 0 },
    approaches: [
      { number: 1, title: 'Initial plan', outcome: 'rolled_back', lesson: 'Response caching cannot see headers.' },
      { number: 2, title: 'Cache the index', outcome: 'active', lesson: null }],
    tasks: [{ taskId: 'inspect', approach: 2 }],
    retiredTasks: [{ taskId: 'cache', approach: 1, status: 'failed', reason: 'Out of attempts.' }],
    outcomeSummary: { firstAttemptSuccesses: 0, eventualSuccesses: 0, infrastructureFailures: 0, attemptedTasks: 0 },
    attempts: [],
  });
});

test('the printed result separates derived attempt outcomes from submission outcomes and reports first versus eventual success', () => {
  const task = makeOrchestratorTask();
  const review = { attempt: 1, purpose: 'fix' as const, verdict: 'pass' as const,
    criteria: [{ index: 0, met: true, evidence: [] }], findings: [] };
  const makeAttempt = (purpose: 'implementation' | 'fix', attempt: 1 | 2, passed: boolean) => OrchestratorAttemptSchema.parse({
    taskId: task.id, purpose, attempt, childRunId: `00000000-0000-4000-8000-00000000000${attempt}`,
    work: { kind: purpose, planPath: 'plan.md', planHash: 'h', task }, status: 'settled', reservedAtUtc: AT,
    result: { taskId: task.id, purpose, attempt, childRunId: `00000000-0000-4000-8000-00000000000${attempt}`,
      workerStatus: 'completed', workerOutput: 'done', report: { status: 'completed', deviations: [] }, outcome: passed ? 'passed' : 'checks_failed',
      submissions: 1, passed, checks: passed ? [] : [{ check: { kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 },
        executed: true, exitCode: 1, timedOut: false, output: 'failed', digest: 'digest' }], findings: [], changedPaths: [], changeDigest: null },
    ...(purpose === 'fix' ? { review } : {}),
  });
  const state = makeOrchestratorRunState({ phase: 'completed', plan: makeOrchestratorPlan([task]),
    tasks: [makeTaskState(task.id, 'completed', { review })], attempts: [makeAttempt('implementation', 1, false), makeAttempt('fix', 1, true)] });

  const result = parseJsonText(renderOrchestratorResult(state, Date.parse(AT) + 1_000), ResultSchema);

  assert.deepEqual(result.outcomeSummary, { firstAttemptSuccesses: 0, eventualSuccesses: 1, infrastructureFailures: 0, attemptedTasks: 1 });
  assert.deepEqual(result.attempts.map(({ purpose, outcome, outcomeLabel, submissionOutcome }) => ({ purpose, outcome, outcomeLabel, submissionOutcome })), [
    { purpose: 'implementation', outcome: 'verification_failed', outcomeLabel: 'Verification failed', submissionOutcome: 'checks_failed' },
    { purpose: 'fix', outcome: 'successful', outcomeLabel: 'Successful', submissionOutcome: 'passed' },
  ]);
});

test('the task report follows the latest attempt instead of an earlier passing attempt', () => {
  const task = makeOrchestratorTask();
  const report = { status: 'completed' as const, deviations: [] };
  const first = OrchestratorAttemptSchema.parse({
    taskId: task.id, purpose: 'implementation', attempt: 1, childRunId: '00000000-0000-4000-8000-000000000004',
    work: { kind: 'implementation', planPath: 'plan.md', planHash: 'h', task }, status: 'settled', reservedAtUtc: AT,
    result: { taskId: task.id, purpose: 'implementation', attempt: 1, childRunId: '00000000-0000-4000-8000-000000000004',
      workerStatus: 'completed', workerOutput: 'done', report, outcome: 'passed', submissions: 1, passed: true, checks: [], findings: [], changedPaths: [], changeDigest: null },
  });
  const latest = OrchestratorAttemptSchema.parse({ ...first, attempt: 2, childRunId: '00000000-0000-4000-8000-000000000005',
    work: { ...first.work, task: { ...task } }, status: 'running', result: null });
  const state = makeOrchestratorRunState({ phase: 'executing', plan: makeOrchestratorPlan([task]), tasks: [makeTaskState(task.id, 'running')], attempts: [first, latest] });
  const output = parseJsonText(renderOrchestratorResult(state, Date.parse(AT) + 1_000), z.object({
    tasks: z.array(z.object({ report: z.object({ status: z.string() }).nullable() })),
  }).loose());
  assert.equal(output.tasks[0]?.report, null);
});
