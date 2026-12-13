import { randomUUID } from 'node:crypto';

import {
  attemptOutcomeLabel,
  deriveAttemptOutcome,
  summarizeOrchestratorOutcomes,
  reviewForAttempt,
  type OrchestratorRunState,
} from '@siftkit/contracts';

import { budgetUsage, runClockMs } from '../orchestrator/budget.ts';
import type { OrchestratorInvocation } from './orchestrator-args.ts';
import { StatusServerApiClient } from './status-server-api-client.ts';

/** The typed summary printed on stdout; the exit code follows the parent phase, never a child's exit. */
export function renderOrchestratorResult(state: OrchestratorRunState, nowMs: number): string {
  const latest = new Map(state.attempts.map((attempt) => [attempt.taskId, attempt]));
  return JSON.stringify({
    runId: state.runId, status: state.phase, planPath: state.planPath, summary: state.summary, failure: state.failure,
    budget: budgetUsage(state, runClockMs(state, nowMs)),
    approval: state.approval === null ? null : {
      ...state.approval,
      decide: {
        approve: `siftkit orchestrator decide ${state.runId} ${state.approval.approvalId} approve`,
        deny: `siftkit orchestrator decide ${state.runId} ${state.approval.approvalId} deny --reason "<why>"`,
        abort: `siftkit orchestrator decide ${state.runId} ${state.approval.approvalId} abort`,
      },
    },
    approaches: state.approaches.map((approach) => ({ number: approach.number, title: approach.title,
      outcome: approach.outcome?.kind ?? 'active', lesson: approach.outcome?.lesson ?? null })),
    outcomeSummary: summarizeOrchestratorOutcomes(state),
    tasks: state.tasks.map((task) => {
      const attempt = latest.get(task.taskId);
      const outcome = attempt ? deriveAttemptOutcome(attempt, task, state.phase) : null;
      return { taskId: task.taskId, approach: task.approach, status: task.status,
        review: attempt ? reviewForAttempt(attempt, task)?.verdict ?? null : task.review?.verdict ?? null,
        report: attempt?.result?.report ?? null, outcome, outcomeLabel: outcome && attemptOutcomeLabel(outcome) };
    }),
    retiredTasks: state.retiredTasks.map((task) => ({ taskId: task.taskId, approach: task.approach, status: task.status,
      reason: task.reason })),
    attempts: state.attempts.map((attempt) => {
      const task = state.tasks.find((candidate) => candidate.taskId === attempt.taskId);
      const outcome = deriveAttemptOutcome(attempt, task, state.phase);
      const result = attempt.result;
      return { taskId: attempt.taskId, purpose: attempt.purpose, attempt: attempt.attempt,
        childRunId: attempt.childRunId, outcome, outcomeLabel: attemptOutcomeLabel(outcome),
        submissionOutcome: result?.outcome ?? null, passed: result?.passed ?? null,
        submissions: result?.submissions ?? null, workerStatus: result?.workerStatus ?? null,
        executionError: result?.endReason === 'execution_error' ? result.workerOutput || result.findings[0] : null,
        endReason: result?.endReason ?? null, reportStatus: result?.report?.status ?? null,
        checks: result?.checks.map(({ check, executed, exitCode, timedOut, evidenceProblem }) => ({
          check, executed, exitCode, timedOut, evidenceProblem: evidenceProblem ?? null,
        })) ?? [],
        changedPaths: result?.changedPaths ?? [], findings: result?.findings ?? [], review: reviewForAttempt(attempt, task) };
    }),
  }, null, 2);
}

async function follow(api: StatusServerApiClient, runId: string, afterSequence: number, stdout: NodeJS.WritableStream,
  stderr: NodeJS.WritableStream): Promise<number> {
  const stream = api.followOrchestrator(runId, afterSequence);
  for (;;) {
    const next = await stream.next();
    if (next.done) {
      stdout.write(`${renderOrchestratorResult(next.value, Date.now())}\n`);
      return next.value.phase === 'completed' ? 0 : 1;
    }
    const { events, state } = next.value;
    for (const event of events) {
      stderr.write(`[orchestrator #${event.sequence}] ${event.phase}${event.taskId === null ? '' : ` ${event.taskId}`}: ${event.message}\n`);
    }
    if (state.phase === 'approval_required' && state.approval !== null) stderr.write(`${renderOrchestratorResult(state, Date.now())}\n`);
  }
}

export async function runOrchestratorCli(options: {
  invocation: OrchestratorInvocation;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}): Promise<number> {
  const api = new StatusServerApiClient();
  const { invocation, stdout, stderr } = options;
  switch (invocation.kind) {
    case 'start': {
      const state = await api.startOrchestrator({ submissionId: randomUUID(), sessionId: null, repoRoot: invocation.repoRoot,
        presetId: invocation.presetId, approval: invocation.approval, budget: invocation.budget,
        task: invocation.task, planPath: invocation.planPath });
      stderr.write(`[orchestrator] run ${state.runId} started; reattach with: siftkit orchestrator attach ${state.runId}\n`);
      return follow(api, state.runId, 0, stdout, stderr);
    }
    case 'attach':
      return follow(api, invocation.runId, invocation.afterSequence, stdout, stderr);
    case 'status':
      stdout.write(`${renderOrchestratorResult(await api.readOrchestratorStatus(invocation.runId), Date.now())}\n`);
      return 0;
    case 'abort':
      stdout.write(`${renderOrchestratorResult(await api.abortOrchestrator(invocation.runId), Date.now())}\n`);
      return 0;
    case 'decide': {
      const base = { runId: invocation.runId, approvalId: invocation.approvalId };
      const state = await api.decideOrchestrator(invocation.decision === 'deny'
        ? { ...base, decision: 'deny', reason: invocation.reason ?? '' }
        : { ...base, decision: invocation.decision });
      stdout.write(`${renderOrchestratorResult(state, Date.now())}\n`);
      return 0;
    }
  }
}
