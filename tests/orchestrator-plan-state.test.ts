import assert from 'node:assert/strict';
import test from 'node:test';

import { OrchestratorAttemptSchema, type OrchestratorAttempt, type OrchestratorTask, type OrchestratorTaskStatus } from '@siftkit/contracts';
import { activeApproach, applyPlan, changeApproach, finishProblem, type PlanState, type PlanTransition } from '../src/orchestrator/plan-state.ts';
import { makeOrchestratorTask, planArgs, taskArgs } from './helpers/orchestrator-plan.ts';

const AT = '2026-11-21T10:00:00.000Z';
const LATER = '2026-11-21T11:00:00.000Z';
const A = makeOrchestratorTask({ id: 'a', title: 'Task A' });
const B = makeOrchestratorTask({ id: 'b', title: 'Task B', dependsOn: ['a'] });
const EMPTY: PlanState = { plan: null, tasks: [], approaches: [], retiredTasks: [] };

function attempt(task: OrchestratorTask, number = 1): OrchestratorAttempt {
  return OrchestratorAttemptSchema.parse({
    taskId: task.id, purpose: 'implementation', attempt: number, childRunId: `00000000-0000-4000-8000-00000000000${number}`,
    status: 'settled', result: null, reservedAtUtc: AT,
    work: { kind: 'implementation', planPath: 'plan.md', planHash: 'h', task },
  });
}

function applied(transition: PlanTransition): PlanState {
  assert.ok(transition.ok, transition.ok ? '' : transition.problems.join(' '));
  return transition.next;
}

function planned(): PlanState {
  return applied(applyPlan(EMPTY, { ...planArgs({
    goal: 'Exercise the orchestrator.', constraints: [], tasks: [A, B],
    finalVerification: [{ kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 }],
  }), retire: [] }, [], AT, null));
}

function withStatus(state: PlanState, taskId: string, status: OrchestratorTaskStatus): PlanState {
  return { ...state, tasks: state.tasks.map((task) => (task.taskId === taskId ? { ...task, status } : task)) };
}

test('a first submission requires a goal but can remain a draft', () => {
  assert.deepEqual(applyPlan(EMPTY, { tasks: [taskArgs(A)], retire: [] }, [], AT, null),
    { ok: false, problems: ["A new plan requires the 'goal' field."] });
  const draft = applied(applyPlan(EMPTY, { goal: 'Draft', tasks: [], retire: [] }, [], AT, null));
  assert.deepEqual(draft.plan, { goal: 'Draft', constraints: [], tasks: [], finalVerification: [] });
  assert.equal(finishProblem(draft), 'The plan has no final verification checks: add at least one check with plan.');
});

test('new tasks infer the sole worker and normalize checks only during the transition', () => {
  const { workerPresetId: _workerPresetId, ...withoutWorker } = taskArgs(A);
  const state = applied(applyPlan(EMPTY, {
    goal: 'Build it.', tasks: [withoutWorker], finalVerification: [' npm test '], retire: [],
  }, [], AT, 'repo-agent'));
  assert.equal(state.plan?.tasks[0]?.workerPresetId, 'repo-agent');
  assert.deepEqual(state.plan?.finalVerification, [{ kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 }]);
});

test('task upserts preserve omitted fields and reject a no-op patch', () => {
  const state = applied(applyPlan(planned(), { tasks: [{ id: 'a', title: 'Renamed' }], retire: [] }, [], LATER, null));
  assert.deepEqual(state.plan?.tasks.map((task) => [task.id, task.title, task.dependsOn]), [['a', 'Renamed', []], ['b', 'Task B', ['a']]]);
  assert.deepEqual(applyPlan(planned(), { tasks: [{ id: 'a' }], retire: [] }, [], LATER, null),
    { ok: false, problems: ["Task 'a' has no fields to apply."] });
});

test('invalid inserts, duplicate ids, and task-retire conflicts are rejected atomically', () => {
  const { workerPresetId: _workerPresetId, ...withoutWorker } = taskArgs(A);
  const missing = { ...withoutWorker, id: 'new-task', writePaths: undefined };
  const invalid = applyPlan(planned(), { tasks: [missing], retire: [] }, [], LATER, null);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.problems.join(' '), /writePaths/u);
  assert.equal(applyPlan(planned(), { tasks: [taskArgs(A), { id: 'a', title: 'Again' }], retire: [] }, [], LATER, null).ok, false);
  const conflict = applyPlan(planned(), { tasks: [{ id: 'a', title: 'Again' }], retire: [{ taskId: 'a', reason: 'Done.' }] }, [], LATER, null);
  assert.equal(conflict.ok, false);
  assert.deepEqual(planned().plan?.tasks.map((task) => task.id), ['a', 'b']);
});

test('retiring a dependency requires the dependent patch or retirement and records work that ran', () => {
  const failed = withStatus(planned(), 'a', 'failed');
  const blocked = applyPlan(failed, { tasks: [], retire: [{ taskId: 'a', reason: 'Wrong file.' }] }, [attempt(A)], LATER, null);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.match(blocked.problems.join(' '), /depends on a/u);
  const replacement = makeOrchestratorTask({ id: 'a-2', title: 'Task A again' });
  const state = applied(applyPlan(failed, {
    tasks: [{ id: 'b', dependsOn: ['a-2'] }, taskArgs(replacement)],
    retire: [{ taskId: 'a', reason: 'Wrong file.' }],
  }, [attempt(A)], LATER, null));
  assert.deepEqual(state.plan?.tasks.map((task) => [task.id, task.dependsOn]), [['b', ['a-2']], ['a-2', []]]);
  const reused = applyPlan(state, { tasks: [taskArgs(A)], retire: [] }, [attempt(A)], LATER, null);
  assert.deepEqual(reused, { ok: false, problems: ["Task id 'a' was already used in this run; give the new task a new id."] });
  const dropped = applied(applyPlan(planned(), { tasks: [], retire: [{ taskId: 'b', reason: 'Not needed.' }] }, [], LATER, null));
  assert.deepEqual(dropped.retiredTasks, []);
  assert.deepEqual(state.retiredTasks.map((task) => [task.taskId, task.status, task.reason]), [['a', 'failed', 'Wrong file.']]);
});

