import type { SiftConfig } from '../../config/index.ts';
import { resolveGenerationTokenLimit } from '../../lib/context-token-budget.ts';
import type { TemporaryTimingRecorder } from '../../lib/temporary-timing-recorder.ts';
import { estimateTokenCount } from '../../lib/token-estimate.ts';
import {
  plannerMessageKeepsReasoningContent,
  type CompactionCacheOrigin,
  type PlannerThinkingFlags,
} from '../planner-protocol.ts';
import type { ChatMessage } from '../planner-chat-message.ts';
import type { InferenceToolDefinition } from '../../llm-protocol/types.ts';
import type { PromptTokenCounter } from '../../providers/prompt-token-counter.ts';
import { plannerPromptChars, preflightPlannerPromptBudget, type PreflightResult } from '../prompt-budget.ts';
import type { JsonLogger } from '../types.ts';
import { ProgressReporter } from './progress-reporter.ts';
import { TranscriptManager } from './transcript-manager.ts';
import {
  writePromptCacheEpochReset,
  type CompactionRetention,
  type TranscriptCompaction,
} from './transcript-compactor.ts';
import { TurnBudget } from './turn-budget.ts';
import type { RepoSearchRuntimeProfile } from './runtime-profile.ts';
import type { BackgroundJobs } from './background-jobs.ts';
import type { OrchestratorToolHost } from './orchestrator-tool-host.ts';
import { announceQueuedUserMessages, type ChatMessageQueueDelivery } from './queue-delivery.ts';

/** Log visibility only: a character estimate of the preserved reasoning mass, no extra tokenize round-trip. */
function estimateReasoningTokens(config: SiftConfig, messages: readonly ChatMessage[], reasoningContentEnabled: boolean): number {
  let tokens = 0;
  for (const message of messages) {
    if (plannerMessageKeepsReasoningContent(message, reasoningContentEnabled)) {
      tokens += estimateTokenCount(config, String(message.reasoning_content));
    }
  }
  return tokens;
}

export type PreparedTurnBudget =
  | {
      kind: 'ready';
      promptTokenCount: number;
      maxOutputTokens: number;
      /** The raw summary text when this turn compacted, else null. */
      compactionSummary: string | null;
      nextMockResponseIndex: number;
    }
  | {
      kind: 'context_overflow';
      promptTokenCount: number;
      maxPromptBudget: number;
      overflowTokens: number;
    };

export class PromptPreparer {
  private readonly options: {
      taskId: string;
      config: SiftConfig;
      useEstimatedTokensOnly: boolean;
      budget: TurnBudget;
      plannerTools: readonly InferenceToolDefinition[];
      thinking: PlannerThinkingFlags;
      transcript: TranscriptManager;
      runtimeProfile: RepoSearchRuntimeProfile;
      compactor: TranscriptCompaction;
      orchestratorTools?: OrchestratorToolHost | null;
      backgroundJobs: BackgroundJobs | null;
      queueDelivery: ChatMessageQueueDelivery | null;
      progress: ProgressReporter;
      logger: JsonLogger | null;
      timingRecorder: TemporaryTimingRecorder | null;
      promptTokenCounter: PromptTokenCounter;
    };

  constructor(
    options: {
      taskId: string;
      config: SiftConfig;
      useEstimatedTokensOnly: boolean;
      budget: TurnBudget;
      plannerTools: readonly InferenceToolDefinition[];
      thinking: PlannerThinkingFlags;
      transcript: TranscriptManager;
      runtimeProfile: RepoSearchRuntimeProfile;
      compactor: TranscriptCompaction;
      orchestratorTools?: OrchestratorToolHost | null;
      backgroundJobs: BackgroundJobs | null;
      queueDelivery: ChatMessageQueueDelivery | null;
      progress: ProgressReporter;
      logger: JsonLogger | null;
      timingRecorder: TemporaryTimingRecorder | null;
      promptTokenCounter: PromptTokenCounter;
    },
  ) {
    this.options = options;
  }

  private turnPrompt() {
    return { messages: this.options.transcript.getMessages(), tools: this.options.plannerTools, thinking: this.options.thinking };
  }

  /** Adds completed jobs as separate, explicitly untrusted user messages before preflight. */
  deliverBackgroundJobCompletions(): number {
    const completions = this.options.backgroundJobs?.takeCompletions() ?? [];
    for (const completion of completions) {
      this.options.transcript.pushUser(`[Untrusted background job result]\n${completion}\n[End untrusted background job result]`);
    }
    return completions.length;
  }

