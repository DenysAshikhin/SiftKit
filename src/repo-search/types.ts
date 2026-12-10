import { TokenCountSourceSchema } from './prompt-budget.ts';
import { PromptCacheBreakSchema, StatusUpdateFieldsSchema, ToolActivityKindSchema, ToolActivitySubjectSchema } from '@siftkit/contracts';
import { z } from '../lib/zod.ts';
import type { JsonSerializable } from '../lib/json-types.ts';
import type { SiftConfig } from '../config/index.ts';
import type { ProgressWriter } from '../lib/progress-writer.ts';
import type { PresetSystemContext } from '../preset-system-context.ts';

export type JsonLogger = {
  path: string;
  write: (event: Record<string, JsonSerializable>) => void;
};
import type { RetainedWebToolCall } from '../web-search/web-tool-command.ts';
import type { ApprovalGate } from './engine/approval-gate.ts';
import type { ChatMessageQueueDelivery } from './engine/queue-delivery.ts';
import type { ChatRunEvidenceRecorder } from './engine/chat-run-evidence.ts';
import type { QuestionGate } from './engine/question-gate.ts';
import type { SubmissionGate } from './engine/submission-gate.ts';
import type { OrchestratorToolHost } from './engine/orchestrator-tool-host.ts';
import type { BackgroundJobs } from './engine/background-jobs.ts';
import type { ChatMessage } from './planner-chat-message.ts';
import { ScorecardSchema } from './engine.ts';
import { ContextWarningProgressEventSchema, type LockWaitProgressEvent } from '../lib/operation-stream.ts';
import { ActivitySummaryProgressEventSchema } from './engine/activity-summary-collector.ts';
import type { RepoSearchTaskKind } from './task-kind.ts';
import type { MockPlannerResponseInput } from '../planner-protocol/mock-response.ts';
import type { GmailTools } from '../gmail/tools-types.ts';
import { ChatStreamQueuedUserMessageSchema } from '@siftkit/contracts';

export type { ActivitySummaryCategory, ActivitySummaryEntry, ActivitySummaryProgressEvent } from './engine/activity-summary-collector.ts';

export type { RetainedWebToolCall } from '../web-search/web-tool-command.ts';

/**
 * Progress events are a wire contract: they cross stdout, SSE and the dashboard before
 * anything renders them. Each kind therefore carries exactly the fields its producer
 * sends, so the compiler can name every producer and consumer of a kind, and consumers
 * narrow instead of coercing whatever happens to be present.
 */
const turnScopedFields = {
  turn: z.number(),
  maxTurns: z.number(),
} as const;

const taskScopedFields = {
  ...turnScopedFields,
  taskId: z.string(),
  elapsedMs: z.number(),
} as const;

/** Crosses the SSE wire to the interactive CLI, which parses it back with this schema. */
export const ApprovalRequestProgressEventSchema = z.object({
  kind: z.literal('approval_request'),
  requestId: z.string(),
  approvalId: z.string(),
  turn: z.number(),
  toolName: z.string(),
  command: z.string(),
  reviewPayload: z.string().optional(),
});
export type ApprovalRequestProgressEvent = z.infer<typeof ApprovalRequestProgressEventSchema>;

/** The token-bearing turn events, named so renderers can parse them instead of reading raw fields. */
export const LlmStartProgressEventSchema = z.object({
  ...turnScopedFields,
  kind: z.literal('llm_start'),
  promptTokenCount: z.number(),
  thinkingTokenCount: z.number(),
  elapsedMs: z.number(),
});
export const LlmEndProgressEventSchema = LlmStartProgressEventSchema.extend({ kind: z.literal('llm_end') });

export const TurnTokenRecordSchema = z.object({
  turn: z.number().int().positive(),
  promptTokens: z.number().int().nonnegative(),
  thinkingTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  toolTokens: z.number().int().nonnegative(),
  generatedChars: z.number().int().nonnegative(),
  thinkingTokensEstimated: z.boolean(),
  outputTokensEstimated: z.boolean(),
});

export const TurnTokenTotalsSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  thinkingTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  toolTokens: z.number().int().nonnegative(),
  thinkingTokensEstimatedCount: z.number().int().nonnegative(),
  outputTokensEstimatedCount: z.number().int().nonnegative(),
});

