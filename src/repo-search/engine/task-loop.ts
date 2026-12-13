import { buildUserContent } from '../../llm-protocol/image-attachments.ts';
import {
  SIFT_DEFAULT_ENGINE_REASONING_BUDGET_MESSAGE,
  getActiveModelPreset,
  getConfiguredContextTokens,
  getStatusBackendUrl,
} from '../../config/index.ts';
import { AgentLoop } from '../../agent-loop/agent-loop.ts';
import type {
  AgentLoopAction,
  AgentLoopFinishAction,
  AgentLoopFinishEvaluation,
  AgentLoopInvalidResponseResult,
  AgentLoopModelData,
  AgentLoopModelResponse,
  AgentLoopPreparedTurn,
  AgentLoopResponseContext,
  AgentLoopToolAction,
  AgentLoopToolExecution,
  AgentLoopToolResult,
} from '../../agent-loop/types.ts';
import { NativePlannerResponseError, NativePlannerToolCallError } from '../../planner-protocol/native-actions.ts';
import type { InferenceToolDefinition, NormalizedInferenceChatResponse } from '../../llm-protocol/types.ts';
import { toProtocolTools } from '../../providers/inference.ts';
import { PromptTokenCounter } from '../../providers/prompt-token-counter.ts';
import { buildIgnorePolicy, type IgnorePolicy } from '../command-safety.ts';
import {
  PLANNER_REASONING_BUDGET_MESSAGE,
  captureExecutingPlannerRequest,
  requestApprovalVerdict as requestApprovalVerdictRequest,
  requestStatusUpdate as requestStatusUpdateRequest,
  requestRepoSearchPlannerProtocolAction,
  serializeProtocolMessages,
  toProtocolChatMessages,
  type CompactionCacheOrigin,
  type ExecutingPlannerRequest,
  type PlannerActionResponse,
  type PlannerResponseConstraint,
  type PlannerThinkingFlags,
} from '../planner-protocol.ts';
import { buildPlannerJsonSchema, type PlannerToolDefinition } from '../../planner-protocol/json-schema.ts';
import {
  RepoSearchActionAdapter,
  RepoSearchPlannerModelClient,
  RepoSearchPromptAdapter,
  RepoSearchResultAssembler,
  RepoSearchToolAdapter,
} from '../agent-loop-adapter.ts';
import {
  buildAnswerRepairInstruction,
  buildTaskInitialUserPrompt,
  buildTaskSystemPrompt,
  buildTerminalSynthesisInstruction,
  type TaskCommand,
} from '../prompts.ts';
import { evaluateFinishAttempt } from '../../tool-loop-governor.ts';
import {
  CHAT_GROUNDING_FINAL_ANSWER_INSTRUCTION,
  ChatGroundingPolicy,
} from '../chat-grounding-policy.ts';
import { WebResearchTools } from '../../web-search/web-research-tools.ts';
import { GmailRequestBudget } from '../../gmail/client.ts';
import { throwIfAborted } from '../../lib/abort.ts';
import { toError } from '../../lib/errors.ts';
import { SilentProgressWriter } from '../../lib/progress-writer.ts';
import { DuplicateTracker } from './duplicate-tracker.ts';
import { ForcedFinishController, WORKER_FINISH_REQUIRED } from './forced-finish.ts';
import { ProgressReporter } from './progress-reporter.ts';
import { PromptPreparer, type PreparedTurnBudget } from './prompt-preparer.ts';
import { announceQueuedUserMessages } from './queue-delivery.ts';
import { ReadWindowGovernor } from './read-window-governor.ts';
import { DEFAULT_MAX_INVALID_RESPONSES } from './runtime-profile.ts';
import {
  buildAssistantReplayMessage,
  buildToolLimitReachedSummary,
  buildWebToolsForTaskLoop,
  DEFAULT_TIMEOUT_MS,
  describeStreamTruncation,
  findAnswerSchemaProblem,
  isPlannerMaintainPerStepThinkingEnabled,
  isToolBudgetSpent,
  POST_LIMIT_ANSWER_SLACK_TURNS,
  resolvePlannerThinkingFlags,
  type LoopCounters,
  type RunTaskLoopOptions,
  type TaskDefinition,
  type TaskResult,
  TRUNCATED_FINISH_MESSAGE,
  type TurnOutcome,
} from './task-loop-support.ts';
import { TerminalSynthesizer } from './terminal-synthesizer.ts';
import { ToolActionProcessor } from './tool-action-processor.ts';
import { ToolResultBudgeter } from './tool-result-budgeter.ts';
import { TokenUsageTracker, type ResolvedResponseTokens } from './token-usage.ts';
import type { TurnTokenRecord } from './turn-token-record.ts';
import { ToolStatsRecorder } from './tool-stats.ts';
import { TranscriptManager } from './transcript-manager.ts';
import { PromptCacheWatch } from './prompt-cache-watch.ts';
import { StatusUpdates } from './status-updates.ts';
import { TranscriptCompactor } from './transcript-compactor.ts';
import { DEFAULT_MAX_TURNS, TurnBudget } from './turn-budget.ts';
import { ThinkingRetentionPolicy } from '../../thinking-retention-policy.ts';
import { resolveImageTokenBudget } from '../../llm-protocol/image-token-budget.ts';
import type { ImageTokenBudget } from '@siftkit/contracts';
import type { ApprovalRequester } from './approval-gate.ts';
import { LlmApprovalGate } from './llm-approval-gate.ts';
import { ModeSwitchedApprovalRequester } from './approval-mode-requester.ts';
import type { RepoSearchLoopKind } from '../task-kind.ts';

export {
  DEFAULT_TIMEOUT_MS,
  type RunTaskLoopOptions,
  type TaskDefinition,
  type TaskResult,
} from './task-loop-support.ts';
export { DEFAULT_MAX_TURNS } from './turn-budget.ts';

type RepoSearchModelData = AgentLoopModelData & {
  kind: 'repo-search';
  plannerResponse: PlannerActionResponse;
  resolvedTokens: ResolvedResponseTokens;
};

