import type { ChatSession } from '@siftkit/contracts';
import { reasoningEffortIntent, type ModelRequestIntent } from '../lib/model-request-intent.ts';

export type ChatModelSelection = Pick<ChatSession, 'presetId' | 'modelPresetOverrideId' | 'reasoningEffortOverride'>;

/** A null override inherits: the operation preset's model, the model preset's reasoning effort. */
export function buildChatModelRequestIntent(selection: ChatModelSelection): ModelRequestIntent {
  if (!selection.presetId) throw new Error('Chat session presetId is required.');
  const { modelPresetOverrideId, reasoningEffortOverride } = selection;
  return {
    presetId: selection.presetId, model: null, modelPresetId: modelPresetOverrideId,
    ...reasoningEffortIntent(reasoningEffortOverride),
  };
}
