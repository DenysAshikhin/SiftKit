import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { DEFAULT_ORCHESTRATOR_BUDGET, type OrchestratorChildWork, type OrchestratorStartRequest } from '@siftkit/contracts';
import { applyPlan } from '../src/orchestrator/plan-state.ts';
import { OrchestratorRunStore } from '../src/orchestrator/run-store.ts';
import { closeAllRuntimeDatabases, getRuntimeDatabase } from '../src/state/runtime-db.ts';
import {
  makeOrchestratorPlan, makeOrchestratorRequest, makeOrchestratorTask, makeTaskState, savePlanned, storeTransition, taskArgs,
} from './helpers/orchestrator-plan.ts';
import { seedRunLogThroughput } from './helpers/run-log-throughput.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

function openStore(t: TestContext): { store: OrchestratorRunStore; dbPath: string } {
  const dbPath = path.join(createManagedTempDir('siftkit-orchestrator-store-'), 'runtime.sqlite');
  t.after(() => closeAllRuntimeDatabases());
  return { store: new OrchestratorRunStore(getRuntimeDatabase(dbPath)), dbPath };
}

const REPO = createManagedTempDir('siftkit-orchestrator-store-repo-');

function startRequest(overrides: Partial<OrchestratorStartRequest> = {}): OrchestratorStartRequest {
  return makeOrchestratorRequest({ repoRoot: REPO, ...overrides });
}

const NOW = '2026-11-21T10:00:00.000Z';
const PLAN = makeOrchestratorPlan([makeOrchestratorTask(), makeOrchestratorTask({ id: 'follow-up', dependsOn: ['inspect'] })]);

function work(kind: OrchestratorChildWork['kind'] = 'implementation', taskId = 'inspect'): OrchestratorChildWork {
  const task = PLAN.tasks.find((entry) => entry.id === taskId);
  assert.ok(task);
  return { kind, planPath: 'docs/plan.md', planHash: 'hash-1', task };
}

function planned(store: OrchestratorRunStore, request = startRequest()) {
  const created = store.create(request);
  return savePlanned(store, created, PLAN, 'hash-1');
}

test('the same submission and payload returns the same parent; a different payload is rejected', (t) => {
  const { store } = openStore(t);
  const request = startRequest();
  const first = store.create(request);
  const second = store.create(request);
  assert.equal(second.runId, first.runId);
  assert.equal(second.revision, first.revision);
  assert.throws(() => store.create({ ...request, task: 'Something else.' }), /already used for a different orchestrator request/u);
});

test('two reservations against one revision cannot both succeed', (t) => {
  const { store } = openStore(t);
  const state = planned(store);
  store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.');
  assert.throws(() => store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.'), /stale revision/u);
});

test('each purpose allows two attempts and implementation attempts never consume the correction pool', (t) => {
  const { store } = openStore(t);
  let state = planned(store);
  const firstAttempt = store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.');
  state = store.read(state.runId);
  const secondAttempt = store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.');
  state = store.read(state.runId);
  assert.equal(firstAttempt.attempt, 1);
  assert.equal(secondAttempt.attempt, 2);
  assert.notEqual(firstAttempt.childRunId, secondAttempt.childRunId);
  assert.throws(() => store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.'), /attempt limit/u);

  const firstFix = store.reserveAttempt(state.runId, state.revision, 'inspect', work('fix'), 'The run is under way.');
  state = store.read(state.runId);
  const secondFix = store.reserveAttempt(state.runId, state.revision, 'inspect', work('fix'), 'The run is under way.');
  state = store.read(state.runId);
  assert.deepEqual([firstFix.purpose, firstFix.attempt, secondFix.attempt], ['fix', 1, 2]);
  assert.equal('instruction' in secondFix.work, false);
  assert.throws(() => store.reserveAttempt(state.runId, state.revision, 'inspect', work('fix'), 'The run is under way.'),
    /Task 'inspect' reached the fix attempt limit/u);
});

test('attempt results settle exactly once and must name a reserved child', (t) => {
  const { store } = openStore(t);
  let state = planned(store);
  const attempt = store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.');
  state = store.markAttemptRunning(state.runId, store.read(state.runId).revision, attempt.childRunId);
  const result = { taskId: 'inspect', purpose: 'implementation' as const, attempt: 1, childRunId: attempt.childRunId,
    workerStatus: 'completed' as const, workerOutput: 'done', report: null, outcome: 'passed' as const, submissions: 1,
    passed: true, checks: [], findings: [],
    changedPaths: [], changeDigest: null };
  assert.throws(() => store.recordAttemptResult(state.runId, state.revision, { ...result, handoffFromChildRunId: attempt.childRunId }),
    /does not follow an incomplete worker/u);
  state = store.recordAttemptResult(state.runId, state.revision, result);
  assert.equal(state.attempts[0]?.status, 'settled');
  assert.equal(store.readEvents(state.runId, 0).at(-1)?.message, 'Settled implementation attempt 1: passed.');
  assert.throws(() => store.recordAttemptResult(state.runId, state.revision, result), /already settled/u);
  assert.throws(() => store.recordAttemptResult(state.runId, state.revision, { ...result, childRunId: randomUUID() }),
    /Unknown orchestrator child/u);

  const review = { attempt: 1, purpose: attempt.purpose, verdict: 'fail' as const, criteria: [], findings: [] };
  assert.throws(() => store.recordReview(state.runId, state.revision, attempt.childRunId, { ...review, purpose: 'fix' }, 'reviewing'),
    /does not match/u);
  assert.equal(store.read(state.runId).revision, state.revision);
  state = store.recordReview(state.runId, state.revision, attempt.childRunId, review, 'reviewing');
  assert.deepEqual(state.attempts[0]?.review, review);
  assert.deepEqual(state.tasks.find((task) => task.taskId === 'inspect')?.review, review);
  const fix = store.reserveAttempt(state.runId, state.revision, 'inspect', work('fix'), 'Repair the defect.');
  state = store.read(state.runId);
  assert.throws(() => store.recordReview(state.runId, state.revision, attempt.childRunId, review, 'reviewing'), /does not match/u);
  state = store.recordAttemptResult(state.runId, state.revision, { ...result, purpose: fix.purpose, childRunId: fix.childRunId });
  const accepted = { ...review, purpose: fix.purpose, verdict: 'pass' as const };
  state = store.recordReview(state.runId, state.revision, fix.childRunId, accepted, 'completed');
  assert.deepEqual(store.read(state.runId).attempts.map((entry) => entry.review), [review, accepted]);
  assert.equal(store.readEvents(state.runId, 0).at(-1)?.childRunId, fix.childRunId);
});

test('committed events replay in increasing sequence from any cursor', (t) => {
  const { store } = openStore(t);
  const state = planned(store);
  const attempt = store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.');
  const events = store.readEvents(state.runId, 0);
  assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3]);
  assert.equal(events[2]?.childRunId, attempt.childRunId);
  assert.deepEqual(store.readEvents(state.runId, 2).map((event) => event.sequence), [3]);
});