function isRepoSearchModelData(data: AgentLoopModelData | null): data is RepoSearchModelData {
  return data?.kind === 'repo-search';
}

function getRepoSearchModelData(context: AgentLoopResponseContext): RepoSearchModelData {
  const data = context.modelData;
  if (!isRepoSearchModelData(data)) {
    throw new Error('Repo-search AgentLoop context is missing planner response data.');
  }
  return data;
}

/**
 * The tool budget is counted in turns, not in executed batches: a turn spent on a rejected finish
 * or an invalid response must not hand back a tool-calling turn. `usedTurns` is the number of
 * turns already consumed before the turn about to run. The rejection message reports the cap
 * rather than `usedTurns` because the post-limit answer slack lets `usedTurns` exceed it.
 */
export function enforceToolCallLimit(
  actions: AgentLoopAction[],
  usedTurns: number,
  toolCallLimit: number,
  nativeFinish = false,
): AgentLoopAction[] {
  const requestsTools = actions.some((action) => action.kind === 'tool');
  if (requestsTools && isToolBudgetSpent(usedTurns, toolCallLimit)) {
    const instruction = nativeFinish ? WORKER_FINISH_REQUIRED : 'Do not call tools again; return your final answer as content.';
    throw new NativePlannerResponseError(`${buildToolLimitReachedSummary(toolCallLimit, toolCallLimit)} ${instruction}`);
  }
  return actions;
}

// ---------------------------------------------------------------------------
// Task loop orchestrator
// ---------------------------------------------------------------------------

export class TaskLoop {
  private readonly task: TaskDefinition;
  private readonly options: RunTaskLoopOptions;
  private readonly taskStartedAt: number;
  private readonly maxTurns: number;
  private readonly maxInvalidResponses: number;
  private readonly webTools: WebResearchTools;
  /** The run's single `Gmail.RequestsPerRun` budget, charged by every mail call the run makes. */
  private readonly gmailBudget: GmailRequestBudget;
  private readonly tokenUsage: TokenUsageTracker;
  private readonly toolStats: ToolStatsRecorder;
  private readonly budget: TurnBudget;
  private readonly useEstimatedTokensOnly: boolean;
  private readonly plannerThinking: PlannerThinkingFlags;
  private readonly plannerMaintainPerStepThinking: boolean;
  private readonly loopKind: RepoSearchLoopKind;
  private readonly streamFinishAsAnswer: boolean;
  private readonly plannerBudgetMessageOverride: string | null;
  private readonly plannerToolDefinitions: readonly PlannerToolDefinition[];
  private readonly plannerProtocolTools: readonly InferenceToolDefinition[];
  private readonly allowedPlannerToolNames: string[];
  private readonly chatWebGroundingEnabled: boolean;
  private readonly chatWebGroundingPolicy: ChatGroundingPolicy;
  private readonly ignorePolicy: IgnorePolicy;
  private readonly successfulToolCalls: Array<{ toolName: string; promptResultText: string }> = [];
  private readonly mutatedPaths = new Set<string>();
  private readonly duplicates = new DuplicateTracker();
  private readonly forcedFinish: ForcedFinishController;
  private truncatedFinishRejected = false;
  private runningJobFinishRejected = false;
  /** What the run's end killed; told to whoever reads its output. */
  private stoppedJobsNote: string | null = null;
  private readonly readWindows = new ReadWindowGovernor();
  private readonly visionEnabled: boolean;
  private readonly visionImageRetention: number;
  private readonly visionMaxImagePixels: number;
  private readonly imageTokenBudget: ImageTokenBudget;
  private readonly liveImagePathKeys = new Set<string>();
  private readonly progress: ProgressReporter;
  private readonly transcript: TranscriptManager;
  private readonly promptPreparer: PromptPreparer;
  /** One per run: the preparer, compactor and synthesizer reuse each other's counts. */
  private readonly promptTokenCounter = new PromptTokenCounter();
  private readonly toolActions: ToolActionProcessor;

  private readonly commands: TaskCommand[] = [];
  private readonly turnThinking: Record<number, string> = {};
  private readonly counters: LoopCounters = {
    invalidResponses: 0,
    rejectedCalls: 0,
    nonZeroExits: 0,
    safetyRejects: 0,
    reason: 'max_turns',
  };
  private finalOutput = '';
  private lastCompactionSummary = '';
  private readonly promptCacheWatch = new PromptCacheWatch();
  /** Null when nobody watches the run, or when its model is mocked. */
  private readonly statusUpdates: StatusUpdates | null;
  private turnsUsed = 0;
  private mockResponseIndex = 0;
  private executingPlannerRequest: ExecutingPlannerRequest | null = null;

