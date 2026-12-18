import {
  getActiveInferenceBackend,
  getActiveModelPreset,
  getConfiguredEngineBaseUrl,
  SIFT_DEFAULT_ENGINE_REASONING_BUDGET_MESSAGE,
  type SiftConfig,
} from '../config/index.ts';
import { buildPresetRequestDefaults } from '../inference-presets/preset-compatibility.ts';
import { httpClient, HttpResponseError, InferenceHttpError } from '../lib/http-client.ts';
import { parseJsonObjectText } from '../lib/json.ts';
import {
  buildTransientProviderHttpError,
  getCompletionUsageFromResponseBody,
  getPromptUsageFromResponseBody,
  getSpeculativeUsageFromResponseBody,
  getTimingUsageFromResponseBody,
  isTransientProviderHttpResponse,
  retryProviderRequest,
} from '../lib/provider-helpers.ts';
import { assertDeadlineFitsBudget, computeRequiredGenerationMs } from './stream-deadline.ts';
import {
  buildStreamErrorFrameError,
  ProviderStreamDegenerateError,
  ProviderStreamErrorFrameError,
  ProviderStreamDeadlineError,
  type ProviderStreamDegenerateReason,
} from './stream-errors.ts';
import { formatProviderDiagnostic, formatProviderResponse, readProviderDiagnostic } from './provider-diagnostic.ts';
import { readStreamErrorFrame } from './stream-error-frame.ts';
import { z } from '../lib/zod.ts';
import {
  JsonValueSchema,
  type JsonSerializable,
  type JsonValue,
  type OptionalJsonValue,
} from '../lib/json-types.ts';
import {
  observeTabbyThroughput,
  unmeasuredInferenceThroughput,
} from '../lib/inference-throughput.ts';
import {
  auditInferenceThroughput,
  UNPUBLISHED_RATES,
} from '../status-server/inference-throughput-audit.ts';
import type { ThroughputAuditIdentity } from '@siftkit/contracts';
import {
  StreamStopSchema,
  type JsonObject,
  type InferenceChatMessage,
  type InferenceChatRequest,
  type InferenceToolCall,
  type InferenceToolDefinition,
  type NormalizedInferenceChatResponse,
} from './types.ts';
import { InferenceRequestBuilder, resolveThinkingPolicy } from './inference-request-builder.ts';
import type { InferenceReasoningBudget } from './inference-backend.ts';
import { LiveNarration, toLiveContentResult, type LiveContentSnapshot } from './live-narration.ts';
import type { InferenceActivityObserver } from '../lib/progress-writer.ts';

type InferenceHttpClient = Pick<typeof httpClient, 'requestJsonFull' | 'streamSse'>;

export const CHAT_COMPLETIONS_PATH = '/v1/chat/completions';

/** TabbyAPI's token endpoint; the passthrough route serves the same path. */
export const TABBY_TOKEN_ENCODE_PATH = '/v1/token/encode';

/** TabbyAPI's `TokenEncodeResponse`. */
export const TabbyTokenEncodeResponseSchema = z.object({
  tokens: z.array(z.number()),
  length: z.number().int().nonnegative(),
});
export type TabbyTokenEncodeResponse = z.infer<typeof TabbyTokenEncodeResponseSchema>;

/** The engine a tokenize call goes to; the passthrough forwards its caller's authorization. */
export type TokenEncodeTarget = { baseUrl: string; authorization?: string };

/** Plain text, or chat messages TabbyAPI renders through the model's chat template first. */
export type TokenEncodeBody =
  | { text: string; add_bos_token?: boolean }
  | { text: readonly JsonSerializable[]; chat_template_kwargs: JsonObject };

export type TokenEncodeRequestOptions = { requestTimeoutSeconds?: number; retryMaxWaitMs?: number };

const RawModelReferenceSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  name: z.string().optional(),
});
const RawModelEntrySchema = z.union([z.string(), RawModelReferenceSchema]);
const RawModelListResponseSchema = z.object({
  data: z.array(RawModelReferenceSchema).optional(),
  models: z.array(RawModelEntrySchema).optional(),
});
type RawModelEntry = z.infer<typeof RawModelEntrySchema>;
const inferenceRequestBuilder = new InferenceRequestBuilder();

function getRawModelIdentifier(entry: RawModelEntry): string {
  return typeof entry === 'string'
    ? entry
    : entry.id || entry.model || entry.name || '';
}

export type InferenceModelProbeResult = {
  statusCode: number;
  rawText: string;
  models: string[];
};

/**
 * Structural subset of JsonLogger. Declared here so llm-protocol never imports
 * from repo-search; any JsonLogger is assignable.
 */
