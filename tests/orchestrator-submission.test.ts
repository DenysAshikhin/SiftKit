import assert from 'node:assert/strict';
import test from 'node:test';

import type { OrchestratorCheckResult, OrchestratorHandoffReport, OrchestratorWorkerFinishArgs } from '@siftkit/contracts';
import { HANDOFF_REPORT_MAX_CHARS } from '../src/orchestrator/handoff.ts';
import { WorkerSubmission, type SubmissionHost } from '../src/orchestrator/submission.ts';
import type { WorkerJobSettlement, WorkerVerificationAttempt, WorkerVerificationEvidence } from '../src/repo-search/engine/submission-gate.ts';
import type { WorkspaceChanges } from '../src/orchestrator/workspace.ts';

const CHECK = { kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 } as const;

function checkResult(exitCode: number): OrchestratorCheckResult {
  return { check: CHECK, executed: true, exitCode, timedOut: false, output: exitCode === 0 ? 'ok' : 'FAIL greeting.test.ts',
    digest: exitCode === 0 ? null : 'Digest of the whole output:\nnode:test: FAILED (1 tests, 0 pass, 1 fail)\n✖ greets — tests/greeting.test.ts:3:5' };
}

/** Supplies measured workspace changes; worker checks are recorded explicitly below. */
class ScriptedHost implements SubmissionHost {
  checkRuns = 0;
  digest = 'digest';
  paths: string[];
  private readonly exitCodes: number[];

  constructor(exitCodes: number[], paths = ['src/greeting.ts']) {
    this.exitCodes = exitCodes;
    this.paths = paths;
  }

  nextCheck(): OrchestratorCheckResult {
    this.checkRuns += 1;
    const exitCode = this.exitCodes.shift();
    if (exitCode === undefined) throw new Error('Unscripted check run.');
    return checkResult(exitCode);
  }

  measureChanges(): Promise<WorkspaceChanges> {
    return Promise.resolve({ paths: this.paths, digest: this.digest });
  }
}

class ScriptedEvidence implements WorkerVerificationEvidence {
  requiresApproval(): boolean { return false; }
  private attemptId = 0;
  private result: OrchestratorCheckResult | null = null;
  reviewRuns = 0;

  start(): Promise<WorkerVerificationAttempt> {
    this.attemptId += 1;
    return Promise.resolve({ id: this.attemptId, key: 'scripted' });
  }

  settle(_attempt: WorkerVerificationAttempt, result: WorkerJobSettlement): Promise<void> {
    this.result = { check: CHECK, executed: result.status === 'completed', exitCode: result.exitCode,
      timedOut: result.status === 'timed_out', output: result.output, digest: result.digest };
    return Promise.resolve();
  }

  review(): Promise<OrchestratorCheckResult[]> {
    this.reviewRuns += 1;
    return Promise.resolve(this.result === null ? [] : [this.result]);
  }
}

async function recordCheck(gate: WorkerSubmission, result: OrchestratorCheckResult): Promise<void> {
  const attempt = await gate.workerVerificationEvidence.start(CHECK.command, process.cwd());
  assert.ok(attempt);
  await gate.workerVerificationEvidence.settle(attempt, {
    status: 'completed', exitCode: result.exitCode ?? 1, output: result.output, digest: result.digest,
  });
}

function makeGate(host: ScriptedHost): WorkerSubmission {
  return new WorkerSubmission(host, new ScriptedEvidence());
}

const REPORT: OrchestratorHandoffReport = { status: 'completed', deviations: [] };
const ANSWER = JSON.stringify(REPORT);
const INCOMPLETE: OrchestratorWorkerFinishArgs = { status: 'incomplete', deviations: [],
  blocker: 'The dependency is unavailable.', tried: 'Ran the declared check and inspected the error.', remaining: 'Retry after the dependency is restored.' };

test('a valid report whose checks pass is accepted once, with the measured facts recorded', async () => {
  const host = new ScriptedHost([0]);
  const gate = makeGate(host);
  await recordCheck(gate, host.nextCheck());
  const verdict = await gate.review(ANSWER);
  assert.equal(verdict.kind, 'accept');
  assert.deepEqual(gate.record(), { report: REPORT, outcome: 'passed', submissions: 1, checks: [checkResult(0)],
    changes: { paths: ['src/greeting.ts'], digest: 'digest' }, findings: [] });
});

test('failing checks return their real output to the same child until the resubmits run out', async () => {
  const host = new ScriptedHost([1, 1, 1]);
  const gate = makeGate(host);
  for (const submitted of [1, 2]) {
    await recordCheck(gate, host.nextCheck());
    const verdict = await gate.review(ANSWER);
    assert.equal(verdict.kind, 'reject');
    assert.match(verdict.kind === 'reject' ? verdict.message : '', new RegExp(`submission ${submitted} of 3[\\s\\S]*Output of [^\\n]*\\n`
      + 'Digest of the whole output:\\nnode:test: FAILED \\(1 tests, 0 pass, 1 fail\\)\\n✖ greets — tests/greeting\\.test\\.ts:3:5\\nFAIL greeting\\.test\\.ts', 'u'));
  }
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(ANSWER)).kind, 'accept');
  assert.equal(gate.record()?.outcome, 'checks_failed');
  assert.equal(gate.record()?.submissions, 3);
  assert.equal(host.checkRuns, 3);
});