  constructor(task: TaskDefinition, options: RunTaskLoopOptions) {
    const evidenceSignal = options.evidenceRecorder?.abortSignal;
    if (evidenceSignal) options = { ...options,
      abortSignal: options.abortSignal ? AbortSignal.any([options.abortSignal, evidenceSignal]) : evidenceSignal };
    this.task = task;
    this.options = options;
    const activePreset = getActiveModelPreset(options.config);
    this.visionEnabled = activePreset.VisionEnabled === true;
    this.visionImageRetention = activePreset.VisionImageRetention;
    this.visionMaxImagePixels = activePreset.VisionMaxImagePixels;
    this.imageTokenBudget = resolveImageTokenBudget(activePreset);
    this.taskStartedAt = Date.now();
    this.maxTurns = Math.max(1, Number(options.maxTurns || DEFAULT_MAX_TURNS));
    this.maxInvalidResponses = Math.max(1, Number(options.maxInvalidResponses || DEFAULT_MAX_INVALID_RESPONSES));
    this.webTools = buildWebToolsForTaskLoop(options.config);
    // Built once for the run, like the web tools above: a runaway mail loop stops at the configured
    // `Gmail.RequestsPerRun` instead of at an arbitrary call count, and the next run starts fresh.
    this.gmailBudget = new GmailRequestBudget(options.config.Gmail.RequestsPerRun);
    this.useEstimatedTokensOnly = Array.isArray(options.mockResponses);
    this.tokenUsage = new TokenUsageTracker(options.config, this.useEstimatedTokensOnly);
    this.toolStats = new ToolStatsRecorder();
    const contextTokens = getConfiguredContextTokens(options.config);
    this.budget = new TurnBudget({
      totalContextTokens: options.totalContextTokens || contextTokens.totalContextTokens,
      compactionReserveTokens: contextTokens.compactionReserveTokens,
      maxTurns: this.maxTurns,
    });
    this.plannerThinking = resolvePlannerThinkingFlags(options.config, options.thinkingEnabledOverride);
    this.plannerMaintainPerStepThinking = this.plannerThinking.thinkingEnabled
      ? isPlannerMaintainPerStepThinkingEnabled(options.config)
      : true;
    this.loopKind = options.runtimeProfile.loopKind;
    this.streamFinishAsAnswer = options.streamFinishAsAnswer === true;
    // A preset message that differs from the stock default is a deliberate user
    // choice and outranks the planner wording; chat answers the user directly,
    // so the answer-oriented preset/default message is already right there.
    const presetBudgetMessageCustomized = Boolean(activePreset.ReasoningBudgetMessage)
      && activePreset.ReasoningBudgetMessage !== SIFT_DEFAULT_ENGINE_REASONING_BUDGET_MESSAGE;
    this.plannerBudgetMessageOverride = this.loopKind === 'chat' || presetBudgetMessageCustomized
      ? null
      : PLANNER_REASONING_BUDGET_MESSAGE;
    this.plannerToolDefinitions = options.plannerToolDefinitions;
    this.forcedFinish = new ForcedFinishController(this.plannerToolDefinitions.some((tool) => tool.kind === 'finish'));
    this.plannerProtocolTools = toProtocolTools(this.plannerToolDefinitions);
    const activePlannerToolNames = this.plannerToolDefinitions.map((toolDefinition) => toolDefinition.function.name);
    this.allowedPlannerToolNames = activePlannerToolNames;
    this.chatWebGroundingEnabled = this.loopKind === 'chat'
      && this.allowedPlannerToolNames.includes('web_search')
      && this.allowedPlannerToolNames.includes('web_fetch');
    this.chatWebGroundingPolicy = new ChatGroundingPolicy({
      enabled: this.chatWebGroundingEnabled,
      retainedWebToolCalls: options.retainedWebToolCalls,
    });
    this.ignorePolicy = buildIgnorePolicy(options.repoRoot);

    const baseSystemPrompt = typeof options.systemPromptOverride === 'string' && options.systemPromptOverride.trim()
      ? options.systemPromptOverride.trim()
      : buildTaskSystemPrompt(options.systemContext, this.plannerToolDefinitions);
    const systemPromptContent = this.chatWebGroundingEnabled
      ? `${baseSystemPrompt}\n\n${CHAT_GROUNDING_FINAL_ANSWER_INSTRUCTION}`
      : baseSystemPrompt;
    this.progress = new ProgressReporter({
      progressWriter: options.progressWriter ?? new SilentProgressWriter(),
      taskId: task.id,
      maxTurns: this.maxTurns,
      taskStartedAt: this.taskStartedAt,
    });
    this.statusUpdates = options.statusUpdates === true && options.mockResponses === undefined
      ? new StatusUpdates({ requester: this, progress: this.progress, logger: options.logger ?? null }) : null;
    const initialQueuedMessages = options.queueDelivery?.initial() ?? [];
    this.transcript = new TranscriptManager({
      systemPromptContent,
      historyMessages: options.historyMessages || [],
      initialUserContent: this.loopKind === 'chat'
        ? task.question
        : buildTaskInitialUserPrompt(task.question),
      initialUserImages: options.initialUserImages || [],
      initialFollowupMessages: initialQueuedMessages.slice(1).map((message) => ({ role: 'user' as const, content: buildUserContent(message.content, message.images), chatMessageId: message.id })),
      initialQueueMessageIds: initialQueuedMessages.map(message => message.id),
      liveImagePathKeys: this.liveImagePathKeys,
      contextRecorder: options.evidenceRecorder,
    });
    announceQueuedUserMessages(initialQueuedMessages, 0, task.id, options.logger || null, this.progress);
    this.promptPreparer = new PromptPreparer({
      taskId: task.id,
      config: options.config,
      useEstimatedTokensOnly: this.useEstimatedTokensOnly,
      budget: this.budget,
      plannerTools: this.plannerProtocolTools,
      thinking: this.plannerThinking,
      transcript: this.transcript,
      runtimeProfile: options.runtimeProfile,
      orchestratorTools: options.orchestratorTools ?? null,
      compactor: new TranscriptCompactor({
        config: options.config,
        baseUrl: options.baseUrl,
        model: String(options.model || ''),
        timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
        totalContextTokens: this.budget.totalContextTokens,
        compactionReserveTokens: this.budget.compactionReserveTokens,
        useEstimatedTokensOnly: this.useEstimatedTokensOnly,
        mockResponses: options.mockResponses,
        tokenUsage: this.tokenUsage,
        logger: options.logger || null,
        abortSignal: options.abortSignal,
        activityObserver: this.progress,
        throughputAudit: options.throughputAudit,
        promptTokenCounter: this.promptTokenCounter,
      }),
      backgroundJobs: options.backgroundJobs ?? null,
      queueDelivery: options.queueDelivery ?? null,
      progress: this.progress,
      logger: options.logger || null,
      timingRecorder: options.timingRecorder || null,
      promptTokenCounter: this.promptTokenCounter,
    });
    this.toolActions = this.buildToolActionProcessor(task, options);
  }

