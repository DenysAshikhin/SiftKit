import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { runAgentCommand } from '../../src/repo-search/engine/agent-command.ts';
import { BackgroundJobs, BackgroundJobSlots, type JobReply } from '../../src/repo-search/engine/background-jobs.ts';
import type { DisplaySelection } from '../../src/repo-search/engine/shell-command-policy.ts';
import type { WorkerJobSettlement, WorkerVerificationEvidence } from '../../src/repo-search/engine/submission-gate.ts';
import { agentProcessMarker, countMarkedProcesses, killMarkedProcesses, leaveProcessesCommand } from '../helpers/agent-processes.ts';

const TIMEOUT_MS = 60_000;

function makeJobs(t: TestContext, slots = new BackgroundJobSlots()): BackgroundJobs {
  const jobs = new BackgroundJobs(slots);
  t.after(() => jobs.dispose());
  return jobs;
}

function start(jobs: BackgroundJobs, command: string, timeoutMs = TIMEOUT_MS, selection?: DisplaySelection): Promise<JobReply> {
  return jobs.start(input(command, timeoutMs, selection));
}

function input(command: string, timeoutMs = TIMEOUT_MS, selection?: DisplaySelection) {
  return { command, cwd: process.cwd(), timeoutMs, env: {}, ...(selection === undefined ? {} : { selection }) };
}

function outputOf(reply: JobReply): string {
  assert.ok(reply.ok, reply.ok ? '' : reply.reason);
  return reply.output;
}

function refusalOf(reply: JobReply): string {
  assert.ok(!reply.ok);
  return reply.reason;
}

test('a job gives the result its command gives in the foreground', async (t) => {
  const command = 'echo one; echo two; exit 3';
  const foreground = await runAgentCommand(command, { cwd: process.cwd(), timeoutMs: TIMEOUT_MS });
  const jobs = makeJobs(t);
  assert.match(outputOf(await start(jobs, command)), /Started background job j1/u);
  const reply = await jobs.wait('j1', TIMEOUT_MS, undefined);
  assert.ok(reply.ok);
  assert.equal(reply.exitCode, foreground.exitCode);
  assert.match(reply.output, /one\r?\ntwo\n\[job j1 exited 3 after \d+ s\]$/u);
  assert.equal(outputOf(jobs.output('j1')), reply.output, 'the result can be read again');
});

test('run returns a quick result with its job identity and does not notify twice', async (t) => {
  const jobs = makeJobs(t);
  const reply = await jobs.run(input('echo quick'), undefined);
  assert.ok(reply.ok);
  assert.equal(reply.jobId, 'j1');
  assert.equal(reply.completed, true);
  assert.equal(reply.exitCode, 0);
  assert.match(reply.output, /quick\r?\n\[job j1 exited 0 after \d+ s\]$/u);
  assert.deepEqual(jobs.takeCompletions(), []);
  assert.equal(outputOf(jobs.output('j1')), reply.output);
});

test('a quick selected result keeps the exit status while job output retains the original capture', async (t) => {
  const jobs = makeJobs(t);
  const reply = await jobs.run(input("printf 'first\\nsecond\\nthird\\n'; exit 3", TIMEOUT_MS, { kind: 'head', count: 1 }), undefined);
  assert.ok(reply.ok);
  assert.equal(reply.exitCode, 3);
  assert.match(reply.output, /^first\n\[job j1 exited 3 after \d+ s\]$/u);
  assert.doesNotMatch(reply.output, /second|third/u);
  const original = jobs.output('j1');
  assert.ok(original.ok);
  assert.match(original.output, /first\r?\nsecond\r?\nthird/u);
  assert.equal(original.exitCode, 3);
});