export const UsageProgressEventSchema = z.object({
  ...turnScopedFields,
  kind: z.literal('usage'),
  record: TurnTokenRecordSchema,
  totals: TurnTokenTotalsSchema,
  charsPerToken: z.number().positive(),
  elapsedMs: z.number(),
});

export const PromptProgressEventSchema = z.object({
  ...turnScopedFields,
  kind: z.literal('prompt'),
  promptTokens: z.number().int().nonnegative(),
  charsPerToken: z.number().positive(),
  elapsedMs: z.number(),
});

export const ToolResultProgressEventSchema = z.object({
  ...turnScopedFields,
  kind: z.literal('tool_result'),
  toolCallId: z.string(),
  activityKind: ToolActivityKindSchema,
  activitySubject: ToolActivitySubjectSchema,
  command: z.string(),
  exitCode: z.number(),
  outputSnippet: z.string(),
  outputTokens: z.number(),
  outputTokensEstimated: z.boolean(),
  promptTokenCount: z.number(),
  thinkingTokenCount: z.number(),
  elapsedMs: z.number(),
});

/** What the run is doing, in a sentence or two, for the person watching; never part of the run's own history. */
export const StatusUpdateProgressEventSchema = z.object({
  ...taskScopedFields, kind: z.literal('status_update'), ...StatusUpdateFieldsSchema.shape,
});

export const RepoSearchProgressEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('model_inventory_start'), elapsedMs: z.number() }),
  z.object({ kind: z.literal('model_inventory_done'), modelCount: z.number(), elapsedMs: z.number() }),
  // The shared warning shape plus the elapsed stamp every repo-search event carries.
  ContextWarningProgressEventSchema.extend({ elapsedMs: z.number() }),
  z.object({ ...taskScopedFields, kind: z.literal('preflight_start'), promptChars: z.number() }),
  z.object({
    ...taskScopedFields,
    kind: z.literal('preflight_tokenize_start'),
    promptChars: z.number(),
    tokenizeTimeoutMs: z.number(),
    tokenizeRetryMaxWaitMs: z.number(),
  }),
  z.object({
    ...taskScopedFields,
    kind: z.literal('preflight_tokenize_done'),
    promptChars: z.number(),
    promptTokenCount: z.number(),
    tokenCountSource: TokenCountSourceSchema.optional(),
    tokenizeElapsedMs: z.number().optional(),
    tokenizeRetryCount: z.number().optional(),
    tokenizeTimeoutMs: z.number().optional(),
    tokenizeRetryMaxWaitMs: z.number().optional(),
    tokenizeStatus: z.string().optional(),
    errorMessage: z.string().optional(),
  }),
  z.object({ ...taskScopedFields, kind: z.literal('preflight_done'), promptChars: z.number(), promptTokenCount: z.number() }),
  LlmStartProgressEventSchema,
  LlmEndProgressEventSchema,
  UsageProgressEventSchema,
  PromptProgressEventSchema,
  z.object({ ...turnScopedFields, kind: z.literal('thinking'), thinkingText: z.string() }),
  z.object({ ...turnScopedFields, kind: z.literal('narration'), narrationText: z.string() }),
  z.object({ ...turnScopedFields, kind: z.literal('answer'), answerText: z.string() }),
  StatusUpdateProgressEventSchema,
  // turn comes from the break itself; the remaining task fields are the shared ones.
  PromptCacheBreakSchema.extend({
    kind: z.literal('prompt_cache_break'),
    taskId: z.string(),
    maxTurns: z.number(),
    elapsedMs: z.number(),
  }),
  z.object({
    ...turnScopedFields,
    kind: z.literal('tool_start'),
    toolCallId: z.string(),
    activityKind: ToolActivityKindSchema,
    activitySubject: ToolActivitySubjectSchema,
    command: z.string(),
    promptTokenCount: z.number(),
    thinkingTokenCount: z.number(),
    elapsedMs: z.number(),
  }),
  ToolResultProgressEventSchema,
  ApprovalRequestProgressEventSchema,
  z.object({
    kind: z.literal('approval_auto'),
    requestId: z.string(),
    turn: z.number(),
    toolName: z.string(),
    command: z.string(),
    verdict: z.string(),
    reason: z.string(),
  }),
  ActivitySummaryProgressEventSchema,
  ChatStreamQueuedUserMessageSchema.extend({
    kind: z.literal('queued_user_message'),
  }),
]);

