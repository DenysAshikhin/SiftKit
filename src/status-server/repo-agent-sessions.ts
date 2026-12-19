import { toError } from '../lib/errors.ts';
import { projectChatTurn, type ChatProjection } from './projection-maps.ts';
import { getConfiguredEngineNumCtx } from '../config/getters.ts';
import type { SiftConfig } from '../config/types.ts';
import { getAbortError } from '../lib/abort.ts';
import { ProgressWriter } from '../lib/progress-writer.ts';
import { classifyRepoAgentExecutionResult } from '../repo-agent/run-output.ts';
import type { RepoAgentDecideRequest } from '../repo-agent/api-schemas.ts';
import {
  isTerminalStatus,
  RepoAgentRunStateSchema,
  repoAgentStateToResult,
  type RepoAgentRunResult,
  type RepoAgentRunState,
} from '../repo-agent/run-schemas.ts';
import type { RepoAgentRunStore } from '../repo-agent/run-store.ts';
import type { ApprovalMode, RepoAgentApproval } from '@siftkit/contracts';
import type { ModelRequestContext } from './model-request-context.ts';
import {
  ApprovalGate,
  CLIENT_ABORT_MESSAGE,
  type ApprovalDecision,
  type ApprovalGateObserver,
  type ApprovalParkLease,
} from '../repo-search/engine/approval-gate.ts';
import { BackgroundJobs, BackgroundJobSlots } from '../repo-search/engine/background-jobs.ts';
import { RepoSearchResponseSanityChecker } from '../repo-search/response-sanity.ts';
import type {
  ApprovalRequestProgressEvent,
  OperationProgressEvent,
  RepoSearchExecutionRequest,
  RepoSearchExecutionResult,
  RepoSearchProgressEvent,
} from '../repo-search/types.ts';
import {
  buildRepoSearchProgressLogBody,
  isLiveTextProgressEvent,
  isServerLoggedProgressEvent,
} from './dashboard-runs.ts';
import {
  markRepoSearchAdmissionFailed,
  type RepoSearchAdmissionRecord,
} from './repo-search-admissions.ts';
import { serverLogger } from './server-logger.ts';
import { MODEL_QUEUE_TIMEOUT_MESSAGE } from './server-ops.ts';
import type { RepositoryAccess, RepositoryGate, RepositoryLease } from './orchestrator-runs.ts';

const LOCK_WAIT_EMIT_INTERVAL_MS = 2_000;

function normalizeFailureMessage(message: string): string {
  const normalized = message.trim();
  return normalized || 'Repo-agent execution failed without an error message.';
}

export type RepoAgentSessionSubscriber = {
  /** Whether this subscriber wants per-token live-text events fanned out to it. */
  readonly wantsLiveText: boolean;
  writeProgress(event: OperationProgressEvent): void;
};