export type ProviderEventLogger = {
  write: (event: Record<string, JsonSerializable>) => void;
};

export type InferenceChatOptions = {
  config: SiftConfig;
  baseUrl?: string;
  model: string;
  messages: InferenceChatMessage[];
  tools: InferenceToolDefinition[];
  toolChoice?: InferenceChatRequest['tool_choice'];
  maxTokens: number;
  responseFormat?: InferenceChatRequest['response_format'];
  reasoningOverride?: 'on' | 'off';
  /** Rendered after the generation prompt; the reply continues from it. */
  responsePrefix?: string;
  allowedToolNames: string[];
  requireToolCallIds?: boolean;
  /** Maximum gap between SSE frames. Not a total duration; see totalDeadlineMs. */
  idleTimeoutSeconds?: number;
  /** Total wall-clock ceiling. Defaults to what maxTokens needs at the throughput floor. */
  totalDeadlineMs?: number;
  /** Transient-failure retry policy: omit for the default window, false to fail on the first attempt. */
  retry?: false | { maxWaitMs: number };
  abortSignal?: AbortSignal;
  logger?: ProviderEventLogger | null;
  /** Sent to the engine as the budget message in place of the preset message. */
  reasoningBudgetMessage?: string;
  /** Request-scoped thinking cap sent to the engine; overrides the active preset's ReasoningBudget. */
  reasoningBudgetTokens?: number;
  onThinkingDelta?: (accumulatedThinking: string) => void;
  onContentDelta?: (snapshot: LiveContentSnapshot) => void;
  /** Told of every validated, non-error provider frame, whether or not any text is delivered. */
  activityObserver?: InferenceActivityObserver;
  /** Identity this request's throughput is audited under; mandatory for every request. */
  throughputAudit: ThroughputAuditIdentity;
};

export class InferenceClient {
  private readonly client: InferenceHttpClient;

  constructor(client: InferenceHttpClient = httpClient) {
    this.client = client;
  }

  /** One POST to the engine's token endpoint, retried while transient; the status is the caller's. */
  async postTokenEncode(
    target: TokenEncodeTarget,
    body: TokenEncodeBody,
    options: TokenEncodeRequestOptions = {},
  ): Promise<{ statusCode: number; rawText: string; body: JsonValue }> {
    return retryProviderRequest(async () => {
      const response = await this.client.requestJsonFull({
        url: `${target.baseUrl.replace(/\/$/u, '')}${TABBY_TOKEN_ENCODE_PATH}`,
        method: 'POST',
        timeoutMs: Math.max(1, options.requestTimeoutSeconds ?? 30) * 1000,
        body: JSON.stringify(body),
        ...(target.authorization ? { headers: { authorization: target.authorization } } : {}),
      }, JsonValueSchema);
      if (isTransientProviderHttpResponse(response.statusCode, response.rawText)) {
        throw buildTransientProviderHttpError(response.statusCode, formatProviderResponse(response.rawText, { code: 'tokenization_failed' }));
      }
      return response;
    }, options.retryMaxWaitMs ? { maxWaitMs: options.retryMaxWaitMs } : undefined);
  }

  async encodeTokens(
    target: TokenEncodeTarget,
    body: TokenEncodeBody,
    options: TokenEncodeRequestOptions = {},
  ): Promise<TabbyTokenEncodeResponse> {
    const response = await this.postTokenEncode(target, body, options);
    if (response.statusCode >= 400) {
      throw new Error(`HTTP ${response.statusCode}: ${formatProviderResponse(response.rawText, { code: 'tokenization_failed' })}`);
    }
    return TabbyTokenEncodeResponseSchema.parse(response.body);
  }

  async listModels(config: SiftConfig): Promise<string[]> {
    const baseUrl = getConfiguredEngineBaseUrl(config);
    return this.listModelsAtBaseUrl(baseUrl, 5000);
  }

  async listModelsAtBaseUrl(baseUrl: string, timeoutMs = 5000): Promise<string[]> {
    const response = await retryProviderRequest(async () => {
      const nextResponse = await this.probeModelsAtBaseUrl(baseUrl, timeoutMs);
      if (isTransientProviderHttpResponse(nextResponse.statusCode, nextResponse.rawText)) {
        throw buildTransientProviderHttpError(nextResponse.statusCode, formatProviderResponse(nextResponse.rawText, { code: 'model_list_failed' }));
      }
      return nextResponse;
    });
    if (response.statusCode >= 400) {
      throw new Error(`HTTP ${response.statusCode}: ${formatProviderResponse(response.rawText, { code: 'model_list_failed' })}`);
    }
    return response.models;
  }

