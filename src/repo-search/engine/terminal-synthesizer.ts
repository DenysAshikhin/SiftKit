import type { SiftConfig } from '../../config/index.ts';
import { resolveFinalGenerationTokenLimit } from '../../lib/context-token-budget.ts';
import {
  appendPlannerInstruction,
  requestTerminalSynthesis,
  type ExecutingPlannerRequest,
  type PlannerResponseConstraint,
} from '../planner-protocol.ts';
import type { ChatMessage } from '../planner-chat-message.ts';
import { countPlannerPromptTokens } from '../prompt-budget.ts';
import type { PromptTokenCounter } from '../../providers/prompt-token-counter.ts';
import type { JsonLogger } from '../types.ts';
import { ProgressReporter } from './progress-reporter.ts';
import { TokenUsageTracker } from './token-usage.ts';
import type { MockPlannerResponseInput } from '../../planner-protocol/mock-response.ts';
import type { ThroughputAuditOperation } from '@siftkit/contracts';

const MAX_SYNTHESIS_ATTEMPTS = 3;

export class TerminalSynthesizer {
  private readonly options: {
    baseUrl: string;
    model: string;
    timeoutMs: number;
    config: SiftConfig;
    useEstimatedTokensOnly: boolean;
    totalContextTokens: number;
    streamFinishAsAnswer: boolean;
    logger: JsonLogger | null;
    progress: ProgressReporter;
    tokenUsage: TokenUsageTracker;
    throughputAudit: ThroughputAuditOperation;
    promptTokenCounter: PromptTokenCounter;
  };

  constructor(options: {
    baseUrl: string;
    model: string;
    timeoutMs: number;
    config: SiftConfig;
    useEstimatedTokensOnly: boolean;
    totalContextTokens: number;
    streamFinishAsAnswer: boolean;
    logger: JsonLogger | null;
    progress: ProgressReporter;
    tokenUsage: TokenUsageTracker;
    throughputAudit: ThroughputAuditOperation;
    promptTokenCounter: PromptTokenCounter;
  }) {
    this.options = options;
  }

  async synthesize(input: {
    taskId: string;
    reason: string;
    // Appended as the final user turn: the terminal-synthesis or answer-repair instruction.
    instruction: string;
    responseConstraint: PlannerResponseConstraint;
    messages: readonly ChatMessage[];
    executing: ExecutingPlannerRequest;
    turnsUsed: number;
    mockResponses?: MockPlannerResponseInput[];
    mockResponseIndex: number;
  }): Promise<{ finalOutput: string; nextMockResponseIndex: number }> {
    const terminalMessages = appendPlannerInstruction(input.messages, input.instruction);
    // The synthesis prompt is measured only to fit its generation into the physical
    // remainder of the window; no prompt limit applies to a terminal answer.
    const measurement = await countPlannerPromptTokens({
      config: this.options.useEstimatedTokensOnly ? undefined : this.options.config,
      messages: terminalMessages,
      tools: input.executing.tools,
      thinking: input.executing.flags,
      promptTokenCounter: this.options.promptTokenCounter,
    });
    const synthesisPromptTokenCount = measurement.promptTokenCount;
    // Nothing is compacted after a terminal answer, so it may spend the compaction reserve.
    const synthesisMaxTokens = resolveFinalGenerationTokenLimit({
      totalContextTokens: this.options.totalContextTokens,
      promptTokenCount: measurement.promptTokenCeiling,
    });
    this.options.logger?.write({
      kind: 'task_terminal_synthesis_requested',
      taskId: input.taskId,
      reason: input.reason,
      promptTokenCount: synthesisPromptTokenCount,
      maxOutputTokens: synthesisMaxTokens,
    });
    let mockResponseIndex = input.mockResponseIndex;
    let finalOutput = '';
    let lastErrorMessage = '';
    let successAttempt = 0;
    // Terminal synthesis runs after the loop's last turn, so it is its own turn: the
    // synthesis call must not merge into the last loop turn's record.
    const synthesisTurn = input.turnsUsed + 1;
    this.options.progress.promptForTurn(
      synthesisTurn,
      synthesisPromptTokenCount,
      this.options.tokenUsage.turnRecords(),
    );
    for (let attempt = 1; attempt <= MAX_SYNTHESIS_ATTEMPTS; attempt += 1) {
      try {
        const synthesisResponse = await requestTerminalSynthesis({
          config: this.options.config,
          baseUrl: this.options.baseUrl,
          model: this.options.model,
          throughputAudit: this.options.throughputAudit,
          messages: terminalMessages,
          executing: input.executing,
          timeoutMs: this.options.timeoutMs,
          mockResponses: input.mockResponses,
          mockResponseIndex,
          maxTokens: synthesisMaxTokens,
          responseConstraint: input.responseConstraint,
          logger: this.options.logger,
          onContentDelta: this.options.streamFinishAsAnswer && this.options.progress.liveTextEnabled
            ? (snapshot) => { this.options.progress.answer(input.turnsUsed, snapshot.narrationText); }
            : undefined,
          activityObserver: this.options.progress,
        });
        if (typeof synthesisResponse.nextMockResponseIndex === 'number') {
          mockResponseIndex = synthesisResponse.nextMockResponseIndex;
        }
        const resolved = await this.options.tokenUsage.recordModelResponse(synthesisResponse, synthesisPromptTokenCount, synthesisTurn);
        this.options.tokenUsage.recordTurnOutput(synthesisTurn, resolved, this.options.progress);

        const text = String(synthesisResponse.text || '').trim();
        if (!synthesisResponse.mockExhausted && text) {
          finalOutput = text;
          if (this.options.streamFinishAsAnswer && this.options.progress.liveTextEnabled) {
            this.options.progress.answer(input.turnsUsed, finalOutput);
          }
          successAttempt = attempt;
          break;
        }
        lastErrorMessage = synthesisResponse.mockExhausted ? 'mock_exhausted' : 'empty_output';
        this.options.logger?.write({ kind: 'task_terminal_synthesis_retry', taskId: input.taskId, attempt, error: lastErrorMessage });
      } catch (error) {
        lastErrorMessage = error instanceof Error ? error.message : String(error);
        this.options.logger?.write({ kind: 'task_terminal_synthesis_retry', taskId: input.taskId, attempt, error: lastErrorMessage });
      }
    }
    if (!String(finalOutput || '').trim()) {
      this.options.logger?.write({ kind: 'task_terminal_synthesis_failed', taskId: input.taskId, reason: input.reason, lastError: lastErrorMessage });
      throw new Error(`Terminal synthesis produced no usable output after ${MAX_SYNTHESIS_ATTEMPTS} attempts (reason=${input.reason}, last=${lastErrorMessage || 'unknown'}).`);
    }
    this.options.logger?.write({ kind: 'task_terminal_synthesis_result', taskId: input.taskId, attempt: successAttempt, finalOutput });
    return { finalOutput, nextMockResponseIndex: mockResponseIndex };
  }
}
