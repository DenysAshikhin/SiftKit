import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPlannerJsonSchema } from '../src/planner-protocol/json-schema.ts';

import {
  DEFAULT_ORCHESTRATOR_BUDGET,
  ORCHESTRATOR_MAX_ATTEMPTS,
  ORCHESTRATOR_MAX_BUDGET_MINUTES,
  OPERATION_STREAM_EVENTS,
  ORCHESTRATOR_ACTIVITY_FRAME,
  ORCHESTRATOR_RECENT_TOOL_LIMIT,
  ORCHESTRATOR_STATUS_LINE_MAX_CHARS,
  ORCHESTRATOR_WHY_MAX_CHARS,
  OrchestratorActivitySchema,
  OrchestratorApproachSchema,
  OrchestratorAttemptResultSchema,
  OrchestratorChangeApproachArgsSchema,
  OrchestratorChildActivitySchema,
  OrchestratorPhaseSchema,
  OrchestratorPlanSchema,
  OrchestratorPlanArgsSchema,
  OrchestratorPlanTaskArgsSchema,
  OrchestratorRunCheckArgsSchema,
  OrchestratorTaskStatusSchema,
  OrchestratorScheduleSchema,
  isOrchestratorOpenTaskStatus,
  OrchestratorChildWorkSchema,
  OrchestratorDecideArgsSchema,
  OrchestratorDecideRequestSchema,
  OrchestratorDispatchArgsSchema,
  OrchestratorFinishSchema,
  OrchestratorHandoffReportSchema,
  OrchestratorWorkerFinishArgsSchema,
  OrchestratorFailureSchema,
  OrchestratorPendingApprovalSchema,
  OrchestratorRecordReviewArgsSchema,
  OrchestratorRetiredTaskSchema,
  OrchestratorStartRequestSchema,
  OrchestratorSubmissionOutcomeSchema,
  OrchestratorTaskSchema,
  OrchestratorNewTaskSchema,
  OrchestratorVerificationCheckSchema,
  SiftPresetCollectionSchema,
  orchestratorCheckFailure,
  OrchestratorCheckResultSchema,
  orchestratorAttemptsSpent,
  SiftPresetSchema,
  type OrchestratorVerificationCheck,
} from '@siftkit/contracts';
import { PresetCatalog } from '../src/preset-catalog.ts';
import { makeOrchestratorTask } from './helpers/orchestrator-plan.ts';

test('attempts store the worker loop end reason and leave unavailable history unknown', () => {
  const termination = OrchestratorAttemptResultSchema.pick({ endReason: true });
  assert.deepEqual(termination.parse({ endReason: 'max_turns' }), { endReason: 'max_turns' });
  assert.deepEqual(termination.parse({}), {});
  assert.equal(termination.safeParse({ endReason: 'probably failed' }).success, false);
});


test('the default orchestrator inherits the model', () => {
  const preset = PresetCatalog.createDefault().requireById('orchestrator');
  assert.equal(preset.presetKind, 'orchestrator');
  assert.equal(preset.modelPresetId, null);
  assert.equal(preset.deletable, false);
  assert.equal(preset.builtin, true);
  assert.deepEqual(preset.surfaces, ['cli', 'web']);
});

test('attempts are a fixed policy and concurrency comes from the worker model, so no preset carries orchestrator options', () => {
  assert.equal(ORCHESTRATOR_MAX_ATTEMPTS, 2);
  const catalog = PresetCatalog.createDefault().list();
  assert.doesNotThrow(() => SiftPresetCollectionSchema.parse(catalog));
  for (const preset of catalog) {
    assert.equal(SiftPresetSchema.safeParse({ ...preset, orchestrator: null }).success, false, preset.id);
  }
});

test('every child works one current plan task without a freeform attempt instruction', () => {
  const work = { kind: 'implementation', planPath: 'plan.md', planHash: 'abc', task: makeOrchestratorTask() };
  assert.equal(OrchestratorChildWorkSchema.safeParse(work).success, true);
  assert.equal(OrchestratorChildWorkSchema.safeParse({ ...work, kind: 'fix' }).success, true);
  assert.equal(OrchestratorChildWorkSchema.safeParse({ ...work, kind: 'drift_fix' }).success, false);
  assert.equal(OrchestratorChildWorkSchema.safeParse({ ...work, instruction: 'Implement it.' }).success, false);
  assert.equal(OrchestratorChildWorkSchema.safeParse({ ...work, planPath: undefined }).success, false);
});

