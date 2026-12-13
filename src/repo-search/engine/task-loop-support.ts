import { WORKER_FINISH_REQUIRED } from './forced-finish.ts';
import { getActiveModelPreset, type SiftConfig } from '../../config/index.ts';
import { z } from '../../lib/zod.ts';
import { toError } from '../../lib/errors.ts';
import { ModelJson } from '../../lib/model-json.ts';
import type { TemporaryTimingRecorder } from '../../lib/temporary-timing-recorder.ts';
import { LENGTH_FINISH_REASON, LOOP_DETECTED_EOS_REASON, type StreamStop } from '../../llm-protocol/types.ts';
import type { PresetSystemContext } from '../../preset-system-context.ts';
import { ToolTypeStatsSchema } from '../../status-server/metrics.ts';
import { type PlannerActionResponse, type PlannerThinkingFlags } from '../planner-protocol.ts';
import type { ChatMessage } from '../planner-chat-message.ts';
import type { PlannerToolDefinition } from '../../planner-protocol/json-schema.ts';
import type { MockPlannerResponseInput } from '../../planner-protocol/mock-response.ts';
import { ReadOverlapSummarySchema } from './read-overlap.ts';
import { TaskCommandSchema } from '../prompts.ts';
import { ChatGroundingStatusSchema } from '../chat-grounding-policy.ts';
import type {
  JsonLogger,
  RetainedWebToolCall,
  RepoSearchAnswerSchema,
  RepoSearchMockCommandResult,
  RepoSearchProgressEvent,
} from '../types.ts';
import { detectRecentTokenRepetition, type TokenRepetitionDetection } from '../repetition-guard.ts';
import { WebResearchTools } from '../../web-search/web-research-tools.ts';
import type { WebSearchConfig } from '../../web-search/types.ts';
import type { ProgressWriter } from '../../lib/progress-writer.ts';
import type { ApprovalGate } from './approval-gate.ts';
import type { RepoSearchRuntimeProfile } from './runtime-profile.ts';
import type { ChatMessageQueueDelivery } from './queue-delivery.ts';
import type { ChatRunEvidenceRecorder } from './chat-run-evidence.ts';
import type { QuestionGate } from './question-gate.ts';
import type { SubmissionGate } from './submission-gate.ts';
import type { OrchestratorToolHost } from './orchestrator-tool-host.ts';
import type { BackgroundJobs } from './background-jobs.ts';
import type { GmailTools } from '../../gmail/tools-types.ts';
import { InferenceThroughputSchema, type ThroughputAuditOperation } from '@siftkit/contracts';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_TIMEOUT_MS = 120_000;

const TOOL_BUDGET_PERCENT_NOTICES = [25, 50, 75] as const;
const TOOL_BUDGET_COUNTDOWN_WINDOW = 9;

/** The one sentence shared by the rejection error and the in-band notice, so the model never sees two disagreeing limit messages. */
export function buildToolLimitReachedSummary(usedTurns: number, toolCallLimit: number): string {
  return `Tool-call limit reached (${usedTurns}/${toolCallLimit} turns used).`;
}

export const TRUNCATED_FINISH_MESSAGE =
  'Your previous response was cut off before completion. Continue from where you stopped and return the complete final answer.';

/** Closed vocabulary for the `turn_finish_truncated.reason` log field. */
export type StreamTruncation = 'backend_repetition_loop' | 'max_tokens';

const STREAM_TRUNCATION_LABELS: Record<StreamTruncation, string> = {
  backend_repetition_loop: 'the backend detected a repetition loop',
  max_tokens: 'the max-token cap was reached',
};

/**
 * Names why a generation ended before the model finished, or null when the stream completed
 * normally. The single interpreter of `StreamStop`: the finish gate, its log reason and the
 * transcript replay all read this. Structural: it never re-asks the model whether it is sure.
 */
export function describeStreamTruncation(stop: StreamStop): StreamTruncation | null {
  if (stop.backendEosReason === LOOP_DETECTED_EOS_REASON) {
    return 'backend_repetition_loop';
  }
  if (stop.finishReason === LENGTH_FINISH_REASON) {
    return 'max_tokens';
  }
  return null;
}

/** The line prepended to a replayed assistant turn so the model sees why that turn ended. */
export function buildStreamStopNotice(truncation: StreamTruncation): string {
  return `[SiftKit] Generation stopped early: ${STREAM_TRUNCATION_LABELS[truncation]}.`;
}

/**
 * Turns reserved after the tool budget is exhausted so the model can still deliver its final
 * answer. Deliberately its own constant: it is not the forced-finish retry budget, and retuning
 * one must not silently retune the other.
 */