test('a selected wait result keeps the original exit status after a short wait promotes the job', async (t) => {
  const jobs = makeJobs(t);
  const started = await jobs.run(input("printf 'first\\nsecond\\n'; sleep 4; exit 5", TIMEOUT_MS, { kind: 'range', first: 1, last: 1 }), undefined);
  assert.ok(started.ok);
  assert.equal(started.completed, false);
  assert.equal(started.exitCode, 0);
  const reply = await jobs.wait('j1', TIMEOUT_MS, undefined);
  assert.ok(reply.ok);
  assert.equal(reply.exitCode, 5);
  assert.match(reply.output, /^first\n\[job j1 exited 5 after \d+ s\]$/u);
  assert.doesNotMatch(reply.output, /second/u);
});

test('automatic completion uses selected output but keeps the actual exit status and digest', async (t) => {
  const jobs = makeJobs(t);
  const started = await start(jobs, "printf 'first\\nsecond\\n'; exit 7", TIMEOUT_MS, { kind: 'head', count: 1 });
  assert.ok(started.ok);
  let notifications: string[] = [];
  for (let tries = 0; tries < 40 && notifications.length === 0; tries += 1) {
    await delay(100);
    notifications = jobs.takeCompletions();
  }
  assert.equal(notifications.length, 1);
  assert.match(notifications[0] ?? '', /Output:\s*first/u);
  assert.doesNotMatch(notifications[0]?.split('\nOutput:\n')[1] ?? '', /second/u);
  assert.match(notifications[0] ?? '', /exit 7/u);
  const reply = await jobs.wait('j1', TIMEOUT_MS, undefined);
  assert.ok(reply.ok);
  assert.equal(reply.exitCode, 7);
  assert.match(reply.output, /^first\n\[job j1 exited 7 after \d+ s\]$/u);
});

test('selection does not change the full-output digest or verification evidence', async (t) => {
  const settlements: WorkerJobSettlement[] = [];
  const evidence: WorkerVerificationEvidence = {
    requiresApproval: () => false,
    start: async () => ({ id: 1, key: 'check-1' }),
    settle: async (_attempt, result) => { settlements.push(result); },
    review: async () => [],
  };
  const jobs = new BackgroundJobs(new BackgroundJobSlots(), evidence);
  t.after(() => jobs.dispose());
  const reply = await jobs.run(input("cat 'tests/fixtures/output-digest/pytest/fail.txt'; exit 1", TIMEOUT_MS, { kind: 'head', count: 1 }), undefined);
  assert.ok(reply.ok);
  assert.equal(reply.exitCode, 1);
  assert.match(reply.digest ?? '', /pytest: FAILED/u);
  assert.doesNotMatch(reply.output, /short test summary info/u);
  assert.equal(settlements.length, 1);
  assert.match(settlements[0]?.output ?? '', /short test summary info/u);
  assert.match(settlements[0]?.digest ?? '', /pytest: FAILED/u);
});

test('a selection warns when the capture window omits requested lines', async (t) => {
  const jobs = makeJobs(t);
  const command = `node -e "for (let i = 0; i < 2000; i++) console.log('x'.repeat(10000))"`;
  const reply = await jobs.run(input(command, TIMEOUT_MS, { kind: 'head', count: 1000 }), undefined);
  assert.ok(reply.ok);
  assert.equal(reply.exitCode, 0);
  assert.match(reply.output, /capture window omitted bytes/u);
  const original = jobs.output('j1');
  assert.ok(original.ok);
  assert.doesNotMatch(original.output, /capture window omitted bytes/u);
});

test('run returns a still-running job after its short wait', async (t) => {
  const jobs = makeJobs(t);
  const startedAt = Date.now();
  const reply = await jobs.run(input('echo started; sleep 60'), undefined);
  assert.ok(reply.ok);
  assert.equal(reply.jobId, 'j1');
  assert.equal(reply.completed, false);
  assert.match(reply.output, /started/u);
  assert.ok(Date.now() - startedAt >= 1_900);
  assert.deepEqual(jobs.takeCompletions(), []);
  assert.match(outputOf(await jobs.stop('j1')), /stopped/u);
});

