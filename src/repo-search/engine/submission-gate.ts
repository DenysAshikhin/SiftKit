import type { OrchestratorCheckResult } from '@siftkit/contracts';

export type WorkerJobSettlement = {
  status: 'completed' | 'timed_out' | 'stopped' | 'failed' | 'aborted';
  exitCode: number;
  output: string;
  digest: string | null;
};

export type WorkerVerificationAttempt = { readonly id: number; readonly key: string };

export interface WorkerVerificationEvidence {
  requiresApproval(command: string, cwd: string): boolean;
  start(command: string, cwd: string): Promise<WorkerVerificationAttempt | null>;
  settle(attempt: WorkerVerificationAttempt, result: WorkerJobSettlement): Promise<void>;
  review(): Promise<OrchestratorCheckResult[]>;
}

/** Code's verdict on a finishing answer: accept it as the run's output, or return feedback the model keeps working from. */
export type SubmissionVerdict = { kind: 'accept'; output: string } | { kind: 'reject'; message: string };

/** Judges each finishing answer before the run accepts it; a rejection keeps the same conversation going. */
export interface SubmissionGate {
  /** Evidence recorded while the worker ran; submission checks must not execute commands again. */
  readonly workerVerificationEvidence?: WorkerVerificationEvidence;
  review(answer: string): Promise<SubmissionVerdict>;
}