export const POST_LIMIT_ANSWER_SLACK_TURNS = 3;

/**
 * True once `usedTurns` tool-calling turns have consumed the budget. The one boundary behind the
 * tool refusal, the in-band limit notice and the truncated-finish gate, so they cannot drift apart.
 */
export function isToolBudgetSpent(usedTurns: number, toolCallLimit: number): boolean {
  return usedTurns >= toolCallLimit;
}

/**
 * In-band budget notice appended to the last tool result of a turn; null when no threshold was
 * crossed. `usedTurns` is the turn that just executed tools, so the notice the model reads on
 * turn N+1 always agrees with the gate that will run on turn N+1.
 */
export function buildToolBudgetNotice(usedTurns: number, toolCallLimit: number, nativeFinish = false): string | null {
  if (isToolBudgetSpent(usedTurns, toolCallLimit)) {
    const prefix = `[tool budget] ${buildToolLimitReachedSummary(usedTurns, toolCallLimit)}`;
    if (nativeFinish) return `${prefix} ${WORKER_FINISH_REQUIRED}`;
    return `${prefix} You must finish now: reply with your final answer as content only — any further tool call will be rejected.`;
  }
  const remaining = toolCallLimit - usedTurns;
  if (remaining <= TOOL_BUDGET_COUNTDOWN_WINDOW) {
    return `[tool budget] ${remaining} tool-call turn${remaining === 1 ? '' : 's'} remaining (${usedTurns}/${toolCallLimit} used). Prioritize verification and finishing.`;
  }
  for (const percent of TOOL_BUDGET_PERCENT_NOTICES) {
    if (usedTurns === Math.ceil((percent / 100) * toolCallLimit)) {
      return `[tool budget] ${percent}% of the tool-call budget used (${usedTurns}/${toolCallLimit} turns).`;
    }
  }
  return null;
}

const DEFAULT_ENGINE_WEB_SEARCH_CONFIG: WebSearchConfig = {
  EnabledDefault: false,
  Providers: {
    tavily: { Enabled: false, ApiKey: '' },
    firecrawl: { Enabled: false, ApiKey: '' },
  },
  ProviderOrder: ['tavily', 'firecrawl'],
  ResultCount: 5,
  FetchMaxPages: 3,
  TimeoutMs: 15000,
  FetchMaxCharacters: 12000,
};

export function buildWebToolsForTaskLoop(config?: SiftConfig): WebResearchTools {
  return new WebResearchTools(config?.WebSearch ?? DEFAULT_ENGINE_WEB_SEARCH_CONFIG);
}

function buildToolOutputRepetitionWarning(detection: TokenRepetitionDetection): string {
  return `SiftKit stopped tool output early: recent tokens repeated every ${detection.periodTokens} tokens across the last ${detection.windowTokens} tokens after ${detection.totalTokens} tokens.`;
}

export function applyToolOutputRepetitionGuard(text: string): string {
  const detection = detectRecentTokenRepetition(text);
  if (!detection) {
    return text;
  }
  return [buildToolOutputRepetitionWarning(detection), detection.truncatedText]
    .filter((part) => part.trim().length > 0)
    .join('\n')
    .trim();
}

// ---------------------------------------------------------------------------
// Task definitions
// ---------------------------------------------------------------------------

export type TaskDefinition = {
  id: string;
  question: string;
};

// ---------------------------------------------------------------------------
// Task result type
// ---------------------------------------------------------------------------

/**
 * Every way a task loop can stop. Only `finish` is a genuine completion — the rest are aborts, and
 * the scorecard must not report them as passes. `context_overflow` is an abort too: the prompt
 * outgrew the window and the loop was forced to answer from the transcript as it stands. Closed so
 * a new stop condition fails to compile rather than silently scoring as a pass.
 */
export const TASK_END_REASONS = [
  'finish',
  'max_turns',
  'invalid_response_limit',
  'forced_finish_attempt_limit',
  'mock_responses_exhausted',
  'context_overflow',
] as const;
export const TaskEndReasonSchema = z.enum(TASK_END_REASONS);
export type TaskEndReason = z.infer<typeof TaskEndReasonSchema>;