test('explicit background startup remains immediate and completion notification is exactly once', async (t) => {
  const jobs = makeJobs(t);
  const reply = await start(jobs, 'echo background; exit 7');
  assert.ok(reply.ok);
  assert.equal(reply.jobId, 'j1');
  assert.equal(reply.completed, false);
  let notifications: string[] = [];
  for (let tries = 0; tries < 40 && notifications.length === 0; tries += 1) {
    await delay(100);
    notifications = jobs.takeCompletions();
  }
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /j1/);
  assert.match(notifications[0], /echo background; exit 7/u);
  assert.match(notifications[0], /exit 7/u);
  assert.deepEqual(jobs.takeCompletions(), []);
  assert.match(outputOf(jobs.output('j1')), /background/u);
});

async function accumulateCompletions(jobs: BackgroundJobs, count: number): Promise<void> {
  for (let index = 1; index <= count; index += 1) {
    outputOf(await start(jobs, `echo completion${index}`));
    const deadline = Date.now() + TIMEOUT_MS;
    while (jobs.running().length > 0 && Date.now() < deadline) await delay(50);
    assert.equal(jobs.running().length, 0);
  }
}

test('an unread completion backlog is bounded until notifications are consumed', async (t) => {
  const jobs = makeJobs(t);
  await accumulateCompletions(jobs, 8);
  const refused = await start(jobs, 'echo not-started');
  assert.match(refusalOf(refused), /awaiting notification/u);
  const notifications = jobs.takeCompletions();
  assert.equal(notifications.length, 8);
  assert.match(notifications[0] ?? '', /j1/u);
  assert.match(notifications[7] ?? '', /j8/u);
  assert.match(outputOf(await start(jobs, 'echo allowed')), /Started background job/u);
});

test('active jobs reserve space in the unread completion bound', async (t) => {
  const jobs = makeJobs(t);
  await accumulateCompletions(jobs, 7);
  outputOf(await start(jobs, 'sleep 60'));
  assert.match(refusalOf(await start(jobs, 'echo not-started')), /active jobs/u);
  await jobs.stop('j8');
  assert.equal(jobs.takeCompletions().length, 7);
});

test('an already-aborted run does not start a job', async (t) => {
  const slots = new BackgroundJobSlots();
  const jobs = makeJobs(t, slots);
  const abort = new AbortController();
  abort.abort(new Error('stopped before start'));
  await assert.rejects(jobs.run(input('echo should-not-run'), abort.signal), /stopped before start/u);
  assert.equal(slots.inUse, 0);
  assert.deepEqual(jobs.running(), []);
});

test('a wait that runs out shows the output so far and leaves the job running', async (t) => {
  const jobs = makeJobs(t);
  await start(jobs, 'echo started; sleep 60');
  let text = '';
  for (let tries = 0; tries < 40 && !text.includes('started'); tries += 1) text = outputOf(await jobs.wait('j1', 250, undefined));
  assert.match(text, /started\n\[job j1 running for \d+ s\]$/u);
  assert.equal(outputOf(await jobs.wait('j1', 50, undefined)).includes('running'), true, 'an identical wait is answered again');
  assert.match(outputOf(await jobs.stop('j1')), /\[job j1 stopped after \d+ s\]$/u);
  assert.match(outputOf(await jobs.stop('j1')), /stopped/u, 'stopping a stopped job returns its result');
});

test('a job past its time is killed with everything it started', async (t) => {
  const marker = agentProcessMarker();
  t.after(() => { killMarkedProcesses(marker); });
  const jobs = makeJobs(t);
  await start(jobs, `${leaveProcessesCommand(marker)}; sleep 120`, 6_000);
  const reply = await jobs.wait('j1', TIMEOUT_MS, undefined);
  assert.ok(reply.ok);
  assert.equal(reply.exitCode, 124);
  assert.match(reply.output, /timed out/u);
  await delay(500);
  assert.equal(countMarkedProcesses(marker), 0);
});

