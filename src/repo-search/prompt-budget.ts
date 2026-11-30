import {
  getActiveInferenceBackend,
  getActiveModelPreset,
  getConfiguredEngineBaseUrl,
  type SiftConfig,
} from '../config/index.ts';
import { estimateTokenCount } from '../lib/token-estimate.ts';
import { InferenceBackendIdSchema } from '../config/types.ts';
import { z } from '../lib/zod.ts';
import {
  DEFAULT_INFERENCE_TOKENIZE_RETRY_MAX_WAIT_MS,
  DEFAULT_INFERENCE_TOKENIZE_TIMEOUT_MS,
  countInferenceTokensDetailed,
  type CountInferenceTokensOptions,
  type InferenceTokenCountResult,
} from '../providers/inference.ts';
import type { PromptTokenCounter } from '../providers/prompt-token-counter.ts';
import { chatPromptShape, countChatPromptTokens } from '../providers/chat-prompt-tokens.ts';
import { buildChatTemplateKwargs, resolveThinkingPolicy } from '../llm-protocol/inference-request-builder.ts';
import type { InferenceChatMessage, InferenceToolDefinition } from '../llm-protocol/types.ts';
import { serializeProtocolMessages, type PlannerThinkingFlags } from './planner-protocol.ts';
import type { ChatMessage } from './planner-chat-message.ts';

/**
 * Where a token count came from: the engine that tokenized it, or the local
 * characters-per-token estimate when no server count was available.
 */
export const TokenCountSourceSchema = z.union([InferenceBackendIdSchema, z.literal('estimate')]);
export type TokenCountSource = z.infer<typeof TokenCountSourceSchema>;

export type TokenCountWithFallbackResult = {
  tokenCount: number;
  source: TokenCountSource;
  inferenceTokenCount: InferenceTokenCountResult | null;
};

export async function countTokensWithFallbackDetailed(
  config: SiftConfig | undefined,
  text: string,
  options: CountInferenceTokensOptions = {},
): Promise<TokenCountWithFallbackResult> {
  if (config) {
    const inferenceTokenCount = await countInferenceTokensDetailed(config, text, options);
    if (Number.isFinite(inferenceTokenCount.tokenCount) && Number(inferenceTokenCount.tokenCount) > 0) {
      return {
        tokenCount: Number(inferenceTokenCount.tokenCount),
        source: getActiveInferenceBackend(config),
        inferenceTokenCount,
      };
    }
    return {
      tokenCount: estimateTokenCount(config, text),
      source: 'estimate',
      inferenceTokenCount,
    };
  }

  return {
    tokenCount: estimateTokenCount(config, text),
    source: 'estimate',
    inferenceTokenCount: null,
  };
}

export async function countTokensWithFallback(config: SiftConfig | undefined, text: string): Promise<number> {
  return (await countTokensWithFallbackDetailed(config, text)).tokenCount;
}

type PlannerPrompt = {
  messages: readonly ChatMessage[];
  tools: readonly InferenceToolDefinition[];
  thinking: PlannerThinkingFlags;
};

type SerializedPrompt = {
  messages: readonly InferenceChatMessage[];
  tools: readonly InferenceToolDefinition[];
  thinking: PlannerThinkingFlags;
};

type SerializedPromptCount = TokenCountWithFallbackResult & { plainText: string; imageTokens: number; driftTokens: number };

function serializePrompt(prompt: PlannerPrompt): SerializedPrompt {
  return {
    messages: serializeProtocolMessages(prompt.messages, prompt.thinking.reasoningContentEnabled),
    tools: prompt.tools,
    thinking: prompt.thinking,
  };
}

/** The prompt's plain text and image allowance, without counting it. */
function plannerPromptShape(prompt: SerializedPrompt): { plainText: string; imageTokens: number } {
  return chatPromptShape(prompt.messages, prompt.tools);
}

/** The prompt's plain-text length, for progress events that fire before it is counted. */
export function plannerPromptChars(prompt: PlannerPrompt): number {
  return plannerPromptShape(serializePrompt(prompt)).plainText.length;
}

