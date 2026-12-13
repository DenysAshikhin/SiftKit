import assert from 'node:assert/strict';
import test from 'node:test';

import type { OrchestratorCheckResult, OrchestratorHandoffReport } from '@siftkit/contracts';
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

test('an unusable report is sent back without spending a resubmit, and a third one ends the attempt', async () => {
  const host = new ScriptedHost([]);
  const gate = makeGate(host);
  const shape = await gate.review(JSON.stringify({ kind: 'task-report', id: 'greeting' }));
  assert.match(shape.kind === 'reject' ? shape.message : '', /status[\s\S]*Finish with only this JSON[\s\S]*"status":"completed \| incomplete"/u,
    'a shape error names the field and repeats the template');
  const verdict = await gate.review(JSON.stringify({ ...REPORT, status: 'incomplete' }));
  assert.match(verdict.kind === 'reject' ? verdict.message : '', /An incomplete report names what was left undone in deviations/u);
  assert.equal((await gate.review('still not json')).kind, 'accept');
  assert.equal(gate.record()?.outcome, 'report_invalid');
  assert.equal(gate.record()?.report, null);
  assert.equal(host.checkRuns, 0);
});

test('an attempt that ends on unusable reports still records what changed', async () => {
  const gate = makeGate(new ScriptedHost([], ['src/greeting.ts', 'docs/x.md']));
  for (const answer of ['a', 'b']) assert.equal((await gate.review(answer)).kind, 'reject');
  assert.equal((await gate.review('c')).kind, 'accept');
  assert.deepEqual(gate.record()?.changes.paths, ['src/greeting.ts', 'docs/x.md']);
});

test('length overruns spend their own budget, then a well-shaped long report is judged with a note instead of discarded', async () => {
  const host = new ScriptedHost([0]);
  const gate = makeGate(host);
  const deviations = Array.from({ length: 40 }, (_, index) => ({ what: `${index} ${'d'.repeat(200)}`, why: 'w'.repeat(20) }));
  const long = JSON.stringify({ ...REPORT, deviations });
  for (let overrun = 1; overrun <= 2; overrun += 1) {
    const verdict = await gate.review(long);
    assert.match(verdict.kind === 'reject' ? verdict.message : '', new RegExp(`${long.length} characters, `
      + `${long.length - HANDOFF_REPORT_MAX_CHARS} over the ${HANDOFF_REPORT_MAX_CHARS} limit; longest fields: deviations \\(${JSON.stringify(deviations).length}\\)`, 'u'));
  }
  assert.equal((await gate.review('not json')).kind, 'reject', 'shape errors still have their whole budget');
  assert.equal(host.checkRuns, 0);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(long)).kind, 'accept');
  const record = gate.record();
  assert.equal(record?.outcome, 'passed', 'the length note does not fail the attempt');
  assert.equal(record?.report?.deviations.length, 40);
  assert.match(record?.findings.join('\n') ?? '', new RegExp(`ran ${long.length - HANDOFF_REPORT_MAX_CHARS} characters over the ${HANDOFF_REPORT_MAX_CHARS} limit`, 'u'));
  assert.equal(host.checkRuns, 1);
});

test('only the whole report is limited: a long field in a report under the limit is accepted', async () => {
  const host = new ScriptedHost([0]);
  const gate = makeGate(host);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(JSON.stringify({ ...REPORT, deviations: [{ what: 'u'.repeat(2_000), why: 'w' }] }))).kind, 'accept');
  assert.equal(gate.record()?.outcome, 'passed');
});

test('an attempt that ends on unusable reports keeps its last judged submission and flags later edits', async () => {
  const host = new ScriptedHost([1]);
  const gate = makeGate(host);
  await recordCheck(gate, host.nextCheck());
  assert.equal((await gate.review(ANSWER)).kind, 'reject');
  host.digest = 'edited-after-checks';
  for (const answer of ['a', 'b']) assert.equal((await gate.review(answer)).kind, 'reject');
  assert.equal((await gate.review('c')).kind, 'accept');
  const record = gate.record();
  assert.equal(record?.outcome, 'checks_failed');
  assert.deepEqual(record?.report, REPORT);
  assert.deepEqual(record?.checks, [checkResult(1)]);
  assert.equal(record?.changes.digest, 'edited-after-checks');
  const findings = record?.findings.join('\n') ?? '';
  assert.match(findings, /changed after its checks ran/u);
  assert.match(findings, /later reports were unusable/iu);
});