test('a run has two jobs, a server four, and a slot comes back only when a job has ended', async (t) => {
  const slots = new BackgroundJobSlots();
  const [first, second, third] = [makeJobs(t, slots), makeJobs(t, slots), makeJobs(t, slots)];
  const sleep = 'sleep 60';
  outputOf(await start(first, sleep));
  outputOf(await start(first, sleep));
  assert.match(refusalOf(await start(first, sleep)), /already has 2 background jobs running \(j1, j2\)/u);
  outputOf(await start(second, sleep));
  outputOf(await start(second, sleep));
  assert.match(refusalOf(await start(third, sleep)), /all 4 background jobs of this server are in use/u);
  await first.stop('j1');
  assert.equal(slots.inUse, 3);
  outputOf(await start(third, sleep));
  await Promise.all([first.dispose(), second.dispose(), third.dispose()]);
  assert.equal(slots.inUse, 0);
});

test('concurrent starts reserve a run slot before awaiting verification', async (t) => {
  const slots = new BackgroundJobSlots();
  const jobs = makeJobs(t, slots);
  const starts = await Promise.all([start(jobs, 'sleep 60'), start(jobs, 'sleep 60'), start(jobs, 'sleep 60')]);
  assert.equal(starts.filter((reply) => reply.ok).length, 2);
  assert.equal(slots.inUse, 2);
});

test('dispose kills every job, ends pending waits, and refuses new work', async (t) => {
  const marker = agentProcessMarker();
  t.after(() => { killMarkedProcesses(marker); });
  const slots = new BackgroundJobSlots();
  const jobs = makeJobs(t, slots);
  await start(jobs, `${leaveProcessesCommand(marker)}; sleep 120`);
  while (countMarkedProcesses(marker) < 2) await delay(100);
  const waiting = jobs.wait('j1', TIMEOUT_MS, undefined);
  await Promise.all([jobs.dispose(), jobs.dispose()]);
  assert.match(outputOf(await waiting), /stopped/u);
  assert.equal(slots.inUse, 0);
  await delay(500);
  assert.equal(countMarkedProcesses(marker), 0);
  assert.match(refusalOf(await start(jobs, 'echo late')), /run is ending/u);
  assert.match(refusalOf(jobs.output('j1')), /no background job "j1"; known jobs: none/u);
});

test('an aborted wait rejects and leaves nothing behind', async (t) => {
  const jobs = makeJobs(t);
  await start(jobs, 'sleep 60');
  const abort = new AbortController();
  const waiting = jobs.wait('j1', TIMEOUT_MS, abort.signal);
  abort.abort(new Error('stopped by user'));
  await assert.rejects(waiting, /stopped by user/u);
  await assert.rejects(jobs.wait('j1', TIMEOUT_MS, abort.signal), /stopped by user/u);
});

test('a result names the files written while the job ran, and only those', async (t) => {
  const jobs = makeJobs(t);
  jobs.noteChangedPath('src/before.ts');
  await start(jobs, 'sleep 1');
  jobs.noteChangedPath('src/during.ts');
  await jobs.wait('j1', TIMEOUT_MS, undefined);
  jobs.noteChangedPath('src/after.ts');
  assert.match(outputOf(jobs.output('j1')), /Files this run wrote while it ran: src\/during\.ts\n/u);
});

test('only the last eight results are kept, including late completions of older jobs', async (t) => {
  const jobs = makeJobs(t);
  outputOf(await start(jobs, 'sleep 60'));
  for (let index = 2; index <= 10; index += 1) {
    await start(jobs, `echo job${index}`);
    await jobs.wait(`j${index}`, TIMEOUT_MS, undefined);
  }
  await jobs.stop('j1');
  assert.match(outputOf(jobs.output('j1')), /stopped/u);
  assert.match(refusalOf(jobs.output('j2')), /Only the last 8 finished results are kept/u);
  assert.match(refusalOf(jobs.output('j3')), /Only the last 8 finished results are kept/u);
  assert.match(outputOf(jobs.output('j4')), /job4/u);
  assert.equal(outputOf(jobs.list()).split('\n').length, 9);
});