test('a restart keeps both budgets; interrupted runs reject further changes', (t) => {
  const { store, dbPath } = openStore(t);
  let state = planned(store);
  store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.');
  closeAllRuntimeDatabases();
  const reopened = new OrchestratorRunStore(getRuntimeDatabase(dbPath));
  state = reopened.read(state.runId);
  assert.equal(state.attempts.length, 1);
  assert.deepEqual(reopened.listActive().map((entry) => entry.runId), [state.runId]);
  state = reopened.markInterrupted(state.runId, state.revision, 'Server restarted during the run.');
  assert.equal(state.phase, 'interrupted');
  assert.equal(state.failure?.code, 'interrupted');
  assert.equal(state.attempts.length, 1, 'an uncertain attempt is kept, never redispatched');
  assert.deepEqual(reopened.listActive(), []);
  assert.throws(() => reopened.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.'), /is interrupted/u);
});

test('a first plan starts every task pending, and a revision keeps the state of the tasks it still names', (t) => {
  const { store } = openStore(t);
  let state = planned(store);
  assert.deepEqual(state.tasks, [makeTaskState('inspect'), makeTaskState('follow-up')]);
  state = store.update(state.runId, state.revision, { tasks: state.tasks.map((task) => (task.taskId === 'inspect'
    ? { ...task, status: 'completed' } : task)) }, { message: 'Task inspect: completed.' });
  state = storeTransition(store, state,
    applyPlan(state, { tasks: [taskArgs(makeOrchestratorTask({ id: 'last' }))], retire: [] }, state.attempts, NOW, null), 'hash-2');
  assert.deepEqual(state.tasks.map((task) => [task.taskId, task.status]), [['inspect', 'completed'], ['follow-up', 'pending'], ['last', 'pending']]);
  assert.equal(state.planHash, 'hash-2');
});

test('a plan state that loses a task with attempts is refused; retiring that task keeps it on record', (t) => {
  const { store } = openStore(t);
  let state = planned(store);
  store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.');
  state = store.read(state.runId);
  const { plan } = state;
  assert.ok(plan);
  const lossy = { ...state, plan: { ...plan, tasks: plan.tasks.filter((task) => task.id !== 'inspect') },
    tasks: state.tasks.filter((task) => task.taskId !== 'inspect') };
  assert.throws(() => store.savePlan(state.runId, state.revision, lossy, 'docs/plan.md', 'hash-2'),
    /Plan change would lose task 'inspect', which has attempts/u);
  state = storeTransition(store, state, applyPlan(state, { tasks: [{ id: 'follow-up', dependsOn: [] }],
    retire: [{ taskId: 'inspect', reason: 'Wrong file.' }] }, state.attempts, NOW, null), 'hash-2');
  assert.deepEqual(state.tasks.map((task) => task.taskId), ['follow-up']);
  assert.deepEqual(state.retiredTasks.map((task) => [task.taskId, task.status, task.reason]), [['inspect', 'pending', 'Wrong file.']]);
  assert.equal(state.attempts.length, 1, 'the retired task keeps its attempt');
});

test('a malformed stored row fails loudly instead of reading as a default', (t) => {
  const { store, dbPath } = openStore(t);
  const state = planned(store);
  getRuntimeDatabase(dbPath).prepare('UPDATE orchestrator_runs SET state_json = ? WHERE run_id = ?').run('{"phase":"nope"}', state.runId);
  assert.throws(() => store.read(state.runId));
  assert.throws(() => store.read(randomUUID()), /Unknown orchestrator run/u);
});

test('a stopped run aborts its open tasks and abandons unsettled attempts; untouched tasks stay pending', (t) => {
  const { store } = openStore(t);
  let state = planned(store);
  state = store.update(state.runId, state.revision, { tasks: state.tasks.map((task) => (task.taskId === 'inspect'
    ? { ...task, status: 'running' } : task)) }, { message: 'Task inspect: running.' });
  const attempt = store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.');
  state = store.markAttemptRunning(state.runId, store.read(state.runId).revision, attempt.childRunId);

  const aborted = store.update(state.runId, state.revision, { phase: 'aborted' }, { message: 'Aborted by user.' });

  assert.deepEqual(aborted.tasks.map((task) => [task.taskId, task.status]), [['inspect', 'aborted'], ['follow-up', 'pending']]);
  assert.deepEqual(aborted.attempts.map((entry) => entry.status), ['abandoned']);
});

// An orchestrator session has no chat turns; its speed is its own conversation's and children's inference.
test('a run reports the merged throughput of its own conversation runs and its children, ignoring unrelated runs', (t) => {
  const { store, dbPath } = openStore(t);
  const state = planned(store);
  const parentRunId = randomUUID();
  store.update(state.runId, state.revision, { parentRunIds: [parentRunId] }, { message: 'Parent run recorded.' });
  const attempt = store.reserveAttempt(state.runId, state.revision + 1, 'inspect', work(), 'The run is under way.');
  const database = getRuntimeDatabase(dbPath);
  seedRunLogThroughput(database, parentRunId, [1_000, 1_000], [100, 2_000]);
  seedRunLogThroughput(database, attempt.childRunId, [3_000, 1_000], [300, 2_000]);
  seedRunLogThroughput(database, randomUUID(), [9_000, 1], [9_000, 1]);

  const throughput = store.readThroughput(state.runId);
  assert.equal(throughput.pp.tokenCount, 4_000);
  assert.equal(throughput.pp.durationMs, 2_000);
  assert.equal(throughput.decode.tokenCount, 400);
  assert.equal(throughput.decode.durationMs, 4_000);
});

test('a new run has its budget and no approaches or retired tasks; its first plan opens approach 1 for every task', (t) => {
  const { store } = openStore(t);
  const created = store.create(startRequest());
  assert.deepEqual([created.request.budget, created.approaches, created.retiredTasks], [DEFAULT_ORCHESTRATOR_BUDGET, [], []]);
  const state = savePlanned(store, created, PLAN, 'hash-1');
  assert.deepEqual(state.approaches.map((approach) => [approach.number, approach.title, approach.outcome]), [[1, 'Initial plan', null]]);
  assert.deepEqual(state.tasks.map((task) => task.approach), [1, 1]);
});

test('a reservation past the dispatch budget is refused', (t) => {
  const { store } = openStore(t);
  let state = planned(store, startRequest({ budget: { minutes: 60, dispatches: 1 } }));
  store.reserveAttempt(state.runId, state.revision, 'inspect', work(), 'The run is under way.');
  state = store.read(state.runId);
  assert.throws(() => store.reserveAttempt(state.runId, state.revision, 'follow-up', work('implementation', 'follow-up'), 'The run is under way.'),
    /The run's dispatch budget is spent \(1 of 1\)\./u);
});

test('every reservation records where the run stands, and the newest hundred lines are kept', (t) => {
  const { store } = openStore(t);
  const tasks = Array.from({ length: 26 }, (_, index) => makeOrchestratorTask({ id: `task-${index}` }));
  const created = store.create(startRequest({ budget: { minutes: 10, dispatches: 200 } }));
  assert.deepEqual(created.statusLines, []);
  let state = savePlanned(store, created, makeOrchestratorPlan(tasks), 'hash-1');
  let count = 0;
  for (const task of tasks) {
    for (const kind of ['implementation', 'implementation', 'fix', 'fix'] as const) {
      count += 1;
      if (count > 101) break;
      store.reserveAttempt(state.runId, state.revision, task.id, { kind, planPath: 'docs/plan.md', planHash: 'hash-1', task }, `Line ${count}.`);
      state = store.read(state.runId);
    }
  }
  assert.equal(state.statusLines.length, 100);
  assert.deepEqual([state.statusLines.at(0)?.text, state.statusLines.at(-1)?.text], ['Line 2.', 'Line 101.']);
  assert.equal(state.statusLines.at(-1)?.atUtc, state.attempts.at(-1)?.reservedAtUtc);
});
