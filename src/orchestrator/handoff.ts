import {
  orchestratorCheckFailure,
  type OrchestratorAttemptResult,
  type OrchestratorCheckResult,
  type OrchestratorCommandCheck,
  type OrchestratorHandoffReport,
} from '@siftkit/contracts';
import type { DiffstatEntry } from './workspace.ts';

/** A report this long would crowd the orchestrator's context; about 2.2k tokens. */
export const HANDOFF_REPORT_MAX_CHARS = 9_000;
/** How much of a failing check's output tail the orchestrator reads beside a report, after its digest. */
const CHECK_TAIL_CHARS = 1_500;
/** How much of a final answer stands in for a report the child never made usable. */
const FINAL_ANSWER_TAIL_CHARS = 2_000;

/** The closing lines of a child's assignment; finish is a native tool and the length is only a target. */
export function renderReportInstruction(): string {
  return `When you finish, call the native \`finish\` tool with a concise report (target under ${HANDOFF_REPORT_MAX_CHARS} characters). Include deviations for work done differently. Use completed when the task is done; use incomplete when it cannot be finished and state the blocker, what you tried, and what remains.`;
}

/** One settled attempt as the orchestrator reads it: the child's status and deviations, the measured diffstat, the gate's last checks. */
export function renderAttemptForParent(result: OrchestratorAttemptResult, diffstat: readonly DiffstatEntry[], cumulative = false): string {
  const checkFailures = new Set(result.checks.map((check) => orchestratorCheckFailure(check)));
  const findings = result.findings.filter((finding) => !checkFailures.has(finding));
  const commandChecks = result.checks.filter(isCommandCheck);
  return [
    `## ${result.taskId} (${result.purpose} attempt ${result.attempt}): ${result.outcome}, worker ${result.workerStatus}, `
      + `${result.submissions} submission(s)`,
    ...(result.endReason === undefined ? [] : [`End reason: ${result.endReason}`]),
    ...(result.report && result.endReason && result.endReason !== 'finish'
      ? ['Last unaccepted report (work remains incomplete):'] : []),
    ...(result.report === null
      ? [`No usable report. End of the final answer:\n${result.workerOutput.slice(-FINAL_ANSWER_TAIL_CHARS)}`]
      : renderReport(result.report)),
    ...(result.report && result.endReason === 'execution_error' ? [result.workerOutput] : []),
    renderChanges(diffstat, cumulative),
    ...(result.report === null
      ? ['Blocker: unknown.', 'Tried: unknown.', 'Remaining: unknown.']
      : []),
    ...(findings.length > 0 ? [`Host findings:\n${findings.map((finding) => `- ${finding}`).join('\n')}`] : []),
    ...(commandChecks.length > 0 ? [`Worker checks:\n${commandChecks.map(renderCheck).join('\n')}`] : []),
  ].join('\n');
}

function list(title: string, entries: readonly string[]): string[] {
  return entries.length === 0 ? [] : [`${title}:\n${entries.map((entry) => `- ${entry}`).join('\n')}`];
}

function renderReport(report: OrchestratorHandoffReport): string[] {
  return [
    `Status: ${report.status}`,
    ...(report.deviations.length === 0 ? ['Deviations: none.']
      : list('Deviations', report.deviations.map((deviation) => `${deviation.what} Why: ${deviation.why}`))),
    ...(report.status !== 'incomplete' ? [] : [
      `Blocker: ${'blocker' in report ? report.blocker : 'not recorded.'}`,
      `Tried: ${'tried' in report ? report.tried : 'not recorded.'}`,
      `Remaining: ${'remaining' in report ? report.remaining : 'not recorded.'}`,
    ]),
  ];
}

// The base a review should diff against; run e85529c8 invented commit hashes and diffed against HEAD~2 without it.
const UNCOMMITTED_CHANGES_NOTE = 'Uncommitted, like every change in this run: the git tool\'s diff of a path compares it with HEAD'
  + ' and also shows earlier tasks\' changes to that path; the counts above are this attempt\'s own.';

/** Measured line counts per path; the code itself stays in the workspace for the orchestrator to read. */
function renderChanges(diffstat: readonly DiffstatEntry[], cumulative: boolean): string {
  if (diffstat.length === 0) return 'Changes: none.';
  const heading = cumulative ? 'Changes (cumulative since the original worker started):' : 'Changes (measured since the attempt began):';
  const note = cumulative
    ? 'The counts above include earlier attempts in this handoff chain and exclude changes from other tasks.'
    : UNCOMMITTED_CHANGES_NOTE;
  return `${heading}\n${diffstat.map((entry) => {
    const counts = entry.added === null || entry.removed === null ? 'binary' : `+${entry.added} -${entry.removed}`;
    return `- ${entry.path} ${counts}${entry.change === 'modified' ? '' : ` (${entry.change === 'added' ? 'new' : 'deleted'})`}`;
  }).join('\n')}\n${note}`;
}

type CommandCheckResult = OrchestratorCheckResult & { check: OrchestratorCommandCheck };

function isCommandCheck(check: OrchestratorCheckResult): check is CommandCheckResult {
  return check.check.kind === 'command';
}

function renderCheck(check: CommandCheckResult): string {
  const failure = orchestratorCheckFailure(check);
  if (failure === null) return `- pass \`${check.check.command}\``;
  if (check.evidenceProblem) return `- FAIL ${failure}\n${renderCheckOutput(check, CHECK_TAIL_CHARS)}`;
  return `- FAIL \`${check.check.command}\` ${!check.executed ? 'never ran' : check.timedOut ? 'timed out' : `exited ${check.exitCode ?? 'unknown'}`}\n`
    + renderCheckOutput(check, CHECK_TAIL_CHARS);
}

/** A check's output for a model: its stored digest (bounded when verification stores it), then at most `tailChars` of its output. */
export function renderCheckOutput(result: OrchestratorCheckResult, tailChars: number): string {
  const tail = result.output.slice(-tailChars);
  return result.digest === null ? tail : `${result.digest}\n${tail}`;
}
