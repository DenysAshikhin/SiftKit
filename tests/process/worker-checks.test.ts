import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { BackgroundJobs, BackgroundJobSlots } from '../../src/repo-search/engine/background-jobs.ts';
import { WorkerSubmission } from '../../src/orchestrator/submission.ts';
import { WorkerChecks } from '../../src/orchestrator/worker-checks.ts';
import { createManagedTempDir } from '../helpers/temp-dirs.ts';

const CHECK = { kind: 'command', command: 'echo evidence', cwd: '.', expectedExitCode: 0 } as const;
const REPORT = JSON.stringify({ status: 'completed', deviations: [] });

function makeRepository(): string {
  const root = createManagedTempDir('siftkit-worker-checks-');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'tracked.ts'), 'export const tracked = true;\n');
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', 'initial'], { cwd: root });
  return root;
}

test('interactive review covers only the declared command in the declared directory', () => {
  const root = makeRepository();
  const checks = [{ ...CHECK, cwd: 'src' }];
  const interactive = new WorkerChecks(root, checks, 'interactive');
  assert.ok(interactive.requiresApproval(CHECK.command, './src'));
  assert.equal(interactive.requiresApproval(CHECK.command, '.'), false);
  assert.equal(interactive.requiresApproval('echo other', 'src'), false);
  assert.equal(new WorkerChecks(root, checks, 'auto').requiresApproval(CHECK.command, 'src'), false);
});

test('a declared display filter still requires approval and evidence for the underlying check', async () => {
  const root = makeRepository();
  const check = { ...CHECK, command: 'npm test 2>&1 | tail -40' };
  const checks = new WorkerChecks(root, [check], 'interactive');
  assert.ok(checks.requiresApproval('npm test', '.'));
  const attempt = await checks.start('npm test', root);
  assert.ok(attempt);
  await checks.settle(attempt, { status: 'completed', exitCode: 1, digest: 'failed', output: 'failed before the tail' });
  const [result] = await checks.review();
  assert.deepEqual(result?.check, check);
  assert.equal(result.exitCode, 1);
  assert.equal(result.output, 'failed before the tail');
});

test('worker submission accepts a declared command from settled background evidence without rerunning checks', async (t) => {
  const root = makeRepository();
  let measured = 0;
  const gate = new WorkerSubmission({
    measureChanges: async () => {
      measured += 1;
      return { paths: [], digest: null };
    },
  }, new WorkerChecks(root, [CHECK], 'off'));
  const jobs = new BackgroundJobs(new BackgroundJobSlots(), gate.workerVerificationEvidence);
  t.after(() => jobs.dispose());

  const started = await jobs.run({ command: CHECK.command, cwd: root, timeoutMs: 60_000, env: {} }, undefined);
  assert.equal(started.ok, true);
  const verdict = await gate.review(REPORT);

  assert.equal(verdict.kind, 'accept');
  assert.equal(measured, 1);
  assert.equal(gate.record()?.checks[0]?.exitCode, 0);
  assert.equal(gate.record()?.checks[0]?.output.includes('evidence'), true);
});

test('a check stores only its bounded tail while the job retains more detail', async (t) => {
  const root = makeRepository();
  const command = `node -e 'console.log("start" + "x".repeat(60000) + "end")'`;
  const gate = new WorkerSubmission({ measureChanges: async () => ({ paths: [], digest: null }) }, new WorkerChecks(root, [{ ...CHECK, command }], 'off'));
  const jobs = new BackgroundJobs(new BackgroundJobSlots(), gate.workerVerificationEvidence);
  t.after(() => jobs.dispose());
  const reply = await jobs.run({ command, cwd: root, timeoutMs: 60_000, env: {} }, undefined);
  assert.ok(reply.ok && reply.jobId);
  const result = await jobs.wait(reply.jobId, 60_000, undefined);
  assert.ok(result.ok && result.output.startsWith('start'));
  assert.equal((await gate.review(REPORT)).kind, 'accept');
  const stored = gate.record()?.checks[0]?.output;
  assert.ok(stored && stored.length <= 20_000 && stored.trimEnd().endsWith('end'));
});

