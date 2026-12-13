import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { ApprovalMode } from '@siftkit/contracts';
import { z } from '../../lib/zod.ts';
import { getAbortError } from '../../lib/abort.ts';
import { ServerLogger, serverLogger, shortenRequestId } from '../../status-server/server-logger.ts';
import type { ProgressWriter } from '../../lib/progress-writer.ts';
import type { RepoSearchProgressEvent } from '../types.ts';
import type { JsonObject } from '../../lib/json-types.ts';
import type { ChatToolCallIdentity } from '../../state/chat-journal-schema.ts';
import type { ChatRunEvidenceRecorder } from './chat-run-evidence.ts';
import { BACKGROUND_JOB_TOOL_NAME, GMAIL_TOOL_NAMES, WEB_CHAT_TOOL_NAMES } from '../../planner-protocol/repo-search.ts';
import { findRunScripts } from './shell-command-policy.ts';
import { resolveRepoScopedDirectory } from './repo-paths.ts';

const LOGGED_COMMAND_MAX_CHARS = 100;

function truncateForLog(command: string): string {
  return command.length <= LOGGED_COMMAND_MAX_CHARS
    ? command
    : `${command.slice(0, LOGGED_COMMAND_MAX_CHARS)}…`;
}

export const ApprovalDecisionKindSchema = z.enum(['approve', 'deny', 'abort']);

export const RepoSearchApprovalRequestSchema = z.object({
  requestId: z.string().min(1),
  approvalId: z.string().min(1),
  decision: ApprovalDecisionKindSchema,
  reason: z.string().optional(),
});
export type RepoSearchApprovalRequest = z.infer<typeof RepoSearchApprovalRequestSchema>;

export const RepoSearchApprovalResultSchema = z.object({ accepted: z.literal(true) });
export type RepoSearchApprovalResult = z.infer<typeof RepoSearchApprovalResultSchema>;

export type ApprovalRequestInput = {
  call?: ChatToolCallIdentity;
  turn: number;
  toolName: string;
  command: string;
  reviewPayload: string | null;
  /** The agent asked for a person by name: no approval mode may answer in their place. */
  manualReview: boolean;
};

/** Larger scripts are shown as null, unread: the policy returns unsure rather than judge a payload it cannot read whole. */
export const RUN_SCRIPT_REVIEW_MAX_BYTES = 32_000;

export function buildApprovalReviewPayload(input: {
  toolName: string;
  args: JsonObject;
  repoRoot: string;
  /** What the automatic refusal objected to on an escalated call, or null when nothing was escalated. */
  escalationReason: string | null;
}): string | null {
  if (input.toolName === 'edit' || input.toolName === 'write') {
    return JSON.stringify({ toolName: input.toolName, args: input.args }, null, 2);
  }
  const command = input.args.command;
  if (input.toolName !== 'run' || typeof command !== 'string') return null;
  const requestedCwd = typeof input.args.cwd === 'string' ? input.args.cwd : '.';
  const startCwd = typeof input.args.cwd === 'string'
    ? resolveRepoScopedDirectory(input.repoRoot, requestedCwd)?.absolutePath
    : input.repoRoot;
  if (startCwd === undefined) return null;
  const { packageScripts, files } = findRunScripts(command, input.repoRoot, startCwd);
  const scripts = files.map(({ relativePath, absolutePath, sizeBytes }) => ({
    path: relativePath, content: sizeBytes <= RUN_SCRIPT_REVIEW_MAX_BYTES ? fs.readFileSync(absolutePath, 'utf8') : null,
  }));
  if (packageScripts.length + scripts.length === 0 && input.escalationReason === null) return null;
  return JSON.stringify({
    toolName: 'run',
    ...(typeof input.args.cwd === 'string' ? { cwd: requestedCwd } : {}),
    ...(input.escalationReason === null ? {} : { escalation: input.escalationReason }),
    packageScripts,
    scripts,
  }, null, 2);
}

const APPROVAL_EXEMPT_READ_ONLY_TOOLS = new Set<string>([
  'read',
  'grep',
  'find',
  'ls',
  // Web chat tools never mutate the tree, and a question card is itself the human decision.
  ...WEB_CHAT_TOOL_NAMES,
  // It only reads or stops a command that was approved when it started.
  BACKGROUND_JOB_TOOL_NAME,
  // Mail reads only ever ask a mailbox for text, and the consent for that mailbox was given in Settings.
  ...GMAIL_TOOL_NAMES,
]);

export function isApprovalExemptReadOnlyTool(toolName: string): boolean {
  return APPROVAL_EXEMPT_READ_ONLY_TOOLS.has(toolName);
}

/** Anything that can answer an approval request: the human gate or the LLM decorator. */
export type ApprovalRequester = {
  request(input: ApprovalRequestInput): Promise<ApprovalDecision>;
};

/** Something whose approval mode can change while a run executes; read on every tool call. */
export type LiveApprovalMode = {
  readonly mode: ApprovalMode;
};

export type ApprovalDecision =
  | { kind: 'approve' }
  | { kind: 'deny'; reason: string }
  | { kind: 'abort'; reason: string };