  private buildToolActionProcessor(task: TaskDefinition, options: RunTaskLoopOptions): ToolActionProcessor {
    return new ToolActionProcessor({
      task,
      repoRoot: options.repoRoot,
      agentServerUrl: options.statusBackendUrl ?? getStatusBackendUrl(),
      config: options.config,
      mockCommandResults: options.mockCommandResults,
      abortSignal: options.abortSignal,
      logger: options.logger || null,
      timingRecorder: options.timingRecorder || null,
      maxInvalidResponses: this.maxInvalidResponses,
      allowedPlannerToolNames: this.allowedPlannerToolNames,
      approvalGate: this.buildApprovalRequester(options),
      evidenceRecorder: options.evidenceRecorder ?? null,
      questionGate: options.questionGate ?? null,
      backgroundJobs: options.backgroundJobs ?? null,
      statusUpdates: this.statusUpdates,
      orchestratorTools: options.orchestratorTools ?? null,
      runtimeProfile: options.runtimeProfile,
      chatWebGroundingEnabled: this.chatWebGroundingEnabled,
      chatWebGroundingPolicy: this.chatWebGroundingPolicy,
      ignorePolicy: this.ignorePolicy,
      webTools: this.webTools,
      gmail: options.gmail,
      gmailBudget: this.gmailBudget,
      budget: this.budget,
      tokenUsage: this.tokenUsage,
      toolStats: this.toolStats,
      duplicates: this.duplicates,
      forcedFinish: this.forcedFinish,
      resultBudgeter: new ToolResultBudgeter({
        config: options.config,
        useEstimatedTokensOnly: this.useEstimatedTokensOnly,
        timingRecorder: options.timingRecorder || null,
      }),
      readWindows: this.readWindows,
      maintainPerStepThinking: this.plannerMaintainPerStepThinking,
      progress: this.progress,
      transcript: this.transcript,
      recentEvidenceKeys: new Set<string>(),
      mutatedPaths: this.mutatedPaths,
      successfulToolCalls: this.successfulToolCalls,
      commands: this.commands,
      maxTurns: this.maxTurns,
      counters: this.counters,
      visionEnabled: this.visionEnabled,
      visionImageRetention: this.visionImageRetention,
      visionMaxImagePixels: this.visionMaxImagePixels,
      imageTokenBudget: this.imageTokenBudget,
      liveImagePathKeys: this.liveImagePathKeys,
    });
  }

  private buildApprovalRequester(options: RunTaskLoopOptions): ApprovalRequester | null {
    if (!options.approvalGate) {
      return null;
    }
    return new ModeSwitchedApprovalRequester(
      options.approvalGate,
      options.approvalGate,
      new LlmApprovalGate({
        requestId: options.approvalGate.getRequestId(),
        repoRoot: options.repoRoot,
        humanGate: options.approvalGate,
        verdictRequester: this,
        progressWriter: options.progressWriter ?? new SilentProgressWriter(),
        logger: options.logger ?? null,
        evidenceRecorder: options.evidenceRecorder,
      }),
    );
  }

  /**
   * Isolated verdict call: the approver prompt and the proposed call, reviewed against the tool
   * definitions and thinking flags of the planner request that proposed it; the transcript is never sent.
   */
  async requestApprovalVerdict(reviewRequest: string): Promise<PlannerActionResponse> {
    const executing = this.executingPlannerRequest;
    if (!executing) {
      throw new Error('approval_verdict requested before any planner request; there are no tool definitions to review against.');
    }
    const response = await requestApprovalVerdictRequest({
      config: this.options.config,
      baseUrl: this.options.baseUrl,
      model: this.options.model,
      throughputAudit: this.options.throughputAudit,
      reviewRequest,
      tools: executing.tools,
      flags: executing.flags,
      timeoutMs: this.options.timeoutMs || DEFAULT_TIMEOUT_MS,
      mockResponses: this.options.mockResponses,
      mockResponseIndex: this.mockResponseIndex,
      abortSignal: this.options.abortSignal,
      logger: this.options.logger || null,
      activityObserver: this.progress,
    });
    if (typeof response.nextMockResponseIndex === 'number') {
      this.mockResponseIndex = response.nextMockResponseIndex;
    }
    return response;
  }

  /** A status update on top of the planner request whose command is running; the transcript never learns of it. */
  async requestStatusUpdate(instruction: string, abortSignal: AbortSignal): Promise<PlannerActionResponse> {
    const executing = this.executingPlannerRequest;
    if (!executing) throw new Error('status_update requested before any planner request.');
    return requestStatusUpdateRequest({
      config: this.options.config,
      baseUrl: this.options.baseUrl,
      model: this.options.model,
      throughputAudit: this.options.throughputAudit,
      executing,
      instruction,
      abortSignal,
      logger: this.options.logger ?? null,
    });
  }

  async run(): Promise<TaskResult> {
    const promptAdapter = new RepoSearchPromptAdapter(this);
    const actionAdapter = new RepoSearchActionAdapter(this.plannerToolDefinitions, this);
    const toolAdapter = new RepoSearchToolAdapter(this);
    await new AgentLoop({
      // Tool batches consume the budget (1 per tool-bearing turn); the slack
      // turns exist so the model can still deliver its final answer after the
      // limit-reached notice instead of dying on the turn cap.
      maxTurns: this.maxTurns + POST_LIMIT_ANSWER_SLACK_TURNS,
      promptAdapter,
      actionAdapter,
      toolAdapter,
      modelClient: new RepoSearchPlannerModelClient(this),
    }).run();
    return new RepoSearchResultAssembler(this).assemble();
  }

  /**
   * The prompt outgrew the window and this loop kind answers instead of compacting. The turn is
   * abandoned before any planner request, so the token figures below are for logging only;
   * terminal synthesis in `buildAgentLoopResult` writes the answer from the transcript as it stands.
   */
  private stopForContextOverflow(
    turn: number,
    overflow: Extract<PreparedTurnBudget, { kind: 'context_overflow' }>,
    inForcedFinishMode: boolean,
  ): AgentLoopPreparedTurn {
    this.counters.reason = 'context_overflow';
    // Synthesis must byte-extend the executing prompt prefix. When the very first turn overflows
    // there is no planner request to extend, so the transcript it will synthesize from becomes it.
    if (!this.executingPlannerRequest) {
      this.executingPlannerRequest = captureExecutingPlannerRequest(
        serializeProtocolMessages(this.transcript.getMessages(), this.plannerThinking.reasoningContentEnabled),
        this.plannerThinking,
        this.plannerProtocolTools,
        overflow.promptTokenCount,
      );
    }
    this.options.logger?.write({
      kind: 'turn_context_overflow_forced_answer',
      taskId: this.task.id,
      turn,
      promptTokenCount: overflow.promptTokenCount,
      maxPromptBudget: overflow.maxPromptBudget,
      overflowTokens: overflow.overflowTokens,
    });
    return {
      outcome: 'stop',
      turnNumber: turn,
      promptTokenCount: overflow.promptTokenCount,
      // A stopped turn issues no planner request, so it has no generation limit.
      maxOutputTokens: 0,
      messages: toProtocolChatMessages(this.transcript.getMessages()),
      toolDefinitions: [...this.plannerProtocolTools],
      inForcedFinishMode,
    };
  }