/** Counts sent messages and tools through the chat template; no config or a failed count yields the estimate. */
async function countSerializedPrompt(
  config: SiftConfig | undefined,
  prompt: SerializedPrompt,
  counter: PromptTokenCounter,
  limitTokens: number,
): Promise<SerializedPromptCount> {
  if (!config) {
    const { plainText, imageTokens } = plannerPromptShape(prompt);
    return { tokenCount: estimateTokenCount(undefined, plainText), source: 'estimate', inferenceTokenCount: null, plainText, imageTokens, driftTokens: 0 };
  }
  const preset = getActiveModelPreset(config);
  const counted = await countChatPromptTokens(counter, {
    target: { baseUrl: getConfiguredEngineBaseUrl(config) },
    model: preset.Model ?? 'unset',
    messages: prompt.messages,
    tools: prompt.tools,
    templateKwargs: buildChatTemplateKwargs(resolveThinkingPolicy(preset, prompt.thinking.thinkingEnabled ? 'on' : 'off')),
    limitTokens,
  });
  const { plainText, imageTokens } = counted;
  if (!counted.ok) {
    return {
      tokenCount: estimateTokenCount(config, plainText), source: 'estimate', inferenceTokenCount: counted.tokenization, plainText, imageTokens, driftTokens: 0,
    };
  }
  return {
    tokenCount: counted.tokenCount,
    source: getActiveInferenceBackend(config),
    inferenceTokenCount: counted.tokenization,
    plainText,
    imageTokens,
    driftTokens: counted.driftTokens,
  };
}

// ---------------------------------------------------------------------------
// Prompt token measurement
// ---------------------------------------------------------------------------

export type PreflightResult = {
  ok: boolean;
  /** Tokens the templated prompt occupies, including tool schemas and the image allowance. */
  promptTokenCount: number;
  /** What generation must fit around: `promptTokenCount` plus the most a reused count can undercount by. */
  promptTokenCeiling: number;
  /** Character length of the prompt's plain text, for progress reporting. */
  promptChars: number;
  maxPromptBudget: number;
  overflowTokens: number;
  tokenCountSource: TokenCountSource;
  tokenizationAttempted: boolean;
  tokenizeElapsedMs: number | null;
  tokenizeRetryCount: number | null;
  tokenizeTimeoutMs: number;
  tokenizeRetryMaxWaitMs: number;
  tokenizeStatus: string | null;
  tokenizeErrorMessage: string | null;
};

/** What a prompt measures, before any budget policy is applied to it. */
export type PromptTokenMeasurement = Omit<
  PreflightResult,
  'ok' | 'maxPromptBudget' | 'overflowTokens'
>;

/**
 * Counts the tokens the sent messages and tools occupy. Callers that fit generation into
 * the physical remainder of the window (compaction, terminal synthesis) need only this;
 * they decide nothing about prompt policy.
 */
export async function countPlannerPromptTokens(options: PlannerPrompt & {
  config?: SiftConfig;
  /** The run's counter: a prompt extending one it counted tokenizes only the new messages. */
  promptTokenCounter: PromptTokenCounter;
  /** A reused count whose drift could reach this many prompt tokens is recounted exactly. */
  maxPromptTokens?: number;
}): Promise<PromptTokenMeasurement> {
  const tokenCount = await countSerializedPrompt(
    options.config,
    serializePrompt(options),
    options.promptTokenCounter,
    options.maxPromptTokens ?? Number.POSITIVE_INFINITY,
  );

  const inferenceTokenCount = tokenCount.inferenceTokenCount;
  return {
    // The drift allowance is left out: a count whose drift could reach the limit was recounted exactly.
    promptTokenCount: tokenCount.tokenCount + tokenCount.imageTokens,
    promptTokenCeiling: tokenCount.tokenCount + tokenCount.imageTokens + tokenCount.driftTokens,
    promptChars: tokenCount.plainText.length,
    tokenCountSource: tokenCount.source,
    tokenizationAttempted: inferenceTokenCount !== null,
    tokenizeElapsedMs: inferenceTokenCount?.elapsedMs ?? null,
    tokenizeRetryCount: inferenceTokenCount?.retryCount ?? null,
    tokenizeTimeoutMs: inferenceTokenCount?.timeoutMs ?? DEFAULT_INFERENCE_TOKENIZE_TIMEOUT_MS,
    tokenizeRetryMaxWaitMs: inferenceTokenCount?.retryMaxWaitMs ?? DEFAULT_INFERENCE_TOKENIZE_RETRY_MAX_WAIT_MS,
    tokenizeStatus: inferenceTokenCount?.status ?? null,
    tokenizeErrorMessage: inferenceTokenCount?.errorMessage ?? null,
  };
}

// ---------------------------------------------------------------------------
// Prompt budget preflight
// ---------------------------------------------------------------------------

/**
 * Measures the prompt and compares it against the one shared prompt limit. The limit
 * is resolved by the caller (TurnBudget); nothing here derives it from context or reserve.
 */
export async function preflightPlannerPromptBudget(options: PlannerPrompt & {
  config?: SiftConfig;
  maxPromptTokens: number;
  promptTokenCounter: PromptTokenCounter;
}): Promise<PreflightResult> {
  const { maxPromptTokens } = options;
  const measurement = await countPlannerPromptTokens(options);
  const overflowTokens = Math.max(measurement.promptTokenCount - maxPromptTokens, 0);
  return {
    ...measurement,
    ok: overflowTokens === 0,
    maxPromptBudget: maxPromptTokens,
    overflowTokens,
  };
}