  private preflightTurn(config: SiftConfig | undefined): Promise<PreflightResult> {
    return preflightPlannerPromptBudget({
      ...this.turnPrompt(),
      config,
      maxPromptTokens: this.options.budget.maxPromptTokens,
      promptTokenCounter: this.options.promptTokenCounter,
    });
  }

  private failOverflow(
    preflight: PreflightResult,
    turn: number,
    compacted: boolean,
  ): never {
    const { taskId, budget } = this.options;
    const overflowError = new Error(
      `planner_preflight_overflow prompt_tokens=${preflight.promptTokenCount} `
        + `max_prompt_tokens=${preflight.maxPromptBudget} overflow_tokens=${preflight.overflowTokens} `
        + `total_context_tokens=${budget.totalContextTokens} `
        + `compaction_reserve_tokens=${budget.compactionReserveTokens} compacted=${compacted}`,
    );
    this.options.logger?.write({
      kind: 'turn_preflight_overflow_fail',
      taskId,
      turn,
      promptTokenCount: preflight.promptTokenCount,
      maxPromptBudget: preflight.maxPromptBudget,
      overflowTokens: preflight.overflowTokens,
      totalContextTokens: budget.totalContextTokens,
      compactionReserveTokens: budget.compactionReserveTokens,
      error: overflowError.message,
    });
    throw overflowError;
  }