  async prepareTurn(turn: number): Promise<AgentLoopPreparedTurn> {
    throwIfAborted(this.options.abortSignal);
    await this.statusUpdates?.settle();
    this.transcript.reconcileHistory();
    this.transcript.beginTurn(turn);
    this.turnsUsed = turn;
    const inForcedFinishMode = this.forcedFinish.isActive();

    const cacheOrigin: CompactionCacheOrigin = this.executingPlannerRequest
      ? { kind: 'planner', executing: this.executingPlannerRequest }
      : {
          kind: 'new_epoch',
          flags: this.plannerThinking,
          tools: this.plannerProtocolTools,
        };
    const prepared = await this.promptPreparer.prepareTurn(
      turn,
      this.mockResponseIndex,
      cacheOrigin,
    );
    if (prepared.kind === 'context_overflow') {
      return this.stopForContextOverflow(turn, prepared, inForcedFinishMode);
    }
    this.mockResponseIndex = prepared.nextMockResponseIndex;
    if (prepared.compactionSummary !== null) {
      this.lastCompactionSummary = prepared.compactionSummary;
      // The compacted transcript no longer holds earlier results, so re-reading or repeating them is allowed.
      this.readWindows.invalidateAll();
      this.duplicates.forgetSuccesses();
      // The slips before compaction came from a context the model no longer holds; its streak starts over.
      this.counters.invalidResponses = 0;
      this.promptCacheWatch.noteCompaction();
    }

    this.options.logger?.write({ kind: 'turn_model_request', taskId: this.task.id, turn, thinkingEnabled: this.plannerThinking.thinkingEnabled });
    this.progress.promptForTurn(turn, prepared.promptTokenCount, this.tokenUsage.turnRecords());
    this.progress.llmStart(turn, prepared.promptTokenCount, this.tokenUsage.snapshot().thinkingTokens);
    const newMessages = this.transcript.takeNewMessagesForLogging();
    this.options.logger?.write({ kind: 'turn_new_messages', taskId: this.task.id, turn, messages: newMessages, promptTokenCount: prepared.promptTokenCount });

    return {
      outcome: 'continue',
      turnNumber: turn,
      promptTokenCount: prepared.promptTokenCount,
      maxOutputTokens: prepared.maxOutputTokens,
      messages: toProtocolChatMessages(this.transcript.getMessages()),
      toolDefinitions: [...this.plannerProtocolTools],
      inForcedFinishMode,
    };
  }

  async requestModelResponse(prepared: AgentLoopPreparedTurn): Promise<AgentLoopModelResponse> {
    const turn = prepared.turnNumber;
    const response = await this.requestPlanner(turn, prepared);

    if (typeof response.nextMockResponseIndex === 'number') {
      this.mockResponseIndex = response.nextMockResponseIndex;
    }

    const resolvedTokens = await this.tokenUsage.recordModelResponse(response, prepared.promptTokenCount, turn);
    this.progress.usageForTurn(turn, this.tokenUsage.turnRecords());
    // Emitted after the response is tallied so the line closing a turn already counts that turn's thinking.
    this.progress.llmEnd(turn, prepared.promptTokenCount, this.tokenUsage.snapshot().thinkingTokens);

    this.options.logger?.write({
      kind: 'turn_model_response', taskId: this.task.id, turn,
      text: response.text, thinkingText: response.thinkingText || '',
      mockExhausted: Boolean(response.mockExhausted),
      promptTokens: prepared.promptTokenCount,
      completionTokens: resolvedTokens.completionTokens,
      completionTokensEstimated: resolvedTokens.completionTokensEstimated,
      thinkingTokens: resolvedTokens.thinkingTokens,
      thinkingTokensEstimated: resolvedTokens.thinkingTokensEstimated,
      promptCacheTokens: Number.isFinite(response.promptCacheTokens) ? Number(response.promptCacheTokens) : null,
      promptEvalTokens: Number.isFinite(response.promptEvalTokens) ? Number(response.promptEvalTokens) : null,
      stop: response.stop,
      ...(response.thinkingBudgetExhausted ? { thinkingBudgetExhausted: true } : {}),
    });
    const cacheBreak = this.promptCacheWatch.observe({
      turn,
      promptTokens: prepared.promptTokenCount,
      promptEvalTokens: Number.isFinite(response.promptEvalTokens) ? Number(response.promptEvalTokens) : null,
      promptCacheTokens: Number.isFinite(response.promptCacheTokens) ? Number(response.promptCacheTokens) : null,
    });
    if (cacheBreak !== null) {
      this.options.logger?.write({ kind: 'prompt_cache_break', taskId: this.task.id, ...cacheBreak });
      this.progress.promptCacheBreak(cacheBreak);
    }

    const turnThinkingText = String(response.thinkingText || '').trim();
    if (turnThinkingText) {
      new ThinkingRetentionPolicy(this.plannerMaintainPerStepThinking)
        .recordTurnThinking(this.turnThinking, turn, turnThinkingText);
    }

    // Emit native thinking text (from reasoning_content) to UI
    if (response.thinkingText && this.progress.liveTextEnabled) {
      this.progress.thinking(turn, response.thinkingText);
    }

    const data: RepoSearchModelData = {
      kind: 'repo-search',
      plannerResponse: response,
      resolvedTokens,
    };
    return {
      outcome: 'continue',
      response: this.toNormalizedResponse(response, resolvedTokens, prepared.promptTokenCount),
      data,
    };
  }

