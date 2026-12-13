import {
  ORCHESTRATOR_MAX_RESUBMITS,
  OrchestratorWorkerFinishArgsSchema,
  orchestratorCheckFailure,
  type OrchestratorCheckResult,
  type OrchestratorHandoffReport,
  type OrchestratorSubmissionOutcome,
} from '@siftkit/contracts';

import type {
  SubmissionGate,
  SubmissionVerdict,
  WorkerVerificationEvidence,
} from '../repo-search/engine/submission-gate.ts';
import { HANDOFF_REPORT_MAX_CHARS, renderCheckOutput } from './handoff.ts';
import { parseJsonText } from '../lib/json.ts';
import { toError } from '../lib/errors.ts';
import type { WorkspaceChanges } from './workspace.ts';

/** How much of each failing check's output tail the child reads back, after its digest. */
const CHECK_TAIL_CHARS = 4_000;

/** Changes measured relative to the worker's baseline. */
export interface SubmissionHost {
  measureChanges(): Promise<WorkspaceChanges>;
}

/** The last judged submission: what the attempt result records. */
export type SubmissionRecord = {
  report: OrchestratorHandoffReport | null;
  outcome: OrchestratorSubmissionOutcome;
  submissions: number;
  checks: OrchestratorCheckResult[];
  changes: WorkspaceChanges;
  findings: string[];
};

/** Judges the recorded checks and retains the latest well-formed report. */
export class WorkerSubmission implements SubmissionGate {
  private submissions = 0;
  private last: SubmissionRecord | null = null;
  private invalidFinish = false;
  private lastFinishAccepted = false;
  private reportLength = 0;
  private readonly host: SubmissionHost;
  readonly workerVerificationEvidence: WorkerVerificationEvidence;

  constructor(host: SubmissionHost, workerVerificationEvidence: WorkerVerificationEvidence) {
    this.host = host;
    this.workerVerificationEvidence = workerVerificationEvidence;
  }

  /** The judged submission the child ended on; null when it never finished. */
  record(): SubmissionRecord | null {
    return this.last;
  }

  async review(answer: string): Promise<SubmissionVerdict> {
    let report: OrchestratorHandoffReport;
    try {
      report = parseJsonText(answer, OrchestratorWorkerFinishArgsSchema);
    } catch (error) {
      this.invalidFinish = true;
      return { kind: 'reject', message: `The finish report is invalid: ${toError(error).message}` };
    }
    this.submissions += 1;
    const checks = await this.workerVerificationEvidence.review();
    const changes = await this.host.measureChanges();
    const findings = checks.flatMap((check) => orchestratorCheckFailure(check) ?? []);
    const outcome = report.status === 'incomplete' ? 'incomplete' : findings.length > 0 ? 'checks_failed' : 'passed';
    this.reportLength = answer.length;
    this.last = { report, outcome, submissions: this.submissions, checks, changes, findings: [...findings, ...this.lengthNotes()] };
    if (outcome !== 'checks_failed' || this.submissions > ORCHESTRATOR_MAX_RESUBMITS) {
      this.lastFinishAccepted = true;
      return { kind: 'accept', output: answer };
    }
    this.lastFinishAccepted = false;
    return { kind: 'reject', message: [
      `Your submission ${this.submissions} of ${ORCHESTRATOR_MAX_RESUBMITS + 1} failed its checks:`,
      ...findings.map((finding) => `- ${finding}`),
      ...checks.filter((check) => orchestratorCheckFailure(check) !== null)
        .map((check) => `Output of ${orchestratorCheckFailure(check) ?? ''}\n${renderCheckOutput(check, CHECK_TAIL_CHARS)}`),
      'Fix the problems, then finish again with an updated report.',
    ].join('\n') };
  }

  private lengthNotes(): string[] {
    const overrun = this.reportLength - HANDOFF_REPORT_MAX_CHARS;
    return overrun > 0 ? [`The report ran ${overrun} characters over the ${HANDOFF_REPORT_MAX_CHARS} target.`] : [];
  }

  /** After an interrupted retry the last report can be useful, but its evidence may be stale. */
  async settle(): Promise<SubmissionRecord> {
    if (this.lastFinishAccepted && this.last) return this.last;
    const checks = await this.workerVerificationEvidence.review();
    const changes = await this.host.measureChanges();
    const failures = checks.flatMap((check) => orchestratorCheckFailure(check) ?? []);
    return {
      report: this.last?.report ?? null,
      outcome: this.last ? 'checks_failed' : this.invalidFinish ? 'report_invalid' : 'not_submitted',
      submissions: this.submissions, checks, changes,
      findings: [...failures, ...this.lengthNotes(), 'The worker ended without an accepted finish.'],
    };
  }
}