  async probeModelsAtBaseUrl(baseUrl: string, timeoutMs = 5000): Promise<InferenceModelProbeResult> {
    const response = await this.client.requestJsonFull({
      url: `${baseUrl.replace(/\/$/u, '')}/v1/models`,
      method: 'GET',
      timeoutMs,
    }, RawModelListResponseSchema);
    const dataModels: string[] = [];
    for (const model of response.body.data || []) {
      const identifier = getRawModelIdentifier(model);
      if (identifier.trim()) dataModels.push(identifier);
    }
    const fallbackModels: string[] = [];
    for (const model of response.body.models || []) {
      const identifier = getRawModelIdentifier(model);
      if (identifier.trim()) fallbackModels.push(identifier);
    }
    return {
      statusCode: response.statusCode,
      rawText: response.rawText,
      models: dataModels.length > 0 ? dataModels : fallbackModels,
    };
  }

  async getStatus(config: SiftConfig): Promise<{ ok: boolean; models: string[]; error: string | null }> {
    try {
      const models = await this.listModels(config);
      return { ok: true, models, error: null };
    } catch (error) {
      return { ok: false, models: [], error: error instanceof Error ? error.message : String(error) };
    }
  }

  async chat(options: InferenceChatOptions): Promise<NormalizedInferenceChatResponse> {
    const response = await this.chatAtBaseUrl(options.baseUrl || getConfiguredEngineBaseUrl(options.config), options);
    // One request-scope audit per logical model request; transient retries never fold more than one stream.
    auditInferenceThroughput(
      { ...options.throughputAudit, scope: 'request' },
      response.usage.throughput,
      UNPUBLISHED_RATES,
    );
    return response;
  }

  private async chatAtBaseUrl(baseUrl: string, options: InferenceChatOptions): Promise<NormalizedInferenceChatResponse> {
    const reasoningBudget = this.resolveReasoningBudget(options);
    const attempt = (): Promise<NormalizedInferenceChatResponse> => this.streamChatAtBaseUrl(baseUrl, options, reasoningBudget);
    return options.retry === false
      ? attempt()
      : retryProviderRequest(
        attempt,
        options.retry ? { maxWaitMs: options.retry.maxWaitMs } : undefined,
      );
  }

  /** The engine enforces a thinking budget on exl3 with reasoning on; an explicit 0 ends thinking at once. */
  private resolveReasoningBudget(options: InferenceChatOptions): InferenceReasoningBudget | null {
    const activePreset = getActiveModelPreset(options.config);
    if (getActiveInferenceBackend(options.config) !== 'exl3' || !resolveThinkingPolicy(activePreset, options.reasoningOverride).enabled) {
      return null;
    }
    const message = options.reasoningBudgetMessage
      || activePreset.ReasoningBudgetMessage
      || SIFT_DEFAULT_ENGINE_REASONING_BUDGET_MESSAGE;
    return { tokens: options.reasoningBudgetTokens ?? activePreset.ReasoningBudget, message };
  }

  private buildChatRequest(options: InferenceChatOptions, reasoningBudget: InferenceReasoningBudget | null): InferenceChatRequest {
    const activePreset = getActiveModelPreset(options.config);
    const defaults = buildPresetRequestDefaults(activePreset);
    return {
      ...inferenceRequestBuilder.build({
        backend: activePreset.Backend,
        projection: options.config.Runtime.Projection,
        model: options.model,
        messages: options.messages,
        tools: options.tools,
        ...(options.toolChoice === undefined ? {} : { toolChoice: options.toolChoice }),
        defaults,
        maxTokens: options.maxTokens,
        ...(options.responseFormat ? { responseFormat: options.responseFormat } : {}),
        ...(options.responsePrefix ? { responsePrefix: options.responsePrefix } : {}),
        ...(reasoningBudget ? { reasoningBudget } : {}),
        thinking: resolveThinkingPolicy(activePreset, options.reasoningOverride),
      }),
    };
  }