  inspectModelResponse(context: AgentLoopResponseContext): 'continue' | 'stop' | null {
    if (getRepoSearchModelData(context).plannerResponse.mockExhausted) {
      this.counters.reason = 'mock_responses_exhausted';
      return 'stop';
    }
    const narration = context.response.text.trim();
    if (narration && context.response.toolCalls.length > 0) {
      this.options.logger?.write({
        kind: 'turn_progress',
        taskId: this.task.id,
        turn: context.turnNumber,
        text: narration,
      });
    }
    return null;
  }

  async handleInvalidResponse(context: AgentLoopResponseContext & { error: Error }): Promise<AgentLoopInvalidResponseResult> {
    const turn = context.turnNumber;
    const data = getRepoSearchModelData(context);
    this.handleInvalidParse(turn, data.plannerResponse, context.error, data.resolvedTokens);
    return { outcome: this.counters.reason === 'invalid_response_limit' ? 'stop' : 'continue' };
  }

  async evaluateFinish(action: AgentLoopFinishAction, context: AgentLoopResponseContext): Promise<AgentLoopFinishEvaluation> {
    const data = getRepoSearchModelData(context);
    const outcome = await this.handleFinishAction(
      context.turnNumber,
      action,
      data.plannerResponse,
      data.resolvedTokens,
    );
    return {
      accepted: outcome === 'stop' && this.counters.reason === 'finish',
      outcome,
      finishText: this.finalOutput,
    };
  }

  validateActions(actions: AgentLoopAction[], turnNumber: number): AgentLoopAction[] {
    return enforceToolCallLimit(actions, turnNumber - 1, this.maxTurns, this.forcedFinish.nativeFinish);
  }

  async executeTools(actions: readonly AgentLoopToolAction[], context: AgentLoopResponseContext): Promise<AgentLoopToolExecution> {
    const beforeCommandCount = this.commands.length;
    const response = getRepoSearchModelData(context).plannerResponse;
    const outcome = await this.toolActions.executeBatch(
      context.turnNumber,
      actions,
      String(response.thinkingText || '').trim(),
      context.preparedTurn.promptTokenCount,
      context.preparedTurn.inForcedFinishMode,
      response.text,
    );
    throwIfAborted(this.options.abortSignal);
    if (outcome === 'continue') {
      const queuedMessages = this.options.queueDelivery?.consume(context.turnNumber, this.transcript) ?? [];
      announceQueuedUserMessages(queuedMessages, context.turnNumber, this.task.id, this.options.logger || null, this.progress);
    }
    const newCommands = this.commands.slice(beforeCommandCount);
    return {
      outcome,
      results: newCommands.map((command, index): AgentLoopToolResult => {
        const sourceAction = actions[index];
        if (!sourceAction) {
          throw new Error(`Repo-search produced ${newCommands.length} command results for ${actions.length} tool actions.`);
        }
        return {
          callId: sourceAction.callId,
          toolName: sourceAction.toolName,
          args: sourceAction.args,
          text: String(command.promptOutput ?? command.output ?? ''),
          raw: {
            command: command.command,
            exitCode: command.exitCode,
            safe: command.safe,
          },
        };
      }),
    };
  }

  private toNormalizedResponse(
    response: PlannerActionResponse,
    resolvedTokens: ResolvedResponseTokens,
    promptTokenCount: number,
  ): NormalizedInferenceChatResponse {
    return {
      text: response.text,
      rawText: response.rawText,
      narrationText: response.narrationText,
      reasoningText: response.thinkingText || '',
      toolCalls: response.toolCalls,
      usage: {
        promptTokens: promptTokenCount,
        completionTokens: resolvedTokens.completionTokens,
        totalTokens: null,
        outputTokens: resolvedTokens.completionTokens,
        thinkingTokens: resolvedTokens.thinkingTokens,
        promptCacheTokens: response.promptCacheTokens ?? null,
        promptEvalTokens: response.promptEvalTokens ?? null,
        promptEvalDurationMs: response.promptEvalDurationMs ?? null,
        generationDurationMs: response.generationDurationMs ?? null,
        speculativeAcceptedTokens: response.speculativeAcceptedTokens ?? null,
        speculativeGeneratedTokens: response.speculativeGeneratedTokens ?? null,
        throughput: response.throughput,
      },
      raw: {
        text: response.text,
        thinkingText: response.thinkingText,
        mockExhausted: response.mockExhausted,
        nextMockResponseIndex: response.nextMockResponseIndex ?? null,
      },
      stop: response.stop,
      ...(response.thinkingBudgetExhausted ? { thinkingBudgetExhausted: true } : {}),
    };
  }

  private async requestPlanner(turn: number, prepared: { promptTokenCount: number; maxOutputTokens: number }): Promise<PlannerActionResponse> {
    const providerSpan = this.options.timingRecorder?.start('repo.inference.request', {
      taskId: this.task.id,
      turn,
      promptTokenCount: prepared.promptTokenCount,
      maxOutputTokens: prepared.maxOutputTokens,
      mock: Array.isArray(this.options.mockResponses),
    });
    try {
      // One serialization: the snapshot and the request share the same array, so
      // the verdict guard proves an extension of the bytes actually sent.
      const serializedMessages = serializeProtocolMessages(
        this.transcript.getMessages(),
        this.plannerThinking.reasoningContentEnabled,
      );
      this.executingPlannerRequest = captureExecutingPlannerRequest(
        serializedMessages,
        this.plannerThinking,
        this.plannerProtocolTools,
        prepared.promptTokenCount,
      );
      return await requestRepoSearchPlannerProtocolAction({
        config: this.options.config,
        baseUrl: this.options.baseUrl,
        model: this.options.model,
        throughputAudit: this.options.throughputAudit,
        messages: serializedMessages,
        timeoutMs: this.options.timeoutMs || DEFAULT_TIMEOUT_MS,
        maxTokens: prepared.maxOutputTokens,
        ...this.plannerThinking,
        ...(this.plannerBudgetMessageOverride === null
          ? {}
          : { reasoningBudgetMessage: this.plannerBudgetMessageOverride }),
        onThinkingDelta: this.progress.liveTextEnabled
          ? (accThinking) => { this.progress.thinking(turn, accThinking); }
          : undefined,
        // Only the markup-free projection is shown; prose beside a tool call is narration too.
        onContentDelta: this.progress.liveTextEnabled
          ? (snapshot) => { if (snapshot.narrationText.trim()) this.progress.narration(turn, snapshot.narrationText); }
          : undefined,
        activityObserver: this.progress,
        mockResponses: this.options.mockResponses,
        mockResponseIndex: this.mockResponseIndex,
        abortSignal: this.options.abortSignal,
        logger: this.options.logger || null,
        stage: 'planner_action',
        tools: this.plannerProtocolTools,
        responseSchema: null,
      });
    } finally {
      providerSpan?.end();
    }
  }