  async prepareTurn(
    turn: number,
    mockResponseIndex: number,
    cacheOrigin: CompactionCacheOrigin,
  ): Promise<PreparedTurnBudget> {
    const { taskId, budget, transcript, progress } = this.options;
    this.deliverBackgroundJobCompletions();
    const promptRenderSpan = this.options.timingRecorder?.start('repo.prompt.render', {
      taskId,
      turn,
      messageCount: transcript.length,
    });
    const promptChars = plannerPromptChars(this.turnPrompt());
    promptRenderSpan?.end({ promptChars });
    const preflightSpan = this.options.timingRecorder?.start('repo.prompt.preflight', {
      taskId,
      turn,
    });
    progress.preflightStart(turn, promptChars);
    this.options.logger?.write({ kind: 'turn_preflight_start', taskId, turn, promptChars });
    const preflightConfig = this.options.useEstimatedTokensOnly ? undefined : this.options.config;
    if (preflightConfig) {
      progress.tokenizeStart(turn, promptChars);
    }
    let preflight = await this.preflightTurn(preflightConfig);
    preflightSpan?.end({
      promptTokenCount: preflight.promptTokenCount,
      overflowTokens: preflight.overflowTokens,
      ok: preflight.ok,
    });
    progress.preflightDone(turn, preflight.promptChars, preflight.promptTokenCount);
    if (preflight.tokenizationAttempted) {
      progress.tokenizeDone(turn, preflight.promptChars, preflight);
    }
    // An overflowing prompt has no generation limit: it must compact or stop first.
    let maxOutputTokens = preflight.ok
      ? resolveGenerationTokenLimit({
        totalContextTokens: budget.totalContextTokens,
        promptTokenCount: preflight.promptTokenCount,
      })
      : null;

    this.options.logger?.write({
      kind: 'turn_preflight_budget',
      taskId,
      turn,
      promptTokenCount: preflight.promptTokenCount,
      reasoningTokenEstimate: estimateReasoningTokens(this.options.config, transcript.getMessages(), this.options.thinking.reasoningContentEnabled),
      tokenizeElapsedMs: preflight.tokenizeElapsedMs ?? null,
      tokenCountSource: preflight.tokenCountSource,
      maxPromptBudget: preflight.maxPromptBudget,
      overflowTokens: preflight.overflowTokens,
      ok: preflight.ok,
      compacted: false,
      maxOutputTokens,
    });

    let compactionSummary: string | null = null;
    let nextMockResponseIndex = mockResponseIndex;

    if (!preflight.ok) {
      if (this.options.runtimeProfile.contextOverflowPolicy === 'force_answer') {
        // repo-search answers from the evidence it already has: no compaction, no transcript
        // mutation, no mock-response advance — the loop stops and terminal synthesis takes over.
        this.options.logger?.write({
          kind: 'turn_preflight_forced_answer',
          taskId,
          turn,
          promptTokenCount: preflight.promptTokenCount,
          maxPromptBudget: preflight.maxPromptBudget,
          overflowTokens: preflight.overflowTokens,
          totalContextTokens: budget.totalContextTokens,
          compactionReserveTokens: budget.compactionReserveTokens,
        });
        return {
          kind: 'context_overflow',
          promptTokenCount: preflight.promptTokenCount,
          maxPromptBudget: preflight.maxPromptBudget,
          overflowTokens: preflight.overflowTokens,
        };
      }
      const compactionSpan = this.options.timingRecorder?.start('repo.prompt.compact', {
        taskId,
        turn,
        beforePromptTokenCount: preflight.promptTokenCount,
      });
      const retention: CompactionRetention = this.options.orchestratorTools !== undefined && this.options.orchestratorTools !== null
        ? { kind: 'orchestrator', digest: this.options.orchestratorTools.contextDigest() }
        : this.options.runtimeProfile.loopKind === 'chat'
          ? { kind: 'current_chat_turn', startIndex: transcript.currentTurnStartIndex }
          : { kind: 'continue_work' };
      const compacted = await this.options.compactor.compact({
        taskId,
        turn,
        messages: transcript.getMessages(),
        mockResponseIndex,
        retention,
        cacheOrigin,
      });
      compactionSummary = compacted.summaryText;
      nextMockResponseIndex = compacted.nextMockResponseIndex;
      transcript.replaceWith(compacted.messages, compacted.currentTurnStartIndex);
      // Job ids live nowhere else once the calls that started them are summarized away.
      const jobs = this.options.backgroundJobs?.describe() ?? null;
      if (jobs !== null) transcript.pushUser(jobs);
      this.deliverBackgroundJobCompletions();
      // Messages queued while the run compacted arrive now, after the last tool batch, and count in this prompt.
      const queued = this.options.queueDelivery?.consume(turn - 1, transcript) ?? [];
      announceQueuedUserMessages(queued, turn - 1, taskId, this.options.logger, progress);
      writePromptCacheEpochReset(this.options.logger, {
        taskId,
        turn,
        droppedMessageCount: compacted.droppedMessageCount,
      });
      if (preflightConfig) {
        progress.tokenizeStart(turn, plannerPromptChars(this.turnPrompt()));
      }
      const afterCompaction = await this.preflightTurn(preflightConfig);
      if (afterCompaction.tokenizationAttempted) {
        progress.tokenizeDone(turn, afterCompaction.promptChars, afterCompaction);
      }
      compactionSpan?.end({
        afterPromptTokenCount: afterCompaction.promptTokenCount,
        droppedMessageCount: compacted.droppedMessageCount,
      });
      maxOutputTokens = afterCompaction.ok
        ? resolveGenerationTokenLimit({
          totalContextTokens: budget.totalContextTokens,
          promptTokenCount: afterCompaction.promptTokenCount,
        })
        : null;
      this.options.logger?.write({
        kind: 'turn_preflight_compaction_applied',
        taskId,
        turn,
        beforePromptTokenCount: preflight.promptTokenCount,
        afterPromptTokenCount: afterCompaction.promptTokenCount,
        reasoningTokenEstimate: estimateReasoningTokens(this.options.config, transcript.getMessages(), this.options.thinking.reasoningContentEnabled),
        maxPromptBudget: afterCompaction.maxPromptBudget,
        droppedMessageCount: compacted.droppedMessageCount,
        summaryTokenCount: compacted.summaryTokenCount,
        summaryGenerationTokenBudget: compacted.summaryGenerationTokenBudget,
        summaryReasoningTokenBudget: compacted.summaryReasoningTokenBudget,
        summaryOutputTokenBudget: compacted.summaryOutputTokenBudget,
        summarizerElapsedMs: compacted.summarizerElapsedMs,
        promptCacheTokens: compacted.promptCacheTokens,
        promptEvalTokens: compacted.promptEvalTokens,
        maxOutputTokens,
      });
      preflight = afterCompaction;
    }

    if (!preflight.ok || maxOutputTokens === null) {
      this.failOverflow(preflight, turn, true);
    }

    return {
      kind: 'ready',
      promptTokenCount: preflight.promptTokenCount,
      maxOutputTokens,
      compactionSummary,
      nextMockResponseIndex,
    };
  }
}