test('a handoff report is a status with its deviations, never free text or a kind', () => {
  const report = { status: 'completed', deviations: [{ what: 'Also changed src/b.ts.', why: 'It imports the renamed type.' }] };
  assert.equal(OrchestratorHandoffReportSchema.safeParse(report).success, true);
  assert.equal(OrchestratorHandoffReportSchema.safeParse({ ...report, summary: 'extra' }).success, false);
  assert.equal(OrchestratorHandoffReportSchema.safeParse({ ...report, kind: 'agent' }).success, false);
  assert.equal(OrchestratorHandoffReportSchema.safeParse({ ...report, status: 'done' }).success, false);
  assert.equal(OrchestratorHandoffReportSchema.safeParse({ ...report, deviations: ['Also changed src/b.ts.'] }).success, false);
  assert.equal(OrchestratorHandoffReportSchema.safeParse({ ...report, deviations: [{ what: 'Skipped step 2.', why: ' ' }] }).success, false);
});

test('a native worker finish requires the incomplete handoff details and remains strict', () => {
  const completed = { status: 'completed', deviations: [] };
  const incomplete = { status: 'incomplete', deviations: [], blocker: 'The API is unavailable.',
    tried: 'Ran the integration test and inspected the response.', remaining: 'Retry after the service is restored.' };
  assert.equal(OrchestratorWorkerFinishArgsSchema.safeParse(completed).success, true);
  assert.equal(OrchestratorWorkerFinishArgsSchema.safeParse(incomplete).success, true);
  for (const field of ['blocker', 'tried', 'remaining'] as const) {
    assert.equal(OrchestratorWorkerFinishArgsSchema.safeParse({ ...incomplete, [field]: ' ' }).success, false, field);
    const { [field]: _removed, ...missing } = incomplete;
    assert.equal(OrchestratorWorkerFinishArgsSchema.safeParse(missing).success, false, field);
  }
  assert.equal(OrchestratorWorkerFinishArgsSchema.safeParse({ ...incomplete, extra: true }).success, false);
  assert.equal(OrchestratorHandoffReportSchema.safeParse({ status: 'incomplete', deviations: [] }).success, true,
    'historical reports remain readable');
  assert.equal(OrchestratorSubmissionOutcomeSchema.safeParse('incomplete').success, true);
});

test('a dispatch names one task, with optional purpose and status update', () => {
  const child = { taskId: 'inspect', purpose: 'implementation', update: 'The run is under way.' };
  assert.equal(OrchestratorDispatchArgsSchema.safeParse(child).success, true);
  assert.equal(OrchestratorDispatchArgsSchema.safeParse({ taskId: 'inspect' }).success, true);
  assert.equal(OrchestratorDispatchArgsSchema.safeParse({ ...child, instruction: 'Do it.' }).success, false);
  assert.equal(OrchestratorDispatchArgsSchema.safeParse({ children: [child] }).success, false);
  assert.equal(OrchestratorDispatchArgsSchema.safeParse({ taskId: 'a' }).success, true);
  const review = { taskId: 'inspect', verdict: 'pass', findings: [],
    criteria: [{ index: 0, met: true, evidence: [{ path: 'README.md', line: 2, snippet: 'npm install' }] }] };
  assert.equal(OrchestratorRecordReviewArgsSchema.safeParse(review).success, true);
  assert.equal(OrchestratorRecordReviewArgsSchema.safeParse({ ...review, deviationImpact: 'changed' }).success, false);
  assert.equal(OrchestratorRecordReviewArgsSchema.safeParse({ ...review,
    criteria: [{ index: 0, met: true, evidence: ['README.md:2 install'] }] }).success, false);
  assert.equal(OrchestratorRecordReviewArgsSchema.safeParse({ ...review, verdict: 'pass_with_notes' }).success, false);
});