export const TaskResultSchema = z.object({
  id: z.string(),
  question: z.string(),
  reason: TaskEndReasonSchema,
  turnsUsed: z.number(),
  /** The run's turn cap, carried on the result so persisted tool bubbles can report it. */
  maxTurns: z.number().int().positive(),
  safetyRejects: z.number(),
  invalidResponses: z.number(),
  /** Tool calls refused before execution: forced-finish budget, duplicate call, duplicate web tool. */
  rejectedCalls: z.number(),
  /** Commands that actually ran and returned a non-zero exit code. */
  nonZeroExits: z.number(),
  commands: z.array(TaskCommandSchema),
  turnThinking: z.record(z.coerce.number(), z.string()),
  finalOutput: z.string(),
  /** Raw summary text from the run's last compaction; empty when the run never compacted. */
  compactionSummary: z.string(),
  /**
   * Repository-relative paths this task actually wrote to. Recorded independently of the final
   * output so a run that ends without acknowledging its own edits still reports them.
   */
  mutatedPaths: z.array(z.string()),
  groundingStatus: ChatGroundingStatusSchema.optional(),
  promptTokens: z.number(),
  outputTokens: z.number(),
  toolTokens: z.number(),
  thinkingTokens: z.number(),
  outputTokensEstimatedCount: z.number(),
  thinkingTokensEstimatedCount: z.number(),
  promptCacheTokens: z.number(),
  promptEvalTokens: z.number(),
  promptEvalDurationMs: z.number(),
  generationDurationMs: z.number(),
  speculativeAcceptedTokens: z.number(),
  speculativeGeneratedTokens: z.number(),
  toolStats: z.record(z.string(), ToolTypeStatsSchema),
  readOverlapSummary: ReadOverlapSummarySchema,
  /** Canonical per-request fold of every model call the task made, rejected attempts included. */
  throughput: InferenceThroughputSchema,
});
export type TaskResult = z.infer<typeof TaskResultSchema>;

/**
 * A task passed iff it ended by finishing. A run that stopped on a turn, invalid-response or
 * forced-finish limit did not answer the question; scoring it as a pass is how run 100b487d
 * reported verdict=pass while its own terminal synthesis said "Incomplete". Command exit codes
 * are telemetry, not verdict input: TDD red runs and recovered failures are normal work (runs
 * ac543c1c, ceeedb28 were falsely failed by the old exit-code gate).
 */
export function taskPassed(task: Pick<TaskResult, 'reason'>): boolean {
  return task.reason === 'finish';
}

/** Why a finishing answer does not parse to its schema, or null when it does. */
export function findAnswerSchemaProblem(finalOutput: string, answerSchema: RepoSearchAnswerSchema): string | null {
  try {
    ModelJson.parseObject(finalOutput, answerSchema.schema, answerSchema.name);
    return null;
  } catch (error) {
    return toError(error).message;
  }
}

// ---------------------------------------------------------------------------
// Task loop options
// ---------------------------------------------------------------------------

export type RunTaskLoopOptions = {
  repoRoot: string;
  /** The status server this run notifies; unset means the CLI's configured server. */
  statusBackendUrl?: string;
  model: string;
  baseUrl: string;
  /** The loop's single source of model, samplers and budgets — mock runs supply one too. */
  config: SiftConfig;
  /** The run's audit identity; every planner, approval, compaction and synthesis request under it. */
  throughputAudit: ThroughputAuditOperation;
  totalContextTokens?: number;
  timeoutMs?: number;
  maxTurns?: number;
  maxInvalidResponses?: number;
  runtimeProfile: RepoSearchRuntimeProfile;
  streamFinishAsAnswer?: boolean;
  thinkingEnabledOverride?: boolean;
  systemPromptOverride?: string;
  historyMessages?: ChatMessage[];
  initialUserImages?: readonly string[];
  plannerToolDefinitions: readonly PlannerToolDefinition[];
  systemContext: PresetSystemContext;
  /** The shape a finishing answer must parse to; an answer that fails it gets one constrained repair turn. */
  answerSchema?: RepoSearchAnswerSchema;
  mockResponses?: MockPlannerResponseInput[];
  mockCommandResults?: Record<string, RepoSearchMockCommandResult>;
  retainedWebToolCalls?: RetainedWebToolCall[];
  abortSignal?: AbortSignal;
  logger?: JsonLogger | null;
  progressWriter?: ProgressWriter<RepoSearchProgressEvent>;
  approvalGate?: ApprovalGate;
  timingRecorder?: TemporaryTimingRecorder | null;
  /** Server-owned FIFO delivery, consumed only after a complete tool batch is appended. */
  queueDelivery?: ChatMessageQueueDelivery;
  /** Durable evidence for a run bound to a Web chat; absent for terminal and benchmark runs. */
  evidenceRecorder?: ChatRunEvidenceRecorder;
  /** The Web run's question channel that ask_user parks on; absent wherever ask_user is not offered. */
  questionGate?: QuestionGate;
  /** Code that judges each finish; a rejection continues the same conversation with its feedback. */
  submissionGate?: SubmissionGate;
  /** The orchestrator run executing its parent's own tools; only an orchestrator parent has one. */
  orchestratorTools?: OrchestratorToolHost;
  /** The run's background jobs; absent wherever `job` is not offered. */
  backgroundJobs?: BackgroundJobs;
  /**
   * The Gmail extension this run may read, from the run request. Its ABSENCE is the honest answer to
   * "this run has no mail capability": the mail tools then refuse with the Settings pointer, and the
   * run's `Gmail.RequestsPerRun` budget they would have shared is never spent.
   */
  gmail?: GmailTools;
  statusUpdates?: boolean;
};

