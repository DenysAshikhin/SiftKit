import {
  ORCHESTRATOR_MAX_ATTEMPTS,
  ORCHESTRATOR_MAX_RESUBMITS,
  ORCHESTRATOR_STATUS_LINE_MAX_CHARS,
  ORCHESTRATOR_WHY_MAX_CHARS,
  orchestratorCheckFailure,
  type ApprovalMode,
  type OrchestratorBudget,
  type OrchestratorAttemptResult,
  type OrchestratorCheckResult,
  type OrchestratorChildWork,
  type OrchestratorPlan,
  type OrchestratorReviewRecord,
  type OrchestratorReviewFinding,
  type OrchestratorVerificationCheck,
} from '@siftkit/contracts';

import { AGENT_SHELL } from '../repo-search/engine/git-bash.ts';
import { renderAttemptForParent, renderCheckOutput, renderReportInstruction } from './handoff.ts';
import { ORCHESTRATOR_MAX_WRITE_PATHS } from './plan.ts';
import type { PlanWorker } from './scheduler.ts';
import type { DiffstatEntry } from './workspace.ts';

const CHECK_SHELL_RULE = `Command checks run in ${AGENT_SHELL} from their cwd, using programs on PATH. A cwd is relative to the repository root, usually ".".`;

function formatCheck(check: OrchestratorVerificationCheck): string {
  return check.kind === 'command'
    ? `Run \`${check.command}\` in ${check.cwd}; expected exit ${check.expectedExitCode}.`
    : `${check.instruction} (inspect ${check.paths.join(', ')})`;
}

function describeWorker({ preset, model }: PlanWorker): string {
  return `- ${preset.id} (model ${model.id}, ${model.NumCtx} context tokens): ${preset.description}`;
}

const APPROVAL_RULES: Record<ApprovalMode, string> = {
  off: 'Approvals: off. Children review their own risky actions; anything they escalate is approved without asking you.',
  auto: 'Approvals: workers review their own actions first; when dispatch or decide returns a child\'s approval request, call decide. Approve actions the task needs within'
    + ' its scope; deny destructive, out-of-scope, or unexplained ones; escalate to the user only what you cannot judge.',
  interactive: 'Approvals: the user answers every escalated child action and every check command; you are never asked.',
};

/** What the orchestrator is told once, at the start of its one conversation. */
export type OrchestratorBrief = {
  repoRoot: string;
  task: string | null;
  suppliedPlan: { path: string; markdown: string } | null;
  workers: readonly PlanWorker[];
  preexistingDirtyPaths: readonly string[];
  approval: ApprovalMode;
  budget: OrchestratorBudget;
};