test('a task names its writePaths, a check fills its obvious defaults, and a partial plan task never gains a default', () => {
  const { writePaths: _omitted, ...unscoped } = makeOrchestratorTask();
  assert.equal(OrchestratorTaskSchema.safeParse(unscoped).success, false, 'every task names its writePaths');
  assert.deepEqual(OrchestratorVerificationCheckSchema.parse({ kind: 'command', command: 'npm test' }),
    { kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 });
  assert.deepEqual(OrchestratorRecordReviewArgsSchema.parse({ taskId: 'inspect', verdict: 'pass',
    criteria: [{ index: 0, met: true, evidence: [{ path: 'README.md', line: 2, snippet: 'npm install' }] }] }).findings, []);
  const updated = OrchestratorPlanTaskArgsSchema.parse({ id: 'inspect', title: 'Renamed' });
  assert.deepEqual(updated, { id: 'inspect', title: 'Renamed' }, 'an update that omits writePaths keeps the task\'s own');
  assert.equal(OrchestratorVerificationCheckSchema.safeParse({ command: 'npm test' }).success, false, 'the check kind is still required');
});

test('the orchestrator finishes completed with a summary or blocked with a reason', () => {
  assert.equal(OrchestratorFinishSchema.safeParse({ status: 'completed', summary: 'Done.' }).success, true);
  assert.equal(OrchestratorFinishSchema.safeParse({ status: 'blocked', reason: 'No plan.' }).success, true);
  assert.equal(OrchestratorFinishSchema.safeParse({ status: 'completed', reason: 'Done.' }).success, false);
  assert.equal(OrchestratorFinishSchema.safeParse({ status: 'failed', reason: 'x' }).success, false);
});

test('a start request needs a task or a plan path and states which session it came from', () => {
  const request = { submissionId: '6f9f2d7c-3b2e-4c0a-9a1f-2d3e4f5a6b7c', sessionId: null, repoRoot: 'C:/repo', presetId: 'orchestrator',
    approval: 'interactive', budget: DEFAULT_ORCHESTRATOR_BUDGET, task: null, planPath: null };
  assert.equal(OrchestratorStartRequestSchema.safeParse(request).success, false);
  assert.equal(OrchestratorStartRequestSchema.safeParse({ ...request, task: 'Do it.' }).success, true);
  assert.equal(OrchestratorStartRequestSchema.safeParse({ ...request, planPath: 'docs/plan.md' }).success, true);
  assert.equal(OrchestratorStartRequestSchema.parse({ ...request, task: 'Do it.', sessionId: RUN_ID }).sessionId, RUN_ID);
  // A start that names no session at all is not a start: 'no session of mine' has to be said out loud.
  assert.equal(OrchestratorStartRequestSchema.safeParse({ ...request, task: 'Do it.', sessionId: undefined }).success, false);
});

const RUN_ID = '6f9f2d7c-3b2e-4c0a-9a1f-2d3e4f5a6b7c';
const APPROVAL_ID = '7a0e3d8c-4c3f-4d1b-8b2a-3e4f5a6b7c8d';

test('a pending approval is either a parked child tool call or one orchestrator check command', () => {
  const child = { kind: 'child', approvalId: APPROVAL_ID, childRunId: RUN_ID, taskId: 'inspect', toolName: 'write',
    command: 'write src/a.ts', reviewPayload: null };
  const check = { kind: 'check', approvalId: APPROVAL_ID, taskId: null, command: 'npm test', cwd: '.' };
  assert.equal(OrchestratorPendingApprovalSchema.safeParse(child).success, true);
  assert.equal(OrchestratorPendingApprovalSchema.safeParse(check).success, true);
  assert.equal(OrchestratorPendingApprovalSchema.safeParse({ ...check, toolName: 'run' }).success, false);
  assert.equal(OrchestratorPendingApprovalSchema.safeParse({ ...child, taskId: null }).success, false);
});

test('a decide request is a repo-agent decision addressed to one run approval', () => {
  const ids = { runId: RUN_ID, approvalId: APPROVAL_ID };
  assert.equal(OrchestratorDecideRequestSchema.safeParse({ ...ids, decision: 'approve' }).success, true);
  assert.equal(OrchestratorDecideRequestSchema.safeParse({ ...ids, decision: 'deny', reason: 'No.' }).success, true);
  assert.equal(OrchestratorDecideRequestSchema.safeParse({ ...ids, decision: 'deny' }).success, false);
  assert.equal(OrchestratorDecideRequestSchema.safeParse({ ...ids, decision: 'abort', reason: 'x' }).success, false);
});