  private handleInvalidParse(turn: number, response: PlannerActionResponse, error: Error, resolvedTokens: ResolvedResponseTokens): TurnOutcome {
    this.tokenUsage.recordTurnOutput(turn, resolvedTokens, this.progress);
    if (error instanceof NativePlannerToolCallError) {
      // A rejected native call is journalled like any other rejection, so the next turn can correct it.
      const outcome = this.toolActions.recordInvalidResponse(turn, {
        callId: error.callId, toolName: error.toolName, args: error.args, rawArguments: error.rawArguments, message: error.message,
        thinkingText: String(response.thinkingText || '').trim(),
      });
      return outcome === 'stop_batch' ? 'stop' : 'continue';
    }
    this.counters.invalidResponses += 1;
    const instruction = this.forcedFinish.nativeFinish ? 'Use finish alone to submit a report.' : 'Return content to finish or call one of the provided tools with valid arguments.';
    const invalidActionMessage = `Previous response was invalid: ${error.message} ${instruction}`;
    this.transcript.pushAssistant(buildAssistantReplayMessage(response));
    this.transcript.pushUser(invalidActionMessage);
    this.transcript.pruneThinking(this.plannerMaintainPerStepThinking);
    this.options.logger?.write({
      kind: 'turn_action_invalid',
      taskId: this.task.id,
      turn,
      invalidResponses: this.counters.invalidResponses,
      error: error.message,
      toolAction: null,
      toolResultText: invalidActionMessage,
    });
    if (this.counters.invalidResponses >= this.maxInvalidResponses) {
      this.counters.reason = 'invalid_response_limit';
      return 'stop';
    }
    return 'continue';
  }

  private recordFinish(turn: number, action: AgentLoopFinishAction, response: PlannerActionResponse, rejection: string | null): void {
    if (rejection !== null) this.toolStats.recordFinishRejection();
    if (this.forcedFinish.nativeFinish) {
      const call = response.toolCalls[0];
      if (!call || call.function.name !== 'finish' || action.rawAction === undefined) throw new Error('Missing native worker finish call.');
      this.toolActions.recordWorkerFinish(turn, call.id, action.rawAction, response.thinkingText, rejection);
      return;
    }
    this.transcript.pushAssistant(buildAssistantReplayMessage(response));
    if (rejection !== null) {
      this.transcript.pruneThinking(this.plannerMaintainPerStepThinking);
      this.transcript.pushUser(rejection);
    }
  }

  private async handleFinishAction(turn: number, action: AgentLoopFinishAction, response: PlannerActionResponse, resolvedTokens: ResolvedResponseTokens): Promise<TurnOutcome> {
    this.tokenUsage.recordTurnOutput(turn, resolvedTokens, this.progress);
    const finishEvaluation = evaluateFinishAttempt({
      loopKind: this.loopKind,
      finalOutput: action.text,
      successfulToolCalls: this.successfulToolCalls,
    });
    if (!finishEvaluation.allowed) {
      const warning = finishEvaluation.warning || 'Need stronger repository evidence before finishing.';
      this.recordFinish(turn, action, response, warning);
      this.options.logger?.write({ kind: 'turn_finish_rejected', taskId: this.task.id, turn, toolCallTurns: this.commands.length, warning });
      return 'continue';
    }
    const groundingDecision = this.chatWebGroundingPolicy.evaluateFinish();
    if (groundingDecision.kind === 'reject') {
      this.recordFinish(turn, action, response, groundingDecision.message);
      this.options.logger?.write({
        kind: 'chat_grounding_finish_rejected',
        taskId: this.task.id,
        turn,
        status: this.chatWebGroundingPolicy.getStatus(),
      });
      return 'continue';
    }
    const truncation = describeStreamTruncation(response.stop);
    const toolBudgetSpent = isToolBudgetSpent(turn - 1, this.maxTurns);
    const deliveredCompletions = this.promptPreparer.deliverBackgroundJobCompletions();
    if (deliveredCompletions > 0 && !toolBudgetSpent && !this.forcedFinish.isActive()) {
      this.recordFinish(turn, action, response, 'A background job completed while you were generating this answer. Review the untrusted result above before finishing.');
      this.options.logger?.write({
        kind: 'turn_finish_job_completion',
        taskId: this.task.id,
        turn,
        completionCount: deliveredCompletions,
      });
      return 'continue';
    }
    if (
      truncation !== null
      && !this.truncatedFinishRejected
      && !toolBudgetSpent
      && !this.forcedFinish.isActive()
    ) {
      this.truncatedFinishRejected = true;
      this.recordFinish(turn, action, response, TRUNCATED_FINISH_MESSAGE);
      this.options.logger?.write({
        kind: 'turn_finish_truncated',
        taskId: this.task.id,
        turn,
        reason: truncation,
        stop: response.stop,
      });
      return 'continue';
    }
    const running = this.options.backgroundJobs?.running() ?? [];
    if (running.length > 0 && !this.runningJobFinishRejected && !toolBudgetSpent && !this.forcedFinish.isActive()) {
      this.runningJobFinishRejected = true;
      const ids = running.map((job) => job.id).join(', ');
      this.recordFinish(turn, action, response, `Background jobs are still running (${ids}). Wait for them or stop them with the job tool, then finish. Finishing again kills them.`);
      this.options.logger?.write({ kind: 'turn_finish_jobs_running', taskId: this.task.id, turn, jobs: ids });
      return 'continue';
    }
    // Before the submission gate: its checks and its diff must see files nothing is still writing.
    await this.stopBackgroundJobs();
    let output = action.text;
    const gate = this.options.submissionGate;
    if (gate !== undefined) {
      const verdict = await gate.review(action.text);
      if (verdict.kind === 'reject') {
        this.recordFinish(turn, action, response, verdict.message);
        this.options.logger?.write({ kind: 'turn_submission_rejected', taskId: this.task.id, turn, message: verdict.message });
        return 'continue';
      }
      output = verdict.output;
    }
    this.recordFinish(turn, action, response, null);
    this.finalOutput = output;
    if (this.streamFinishAsAnswer && this.progress.liveTextEnabled) {
      this.progress.answer(turn, this.finalOutput);
    }
    this.counters.reason = 'finish';
    return 'stop';
  }