function isPlannerReasoningEnabled(config: SiftConfig): boolean {
  return getActiveModelPreset(config).Reasoning === 'on';
}

function isPlannerReasoningContentEnabled(config: SiftConfig): boolean {
  return isPlannerReasoningEnabled(config) && getActiveModelPreset(config).ReasoningContent;
}

function isPlannerPreserveThinkingEnabled(config: SiftConfig): boolean {
  return isPlannerReasoningContentEnabled(config) && getActiveModelPreset(config).PreserveThinking;
}

/** The one place the prefix-affecting rendering flags are derived from config. */
export function resolvePlannerThinkingFlags(
  config: SiftConfig,
  thinkingEnabledOverride?: boolean,
): PlannerThinkingFlags {
  const thinkingEnabled = typeof thinkingEnabledOverride === 'boolean'
    ? thinkingEnabledOverride
    : isPlannerReasoningEnabled(config);
  const reasoningContentEnabled = thinkingEnabled && isPlannerReasoningContentEnabled(config);
  return {
    thinkingEnabled,
    reasoningContentEnabled,
    preserveThinking: reasoningContentEnabled && isPlannerPreserveThinkingEnabled(config),
  };
}

export function isPlannerMaintainPerStepThinkingEnabled(config: SiftConfig): boolean {
  return isPlannerReasoningEnabled(config) && getActiveModelPreset(config).MaintainPerStepThinking;
}

/**
 * The stream-stop notice lives only here: the model sees why its last turn ended when the turn is
 * replayed, while an accepted answer is returned exactly as the model wrote it.
 */
export function buildAssistantReplayMessage(response: Pick<PlannerActionResponse, 'text' | 'thinkingText' | 'stop'>): ChatMessage {
  const truncation = describeStreamTruncation(response.stop);
  const content = truncation === null
    ? response.text
    : [buildStreamStopNotice(truncation), response.text].filter((part) => part.length > 0).join('\n');
  const thinkingText = response.thinkingText.trim();
  return {
    role: 'assistant',
    content,
    ...(thinkingText ? { reasoning_content: thinkingText } : {}),
  };
}

// ---------------------------------------------------------------------------
// Shared loop control state
// ---------------------------------------------------------------------------

export type TurnOutcome = 'continue' | 'stop';

export type LoopCounters = {
  invalidResponses: number;
  rejectedCalls: number;
  nonZeroExits: number;
  safetyRejects: number;
  reason: TaskEndReason;
};

/**
 * Why a tool call was rejected. Every rejection is logged as a `turn_command_result` with a null
 * exit code, so the event alone cannot say whether the run refused the call on a budget or screened
 * it as unsafe. Naming the kind at the emit site is what lets a consumer reproduce the engine's
 * split — `safety` tallies to `safetyRejects`, `invalid` to `invalidResponses`, the rest to `rejectedCalls`.
 * `failed` is a call its tool could not do, such as a missing file or a bad pattern.
 */
export const RejectionKindSchema = z.enum(['budget', 'duplicate', 'safety', 'invalid', 'failed']);
export type RejectionKind = z.infer<typeof RejectionKindSchema>;

/**
 * An executed tool action steps the invalid-response budget back down. The guard exists to catch a
 * model wedged in a loop of malformed actions, not to punish a long run for three scattered mistakes,
 * so the count is per-streak rather than lifetime. Only an action that cleared every screen and ran
 * counts — a command that exits non-zero (a TDD red step) still decays, but an action rejected as a
 * duplicate, as unsafe, or by forced-finish mode does not.
 */
export function decayInvalidResponses(counters: LoopCounters): void {
  counters.invalidResponses = Math.max(0, counters.invalidResponses - 1);
}