  private async streamChatAtBaseUrl(
    baseUrl: string,
    options: InferenceChatOptions,
    reasoningBudget: InferenceReasoningBudget | null,
  ): Promise<NormalizedInferenceChatResponse> {
    const startedAt = Date.now();
    const totalDeadlineMs = options.totalDeadlineMs ?? computeRequiredGenerationMs(options.maxTokens);
    assertDeadlineFitsBudget({ maxTokens: options.maxTokens, totalDeadlineMs });
    const endpoint = `${baseUrl.replace(/\/$/u, '')}${CHAT_COMPLETIONS_PATH}`;
    const url = `${new URL(baseUrl).origin}${CHAT_COMPLETIONS_PATH}`;
    const { requestId } = options.throughputAudit;
    const body = JSON.stringify(this.buildChatRequest(options, reasoningBudget));
    const narration = new LiveNarration();
    const toolChunks = new Map<number, { id: string; name: string; argumentsText: string }>();
    let contentText = '';
    let reasoningText = '';
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let totalTokens: number | null = null;
    let thinkingTokens: number | null = null;
    let promptCacheTokens: number | null = null;
    let promptEvalTokens: number | null = null;
    let generationStartedAt: number | null = null;
    let promptEvalDurationMs: number | null = null;
    let generationDurationMs: number | null = null;
    let speculativeAcceptedTokens: number | null = null;
    let speculativeGeneratedTokens: number | null = null;
    // Cumulative usage frames of this one request fold into a single observation. The request is
    // counted even when no usage ever arrives, so a completed request cannot pass unaudited.
    let throughput = unmeasuredInferenceThroughput();
    let backendEosReason: string | null = null;
    let finishReason: string | null = null;
    let frameCount = 0;
    let invalidFrameCount = 0;
    let sawDoneSentinel = false;

    try {
      for await (const frame of this.client.streamSse({
        url: endpoint,
        body,
        idleTimeoutMs: Math.max(1, options.idleTimeoutSeconds ?? 300) * 1000,
        abortSignal: options.abortSignal,
      })) {
        if (Date.now() - startedAt > totalDeadlineMs) {
          throw new ProviderStreamDeadlineError(url, totalDeadlineMs, options.maxTokens);
        }
        if (frame.data === '[DONE]') {
          sawDoneSentinel = true;
          break;
        }
        frameCount += 1;
        let packet: JsonObject;
        try {
          packet = parseJsonObjectText(frame.data);
        } catch {
          invalidFrameCount += 1;
          options.logger?.write({
            kind: 'provider_stream_frame_invalid',
            url,
            frameIndex: frameCount,
            rawFrame: frame.data.slice(0, INVALID_FRAME_LOG_CHARS),
          });
          continue;
        }
        // A fatal error frame terminates the stream, so it must be recognised
        // before the packet can be misread as a usage or delta frame.
        const errorFrame = readStreamErrorFrame(packet);
        if (errorFrame !== null) {
          const failure = buildStreamErrorFrameError(url, errorFrame, requestId);
          options.logger?.write({
            kind: 'provider_stream_error_frame',
            diagnostic: failure.message,
            url,
            frameIndex: frameCount,
            serverMessage: errorFrame.message,
            serverCode: errorFrame.code,
          });
          throw failure;
        }
        options.activityObserver?.recordActivity();
        const promptUsage = getPromptUsageFromResponseBody(packet);
        const completionUsage = getCompletionUsageFromResponseBody(packet);
        const timingUsage = getTimingUsageFromResponseBody(packet);
        promptTokens = promptUsage.promptTokens ?? promptTokens;
        promptCacheTokens = promptUsage.promptCacheTokens ?? promptCacheTokens;
        promptEvalTokens = promptUsage.promptEvalTokens ?? promptEvalTokens;
        completionTokens = completionUsage.completionTokens ?? completionTokens;
        const packetUsage = isRecord(packet.usage) ? packet.usage : {};
        totalTokens = getUsageValue(packetUsage.total_tokens) ?? totalTokens;
        thinkingTokens = completionUsage.thinkingTokens ?? thinkingTokens;
        promptEvalDurationMs = timingUsage.promptEvalDurationMs ?? promptEvalDurationMs;
        generationDurationMs = timingUsage.generationDurationMs ?? generationDurationMs;
        const speculativeUsage = getSpeculativeUsageFromResponseBody(packet);
        speculativeAcceptedTokens = speculativeUsage.speculativeAcceptedTokens ?? speculativeAcceptedTokens;
        speculativeGeneratedTokens = speculativeUsage.speculativeGeneratedTokens ?? speculativeGeneratedTokens;
        throughput = observeTabbyThroughput(throughput, packet);

        const firstChoice = Array.isArray(packet.choices) ? packet.choices[0] : undefined;
        const choice = isRecord(firstChoice) ? firstChoice : undefined;
        const frameEosReason = getString(choice?.eos_reason);
        if (frameEosReason) backendEosReason = frameEosReason;
        const frameFinishReason = getString(choice?.finish_reason);
        if (frameFinishReason) finishReason = frameFinishReason;
        const delta = choice && isRecord(choice.delta) ? choice.delta : {};
        const deltaReasoning = getString(delta.reasoning_content) || getString(delta.thinking) || getString(delta.reasoning);
        const deltaContent = getString(delta.content);
        if (deltaReasoning || deltaContent || Array.isArray(delta.tool_calls)) {
          generationStartedAt ??= Date.now();
        }
        if (deltaReasoning) {
          reasoningText += deltaReasoning;
          options.onThinkingDelta?.(reasoningText);
        }
        if (deltaContent) {
          contentText += deltaContent;
          narration.observeContent(contentText);
        }
        if (Array.isArray(delta.tool_calls)) {
          narration.observeNativeToolCall();
          for (const rawToolCall of delta.tool_calls) {
            if (!isRecord(rawToolCall)) continue;
            const index = Number.isInteger(rawToolCall.index) ? Number(rawToolCall.index) : toolChunks.size;
            const fn = isRecord(rawToolCall.function) ? rawToolCall.function : {};
            const current = toolChunks.get(index) || { id: options.requireToolCallIds ? '' : `call_${index}`, name: '', argumentsText: '' };
            toolChunks.set(index, {
              id: getString(rawToolCall.id) || current.id,
              name: current.name + getString(fn.name),
              argumentsText: current.argumentsText + getString(fn.arguments),
            });
          }
        }

        if (deltaContent) {
          options.onContentDelta?.(narration.snapshot());
        }
      }
      const degenerateReason: ProviderStreamDegenerateReason | null = frameCount === 0
        ? 'no_frames'
        : (!sawDoneSentinel ? 'missing_done_sentinel' : null);
      if (degenerateReason !== null) {
        options.logger?.write({
          kind: 'provider_stream_degenerate',
          url,
          reason: degenerateReason,
          frameCount,
          invalidFrameCount,
        });
        throw new ProviderStreamDegenerateError(url, degenerateReason, frameCount);
      }
    } catch (error) {
      // Once a frame has been delivered the caller may already have seen deltas,
      // so a replay would duplicate them. Only a pre-first-frame failure is retryable.
      if (error instanceof HttpResponseError) {
        const detail = formatProviderResponse(error.rawText, { code: 'generation_failed', requestId });
        if (frameCount === 0 && isTransientProviderHttpResponse(error.statusCode, error.rawText)) {
          throw buildTransientProviderHttpError(error.statusCode, detail);
        }
        throw new InferenceHttpError(error.statusCode, detail);
      }
      const failure = error instanceof Error ? error : new Error(String(error));
      if (options.abortSignal?.aborted || failure instanceof ProviderStreamErrorFrameError) throw failure;
      const code = failure instanceof ProviderStreamDegenerateError ? failure.reason
        : failure instanceof ProviderStreamDeadlineError ? 'generation_deadline' : 'transport_error';
      failure.message = formatProviderDiagnostic(readProviderDiagnostic(failure.message), { code, requestId });
      throw failure;
    }

    const finishedAt = Date.now();
    // A call streamed without a name stays a call: the planner rejects it as a call to no tool.
    const toolCalls: InferenceToolCall[] = Array.from(toolChunks.entries())
      .sort(([left], [right]) => left - right)
      .map(([, toolCall]) => ({ id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: toolCall.argumentsText } }));
    const finalContent = narration.snapshot();
    const normalizedContent = toLiveContentResult(finalContent);
    const promptEvalDuration = promptEvalDurationMs ?? (generationStartedAt === null ? null : Math.max(generationStartedAt - startedAt, 0));
    const generationDuration = generationDurationMs ?? (generationStartedAt === null ? null : Math.max(finishedAt - generationStartedAt, 0));
    return {
      ...normalizedContent,
      reasoningText,
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens,
        outputTokens: completionTokens,
        thinkingTokens,
        promptCacheTokens,
        promptEvalTokens,
        promptEvalDurationMs: promptEvalDuration,
        generationDurationMs: generationDuration,
        speculativeAcceptedTokens,
        speculativeGeneratedTokens,
        throughput,
      },
      raw: {},
      stop: StreamStopSchema.parse({ backendEosReason, finishReason }),
      ...(reasoningBudget !== null && reasoningText.trimEnd().endsWith(reasoningBudget.message.trim())
        ? { thinkingBudgetExhausted: true }
        : {}),
    };
  }
}

function getString(value: OptionalJsonValue): string {
  return typeof value === 'string' ? value : '';
}

function isRecord(value: OptionalJsonValue): value is JsonObject {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** Cap on how much of a malformed frame is copied into the log event. */
const INVALID_FRAME_LOG_CHARS = 512;

function getUsageValue(value: OptionalJsonValue): number | null {
  return Number.isFinite(value) && Number(value) >= 0 ? Number(value) : null;
}
