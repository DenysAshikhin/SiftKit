import type { ProjectionBinding, ReasoningEffort } from '@siftkit/contracts';
import type { InferenceBackendId } from '../config/types.ts';
import type { PresetRequestDefaults } from '../inference-presets/preset-compatibility.ts';
import type {
  InferenceChatMessage,
  InferenceChatRequest,
  InferenceResponseFormat,
  InferenceToolDefinition,
} from './types.ts';

export type InferenceThinkingPolicy = {
  enabled: boolean;
  preserve: boolean;
  reasoningContent: boolean;
  /** Reasoning depth for the chat template; only sent when thinking is on. */
  effort: ReasoningEffort;
};

/** Engine-enforced thinking cap (TabbyAPI `reasoning_budget_tokens` / `reasoning_budget_message`). */
export type InferenceReasoningBudget = { tokens: number; message: string };

export type InferenceRequestInput = {
  projection?: ProjectionBinding;
  backend: InferenceBackendId;
  model: string;
  messages: InferenceChatMessage[];
  tools: InferenceToolDefinition[];
  defaults: PresetRequestDefaults;
  /** The only per-request sampling value; every other sampler comes from `defaults`. */
  maxTokens: number;
  toolChoice?: InferenceChatRequest['tool_choice'];
  responseFormat?: InferenceResponseFormat;
  /** Rendered after the generation prompt (TabbyAPI `response_prefix`); used to close an unwanted think block. */
  responsePrefix?: string;
  reasoningBudget?: InferenceReasoningBudget;
  thinking: InferenceThinkingPolicy;
};
