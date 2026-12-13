import {
  OrchestratorNewTaskSchema,
  OrchestratorTaskSchema,
  OrchestratorCommandCheckSchema,
  type OrchestratorApproach,
  type OrchestratorAttempt,
  type OrchestratorChangeApproachArgs,
  type OrchestratorPlan,
  type OrchestratorPlanArgs,
  type OrchestratorPlanCheckArgs,
  type OrchestratorRetiredTask,
  type OrchestratorRunState,
  type OrchestratorTaskState,
} from '@siftkit/contracts';

export type PlanState = Pick<OrchestratorRunState, 'plan' | 'tasks' | 'approaches' | 'retiredTasks'>;
export type PlanTransition = { ok: true; next: PlanState } | { ok: false; problems: string[] };

const FIRST_APPROACH_TITLE = 'Initial plan';
const NO_PLAN = 'Save a plan first with plan.';

export function activeApproach(state: Pick<PlanState, 'approaches'>): OrchestratorApproach | null {
  const last = state.approaches.at(-1);
  return last === undefined || last.outcome !== null ? null : last;
}

function pendingIn(approach: OrchestratorApproach, taskId: string): OrchestratorTaskState {
  return { taskId, status: 'pending', review: null, approach: approach.number };
}

function retiredRecords(plan: OrchestratorPlan, tasks: readonly OrchestratorTaskState[], reasons: ReadonlyMap<string, string>,
  attempts: readonly OrchestratorAttempt[], nowUtc: string): OrchestratorRetiredTask[] {
  const ran = new Set(attempts.map((attempt) => attempt.taskId));
  return plan.tasks.flatMap((task) => {
    const reason = reasons.get(task.id);
    const state = tasks.find((entry) => entry.taskId === task.id);
    return reason === undefined || state === undefined || !ran.has(task.id) ? []
      : [{ taskId: task.id, title: task.title, approach: state.approach, status: state.status, reason, retiredAtUtc: nowUtc }];
  });
}

function normalizeCheck(check: OrchestratorPlanCheckArgs) {
  if (typeof check !== 'string' && 'kind' in check) return check;
  const fields = typeof check === 'string' ? { command: check } : check;
  return OrchestratorCommandCheckSchema.parse({ kind: 'command', ...fields });
}

function validateDistinctIds(args: OrchestratorPlanArgs): string[] {
  const problems: string[] = [];
  const taskIds = new Set<string>();
  for (const task of args.tasks) {
    if (taskIds.has(task.id)) problems.push(`Task id '${task.id}' appears more than once in this plan submission.`);
    taskIds.add(task.id);
  }
  const retireIds = new Set<string>();
  for (const retire of args.retire) {
    if (retireIds.has(retire.taskId)) problems.push(`Task id '${retire.taskId}' is retired more than once in this plan submission.`);
    retireIds.add(retire.taskId);
    if (taskIds.has(retire.taskId)) problems.push(`Task '${retire.taskId}' is both changed and retired in this plan submission.`);
  }
  return problems;
}