test('writePaths are guidance: a change to an unplanned file passes with its checks and is left to the orchestrator', async () => {
  const host = new ScriptedHost([0], ['src/greeting.ts', 'src/app.ts']);
  const gate = makeGate(host);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(ANSWER)).kind, 'accept');
  assert.equal(gate.record()?.outcome, 'passed');
  assert.deepEqual(gate.record()?.changes.paths, ['src/greeting.ts', 'src/app.ts']);
  assert.deepEqual(gate.record()?.findings, []);
});

test('a malformed native finish is rejected without spending a submission', async () => {
  const host = new ScriptedHost([]);
  const gate = makeGate(host);
  for (const answer of [JSON.stringify({ kind: 'task-report', id: 'greeting' }), 'still not json']) {
    const verdict = await gate.review(answer);
    assert.equal(verdict.kind, 'reject');
  }
  assert.equal(gate.record(), null);
  assert.equal(host.checkRuns, 0);
});

test('an incomplete finish is accepted immediately and never passes even when checks fail', async () => {
  const host = new ScriptedHost([1]);
  const gate = makeGate(host);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(JSON.stringify(INCOMPLETE))).kind, 'accept');
  assert.equal(gate.record()?.outcome, 'incomplete');
  assert.deepEqual(gate.record()?.report, INCOMPLETE);
  assert.equal(gate.record()?.submissions, 1);
  assert.equal(gate.record()?.checks[0]?.exitCode, 1);
  assert.ok(gate.record()?.findings.some((finding) => finding.includes('exited 1')));
});

test('a valid report over the target is accepted once and records the overrun', async () => {
  const host = new ScriptedHost([0]);
  const gate = makeGate(host);
  const deviations = Array.from({ length: 40 }, (_, index) => ({ what: `${index} ${'d'.repeat(200)}`, why: 'w'.repeat(20) }));
  const long = JSON.stringify({ ...REPORT, deviations });
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(long)).kind, 'accept');
  const record = gate.record();
  assert.equal(record?.outcome, 'passed', 'the length note does not fail the attempt');
  assert.equal(record?.report?.deviations.length, 40);
  assert.match(record?.findings.join('\n') ?? '', new RegExp(`ran ${long.length - HANDOFF_REPORT_MAX_CHARS} characters over the ${HANDOFF_REPORT_MAX_CHARS} target`, 'u'));
  assert.equal(host.checkRuns, 1);
});

test('only the whole report is limited: a long field in a report under the limit is accepted', async () => {
  const host = new ScriptedHost([0]);
  const gate = makeGate(host);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(JSON.stringify({ ...REPORT, deviations: [{ what: 'u'.repeat(2_000), why: 'w' }] }))).kind, 'accept');
  assert.equal(gate.record()?.outcome, 'passed');
});

test('a malformed finish after a judged submission does not erase its evidence', async () => {
  const host = new ScriptedHost([1]);
  const gate = makeGate(host);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(ANSWER)).kind, 'reject');
  host.digest = 'edited-after-checks';
  for (const answer of ['a', 'b', 'c']) assert.equal((await gate.review(answer)).kind, 'reject');
  const record = gate.record();
  assert.equal(record?.outcome, 'checks_failed');
  assert.deepEqual(record?.report, REPORT);
  assert.deepEqual(record?.checks, [checkResult(1)]);
  assert.equal(record?.changes.digest, 'digest');
  const findings = record?.findings.join('\n') ?? '';
  assert.doesNotMatch(findings, /later reports were unusable/iu);
});

test('settling an accepted report reuses the verified snapshot', async () => {
  const host = new ScriptedHost([0]);
  const evidence = new ScriptedEvidence();
  const gate = new WorkerSubmission(host, evidence);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(ANSWER)).kind, 'accept');
  assert.equal(await gate.settle(), gate.record());
  assert.equal(evidence.reviewRuns, 1);
});

test('settlement preserves the last rejected report but refreshes checks and workspace changes', async () => {
  const host = new ScriptedHost([1]);
  const evidence = new ScriptedEvidence();
  const gate = new WorkerSubmission(host, evidence);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(ANSWER)).kind, 'reject');
  assert.equal((await gate.review('not a report')).kind, 'reject');
  host.digest = 'edited-after-checks';
  host.paths = ['src/greeting.ts', 'src/other.ts'];

  const settled = await gate.settle();

  assert.deepEqual(settled.report, REPORT);
  assert.equal(settled.outcome, 'checks_failed');
  assert.deepEqual(settled.checks, [checkResult(1)]);
  assert.deepEqual(settled.changes, { paths: ['src/greeting.ts', 'src/other.ts'], digest: 'edited-after-checks' });
  assert.equal(evidence.reviewRuns, 2);
});

test('settlement records an invalid finish and failed checks without inventing a report', async () => {
  const host = new ScriptedHost([1]);
  const evidence = new ScriptedEvidence();
  const gate = new WorkerSubmission(host, evidence);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review('not a report')).kind, 'reject');
  host.digest = 'latest';

  const settled = await gate.settle();

  assert.equal(settled.report, null);
  assert.equal(settled.outcome, 'report_invalid');
  assert.deepEqual(settled.checks, [checkResult(1)]);
  assert.equal(settled.changes.digest, 'latest');
  assert.equal(evidence.reviewRuns, 1);
});

test('settlement never reports passed when the last valid finish was rejected', async () => {
  const host = new ScriptedHost([1]);
  const evidence = new ScriptedEvidence();
  const gate = new WorkerSubmission(host, evidence);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(ANSWER)).kind, 'reject');

  const settled = await gate.settle();

  assert.notEqual(settled.outcome, 'passed');
});