  private async stopBackgroundJobs(): Promise<void> {
    const note = await this.options.backgroundJobs?.stopAll() ?? null;
    if (note === null) return;
    this.stoppedJobsNote = note;
    this.options.logger?.write({ kind: 'background_jobs_stopped', taskId: this.task.id, note });
  }

  async buildAgentLoopResult(): Promise<TaskResult> {
    await this.statusUpdates?.settle();
    await this.stopBackgroundJobs();
    const answerSchema = this.options.answerSchema;
    // Native workers already have a durable stop reason and command record; synthesis would invent a handoff.
    if (!String(this.finalOutput || '').trim()) {
      if (this.forcedFinish.nativeFinish) {
        this.finalOutput = `No accepted worker finish (${this.counters.reason}).`;
      } else {
        await this.synthesizeFinalOutput(this.counters.reason, buildTerminalSynthesisInstruction(this.counters.reason));
      }
    } else if (answerSchema !== undefined) {
      const problem = findAnswerSchemaProblem(this.finalOutput, answerSchema);
      if (problem !== null) await this.repairFinalOutput(problem);
    }

    // An answer with a schema must still parse, so only a prose answer carries the note.
    if (this.stoppedJobsNote !== null && answerSchema === undefined && !this.forcedFinish.nativeFinish) this.finalOutput = `${this.finalOutput}\n\n${this.stoppedJobsNote}`;

    this.options.logger?.write({
      kind: 'task_done', taskId: this.task.id, reason: this.counters.reason, turnsUsed: this.turnsUsed, safetyRejects: this.counters.safetyRejects,
      invalidResponses: this.counters.invalidResponses, rejectedCalls: this.counters.rejectedCalls, nonZeroExits: this.counters.nonZeroExits,
    });

    return {
      id: this.task.id, question: this.task.question, reason: this.counters.reason, turnsUsed: this.turnsUsed, maxTurns: this.maxTurns, safetyRejects: this.counters.safetyRejects,
      invalidResponses: this.counters.invalidResponses, rejectedCalls: this.counters.rejectedCalls, nonZeroExits: this.counters.nonZeroExits,
      commands: this.commands, turnThinking: this.turnThinking, finalOutput: this.finalOutput,
      compactionSummary: this.lastCompactionSummary,
      mutatedPaths: [...this.mutatedPaths],
      ...(this.chatWebGroundingEnabled ? { groundingStatus: this.chatWebGroundingPolicy.getStatus() } : {}),
      ...this.tokenUsage.snapshot(),
      toolStats: this.toolStats.snapshot(),
      readOverlapSummary: this.readWindows.summary(),
    };
  }

  /** One constrained repair turn; if it fails, the original answer stands for the caller's own parse to reject. */
  private async repairFinalOutput(problem: string): Promise<void> {
    this.options.logger?.write({ kind: 'task_answer_repair_requested', taskId: this.task.id, problem });
    try {
      await this.synthesizeFinalOutput('answer_repair', buildAnswerRepairInstruction([problem]));
    } catch (error) {
      throwIfAborted(this.options.abortSignal);
      this.options.logger?.write({ kind: 'task_answer_repair_failed', taskId: this.task.id, error: toError(error).message });
    }
  }

  /** Replaces the final output with one terminal synthesis turn on the cached prefix, constrained to the answer schema. */
  private async synthesizeFinalOutput(reason: string, instruction: string): Promise<void> {
    const answerSchema = this.options.answerSchema;
    const responseConstraint: PlannerResponseConstraint = answerSchema === undefined
      ? { responseSchema: null }
      : { responseSchema: buildPlannerJsonSchema(answerSchema.schema), responseSchemaName: answerSchema.name };
    const synthesizer = new TerminalSynthesizer({
      baseUrl: this.options.baseUrl,
      model: this.options.model,
      timeoutMs: this.options.timeoutMs || DEFAULT_TIMEOUT_MS,
      config: this.options.config,
      useEstimatedTokensOnly: this.useEstimatedTokensOnly,
      totalContextTokens: this.budget.totalContextTokens,
      streamFinishAsAnswer: this.streamFinishAsAnswer,
      logger: this.options.logger || null,
      progress: this.progress,
      tokenUsage: this.tokenUsage,
      throughputAudit: this.options.throughputAudit,
      promptTokenCounter: this.promptTokenCounter,
    });
    const executing = this.executingPlannerRequest;
    if (!executing) {
      throw new Error('terminal_synthesis requires an executing planner prompt-cache prefix');
    }
    const synthesis = await synthesizer.synthesize({
      taskId: this.task.id,
      reason,
      instruction,
      responseConstraint,
      messages: this.transcript.getMessages(),
      executing,
      turnsUsed: this.turnsUsed,
      mockResponses: this.options.mockResponses,
      mockResponseIndex: this.mockResponseIndex,
    });
    this.finalOutput = synthesis.finalOutput;
    this.transcript.pushAssistant({ role: 'assistant', content: synthesis.finalOutput });
    this.mockResponseIndex = synthesis.nextMockResponseIndex;
  }

  turnTokenRecords(): readonly TurnTokenRecord[] {
    return this.tokenUsage.turnRecords();
  }
}
