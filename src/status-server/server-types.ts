import type { Server } from 'node:http';
import type Database from 'better-sqlite3';
import type { ChatSessionRecoveryCache } from './chat-session-recovery-cache.ts';
import type { Metrics } from './metrics.ts';
import type { InferenceRunFlushQueue } from './inference-run-flush-queue.ts';
import type { StatusEngineService } from './engine-service.ts';
import type { ApprovalGate } from '../repo-search/engine/approval-gate.ts';
import type { PresetRuntimeCoordinator } from './preset-runtime-coordinator.ts';
import type { ProjectionMaps } from './projection-maps.ts';
import type { AppliedModelPresetState } from './applied-model-preset-state.ts';
import type { ManagedInferenceRuntime } from './managed-inference-runtime.ts';
import type { ModelRequestContext } from './model-request-context.ts';
import type { ModelRequestIntent } from '../lib/model-request-intent.ts';
import type { ModelIdleController } from './model-idle-controller.ts';
import type { AssistantRuntime } from '../assistant/assistant-service.ts';
import type { AssistantService } from '../assistant/assistant-service.ts';
import type { AssistantRouteGuard } from './assistant-auth.ts';
import type { AssistantRateLimiter } from './assistant-rate-limiter.ts';
import type { DeferredArtifact } from '../state/status-artifacts.ts';
import type { StatusRunRegistry } from './status-run-registry.ts';
import type { ChatSessionOperationRegistry } from './chat-session-operation-registry.ts';
import type { RepoAgentRunStore } from '../repo-agent/run-store.ts';
import type { RepoAgentSessionManager } from './repo-agent-sessions.ts';
import type { OrchestratorRunStore } from '../orchestrator/run-store.ts';
import type { OrchestratorRunRegistry } from './orchestrator-runs.ts';
import type { ChatRepoAgentRunBinding } from './chat-repo-agent-types.ts';
import type { ChatQueueSuccessorRunner } from './chat-queue-successor.ts';
import type { ChatOwnerHeartbeatOutcome } from './chat-run-recovery.ts';
import type { RuntimeDatabase } from '../state/database-handle.ts';
import type { DataProtector } from '../assistant/crypto/dpapi.ts';
import type { GpuMemoryProbe } from './gpu-memory.ts';
import type { GmailService } from '../gmail/service.ts';
import type { ManagedEngineHost } from './engine-process.ts';
import type { PromptTokenCounter } from '../providers/prompt-token-counter.ts';
export type { DeferredArtifact };
export type { ModelRequestQueueDiagnostics } from '../lib/operation-stream.ts';

export type DatabaseInstance = InstanceType<typeof Database>;

export type ModelRequestLock = {
  token: string;
  kind: string;
  startedAtUtc: string;
  ownerRunId: string | null;
  /** Frozen at grant: the resolved preset, model profile, and execution config snapshot. */
  context: ModelRequestContext;
  /** Canonical loading identity from the server's runtime; null for an applied profile it cannot derive. */
  residencyKey: string | null;
  /** Last sign of life from the holder. Renewal moves this, never the timer. */
  lastActivityAtMs: number;
  /** Force-releases a holder that has gone silent for a full inactivity window. */
  inactivityTimeoutHandle: NodeJS.Timeout | null;
};
/** A queued wait's deadline in milliseconds, or `'none'` to wait until admitted or cancelled. */
export type ModelQueueTimeout = number | 'none';
export type ModelRequestWaitOptions = {
  /** Omission uses the server's default queue window. */
  queueTimeout?: ModelQueueTimeout;
  ownerRunId?: string | null;
  abortSignal?: AbortSignal;
  /** Requested model; omission means the current non-preset model. */
  intent?: ModelRequestIntent;
};
/** A waiter's intent resolved against one scheduling pass. */
export type ModelRequestSelection = {
  context: ModelRequestContext;
  residencyKey: string | null;
};
export type ModelRequestWaiter = {
  queueToken: string;
  kind: string;
  ownerRunId: string | null;
  enqueuedAtUtc: string;
  intent: ModelRequestIntent;
  /** The latest scheduling pass's resolution; null until a pass has examined this waiter. */
  resolution: ModelRequestSelection | null;
  cancelled: boolean;
  grantedLock: ModelRequestLock | null;
  timeoutHandle: NodeJS.Timeout | null;
  /** `'none'`: only grant, cancellation, or an invalid target removes the waiter. */
  queueTimeout: ModelQueueTimeout;
  /** Queue index at the last timeout refresh; only a decrease (an earlier waiter leaving) restarts the window. */
  lastQueueIndex: number;
  resolveLock(lock: ModelRequestLock | null): void;
  rejectLock(error: Error): void;
};