// Audit finding: an approve without a reason was rejected although the harness discards an approve reason.
test('a decide answers approve without a reason, while deny and escalate still require one', () => {
  const base = { approvalId: APPROVAL_ID };
  assert.equal(OrchestratorDecideArgsSchema.safeParse({ ...base, decision: 'approve' }).success, true);
  assert.equal(OrchestratorDecideArgsSchema.safeParse({ ...base, decision: 'approve', reason: 'Inside its scope.' }).success, true,
    'the registry example, which shows a reason even for approve, still validates');
  assert.equal(OrchestratorDecideArgsSchema.safeParse({ ...base, decision: 'deny', reason: 'Out of scope.' }).success, true);
  assert.equal(OrchestratorDecideArgsSchema.safeParse({ ...base, decision: 'escalate', reason: 'Cannot judge it.' }).success, true);
  for (const bad of [
    { ...base, decision: 'deny' }, { ...base, decision: 'escalate' },
    { ...base, decision: 'deny', reason: ' ' }, { ...base, decision: 'approve', reason: ' ' },
    { decision: 'approve' }, { ...base, decision: 'reject', reason: 'x' },
    { ...base, decision: 'approve', extra: true }, { ...base, decision: 'deny', reason: 'No.', extra: true },
  ]) {
    assert.equal(OrchestratorDecideArgsSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test('the decide schema the model sees is one flat object, not a union repeating the approval id', () => {
  const schema = buildPlannerJsonSchema(OrchestratorDecideArgsSchema);
  const rendered = JSON.stringify(schema);

  assert.equal('oneOf' in schema, false);
  assert.equal(schema.type, 'object');
  assert.deepEqual(schema.required, ['approvalId', 'decision']);
  assert.equal(rendered.split('"approvalId"').length - 1, 2, 'approvalId appears once in properties and once in required');
});

test('a check failure explains a failing command and never flags an evidence check', () => {
  const command = { kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 } as const;
  const evidence: OrchestratorVerificationCheck = { kind: 'evidence', instruction: 'Confirm it.', paths: ['README.md'] };
  const result = { executed: true, exitCode: 0, timedOut: false, output: '', digest: null };
  assert.equal(orchestratorCheckFailure({ ...result, check: command }), null);
  const evidenceProblem = 'Check `npm test` is stale after an edit.';
  const stale = OrchestratorCheckResultSchema.parse({ ...result, check: command, evidenceProblem });
  assert.equal(stale.exitCode, 0);
  assert.equal(orchestratorCheckFailure(stale), evidenceProblem);
  assert.equal(orchestratorCheckFailure({ ...result, check: command, exitCode: 1 }), 'Check `npm test` exited 1; expected 0.');
  assert.equal(orchestratorCheckFailure({ ...result, check: command, executed: false, exitCode: null }), 'Check `npm test` never ran.');
  assert.equal(orchestratorCheckFailure({ ...result, check: command, timedOut: true, exitCode: 124 }), 'Check `npm test` timed out.');
  assert.equal(orchestratorCheckFailure({ check: evidence, executed: false, exitCode: null, timedOut: false, output: '', digest: null }), null);
});

test('a stored failure carries one of the known failure codes', () => {
  const failure = { message: 'Stopped.', taskId: null };
  assert.equal(OrchestratorFailureSchema.safeParse({ ...failure, code: 'infrastructure_failed' }).success, true);
  assert.equal(OrchestratorFailureSchema.safeParse({ ...failure, code: 'infrastructure_falied' }).success, false);
  assert.equal(OrchestratorFailureSchema.safeParse({ ...failure, code: 'drift_unresolved' }).success, false);
});

const LIVE_CHILD = {
  childRunId: '00000000-0000-4000-8000-000000000002', taskId: 'greeting',
  waitingForModel: false, turn: 3, maxTurns: 40, promptTokens: 1200, tools: [], updates: [],
};
const LIVE_TOOL = { toolCallId: 't1', turn: 3, activityKind: 'edit', command: 'write src/greeting.ts', status: 'running' };
const SCHEDULE = {
  claims: [{ taskId: 'greeting', modelId: 'exl3-main', contextTokens: 32768 }],
  waits: [{ taskId: 'report', dependencies: ['greeting'] }],
};

test('a live activity snapshot carries the scheduler pass and children with a bounded tool history', () => {
  const activity = OrchestratorActivitySchema.parse({
    runId: LIVE_CHILD.childRunId, schedule: SCHEDULE, parent: null, children: [{ ...LIVE_CHILD, tools: [LIVE_TOOL] }],
  });
  assert.equal(activity.children[0]?.tools[0]?.status, 'running');
  assert.equal(OrchestratorActivitySchema.safeParse({ runId: LIVE_CHILD.childRunId, schedule: null, parent: null, children: [] }).success, true);
  const tooMany = Array.from({ length: ORCHESTRATOR_RECENT_TOOL_LIMIT + 1 }, (_, index) => ({ ...LIVE_TOOL, toolCallId: `t${index}` }));
  assert.equal(OrchestratorChildActivitySchema.safeParse({ ...LIVE_CHILD, tools: tooMany }).success, false);
  assert.equal(OrchestratorChildActivitySchema.safeParse({ ...LIVE_CHILD, extra: true }).success, false);
  assert.equal(OrchestratorChildActivitySchema.safeParse({ ...LIVE_CHILD, maxTurns: null, turn: 0 }).success, true);
});

test('a schedule wait names at least one unmet dependency, and the schedule carries no slots', () => {
  assert.equal(OrchestratorScheduleSchema.safeParse({ ...SCHEDULE, waits: [{ taskId: 'report', dependencies: [] }] }).success, false);
  assert.equal(OrchestratorScheduleSchema.safeParse({ ...SCHEDULE, writerUsed: true }).success, false);
  assert.equal(OrchestratorScheduleSchema.safeParse(SCHEDULE).success, true);
});

test('open task statuses are exactly the statuses of live work', () => {
  const open = OrchestratorTaskStatusSchema.options.filter((status) => isOrchestratorOpenTaskStatus(status));
  assert.deepEqual(open, ['running', 'reviewing']);
});

test('the retired plan validation and drift phases are not run phases', () => {
  for (const phase of ['validating_plan', 'reviewing_drift', 'correcting_drift']) assert.equal(OrchestratorPhaseSchema.safeParse(phase).success, false, phase);
});

test('the orchestrator stream names every frame from the shared contract', () => {
  assert.deepEqual([OPERATION_STREAM_EVENTS.progress, ORCHESTRATOR_ACTIVITY_FRAME, OPERATION_STREAM_EVENTS.result], ['progress', 'activity', 'result']);
});

test('a purpose is spent for a task after two attempts, counted per task and per purpose', () => {
  const attempts = [
    { taskId: 'a', purpose: 'implementation' }, { taskId: 'a', purpose: 'implementation' },
    { taskId: 'a', purpose: 'fix' }, { taskId: 'b', purpose: 'fix' },
  ] as const;
  assert.equal(orchestratorAttemptsSpent(attempts, 'a', 'implementation'), true);
  assert.equal(orchestratorAttemptsSpent(attempts, 'a', 'fix'), false);
  assert.equal(orchestratorAttemptsSpent(attempts, 'b', 'implementation'), false);
});

test('a start request carries its budget: positive minutes up to two weeks, and a whole number of dispatches', () => {
  const request = { submissionId: RUN_ID, sessionId: null, repoRoot: 'C:/repo', presetId: 'orchestrator', approval: 'auto',
    task: 'Do it.', planPath: null };
  assert.equal(OrchestratorStartRequestSchema.safeParse(request).success, false, 'a start without a budget is not a start');
  assert.equal(OrchestratorStartRequestSchema.safeParse({ ...request, budget: DEFAULT_ORCHESTRATOR_BUDGET }).success, true);
  assert.equal(OrchestratorStartRequestSchema.safeParse({ ...request, budget: { minutes: 0.5, dispatches: 1 } }).success, true);
  for (const budget of [{ minutes: 0, dispatches: 1 }, { minutes: 10, dispatches: 0 }, { minutes: 10, dispatches: 1.5 },
    { minutes: ORCHESTRATOR_MAX_BUDGET_MINUTES + 1, dispatches: 1 }, { minutes: 10 }]) {
    assert.equal(OrchestratorStartRequestSchema.safeParse({ ...request, budget }).success, false, JSON.stringify(budget));
  }
});

test('an approach is active until it ends kept or rolled back with a lesson; a retired task records why it left', () => {
  const approach = { number: 1, title: 'Initial plan', startedAtUtc: '2026-11-21T10:00:00.000Z', outcome: null };
  assert.equal(OrchestratorApproachSchema.safeParse(approach).success, true);
  const ended = { kind: 'rolled_back', lesson: 'The cache cannot see headers.', endedAtUtc: '2026-11-21T11:00:00.000Z' };
  assert.equal(OrchestratorApproachSchema.safeParse({ ...approach, outcome: ended }).success, true);
  assert.equal(OrchestratorApproachSchema.safeParse({ ...approach, outcome: { ...ended, lesson: ' ' } }).success, false);
  assert.equal(OrchestratorApproachSchema.safeParse({ ...approach, outcome: { ...ended, kind: 'abandoned' } }).success, false);
  const retired = { taskId: 'cache', title: 'Cache responses', approach: 1, status: 'failed', reason: 'Out of attempts.',
    retiredAtUtc: '2026-11-21T11:00:00.000Z' };
  assert.equal(OrchestratorRetiredTaskSchema.safeParse(retired).success, true);
  assert.equal(OrchestratorRetiredTaskSchema.safeParse({ ...retired, reason: '' }).success, false);
});

test('a run can fail because its budget is spent; the old finish-limit failure code is gone', () => {
  assert.equal(OrchestratorFailureSchema.safeParse({ code: 'budget_exhausted', message: 'Spent.', taskId: null }).success, true);
  assert.equal(OrchestratorFailureSchema.safeParse({ code: 'final_verification_failed', message: 'x', taskId: null }).success, false);
});

test('a stored plan may hold no task after a rollback; change_approach names all three fields', () => {
  const empty = { goal: 'Go.', constraints: [], tasks: [], finalVerification: [{ kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 }] };
  assert.equal(OrchestratorPlanSchema.safeParse(empty).success, true);
  assert.equal(OrchestratorPlanArgsSchema.safeParse({ goal: empty.goal, tasks: [], finalVerification: ['npm test'] }).success, true);
  assert.equal(OrchestratorPlanArgsSchema.safeParse({ goal: empty.goal, tasks: [{ id: 'inspect' }], finalVerification: ['npm test'] }).success, true);
  const change = { lesson: 'The cache cannot see headers.', rollback: true, title: 'Cache the index' };
  assert.equal(OrchestratorChangeApproachArgsSchema.safeParse(change).success, true);
  assert.equal(OrchestratorChangeApproachArgsSchema.safeParse({ lesson: change.lesson, title: change.title }).success, false);
  assert.equal(OrchestratorChangeApproachArgsSchema.safeParse({ ...change, lesson: ' ' }).success, false);
});

// Audit finding: a plan without constraints was rejected although an empty constraints list is valid and renderable.
test('a plan without constraints parses to an empty list', () => {
  const finalVerification = [{ kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 }];
  const noConstraints = { goal: 'Go.', tasks: [], finalVerification };
  assert.deepEqual(OrchestratorPlanSchema.parse(noConstraints), { ...noConstraints, constraints: [] });
  assert.equal(OrchestratorPlanArgsSchema.safeParse({ goal: 'Go.', tasks: [], finalVerification: ['npm test'] }).success, true,
    'plan accepts a first submission that omits constraints');
  assert.equal(OrchestratorPlanSchema.safeParse({ ...noConstraints, constraints: 'none' }).success, false);
  assert.equal(OrchestratorPlanSchema.safeParse({ ...noConstraints, constraints: [''] }).success, false);
});

test('the native plan payload accepts check shorthand and defaults only task lists', () => {
  const parsed = OrchestratorPlanArgsSchema.parse({
    goal: '  Build it.  ',
    tasks: [{ id: 'new-task', title: '  Title  ', verification: ['  npm test  '] }],
    finalVerification: [{ command: 'npm test', cwd: '  .' }],
  });
  assert.equal(parsed.goal, 'Build it.');
  assert.equal(parsed.tasks[0]?.title, 'Title');
  assert.deepEqual(parsed.tasks[0]?.verification, ['npm test']);
  assert.deepEqual(parsed.finalVerification, [{ command: 'npm test', cwd: '  .' }]);
  assert.deepEqual(OrchestratorPlanArgsSchema.parse({ goal: 'Draft' }), { goal: 'Draft', tasks: [], retire: [] });
  assert.equal(OrchestratorPlanArgsSchema.safeParse({}).success, false);
  assert.equal(OrchestratorPlanTaskArgsSchema.safeParse({ id: 'new-task', verification: [{ kind: 'command', command: 'npm test', cwd: '.' }] }).success, false);
});

test('run_check defaults to the root and keeps explicit directories', () => {
  assert.deepEqual(OrchestratorRunCheckArgsSchema.parse({ command: 'npm test' }), { command: 'npm test', cwd: '.' });
  assert.equal(OrchestratorRunCheckArgsSchema.parse({ command: 'npm test', cwd: 'app' }).cwd, 'app');
});

test('a stored plan may be an incomplete draft, but its checks are persisted checks', () => {
  assert.equal(OrchestratorPlanSchema.safeParse({ goal: 'Draft', constraints: [], tasks: [], finalVerification: [] }).success, true);
  assert.equal(OrchestratorPlanSchema.safeParse({ goal: 'Draft', constraints: [], tasks: [], finalVerification: ['npm test'] }).success, false);
});

// Real case (run e85529c8): a first plan without temporaryPaths cost a round trip at the plan deadline.
test('a plan task may omit its dependency, read, and temporary lists; wrong types are still refused', () => {
  const minimal = { id: 'a', title: 'A', why: 'It is needed.', workerPresetId: 'repo-agent', writePaths: ['src/a.ts'],
    steps: [{ instruction: 'Change it.', expectedResult: 'Changed.' }],
    verification: [{ kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 }], acceptance: ['Changed.'] };
  const task = OrchestratorTaskSchema.parse(minimal);
  assert.deepEqual([task.dependsOn, task.readPaths, task.temporaryPaths], [[], [], []]);
  assert.equal(OrchestratorTaskSchema.safeParse({ ...minimal, temporaryPaths: 'scratch' }).success, false);
  assert.equal(OrchestratorTaskSchema.safeParse({ ...minimal, extra: true }).success, false, 'still strict');
});

test('a new task says why it exists; only a stored one may lack it', () => {
  const task = { id: 'a', title: 'A', why: 'x'.repeat(ORCHESTRATOR_WHY_MAX_CHARS), workerPresetId: 'repo-agent', writePaths: ['src/a.ts'],
    steps: [{ instruction: 'Change it.', expectedResult: 'Changed.' }],
    verification: [{ kind: 'command', command: 'npm test', cwd: '.', expectedExitCode: 0 }], acceptance: ['Changed.'] };
  const { why: _why, ...without } = task;
  assert.equal(OrchestratorNewTaskSchema.safeParse(task).success, true);
  for (const bad of [without, { ...task, why: null }, { ...task, why: ' ' }, { ...task, why: 'x'.repeat(ORCHESTRATOR_WHY_MAX_CHARS + 1) }]) {
    assert.equal(OrchestratorNewTaskSchema.safeParse(bad).success, false);
    const wire = { ...bad, verification: ['npm test'] };
    assert.equal(OrchestratorPlanTaskArgsSchema.safeParse(wire).success, bad === without, 'patches may omit why but cannot clear it');
  }
  assert.equal(OrchestratorTaskSchema.safeParse({ ...task, why: null }).success, true);
  assert.equal(OrchestratorTaskSchema.safeParse(without).success, false);
  assert.equal(OrchestratorPlanTaskArgsSchema.safeParse({ id: 'a', why: 'It still is.' }).success, true);
});

test(`a dispatch says where the run stands, in at most ${ORCHESTRATOR_STATUS_LINE_MAX_CHARS} characters`, () => {
  const dispatch = { taskId: 'a', purpose: 'implementation' };
  assert.equal(OrchestratorDispatchArgsSchema.safeParse({ ...dispatch, update: 'x'.repeat(ORCHESTRATOR_STATUS_LINE_MAX_CHARS) }).success, true);
  for (const bad of [{ ...dispatch, update: ' ' }, { ...dispatch, update: 'x'.repeat(ORCHESTRATOR_STATUS_LINE_MAX_CHARS + 1) }]) {
    assert.equal(OrchestratorDispatchArgsSchema.safeParse(bad).success, false);
  }
});