test('workspace edits after a check make its recorded evidence stale', async (t) => {
  const root = makeRepository();
  const gate = new WorkerSubmission({ measureChanges: async () => ({ paths: [], digest: null }) }, new WorkerChecks(root, [CHECK], 'off'));
  const jobs = new BackgroundJobs(new BackgroundJobSlots(), gate.workerVerificationEvidence);
  t.after(() => jobs.dispose());
  assert.equal((await jobs.run({ command: CHECK.command, cwd: root, timeoutMs: 60_000, env: {} }, undefined)).ok, true);
  writeFileSync(join(root, 'after.txt'), 'changed after the check\n');

  const verdict = await gate.review(REPORT);

  assert.equal(verdict.kind, 'reject');
  assert.match(verdict.kind === 'reject' ? verdict.message : '', /stale: the workspace changed after it finished/u);
  assert.match(verdict.kind === 'reject' ? verdict.message : '', /evidence/u);
});

test('submission requires the right cwd, a finished job and a check on the current workspace', async (t) => {
  const root = makeRepository();
  const command = 'sleep 0.4; echo complete';
  const checks = new WorkerChecks(root, [{ ...CHECK, command, cwd: 'src' }], 'auto');
  const jobs = new BackgroundJobs(new BackgroundJobSlots(), checks);
  t.after(() => jobs.dispose());
  const input = { command, cwd: join(root, 'src'), timeoutMs: 60_000, env: {} };
  await jobs.run({ ...input, cwd: root }, undefined);
  assert.equal((await checks.review())[0]?.executed, false);
  const started = await jobs.start(input);
  assert.ok(started.ok && started.jobId);
  assert.equal((await checks.review())[0]?.executed, false);
  writeFileSync(join(root, 'src', 'tracked.ts'), 'export const tracked = false;\n');
  await jobs.wait(started.jobId, 60_000, undefined);
  assert.match((await checks.review())[0]?.evidenceProblem ?? '', /changed while it ran/u);
  await jobs.run(input, undefined);
  const [valid] = await checks.review();
  assert.ok(valid?.executed);
  assert.equal(valid.exitCode, 0);
  assert.equal(valid.evidenceProblem, undefined);
});

test('stopping a check preserves the observed exit and prevents acceptance', async (t) => {
  const root = makeRepository();
  const command = 'sleep 60';
  const checks = new WorkerChecks(root, [{ ...CHECK, command }], 'off');
  const jobs = new BackgroundJobs(new BackgroundJobSlots(), checks);
  t.after(() => jobs.dispose());
  const started = await jobs.start({ command, cwd: root, timeoutMs: 60_000, env: {} });
  assert.ok(started.ok && started.jobId);
  const stopped = await jobs.stop(started.jobId);
  assert.ok(stopped.ok);
  const gate = new WorkerSubmission({ measureChanges: async () => ({ paths: [], digest: null }) }, checks);
  const verdict = await gate.review(REPORT);
  assert.equal(verdict.kind, 'reject');
  assert.match(verdict.message, /stopped worker evidence/u);
  assert.equal(gate.record()?.checks[0]?.exitCode, stopped.exitCode);
});

test('cancelling during a workspace check prevents process startup and releases its slot', async (t) => {
  const root = makeRepository();
  const slots = new BackgroundJobSlots();
  const jobs = new BackgroundJobs(slots, new WorkerChecks(root, [CHECK], 'off'));
  t.after(() => jobs.dispose());
  const abort = new AbortController();
  const run = jobs.run({ command: CHECK.command, cwd: root, timeoutMs: 60_000, env: {} }, abort.signal);
  abort.abort(new Error('cancelled by user'));
  await assert.rejects(run, /cancelled by user/u);
  assert.equal(slots.inUse, 0);
  assert.equal(jobs.describe(), null);
});

test('an older successful attempt cannot mask a later check stopped with exit zero', async () => {
  const root = makeRepository();
  const checks = new WorkerChecks(root, [CHECK], 'off');
  const first = await checks.start(CHECK.command, root);
  const second = await checks.start(CHECK.command, root);
  assert.ok(first && second);
  await checks.settle(second, { status: 'stopped', exitCode: 0, output: 'interrupted', digest: null });
  await checks.settle(first, { status: 'completed', exitCode: 0, output: 'passed', digest: null });
  const [result] = await checks.review();
  assert.equal(result?.output, 'interrupted');
  assert.match(result.evidenceProblem ?? '', /stopped worker evidence/u);
});
