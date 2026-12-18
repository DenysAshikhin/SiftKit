import type { InferenceRequestInput, InferenceThinkingPolicy } from './inference-backend.ts';
import type { InferenceChatRequest, InferenceChatTemplateKwargs } from './types.ts';
import type { ModelRuntimePreset } from '../config/types.ts';
import { buildPresetRequestDefaults, INFERENCE_REQUEST_COMPATIBILITY } from '../inference-presets/preset-compatibility.ts';

/** The preset's thinking settings, with an optional per-request reasoning override. */
export function resolveThinkingPolicy(
  preset: ModelRuntimePreset,
  reasoningOverride: 'on' | 'off' | undefined,
): InferenceThinkingPolicy {
  const defaults = buildPresetRequestDefaults(preset);
  const reasoning = reasoningOverride ?? defaults.reasoning;
  const reasoningContent = reasoning === 'on' && preset.ReasoningContent;
  return {
    enabled: reasoning === 'on',
    reasoningContent,
    preserve: reasoningContent && preset.PreserveThinking,
    effort: defaults.reasoningEffort,
  };
}

/** The `chat_template_kwargs` for a thinking policy. */
export function buildChatTemplateKwargs(thinking: InferenceThinkingPolicy): InferenceChatTemplateKwargs {
  return {
    enable_thinking: thinking.enabled,
    ...(INFERENCE_REQUEST_COMPATIBILITY.reasoningContent && thinking.reasoningContent ? { reasoning_content: true } : {}),
    ...(thinking.preserve ? { preserve_thinking: true } : {}),
    // The template only reads effort while thinking; sending it otherwise breaks prompt-prefix reuse.
    ...(thinking.enabled ? { reasoning_effort: thinking.effort } : {}),
  };
}

export class InferenceRequestBuilder {
  build(input: InferenceRequestInput): InferenceChatRequest {
    return {
      ...this.buildCommonRequest(input),
      ...(input.projection ? { projection: input.projection } : {}),
      [INFERENCE_REQUEST_COMPATIBILITY.repetitionPenaltyKey]: input.defaults.repetitionPenalty,
      chat_template_kwargs: buildChatTemplateKwargs(input.thinking),
    };
  }

  private buildCommonRequest(input: InferenceRequestInput): InferenceChatRequest {
    const sampling = {
      max_tokens: input.maxTokens,
      temperature: input.defaults.temperature,
      top_p: input.defaults.topP,
      top_k: input.defaults.topK,
      min_p: input.defaults.minP,
      presence_penalty: input.defaults.presencePenalty,
    };
    return {
      model: input.model,
      messages: input.messages,
      ...sampling,
      stream: true,
      stream_options: { include_usage: true },
      ...(input.tools.length > 0 ? { tools: input.tools, parallel_tool_calls: true } : {}),
      ...(input.toolChoice === undefined ? {} : { tool_choice: input.toolChoice }),
      ...(input.responseFormat ? { response_format: input.responseFormat } : {}),
      ...(input.responsePrefix ? { response_prefix: input.responsePrefix } : {}),
      ...(input.reasoningBudget
        ? {
            reasoning_budget_tokens: input.reasoningBudget.tokens,
            // Separates the injected message from the cut-off thinking.
            reasoning_budget_message: `\n\n${input.reasoningBudget.message}`,
          }
        : {}),
    };
  }
}