export function buildOrchestratorPrompt(brief: OrchestratorBrief): string {
  return [
    `Repository root: ${brief.repoRoot}. You, run_check, and every child already work there: `
      + 'write repository-relative paths in instructions and never name another repository path.',
    `Requested task: ${brief.task ?? '(none; execute the supplied plan)'}`,
    ...(brief.suppliedPlan === null ? ['Supplied plan: none.']
      : [`Supplied plan (${brief.suppliedPlan.path}):`, '<<<PLAN', brief.suppliedPlan.markdown, 'PLAN>>>']),
    'Worker presets (never another orchestrator):', ...brief.workers.map(describeWorker),
    CHECK_SHELL_RULE,
    `Budget: this run may start ${brief.budget.dispatches} children and run ${brief.budget.minutes} minutes, waits included. Every ledger`
      + ' shows what is left. The run is stopped when the minutes are spent.',
    `Uncommitted changes that predate this run (never count them against any task): ${brief.preexistingDirtyPaths.join(', ') || 'none'}.`,
    'Read the requirements first, before any other exploration: the task, then every spec or plan it names, each read whole from start to end.',
    'Explore the code yourself with read, grep, find, ls, and git. Issue independent reads, greps, and finds together in one turn.',
    'find and ls report each file\'s line count; use them to size files, not run_check.',
    'Use run_check to reproduce bugs and baseline affected suites before planning, never to change files, install or commit.',
    'Work in dependency order, adding at most 4 new tasks per plan call. For larger plans add the rest with plan.',
    'Only resend the rejected change. A restructure is one plan call: add the replacements, repoint the dependents\' dependsOn, and retire the old tasks together; retirements and changes to existing tasks do not count toward the 4.',
    `Give each task one concern, about 6 write paths, never more than ${ORCHESTRATOR_MAX_WRITE_PATHS}, including tests. Reuse existing test files where available.`,
    `Explain why in one sentence, at most ${ORCHESTRATOR_WHY_MAX_CHARS} characters. Use plain language without filenames, commands or tool names.`,
    'Steps are test-first. dependsOn names every task needed. Include every test suite its change can affect plus the project\'s typecheck and lint commands. Preserve requested flags.',
    'finalVerification always includes the project\'s typecheck and lint commands and all relevant suites.',
    'Dispatch one task at a time after dependencies pass. Each worker gets the current task and runs its checks. A fix includes prior findings and failed checks.',
    `Keep optional dispatch updates factual and plain, within ${ORCHESTRATOR_STATUS_LINE_MAX_CHARS} characters, without paths, code or tool names.`,
    'Review every reported task with record_review, and only that task. All completed tasks were already reviewed. The report shows line counts, not the code.',
    'This run makes no commits. Inspect the uncommitted diff against HEAD for each changed path with git diff, then read the code. writePaths are guidance, not a limit.',
    'Use run_check only for tests and commands the review needs, never to read or search.',
    'Judge criteria by index with {path,line,snippet}, the snippet one line copied',
    '   exactly as read shows it, with no comment, "...", or paraphrase, or a command that passed ({command}: a check of the',
    '   attempt, or your run_check since the report). A pass carries no findings; leave out notes that need no fix.',
    'Flag missed requirements, partial refactors, special cases, shims, duplication, unsafe types or IO, missing tests or a weakened or silenced test.',
    'Judge every deviation and host finding against that list. In particular, a change to a test outside the task is a finding unless the plan asked for it.',
    'Failed checks block acceptance. Reconcile deviations with remaining instructions, criteria and checks. Use plan to correct every affected task before passing review.',
    'After a review rejection, choose a fix or a fresh implementation as the plan requires; a failed check alone never triggers an automatic retry.',
    'An explicit incomplete report starts a fresh worker on the same task and purpose if limits allow. Otherwise you receive the unresolved handoff.',
    `Each task allows ${ORCHESTRATOR_MAX_ATTEMPTS} implementation and ${ORCHESTRATOR_MAX_ATTEMPTS} fix attempts. Completed tasks may need later fixes.`,
    'An incomplete worker report cannot pass review even when every recorded check is green; the parent remains responsible for acceptance criteria and final verification.',
    'Keep going until the goal is met. Replace exhausted tasks under new IDs with retire: [{taskId, reason}]. For design failures call change_approach. Keep or roll back work and add tasks for the new approach.',
    'Never repeat a task or an approach that a lesson already ruled out. Completed tasks from past approaches are closed.',
    'After all tasks pass, return {"status":"completed","summary":"what was done"}. If final verification fails, a child must run before you finish again.',
    'Return {"status":"blocked","reason":"why"} only when no approach can meet the goal or the budget is nearly spent. Explain what you tried.',
    APPROVAL_RULES[brief.approval],
  ].join('\n');
}

/** Context recorded by the host for a fix assignment. */
export type OrchestratorFixContext = {
  reviewFindings: readonly OrchestratorReviewFinding[];
  failedChecks: readonly OrchestratorCheckResult[];
  unmetCriteria: readonly Pick<OrchestratorReviewRecord['criteria'][number], 'index'>[];
};