export type TerminalMetadataQueueItem = {
  requestId: string;
  terminalState: 'completed' | 'failed';
  bodyText: string;
  capturedAtMs: number;
};

export type TerminalMetadataState = {
  queue: TerminalMetadataQueueItem[];
  pendingDirectJobs: number;
  /** Scheduled direct jobs by timer, so shutdown can run them now instead of waiting on the clock. */
  directJobs: Map<NodeJS.Timeout, () => void>;
  drainScheduled: boolean;
  drainTimer: NodeJS.Timeout | null;
  drainRunning: boolean;
  /**
   * Queued items the background drain could not persist. The item is gone — it is already off the
   * queue and its run is finalised, so nothing retries it — and this is the only trace it left.
   */
  persistenceFailedCount: number;
  lastModelRequestFinishedAtMs: number | null;
  /** Set once at context construction; model quiet counts from here until the first request finishes. */
  serverStartedAtMs: number;
  readonly idleDelayMs: number;
};

export type IdleSummaryState = {
  readonly delayMs: number;
  pendingMetadata: {
    inputCharactersPerContextToken: number | null;
    chunkThresholdCharacters: number | null;
  };
  timer: NodeJS.Timeout | null;
  pending: boolean;
};

/** Server-boot readiness of the managed inference engine; `inProgress` is true only while the listen callback readies the active preset. */
export type EngineBootstrapState = {
  inProgress: boolean;
  warning: string | null;
};

/**
 * What one heartbeat tick did. `recovery_failed` is the tick's own outcome rather than the lease's: the
 * lease came back and only closing what the loss abandoned threw, so the tick reported the failure and
 * has already started this server's shutdown.
 */
export type ChatOwnerTickOutcome = ChatOwnerHeartbeatOutcome | 'recovery_failed';

export type ExtendedServer = Server & {
  shutdownEngineForProcessExitSync?: () => void;
  startupPromise?: Promise<void>;
  waitForRequestsIdle(): Promise<void>;
  /** One label per live orchestrator or agent run, which a dev restart would cut short; empty when idle. */
  describeLiveWork(): string[];
  waitForTerminalMetadataIdle(timeoutMs?: number, minimumCompletedRequestCount?: number): Promise<void>;
  /** Resolves once close() has drained writers, released the owner, and closed its database. */
  waitForShutdown(): Promise<void>;
  /**
   * One chat owner heartbeat tick on demand, resolved once the work it started has settled. This is the
   * tick the interval runs: a `fenced` or `recovery_failed` outcome has also closed the server.
   */
  runChatOwnerHeartbeat(): Promise<ChatOwnerTickOutcome>;
};

export type StartStatusServerOptions = {
  disableManagedEngineStartup?: boolean;
  idleSummaryDelayMs?: number;
  terminalMetadataIdleDelayMs?: number;
  inferenceRunFlushIdleDelayMs?: number;
  assistant?: AssistantRuntime | null;
  engineService?: StatusEngineService;
  /** Seals assistant backup keys; defaults to Windows DPAPI. */
  dataProtector?: DataProtector;
  /** Free-VRAM source for the runtime status route; defaults to nvidia-smi. */
  gpuMemoryProbe?: GpuMemoryProbe;
  /** The Gmail extension; defaults to one over the real sealed store and Google's OAuth endpoints. */
  gmail?: GmailService;
  /** Launches and inspects the managed engine; defaults to real child processes. */
  managedEngineHost?: ManagedEngineHost;
};

