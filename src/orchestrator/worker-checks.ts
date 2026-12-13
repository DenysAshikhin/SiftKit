import { resolve } from 'node:path';

import type { ApprovalMode, OrchestratorCheckResult, OrchestratorVerificationCheck } from '@siftkit/contracts';

import { copyText } from '../lib/bounded-output.ts';
import { CHECK_OUTPUT_MAX_CHARS, unexecutedCheck } from './verification.ts';
import { checkpointWorkspace, fingerprintWorkspace } from './workspace.ts';
import { resolveRepoScopedPath } from '../repo-search/engine/repo-paths.ts';
import { prepareValidationCommand } from '../repo-search/engine/shell-command-policy.ts';
import type {
  WorkerJobSettlement,
  WorkerVerificationAttempt,
  WorkerVerificationEvidence,
} from '../repo-search/engine/submission-gate.ts';

type PreparedCheck = {
  readonly check: OrchestratorVerificationCheck;
  readonly key: string | null;
};

type RecordedAttempt = {
  readonly attempt: WorkerVerificationAttempt;
  readonly beforeFingerprint: string;
  result: WorkerJobSettlement | null;
  afterFingerprint: string | null;
};

function checkKey(command: string, cwd: string): string {
  return `${command.trim()}\0${resolve(cwd)}`;
}

function statusFinding(command: string, result: WorkerJobSettlement): string | null {
  if (result.status === 'completed') return null;
  const status = result.status === 'timed_out' ? 'timed out' : result.status;
  return `Check \`${command}\` has ${status} worker evidence (exit ${result.exitCode}); it must finish successfully before submission.`;
}

/** Records declared command checks as jobs run, without executing checks during submission. */
export class WorkerChecks implements WorkerVerificationEvidence {
  private readonly repoRoot: string;
  private readonly approval: ApprovalMode;
  private readonly checks: PreparedCheck[];
  private readonly latest = new Map<string, RecordedAttempt>();
  private nextAttempt = 1;

  constructor(repoRoot: string, checks: readonly OrchestratorVerificationCheck[], approval: ApprovalMode) {
    this.repoRoot = repoRoot;
    this.approval = approval;
    this.checks = checks.map((check) => {
      if (check.kind !== 'command') return { check, key: null };
      const prepared = prepareValidationCommand(check.command);
      if (!prepared.ok) throw new Error(prepared.reason);
      const cwd = resolveRepoScopedPath(repoRoot, check.cwd);
      return { check, key: cwd === null ? null : checkKey(prepared.command, cwd.absolutePath) };
    });
  }

  private declaredKey(command: string, cwd: string): string | null {
    const key = checkKey(command, resolve(this.repoRoot, cwd));
    return this.checks.some((entry) => entry.key === key) ? key : null;
  }

  requiresApproval(command: string, cwd: string): boolean {
    return this.approval === 'interactive' && this.declaredKey(command, cwd) !== null;
  }

  async start(command: string, cwd: string): Promise<WorkerVerificationAttempt | null> {
    const key = this.declaredKey(command, cwd);
    if (key === null) return null;
    const before = await checkpointWorkspace(this.repoRoot);
    const attempt: WorkerVerificationAttempt = { id: this.nextAttempt, key };
    this.nextAttempt += 1;
    this.latest.set(key, { attempt, beforeFingerprint: fingerprintWorkspace(before), result: null, afterFingerprint: null });
    return attempt;
  }

  async settle(attempt: WorkerVerificationAttempt, result: WorkerJobSettlement): Promise<void> {
    const recorded = this.latest.get(attempt.key);
    if (recorded === undefined || recorded.attempt.id !== attempt.id) return;
    recorded.result = { ...result, output: copyText(result.output.slice(-CHECK_OUTPUT_MAX_CHARS)) };
    try {
      const after = await checkpointWorkspace(this.repoRoot);
      recorded.afterFingerprint = fingerprintWorkspace(after);
    } catch {
      recorded.afterFingerprint = null;
    }
  }

  async review(): Promise<OrchestratorCheckResult[]> {
    const current = this.latest.size === 0 ? null : fingerprintWorkspace(await checkpointWorkspace(this.repoRoot));
    return this.checks.map(({ check, key }): OrchestratorCheckResult => {
      if (check.kind === 'evidence') return unexecutedCheck(check, '');
      const record = key === null ? undefined : this.latest.get(key);
      const command = `Check \`${check.command}\``;
      if (!record?.result) {
        const evidenceProblem = key === null
          ? `${command} has an invalid working directory: ${check.cwd}.`
          : `${command} has no completed worker evidence; run the exact declared command in '${check.cwd}'.`;
        return { ...unexecutedCheck(check, ''), evidenceProblem };
      }
      const { result, beforeFingerprint, afterFingerprint } = record;
      let evidenceProblem = statusFinding(check.command, result);
      if (evidenceProblem === null) {
        if (afterFingerprint === null) evidenceProblem = `${command} could not verify the workspace after it ran. Rerun it.`;
        else if (beforeFingerprint !== afterFingerprint) evidenceProblem = `${command} is stale: the workspace changed while it ran.`;
        else if (afterFingerprint !== current) evidenceProblem = `${command} is stale: the workspace changed after it finished.`;
      }
      return { check, executed: true, exitCode: result.exitCode, timedOut: result.status === 'timed_out',
        output: result.output, digest: result.digest, ...(evidenceProblem === null ? {} : { evidenceProblem }) };
    });
  }
}