/** One fresh child's whole assignment: the current plan task, checks, and the report it ends with. */
export function buildChildInstruction(input: {
  plan: Pick<OrchestratorPlan, 'goal' | 'constraints'>;
  work: OrchestratorChildWork;
  attempt: number;
  repoRoot: string;
  scratchPath: string;
  preexistingDirtyPaths: readonly string[];
  fixContext?: OrchestratorFixContext;
  handoff?: { result: OrchestratorAttemptResult; diffstat: readonly DiffstatEntry[] };
}): string {
  const { task } = input.work;
  const fixContext = input.fixContext;
  const reviewFindings = fixContext?.reviewFindings ?? [];
  const failedChecks = fixContext?.failedChecks ?? [];
  const unmetCriteria = fixContext?.unmetCriteria ?? [];
  return [
    `${input.work.kind === 'fix' ? 'Fix' : 'Implement'} ONLY task '${task.id}' — ${task.title} — from plan ${input.work.planPath}`
      + ` (hash ${input.work.planHash}); ${input.work.kind} attempt ${input.attempt} of ${ORCHESTRATOR_MAX_ATTEMPTS}.`,
    `Repository root: ${input.repoRoot}. Your tools and shell already run there; keep every command and path inside it.`,
    `Overall goal: ${input.plan.goal}`,
    ...input.plan.constraints.map((constraint) => `Constraint: ${constraint}`),
    ...(task.why === null ? [] : [`Why this task exists: ${task.why}`]),
    `Read: ${task.readPaths.join(', ') || '(as needed)'}`,
    `Expected to change: ${task.writePaths.join(', ')}`,
    `Scratch directory for temporary files: ${input.scratchPath}`,
    ...(task.temporaryPaths.length === 0 ? [] : [`Planned temporary paths: ${task.temporaryPaths.join(', ')}`]),
    'Steps (by index):', ...task.steps.map((step, index) => `${index}. ${step.instruction} Expected: ${step.expectedResult}`),
    'Checks (the worker runs every command check before reporting; they must pass):', ...task.verification.map((check) => `- ${formatCheck(check)}`),
    'Use run for every declared command check, with its declared cwd; omit cwd only for the repository root. Run each declared command exactly.',
    'Inspect and fix any failure, then rerun the affected checks after changes before finishing.',
    ...(input.handoff === undefined ? [] : [
      'Latest worker handoff:',
      'Continue the current task from this working tree; do not repeat the failed approach described below.',
      renderAttemptForParent(input.handoff.result, input.handoff.diffstat, true),
    ]),
    ...(fixContext === undefined || (input.handoff && !reviewFindings.length && !unmetCriteria.length) ? [] : [
      input.handoff === undefined ? 'Previous review findings:' : 'Outstanding review findings:',
      ...(reviewFindings.length === 0 ? ['- none recorded.'] : reviewFindings.map((finding) => `- ${finding.path}:${finding.line} — ${finding.issue}`)),
      'Unmet review criteria from the previous attempt:',
      ...(unmetCriteria.length === 0 ? ['- none recorded.'] : unmetCriteria.map((criterion) => `- criterion ${criterion.index} was not met.`)),
    ]),
    ...(fixContext === undefined || input.handoff ? [] : [
      'Failed checks from the previous attempt:',
      ...(failedChecks.length === 0 ? ['- none recorded.'] : failedChecks.map((check) => {
        const failure = orchestratorCheckFailure(check);
        return `- ${failure ?? 'Check failed.'}\n${renderCheckOutput(check, 4_000)}`;
      })),
    ]),
    'Acceptance criteria (by index):', ...task.acceptance.map((entry, index) => `${index}. ${entry}`),
    ...(input.preexistingDirtyPaths.length === 0 ? [] : [
      `These files already had uncommitted changes before you started; preserve them: ${input.preexistingDirtyPaths.join(', ')}`,
    ]),
    'Use TDD where behavior changes. Do not commit, do not create a plan, and do not work on any other task.',
    `When you finish, failing checks come back to you here; you may resubmit ${ORCHESTRATOR_MAX_RESUBMITS} times.`,
    renderReportInstruction(),
  ].join('\n');
}