test('the first plan opens approach 1 and adds tasks to it without resetting the approach', () => {
  const state = planned();
  assert.deepEqual(state.approaches, [{ number: 1, title: 'Initial plan', startedAtUtc: AT, outcome: null }]);
  assert.deepEqual(state.tasks, [
    { taskId: 'a', status: 'pending', review: null, approach: 1 }, { taskId: 'b', status: 'pending', review: null, approach: 1 }]);
  assert.equal(activeApproach(state)?.number, 1);
  assert.equal(activeApproach(EMPTY), null);
  const next = applied(applyPlan(state, { tasks: [taskArgs(makeOrchestratorTask({ id: 'c' }))], retire: [] }, [], LATER, null));
  assert.deepEqual(next.tasks.at(-1), { taskId: 'c', status: 'pending', review: null, approach: 1 });
});

test('keeping an approach closes its completed tasks and carries the rest into the next one', () => {
  const state = applied(changeApproach(withStatus(planned(), 'a', 'completed'),
    { lesson: 'A works; B needs another design.', rollback: false, title: 'Second design' }, [attempt(A)], LATER));
  assert.deepEqual(state.approaches, [
    { number: 1, title: 'Initial plan', startedAtUtc: AT,
      outcome: { kind: 'kept', lesson: 'A works; B needs another design.', endedAtUtc: LATER } },
    { number: 2, title: 'Second design', startedAtUtc: LATER, outcome: null }]);
  assert.deepEqual(state.tasks.map((task) => [task.taskId, task.status, task.approach]), [['a', 'completed', 1], ['b', 'pending', 2]]);
  assert.deepEqual([state.plan?.tasks.length, state.retiredTasks], [2, []]);
  assert.deepEqual(applyPlan(state, { tasks: [{ id: 'a', title: 'x' }], retire: [] }, [attempt(A)], LATER, null),
    { ok: false, problems: ["Task 'a' was completed in approach 1, which has ended; it can no longer change. Add a task instead."] });
});

test('rolling back an approach drops all its tasks, records those that ran with the lesson, and keeps earlier approaches', () => {
  const kept = applied(changeApproach(withStatus(planned(), 'a', 'completed'),
    { lesson: 'A works.', rollback: false, title: 'Second' }, [attempt(A)], LATER));
  const second = applied(applyPlan(kept, { tasks: [taskArgs(makeOrchestratorTask({ id: 'c' }))], retire: [] }, [attempt(A)], LATER, null));
  const state = applied(changeApproach(withStatus(second, 'b', 'failed'),
    { lesson: 'B cannot work this way.', rollback: true, title: 'Third' }, [attempt(A), attempt(B, 2)], LATER));
  assert.deepEqual(state.plan?.tasks.map((task) => task.id), ['a']);
  assert.deepEqual(state.tasks.map((task) => [task.taskId, task.approach]), [['a', 1]]);
  assert.deepEqual(state.retiredTasks,
    [{ taskId: 'b', title: 'Task B', approach: 2, status: 'failed', reason: 'B cannot work this way.', retiredAtUtc: LATER }]);
  assert.deepEqual(state.approaches.map((approach) => [approach.number, approach.outcome?.kind ?? 'active']),
    [[1, 'kept'], [2, 'rolled_back'], [3, 'active']]);
  assert.deepEqual(changeApproach(EMPTY, { lesson: 'x', rollback: true, title: 'y' }, [], LATER),
    { ok: false, problems: ['Save a plan first with plan.'] });
});

test('a finish needs a plan, at least one task, and every task complete', () => {
  assert.equal(finishProblem(EMPTY), 'No plan is saved; there is nothing to finish.');
  const state = withStatus(planned(), 'a', 'completed');
  assert.equal(finishProblem(withStatus(state, 'b', 'failed')),
    'Not every task is complete: b (failed). Retire a task that cannot be completed with plan and add its replacement.');
  assert.equal(finishProblem(withStatus(state, 'b', 'completed')), null);
  const emptied = applied(changeApproach(planned(), { lesson: 'Nothing held.', rollback: true, title: 'Again' }, [], LATER));
  assert.equal(finishProblem(emptied), 'The plan has no tasks: add the next tasks with plan.');
});

test('finish requires tasks, final checks, and completed task states', () => {
  const draft = applied(applyPlan(EMPTY, { goal: 'Draft', tasks: [], finalVerification: ['npm test'], retire: [] }, [], AT, null));
  assert.equal(finishProblem(draft), 'The plan has no tasks: add the next tasks with plan.');
  const complete = withStatus(withStatus(planned(), 'a', 'completed'), 'b', 'completed');
  assert.equal(finishProblem(complete), null);
  const noChecks = { ...complete, plan: complete.plan === null ? null : { ...complete.plan, finalVerification: [] } };
  assert.equal(finishProblem(noChecks), 'The plan has no final verification checks: add at least one check with plan.');
});