export type RepoSearchProgressEvent = z.infer<typeof RepoSearchProgressEventSchema>;

export type RepoSearchProgressEventKind = RepoSearchProgressEvent['kind'];


/** What actually travels an operation's progress channel: engine events plus the transport's own lock-wait heartbeat. */
export type OperationProgressEvent = RepoSearchProgressEvent | LockWaitProgressEvent;

export const RepoSearchMockCommandResultSchema = z.strictObject({
  exitCode: z.number().int().finite().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  delayMs: z.number().nonnegative().finite().optional(),
  /** Bytes the mocked command's output window dropped from the middle, for windowed digests. */
  droppedBytes: z.number().int().nonnegative().finite().optional(),
});
export type RepoSearchMockCommandResult = z.infer<typeof RepoSearchMockCommandResultSchema>;

/** A named zod schema a run's finishing answer must parse to. */
export type RepoSearchAnswerSchema = { name: string; schema: z.ZodType };

export type RepoSearchExecutionRequest = {
  presetId: string;
  requestId?: string;
  startedAtUtc?: string;
  prompt: string;
  repoRoot: string;
  taskKind?: RepoSearchTaskKind;
  statusBackendUrl?: string;
  /** The admitted execution snapshot; its active model preset is the model the run executes on and records. */
  config?: SiftConfig;
  additionalPromptPrefix?: string;
  allowedTools?: string[];
  /**
   * Explicit per-run web-tool intent. Unset means "use `config.WebSearch.EnabledDefault`".
   * Chat sets it from the session toggle; repo-search and repo-agent leave it unset.
   */
  webToolsEnabled?: boolean;
  /**
   * The Gmail extension this run may read, threaded along the same chain as the run's web tools: the
   * surface that has a mail capability hands the object over, and its ABSENCE is the honest answer to
   * "this run has no mail capability". `offersTools()` answers the rest — extension off, private mode
   * on, or no mailbox connected — and the mail tool descriptions name only what that reports.
   */
  gmail?: GmailTools;
  history?: ChatMessage[];
  systemPrompt?: string;
  thinkingEnabled?: boolean;
  maxTurns?: number;
  logFile?: string;
  availableModels?: string[];
  mockResponses?: MockPlannerResponseInput[];
  mockCommandResults?: Record<string, RepoSearchMockCommandResult>;
  retainedWebToolCalls?: RetainedWebToolCall[];
  initialUserImages?: readonly string[];
  progressWriter?: ProgressWriter<RepoSearchProgressEvent>;
  approvalGate?: ApprovalGate;
  queueDelivery?: ChatMessageQueueDelivery;
  /** Durable chat evidence writer; a Web operation supplies one, a CLI run does not. */
  evidenceRecorder?: ChatRunEvidenceRecorder;
  /** The Web run's question channel; its presence is what offers the web chat tools. */
  questionGate?: QuestionGate;
  /** Code that judges each finish before the run accepts it: an orchestrator worker's checks. */
  submissionGate?: SubmissionGate;
  /** The run's background jobs; its presence is what offers `job`. The caller that made it disposes it. */
  backgroundJobs?: BackgroundJobs;
  /** Someone watches this run in the dashboard, so it writes status updates. */
  statusUpdates?: boolean;
  /** The orchestrator run that executes its parent's own tools; its presence is what offers them. */
  orchestratorTools?: OrchestratorToolHost;
  /** A fixed system context used instead of one built from the preset: an orchestrator parent's run-start snapshot. */
  systemContext?: PresetSystemContext;
  /** The shape a finishing answer must parse to; an answer that fails it gets one constrained repair turn. */
  answerSchema?: RepoSearchAnswerSchema;
  abortSignal?: AbortSignal;
};

export const RepoSearchExecutionResultSchema = z.object({
  requestId: z.string(),
  transcriptPath: z.string(),
  artifactPath: z.string(),
  scorecard: ScorecardSchema,
  turnRecords: z.array(TurnTokenRecordSchema),
});
export type RepoSearchExecutionResult = z.infer<typeof RepoSearchExecutionResultSchema>;