/** Observes gate lifecycle so a run owner can mirror decisions into durable state. */
export type ApprovalGateObserver = {
  onDecision(decision: ApprovalDecision): void;
  onTimeout(): void;
};

/** Model ownership a parked run gives up while waiting and takes back before it continues. */
export type ApprovalParkLease = {
  park(): void;
  resume(): Promise<void>;
};

/** Wording for an abort a human entered, wherever they entered it. */
export const CLIENT_ABORT_MESSAGE = 'Aborted by user.';

export function toApprovalDecision(request: RepoSearchApprovalRequest): ApprovalDecision {
  if (request.decision === 'deny') {
    return { kind: 'deny', reason: (request.reason ?? '').trim() };
  }
  if (request.decision === 'abort') {
    return { kind: 'abort', reason: CLIENT_ABORT_MESSAGE };
  }
  return { kind: 'approve' };
}

/**
 * How long a pending approval waits for a decision before the run is stopped.
 *
 * Shared with the repo-agent `decide` flow so both ways of answering an approval expire together.
 * The wait must be bounded: a run parked here without a park lease holds the model lock, so a caller
 * that never answers would wedge the server for every later request. It must also stay well under
 * the server's model-lock hold ceiling. Expiry aborts the run rather than denying the command, so an
 * unanswered approval cannot be silently absorbed by the planner.
 */
export const DEFAULT_DECISION_TIMEOUT_MS = 600_000;

/** One wording for an expired approval, shared by the gate and the repo-agent prompter. */
export function buildApprovalTimeoutMessage(timeoutMs: number): string {
  return `No approval decision was received within ${timeoutMs}ms; the run was stopped (approval timeout).`;
}

function buildObserverFailureMessage(error: Error | null): string {
  return error
    ? `Approval observer failed: ${error.message}`
    : 'Approval observer failed.';
}

type PendingApproval = {
  resolve: (decision: ApprovalDecision) => void;
  abortListener: () => void;
  timeoutHandle: NodeJS.Timeout | null;
  startedAtMs: number;
  toolName: string;
};

/**
 * Parks tool execution until a human decision arrives. Emits approval_request
 * through the run's progress writer (which the SSE layer forwards); submit()
 * is called by the /repo-search/approval endpoint via the server registry.
 */
export class ApprovalGate {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly requestId: string;
  private readonly progressWriter: ProgressWriter<RepoSearchProgressEvent>;
  private readonly abortSignal: AbortSignal;
  private readonly bypassReadOnlyTools: boolean;
  private readonly decisionTimeoutMs: number;
  private readonly logger: ServerLogger;
  private readonly observer: ApprovalGateObserver | undefined;
  private currentMode: ApprovalMode;
  private readonly evidenceRecorder: ChatRunEvidenceRecorder | null;
  private readonly lease: ApprovalParkLease | null;

  constructor(options: {
    requestId: string;
    progressWriter: ProgressWriter<RepoSearchProgressEvent>;
    abortSignal: AbortSignal;
    mode: ApprovalMode;
    bypassReadOnlyTools: boolean;
    decisionTimeoutMs?: number;
    logger?: ServerLogger;
    observer?: ApprovalGateObserver;
    evidenceRecorder?: ChatRunEvidenceRecorder;
    lease?: ApprovalParkLease;
  }) {
    this.logger = options.logger ?? serverLogger;
    this.requestId = options.requestId;
    this.progressWriter = options.progressWriter;
    this.abortSignal = options.abortSignal;
    this.currentMode = options.mode;
    this.bypassReadOnlyTools = options.bypassReadOnlyTools;
    this.decisionTimeoutMs = options.decisionTimeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
    this.observer = options.observer;
    this.evidenceRecorder = options.evidenceRecorder ?? null;
    this.lease = options.lease ?? null;
    if (!Number.isFinite(this.decisionTimeoutMs) || this.decisionTimeoutMs <= 0) {
      throw new Error('Approval decision timeout must be a positive number of milliseconds.');
    }
  }

  get mode(): ApprovalMode {
    return this.currentMode;
  }

  /** Takes effect on the next request; a parked approval keeps waiting for submit(). */
  setMode(mode: ApprovalMode): void {
    this.currentMode = mode;
  }

  getRequestId(): string {
    return this.requestId;
  }

  async request(input: ApprovalRequestInput): Promise<ApprovalDecision> {
    if (this.bypassReadOnlyTools && isApprovalExemptReadOnlyTool(input.toolName)) {
      return { kind: 'approve' };
    }
    const decision = await this.park(input);
    // A lease released at the park must be back before the approved or denied run continues.
    if (this.lease && decision.kind !== 'abort') await this.lease.resume();
    return decision;
  }