/** Applies one native plan submission atomically. */
export function applyPlan(state: PlanState, args: OrchestratorPlanArgs, attempts: readonly OrchestratorAttempt[],
  nowUtc: string, soleWorkerPresetId: string | null): PlanTransition {
  const { plan } = state;
  const goal = args.goal ?? plan?.goal;
  if (goal === undefined) return { ok: false, problems: ["A new plan requires the 'goal' field."] };
  const approach = plan === null
    ? { number: 1, title: FIRST_APPROACH_TITLE, startedAtUtc: nowUtc, outcome: null } : activeApproach(state);
  if (approach === null) return { ok: false, problems: ['The saved plan has no active approach.'] };

  const problems = validateDistinctIds(args);
  if (problems.length > 0) return { ok: false, problems };
  const tasks = new Map(plan?.tasks.map((task) => [task.id, task]));
  const states = new Map(state.tasks.map((task) => [task.taskId, task]));
  const reasons = new Map(args.retire.map(({ taskId, reason }) => [taskId, reason]));
  for (const id of [...args.tasks.map((task) => task.id), ...reasons.keys()]) {
    const previous = states.get(id);
    if (previous && previous.approach !== approach.number) {
      problems.push(`Task '${id}' was completed in approach ${previous.approach}, which has ended; it can no longer change. Add a task instead.`);
    }
    if (reasons.has(id) && !tasks.delete(id)) problems.push(`Task '${id}' is not in the saved plan.`);
  }
  const used = new Set([...state.retiredTasks, ...attempts].map((entry) => entry.taskId));
  for (const patch of args.tasks) {
    const existing = tasks.get(patch.id);
    if (existing === undefined && used.has(patch.id)) {
      problems.push(`Task id '${patch.id}' was already used in this run; give the new task a new id.`);
      continue;
    }
    if (existing && Object.keys(patch).length === 1) problems.push(`Task '${patch.id}' has no fields to apply.`);
    const schema = existing ? OrchestratorTaskSchema : OrchestratorNewTaskSchema;
    const parsed = schema.safeParse({
      ...existing, ...patch,
      workerPresetId: patch.workerPresetId ?? existing?.workerPresetId ?? soleWorkerPresetId ?? undefined,
      verification: patch.verification?.map(normalizeCheck) ?? existing?.verification,
    });
    if (parsed.success) tasks.set(patch.id, parsed.data);
    else for (const issue of parsed.error.issues) problems.push(`Task '${patch.id}'.${issue.path.join('.')}: ${issue.message}`);
  }
  if (problems.length > 0) return { ok: false, problems };
  for (const task of tasks.values()) {
    const gone = task.dependsOn.filter((dependency) => reasons.has(dependency));
    if (gone.length) problems.push(`Task '${task.id}' depends on ${gone.join(', ')}, which this call retires: in this same call, retire it too or set its dependsOn.`);
  }
  if (problems.length > 0) return { ok: false, problems };
  const nextTasks = [...tasks.values()];
  return { ok: true, next: {
    plan: { goal, constraints: args.constraints ?? plan?.constraints ?? [], tasks: nextTasks,
      finalVerification: args.finalVerification?.map(normalizeCheck) ?? plan?.finalVerification ?? [] },
    approaches: plan ? state.approaches : [approach],
    retiredTasks: plan ? [...state.retiredTasks, ...retiredRecords(plan, state.tasks, reasons, attempts, nowUtc)] : [],
    tasks: nextTasks.map((task) => states.get(task.id) ?? pendingIn(approach, task.id)),
  } };
}

export function changeApproach(state: PlanState, args: OrchestratorChangeApproachArgs,
  attempts: readonly OrchestratorAttempt[], nowUtc: string): PlanTransition {
  const { plan } = state;
  const active = activeApproach(state);
  if (plan === null || active === null) return { ok: false, problems: [NO_PLAN] };
  const ended: OrchestratorApproach = { ...active,
    outcome: { kind: args.rollback ? 'rolled_back' : 'kept', lesson: args.lesson, endedAtUtc: nowUtc } };
  const next: OrchestratorApproach = { number: active.number + 1, title: args.title, startedAtUtc: nowUtc, outcome: null };
  const approaches = [...state.approaches.slice(0, -1), ended, next];
  if (!args.rollback) {
    return { ok: true, next: { plan, approaches, retiredTasks: state.retiredTasks, tasks: state.tasks.map((task) => (
      task.approach === active.number && task.status !== 'completed' ? { ...task, approach: next.number } : task)) } };
  }
  const reasons = new Map(state.tasks.filter((task) => task.approach === active.number).map((task) => [task.taskId, args.lesson]));
  return { ok: true, next: {
    plan: { ...plan, tasks: plan.tasks.filter((task) => !reasons.has(task.id)) }, approaches,
    retiredTasks: [...state.retiredTasks, ...retiredRecords(plan, state.tasks, reasons, attempts, nowUtc)],
    tasks: state.tasks.filter((task) => !reasons.has(task.taskId)),
  } };
}

export const APPROACH_OUTCOME_LABELS = { kept: 'kept', rolled_back: 'rolled back' } as const satisfies
  Record<NonNullable<OrchestratorApproach['outcome']>['kind'], string>;

export function finishProblem(state: PlanState): string | null {
  if (state.plan === null) return 'No plan is saved; there is nothing to finish.';
  if (state.plan.finalVerification.length === 0) return 'The plan has no final verification checks: add at least one check with plan.';
  if (state.tasks.length === 0) return 'The plan has no tasks: add the next tasks with plan.';
  const open = state.tasks.filter((task) => task.status !== 'completed').map((task) => `${task.taskId} (${task.status})`);
  return open.length === 0 ? null
    : `Not every task is complete: ${open.join(', ')}. Retire a task that cannot be completed with plan and add its replacement.`;
}