/**
 * Shared mutable state for the status server. Created in `startStatusServer`
 * and threaded through to route handlers and the managed-engine lifecycle.
 */
export type ServerContext = {
  readonly configPath: string;
  readonly statusPath: string;
  readonly metricsPath: string;
  readonly idleSummarySnapshotsPath: string;
  readonly disableManagedEngineStartup: boolean;
  readonly engineService: StatusEngineService;
  readonly gpuMemoryProbe: GpuMemoryProbe;
  /**
   * The Gmail extension: availability, the Settings card's status, and the three mail reads. Built
   * once at startup because it owns the sealed credential store, the pending consent and the access
   * tokens, and warmed there (`refresh`) so the mail tools know which mailboxes exist before the first
   * call; a route that needs the current Gmail config takes a `withConfig` view of it.
   */
  readonly gmail: GmailService;
  readonly repoAgentRunStore: RepoAgentRunStore;
  readonly repoAgentSessions: RepoAgentSessionManager;
  readonly orchestratorRunStore: OrchestratorRunStore;
  readonly orchestratorRuns: OrchestratorRunRegistry;
  /** This process's stable runtime connection; chat dependencies never re-resolve it by cwd. */
  readonly runtimeDatabasePath: string;
  readonly runtimeDatabase: RuntimeDatabase;
  /** Recovery reports per chat session, filled on the first read after this process started. */
  readonly chatSessionRecovery: ChatSessionRecoveryCache;
  /** Engine-tokenized passthrough prompt counts, reused while a conversation appends messages. */
  readonly passthroughPromptCounter: PromptTokenCounter;
  /** Reassigned by the owner heartbeat when the lease is lost and re-acquired under a new epoch. */
  chatRunOwnerEpoch: string;
  chatRuntimeOwner: import('../state/chat-runtime-owner.ts').ChatRuntimeOwner;
  presetRuntimeCoordinator?: PresetRuntimeCoordinator;
  projectionMaps?: ProjectionMaps;
  modelIdleController?: ModelIdleController;
  appliedModelPresetState: AppliedModelPresetState;
  /** Canonical runtime identity source for residency keys; never re-derived per request. */
  modelRuntime: ManagedInferenceRuntime;
  /** The single in-flight admission drain pass, or null when none is running. */
  modelRequestDrainPromise: Promise<void> | null;
  /** A wake arrived since the drain last examined the queue; the owner re-examines before going idle. */
  modelRequestDrainRequested: boolean;
  assistant: AssistantRuntime | null;
  assistantControl: AssistantService | null;
  assistantRouteGuard: AssistantRouteGuard | null;
  assistantRateLimiter: AssistantRateLimiter;
  assistantDrainTimer: NodeJS.Timeout | null;

  server: ExtendedServer | null;
  getServiceBaseUrl(): string;

  // Metrics
  metrics: Metrics;

  // Run state
  statusRuns: StatusRunRegistry;
  chatSessionOperations: ChatSessionOperationRegistry;
  chatMessageQueue: import('./chat-message-queue.ts').ChatMessageQueue;
  chatQueueSuccessor?: ChatQueueSuccessorRunner;
  chatRepoAgentRuns: Map<string, ChatRepoAgentRunBinding>;
  approvalGates: Map<string, ApprovalGate>;
  activeModelRequests: Map<string, ModelRequestLock>;
  modelRequestQueue: ModelRequestWaiter[];
  deferredArtifactQueue: DeferredArtifact[];
  deferredArtifactDrainScheduled: boolean;
  deferredArtifactDrainRunning: boolean;
  terminalMetadata: TerminalMetadataState;

  // Idle summary
  idleSummary: IdleSummaryState;

  // Managed engine
  engineBootstrap: EngineBootstrapState;
  inferenceRunLogCleanupTimer: NodeJS.Timeout | null;
  runtimeHistoryPruneTimer: NodeJS.Timeout | null;
  inferenceRunFlushQueue: InferenceRunFlushQueue;
};