  private park(input: ApprovalRequestInput): Promise<ApprovalDecision> {
    const approvalId = randomUUID();
    const startedAtMs = Date.now();
    if (this.evidenceRecorder) {
      if (!input.call) throw new Error('Chat approval requires its exact proposed tool identity.');
      this.evidenceRecorder.recordApprovalRequested({ approvalId, call: input.call, toolName: input.toolName,
        command: input.command, reviewPayload: input.reviewPayload, mode: this.currentMode,
        requestedAtUtc: new Date(startedAtMs).toISOString(), expiresAtUtc: new Date(startedAtMs + this.decisionTimeoutMs).toISOString(),
      });
    }
    return new Promise<ApprovalDecision>((resolve, reject) => {
      const abortListener = () => {
        const parked = entry.timeoutHandle !== null;
        this.clearPending(approvalId);
        try {
          this.evidenceRecorder?.recordApprovalResolved({ approvalId, outcome: 'aborted', decision: null,
            reason: CLIENT_ABORT_MESSAGE, decidedAtUtc: new Date().toISOString() });
        } catch (error) { reject(error); return; }
        if (parked) {
          this.logger.dim({
            scope: 'rs',
            id: this.requestId,
            event: 'approval_abandoned',
            fields: `approval=${shortenRequestId(approvalId)} reason=client_disconnected`,
          });
        }
        reject(getAbortError(this.abortSignal));
      };
      const entry: PendingApproval = {
        toolName: input.toolName,
        resolve,
        abortListener,
        timeoutHandle: null,
        startedAtMs,
      };
      this.pending.set(approvalId, entry);
      this.abortSignal.addEventListener('abort', abortListener, { once: true });
      if (this.abortSignal.aborted) {
        abortListener();
        return;
      }
      // Not unref'd: this timer is the only guarantee the run resolves, and it is always cleared
      // on the paths that settle the approval, so it cannot outlive the request.
      entry.timeoutHandle = setTimeout(() => this.expireApproval(approvalId, entry), this.decisionTimeoutMs);
      try {
        this.progressWriter.write({
          kind: 'approval_request',
          requestId: this.requestId,
          approvalId,
          turn: input.turn,
          toolName: input.toolName,
          command: input.command,
          ...(input.reviewPayload === null
            ? {}
            : { reviewPayload: input.reviewPayload }),
        });
        this.logger.warning({
          scope: 'rs',
          id: this.requestId,
          event: 'approval_wait',
          fields: `approval=${shortenRequestId(approvalId)} tool=${input.toolName} `
            + `timeout_ms=${this.decisionTimeoutMs} command=${truncateForLog(input.command)}`,
        });
        this.lease?.park();
      } catch (error) {
        this.clearPending(approvalId);
        throw error;
      }
    });
  }

  submit(approvalId: string, decision: ApprovalDecision): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry) {
      return false;
    }
    if (Date.now() >= entry.startedAtMs + this.decisionTimeoutMs) {
      this.expireApproval(approvalId, entry);
      return false;
    }
    this.evidenceRecorder?.recordApprovalResolved({ approvalId,
      outcome: decision.kind === 'approve' ? 'approved' : decision.kind === 'deny' ? 'denied' : 'aborted',
      decision: decision.kind === 'deny' ? { decision: 'deny', reason: decision.reason } : { decision: decision.kind },
      reason: decision.kind === 'approve' ? null : decision.reason, decidedAtUtc: new Date().toISOString(),
    });
    this.clearPending(approvalId);
    this.logger.event({
      scope: 'rs',
      id: this.requestId,
      event: 'approval_decision',
      fields: `approval=${shortenRequestId(approvalId)} decision=${decision.kind} `
        + `waited_ms=${Date.now() - entry.startedAtMs}`,
    });
    try {
      this.observer?.onDecision(decision);
      entry.resolve(decision);
    } catch (error) {
      entry.resolve({
        kind: 'abort',
        reason: buildObserverFailureMessage(error instanceof Error ? error : null),
      });
    }
    return true;
  }

  private expireApproval(approvalId: string, entry: PendingApproval): void {
    if (this.pending.get(approvalId) !== entry) return;
    const reason = buildApprovalTimeoutMessage(this.decisionTimeoutMs);
    try {
      this.evidenceRecorder?.recordApprovalResolved({ approvalId, outcome: 'timeout', decision: null,
        reason, decidedAtUtc: new Date().toISOString() });
      this.clearPending(approvalId);
      this.logger.error({ scope: 'rs', id: this.requestId, event: 'approval_timeout',
        fields: `approval=${shortenRequestId(approvalId)} tool=${entry.toolName} waited_ms=${this.decisionTimeoutMs}` });
      this.observer?.onTimeout();
      entry.resolve({ kind: 'abort', reason });
    } catch (error) {
      this.clearPending(approvalId);
      entry.resolve({ kind: 'abort', reason: buildObserverFailureMessage(error instanceof Error ? error : null) });
    }
  }

  /** Forgets an approval and releases everything holding it open, whichever path settled it. */
  private clearPending(approvalId: string): void {
    const entry = this.pending.get(approvalId);
    if (!entry) {
      return;
    }
    this.pending.delete(approvalId);
    if (entry.timeoutHandle) {
      clearTimeout(entry.timeoutHandle);
      entry.timeoutHandle = null;
    }
    this.abortSignal.removeEventListener('abort', entry.abortListener);
  }
}