export type RepoAgentEngine = {
  executeRepoSearch(request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult>;
};

export type RepoAgentModelLockHandle = {
  /** The admitted snapshot the run executes on. */
  readonly context: ModelRequestContext;
  release(): void;
  /** Records a sign of life against the lock's inactivity timeout. */
  renewActivity(): void;
};

export type RepoAgentModelLockAdapter = {
  /** Resolves once the model lock is held and the preset is ready; null on queue timeout or abort. */
  acquire(runId: string, abortSignal: AbortSignal): Promise<RepoAgentModelLockHandle | null>;
  queueLength(): number;
};

/** The model snapshot fields are absent: the session takes them from its admitted lock. */
export type RepoAgentEngineRequest = Omit<
  RepoSearchExecutionRequest,
  'progressWriter' | 'approvalGate' | 'abortSignal' | 'config' | 'backgroundJobs'
>;

/** Where a parked approval surfaces: as a progress frame to the attached client, or as a boundary result. */
export type RepoAgentApprovalDelivery = 'progress' | 'boundary';

type BoundaryWaiter = {
  sinceRevision: number;
  resolve(result: RepoAgentRunResult): void;
  reject(error: Error): void;
  abortSignal?: AbortSignal;
  abortListener?: () => void;
};

/** Routes engine progress into the session: approval parks become store state, the rest fans out. */
class SessionProgressWriter extends ProgressWriter<RepoSearchProgressEvent> {
  private readonly session: RepoAgentSession;

  constructor(session: RepoAgentSession) {
    super();
    this.session = session;
  }

  get enabled(): boolean {
    return true;
  }

  override get wantsLiveText(): boolean {
    return this.session.subscriberWantsLiveText();
  }

  write(event: RepoSearchProgressEvent): void {
    this.session.handleProgressEvent(event);
  }

  override recordActivity(): void {
    this.session.renewOwnership();
  }
}

export type RepoAgentSessionOptions = {
  projection?: ChatProjection;
  runId: string;
  requestId: string;
  admission: RepoSearchAdmissionRecord;
  /** Initial mode; switch it later with `setApprovalMode`. */
  approvalMode: ApprovalMode;
  approvalDelivery: RepoAgentApprovalDelivery;
  store: RepoAgentRunStore;
  engine: RepoAgentEngine;
  locks: RepoAgentModelLockAdapter;
  /** Held for the whole run, taken before the model; null when the caller already owns the repository. */
  repository: { gate: RepositoryGate; repoRoot: string; access: RepositoryAccess } | null;
  approvalGates: Map<string, ApprovalGate>;
  /** The server's background job slots, shared by every run. */
  backgroundJobSlots: BackgroundJobSlots;
  engineRequest: RepoAgentEngineRequest;
  decisionTimeoutMs?: number;
};

/**
 * Owns one repo-agent run end to end: model lock, engine execution, approval parks,
 * and every run-store transition. Client connections only attach/detach; they never
 * affect the run's lifetime.
 */
export class RepoAgentSession implements ApprovalGateObserver, ApprovalParkLease {
  readonly runId: string;
  private readonly requestId: string;
  private readonly admission: RepoSearchAdmissionRecord;
  private readonly approvalDelivery: RepoAgentApprovalDelivery;
  private readonly store: RepoAgentRunStore;
  private readonly engine: RepoAgentEngine;
  private readonly locks: RepoAgentModelLockAdapter;
  private readonly projection: ChatProjection;
  private readonly repository: RepoAgentSessionOptions['repository'];
  private repositoryLease: RepositoryLease | null = null;
  private readonly approvalGates: Map<string, ApprovalGate>;
  private readonly engineRequest: RepoAgentEngineRequest;
  private readonly abortController = new AbortController();
  private readonly executionSignal: AbortSignal;
  private readonly progressWriter = new SessionProgressWriter(this);
  private readonly gate: ApprovalGate;
  /** Only a repo-agent run may start jobs; a repo-search worker shares this session but not the tool. */
  private readonly backgroundJobs: BackgroundJobs | null;
  private readonly waiters: BoundaryWaiter[] = [];
  private readonly subscribers = new Set<RepoAgentSessionSubscriber>();
  private lock: RepoAgentModelLockHandle | null = null;
  private admittedModelPresetId: string | null = null;
  // In-memory only on purpose: large thinking text must never land in the persisted run state.
  private executionResult: RepoSearchExecutionResult | null = null;
  private executionError = false;
  private state: RepoAgentRunState;
  private unpersistedTerminalState = false;
  private settledPromise: Promise<void> | null = null;

  constructor(options: RepoAgentSessionOptions) {
    this.runId = options.runId;
    this.requestId = options.requestId;
    this.admission = options.admission;
    this.approvalDelivery = options.approvalDelivery;
    this.store = options.store;
    this.engine = options.engine;
    this.locks = options.locks;
    this.projection = options.projection;
    this.repository = options.repository;
    this.approvalGates = options.approvalGates;
    this.engineRequest = options.engineRequest;
    this.executionSignal = options.engineRequest.evidenceRecorder?.abortSignal
      ? AbortSignal.any([this.abortController.signal, options.engineRequest.evidenceRecorder.abortSignal]) : this.abortController.signal;
    this.state = this.store.readState(this.runId);
    this.backgroundJobs = options.engineRequest.taskKind === 'repo-agent'
      ? new BackgroundJobs(options.backgroundJobSlots, options.engineRequest.submissionGate?.workerVerificationEvidence)
      : null;
    this.gate = new ApprovalGate({
      evidenceRecorder: options.engineRequest.evidenceRecorder,
      requestId: options.requestId,
      progressWriter: this.progressWriter,
      abortSignal: this.executionSignal,
      mode: options.approvalMode,
      bypassReadOnlyTools: true,
      observer: this,
      lease: this,
      ...(options.decisionTimeoutMs === undefined
        ? {}
        : { decisionTimeoutMs: options.decisionTimeoutMs }),
    });
  }

  /** Kills the run's jobs and refuses new ones; the run itself goes on. */
  async disposeBackgroundJobs(): Promise<void> {
    await this.backgroundJobs?.dispose();
  }

  getApprovalMode(): ApprovalMode {
    return this.gate.mode;
  }

  /**
   * Switches the live mode. Switching to `off` also approves a parked request and returns it so the
   * caller can record the decision; every other switch leaves a parked request waiting.
   */
  setApprovalMode(mode: ApprovalMode): RepoAgentApproval | null {
    this.gate.setMode(mode);
    if (mode !== 'off' || this.state.status !== 'approval_required') {
      return null;
    }
    const approval = this.state.approval;
    return this.submitDecision({ runId: this.runId, decision: 'approve' }) ? approval : null;
  }

  get settled(): Promise<void> {
    if (!this.settledPromise) {
      throw new Error('Session has not been started.');
    }
    return this.settledPromise;
  }

  start(): void {
    if (this.settledPromise) {
      throw new Error('Session already started.');
    }
    this.settledPromise = this.run();
  }

  currentRevision(): number {
    return this.state.revision;
  }

  getState(): RepoAgentRunState {
    return this.state;
  }

  getExecutionResult(): RepoSearchExecutionResult | null {
    return this.executionResult;
  }

  getExecutionEndReason() {
    return this.executionError ? 'execution_error' as const : this.executionResult?.scorecard.tasks[0]?.reason;
  }

  hasUnpersistedTerminalState(): boolean {
    return this.unpersistedTerminalState;
  }

  /** Adds a subscriber beside any others; the returned detach removes only this one. */
  attach(subscriber: RepoAgentSessionSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  subscriberWantsLiveText(): boolean {
    return [...this.subscribers].some((subscriber) => subscriber.wantsLiveText);
  }

  /**
   * Reports a sign of life to the model lock. No-op before acquisition and after release.
   *
   * Driven by provider frames and engine events regardless of live text, so a run with no
   * attached client still holds its ownership.
   */
  renewOwnership(): void {
    this.lock?.renewActivity();
  }

  /** Resolves the parked approval via the shared gate. False when nothing is parked. */
  submitDecision(input: RepoAgentDecideRequest): boolean {
    if (input.runId !== this.runId) {
      throw new Error(`Decision run ID ${input.runId} does not match session run ID ${this.runId}.`);
    }
    if (this.state.status !== 'approval_required') {
      return false;
    }
    const decision: ApprovalDecision = input.decision === 'approve'
      ? { kind: 'approve' }
      : input.decision === 'deny'
        ? { kind: 'deny', reason: input.reason }
        : { kind: 'abort', reason: CLIENT_ABORT_MESSAGE };
    const submitted = this.gate.submit(this.state.approval.approvalId, decision);
    if (submitted) {
      this.renewOwnership();
    }
    return submitted;
  }

  abort(): void {
    if (isTerminalStatus(this.state.status)) {
      return;
    }
    this.abortController.abort(new Error('Stopped by user.'));
  }

  waitForBoundary(
    sinceRevision: number,
    abortSignal?: AbortSignal,
  ): Promise<RepoAgentRunResult> {
    const immediate = this.boundaryResultFor(sinceRevision);
    if (immediate) {
      return Promise.resolve(immediate);
    }
    return new Promise((resolve, reject) => {
      const waiter: BoundaryWaiter = { sinceRevision, resolve, reject };
      if (abortSignal) {
        const abortListener = () => {
          this.removeWaiter(waiter);
          reject(getAbortError(abortSignal));
        };
        waiter.abortSignal = abortSignal;
        waiter.abortListener = abortListener;
        if (abortSignal.aborted) {
          abortListener();
          return;
        }
        abortSignal.addEventListener('abort', abortListener, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  // ---- ApprovalGateObserver ----

  onDecision(decision: ApprovalDecision): void {
    if (this.state.status !== 'approval_required') {
      return;
    }
    this.applyState(this.store.clearPendingApproval(
      this.runId,
      this.state.revision,
      decision.kind === 'abort' ? 'aborted' : 'running',
    ));
  }

  onTimeout(): void {
    if (this.state.status !== 'approval_required') {
      return;
    }
    this.applyState(this.store.clearPendingApproval(
      this.runId,
      this.state.revision,
      'approval_timeout',
    ));
  }

  // ---- ApprovalParkLease: no model lease is held while a decision is pending ----

  park(): void {
    this.lock?.release();
    this.lock = null;
  }

  async resume(): Promise<void> {
    const lock = await this.locks.acquire(this.runId, this.executionSignal);
    if (!lock) {
      if (this.executionSignal.aborted) throw getAbortError(this.executionSignal);
      throw new Error(MODEL_QUEUE_TIMEOUT_MESSAGE);
    }
    if (lock.context.modelPreset.id !== this.admittedModelPresetId) {
      lock.release();
      throw new Error(`Run ${this.runId} resumed on model preset '${lock.context.modelPreset.id}' but started on '${this.admittedModelPresetId ?? 'none'}'.`);
    }
    this.lock = lock;
  }

  // ---- progress routing ----

  handleProgressEvent(event: RepoSearchProgressEvent): void {
    this.renewOwnership();
    if (event.kind === 'approval_request') {
      this.publishApproval(event);
      if (this.approvalDelivery === 'boundary') {
        return;
      }
    }
    if (event.kind === 'answer' || isLiveTextProgressEvent(event)) {
      this.fanOut(event, true);
      return;
    }
    if (isServerLoggedProgressEvent(event)) {
      const body = buildRepoSearchProgressLogBody(event);
      if (body) {
        serverLogger.emitBody('rs', this.requestId, body);
      }
    }
    this.fanOut(event, false);
  }

  // ---- internals ----

  /** Writes to every subscriber, or only to live-text subscribers for live text. */
  private fanOut(event: OperationProgressEvent, liveText: boolean): void {
    for (const subscriber of [...this.subscribers]) {
      if (!liveText || subscriber.wantsLiveText) subscriber.writeProgress(event);
    }
  }

  private async run(): Promise<void> {
    this.approvalGates.set(this.requestId, this.gate);
    const lockWaitStartedAt = Date.now();
    const lockWaitTimer = setInterval(() => {
      this.fanOut({ kind: 'lock_wait', elapsedMs: Date.now() - lockWaitStartedAt }, false);
    }, LOCK_WAIT_EMIT_INTERVAL_MS);
    lockWaitTimer.unref();
    try {
      try {
        // Repository ownership before model admission; never the reverse.
        if (this.repository) {
          this.repositoryLease = await this.repository.gate.acquire(this.repository.repoRoot, this.repository.access, this.executionSignal);
        }
        this.lock = await this.locks.acquire(this.runId, this.executionSignal);
      } finally {
        clearInterval(lockWaitTimer);
      }
      if (!this.lock) {
        if (this.abortController.signal.aborted) this.settleAborted();
        else this.settleFailure(MODEL_QUEUE_TIMEOUT_MESSAGE);
        return;
      }
      this.admittedModelPresetId = this.lock.context.modelPreset.id;
      this.engineRequest.evidenceRecorder?.recordModelAdmitted(this.lock.context.modelPreset, getConfiguredEngineNumCtx(this.lock.context.config));
      this.applyState(this.store.transition(this.runId, this.state.revision, {
        runId: this.runId,
        revision: this.state.revision + 1,
        updatedAtUtc: new Date().toISOString(),
        status: 'running',
        pid: process.pid,
      }));
      const { context } = this.lock;
      const result = await this.execute(context.config);
      RepoSearchResponseSanityChecker.assertSafeToSend(result);
      this.executionResult = result;
      if (!isTerminalStatus(this.state.status)) {
        const outcome = classifyRepoAgentExecutionResult(result);
        this.applyState(this.store.transition(this.runId, this.state.revision, {
          runId: this.runId,
          revision: this.state.revision + 1,
          updatedAtUtc: new Date().toISOString(),
          pid: process.pid,
          ...outcome,
        }));
      }
    } catch (error) {
      if (this.abortController.signal.aborted && !isTerminalStatus(this.state.status)) {
        this.settleAborted();
      } else {
        this.settleFailure(toError(error).message);
      }
    } finally {
      this.lock?.release();
      this.lock = null;
      this.repositoryLease?.release();
      this.repositoryLease = null;
      this.approvalGates.delete(this.requestId);
    }
  }

  /** Jobs end before the run's outcome is published, while the lock and the repository are still held. */
  private async execute(admitted: SiftConfig): Promise<RepoSearchExecutionResult> {
    try {
      const config = await projectChatTurn(admitted, this.projection);
      this.executionSignal.throwIfAborted();
      return await this.engine.executeRepoSearch({
        ...this.engineRequest,
        config,
        abortSignal: this.executionSignal,
        progressWriter: this.progressWriter,
        approvalGate: this.gate,
        ...(this.backgroundJobs === null ? {} : { backgroundJobs: this.backgroundJobs }),
      });
    } finally {
      await this.disposeBackgroundJobs();
    }
  }

  private settleFailure(message: string): void {
    const failureMessage = normalizeFailureMessage(message);
    try {
      markRepoSearchAdmissionFailed(this.admission, failureMessage);
    } catch (error) {
      serverLogger.error({
        scope: 'rs',
        id: this.requestId,
        event: 'admission_failure_persistence_failed',
        fields: toError(error).message,
      });
    }
    if (isTerminalStatus(this.state.status)) {
      return;
    }
    this.executionError = true;
    const pid = this.state.pid;
    const failedState = {
      runId: this.runId,
      revision: this.state.revision + 1,
      updatedAtUtc: new Date().toISOString(),
      status: 'failed' as const,
      ...(pid === undefined ? {} : { pid }),
      error: failureMessage,
    };
    try {
      this.applyState(this.store.transition(this.runId, this.state.revision, failedState));
    } catch (error) {
      const persistenceError = toError(error);
      const fallbackState = RepoAgentRunStateSchema.parse(failedState);
      serverLogger.error({
        scope: 'rs',
        id: this.requestId,
        event: 'session_failure_persistence_failed',
        fields: `Failed to persist repo-agent failure: ${persistenceError.message}. Original failure: ${failureMessage}`,
      });
      this.unpersistedTerminalState = true;
      this.applyState(fallbackState);
    }
  }

  private settleAborted(): void {
    if (isTerminalStatus(this.state.status)) {
      return;
    }
    const abortedState = {
      runId: this.runId,
      revision: this.state.revision + 1,
      updatedAtUtc: new Date().toISOString(),
      status: 'aborted' as const,
      pid: process.pid,
    };
    try {
      this.applyState(this.store.transition(this.runId, this.state.revision, abortedState));
    } catch (error) {
      const persistenceError = toError(error);
      const fallbackState = RepoAgentRunStateSchema.parse(abortedState);
      serverLogger.error({
        scope: 'rs',
        id: this.requestId,
        event: 'session_abort_persistence_failed',
        fields: `Failed to persist repo-agent abort: ${persistenceError.message}`,
      });
      this.unpersistedTerminalState = true;
      this.applyState(fallbackState);
    }
  }

  private publishApproval(event: ApprovalRequestProgressEvent): void {
    const { approvalId, toolName, command } = event;
    if (this.state.status !== 'running') {
      throw new Error(`Approval requested while run ${this.runId} is ${this.state.status}.`);
    }
    this.applyState(this.store.publishApproval(this.runId, this.state.revision, {
      approvalId,
      toolName,
      command,
      reviewPayload: event.reviewPayload ?? null,
    }));
  }

  private boundaryResultFor(sinceRevision: number): RepoAgentRunResult | null {
    if (this.state.revision <= sinceRevision) {
      return null;
    }
    if (isTerminalStatus(this.state.status)) {
      return repoAgentStateToResult(this.state);
    }
    if (this.state.status === 'approval_required' && this.approvalDelivery === 'boundary') {
      return repoAgentStateToResult(this.state);
    }
    return null;
  }

  private applyState(next: RepoAgentRunState): void {
    this.state = next;
    this.flushWaiters();
  }

  private flushWaiters(): void {
    const remaining: BoundaryWaiter[] = [];
    for (const waiter of this.waiters) {
      const result = this.boundaryResultFor(waiter.sinceRevision);
      if (result) {
        this.removeWaiterAbortListener(waiter);
        waiter.resolve(result);
      } else {
        remaining.push(waiter);
      }
    }
    this.waiters.splice(0, this.waiters.length, ...remaining);
  }

  private removeWaiter(waiter: BoundaryWaiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index >= 0) {
      this.waiters.splice(index, 1);
    }
    this.removeWaiterAbortListener(waiter);
  }

  private removeWaiterAbortListener(waiter: BoundaryWaiter): void {
    if (waiter.abortSignal && waiter.abortListener) {
      waiter.abortSignal.removeEventListener('abort', waiter.abortListener);
    }
  }
}

export class RepoAgentSessionManager {
  private readonly sessions = new Map<string, RepoAgentSession>();
  private readonly store: RepoAgentRunStore;
  private readonly engine: RepoAgentEngine;
  private readonly backgroundJobSlots = new BackgroundJobSlots();

  constructor(deps: { store: RepoAgentRunStore; engine: RepoAgentEngine }) {
    this.store = deps.store;
    this.engine = deps.engine;
  }

  /** Shutdown: no job outlives the server, whatever its run is doing. */
  async disposeBackgroundJobs(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.disposeBackgroundJobs()));
  }

  start(options: Omit<RepoAgentSessionOptions, 'store' | 'engine' | 'backgroundJobSlots'>): RepoAgentSession {
    const session = new RepoAgentSession({
      ...options,
      store: this.store,
      engine: this.engine,
      backgroundJobSlots: this.backgroundJobSlots,
    });
    this.sessions.set(options.runId, session);
    session.start();
    void session.settled.then(
      () => {
        if (!session.hasUnpersistedTerminalState()) {
          this.sessions.delete(options.runId);
        }
      },
      (error) => {
        this.sessions.delete(options.runId);
        serverLogger.error({
          scope: 'rs',
          id: options.requestId,
          event: 'session_rejected',
          fields: toError(error).message,
        });
      },
    );
    return session;
  }

  get(runId: string): RepoAgentSession | undefined {
    return this.sessions.get(runId);
  }
}
