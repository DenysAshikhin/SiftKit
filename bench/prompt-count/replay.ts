import { Template } from '@huggingface/jinja';
import { Tokenizer } from '@anush008/tokenizers';
import { z } from 'zod';

import { JsonObjectSchema, JsonValueSchema, isJsonObject, type JsonValue } from '../../src/lib/json-types.ts';
import { IncrementalPromptCounter } from './counter.ts';

const ReplayMessageSchema = z.object({ role: z.string().min(1) }).catchall(JsonValueSchema);

export const ReplayTurnSchema = z.object({
  model: z.string().min(1),
  window: z.number().int().positive(),
  messages: z.array(ReplayMessageSchema),
  tools: z.array(JsonValueSchema),
  templateVariables: JsonObjectSchema,
  settings: JsonObjectSchema,
  generationPrompt: z.boolean(),
  scenario: z.enum(['text', 'tools', 'edit', 'compaction', 'image']),
  observedGenerationPromptCount: z.number().int().nonnegative().optional(),
});

export type ReplayTurn = z.infer<typeof ReplayTurnSchema>;

const ReplayStatusSchema = z.enum(['parity', 'mismatch', 'unavailable', 'invalid']);
const ReplayReasonSchema = z.enum([
  'verified',
  'generation-count-unavailable',
  'image-embeddings-unavailable',
  'template-rendering-unavailable',
  'tokenization-unavailable',
  'token-id-mismatch',
  'observed-count-mismatch',
  'invalid-replay-turn',
]);

export const PromptReplayResultSchema = z.object({
  status: ReplayStatusSchema,
  reason: ReplayReasonSchema,
  fullTokenCount: z.number().int().nonnegative().optional(),
  incrementalTokenCount: z.number().int().nonnegative().optional(),
  reusedTokens: z.number().int().nonnegative(),
  observedGenerationPromptCount: z.number().int().nonnegative().optional(),
  idsMatch: z.boolean().optional(),
});

export type PromptReplayResult = z.infer<typeof PromptReplayResultSchema>;

function containsImage(value: JsonValue): boolean {
  if (Array.isArray(value)) return value.some(containsImage);
  if (!isJsonObject(value)) return false;
  if ('image' in value || 'image_url' in value || 'video' in value) return true;
  if (value.type === 'image' || value.type === 'image_url' || value.type === 'input_image' || value.type === 'video') return true;
  return Object.values(value).some(containsImage);
}

function sameIds(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function cacheKey(turn: ReplayTurn): string {
  return JSON.stringify({
    model: turn.model,
    window: turn.window,
    tools: turn.tools,
    templateVariables: turn.templateVariables,
    settings: turn.settings,
    generationPrompt: turn.generationPrompt,
  });
}

export class PromptReplay {
  private readonly counter: IncrementalPromptCounter;
  private readonly baselineTokenizer: Tokenizer;
  private readonly template: Template | null;

  constructor(tokenizerJson: string, template: string) {
    this.counter = new IncrementalPromptCounter(tokenizerJson);
    this.baselineTokenizer = Tokenizer.fromString(tokenizerJson);
    try {
      this.template = new Template(template);
    } catch {
      this.template = null;
    }
  }

  async check(input: JsonValue): Promise<PromptReplayResult> {
    const parsed = ReplayTurnSchema.safeParse(input);
    if (!parsed.success) return { status: 'invalid', reason: 'invalid-replay-turn', reusedTokens: 0 };
    const turn = parsed.data;

    if (turn.scenario === 'image' || turn.messages.some(containsImage)) {
      return { status: 'unavailable', reason: 'image-embeddings-unavailable', reusedTokens: 0 };
    }
    if (this.template === null) {
      return { status: 'unavailable', reason: 'template-rendering-unavailable', reusedTokens: 0 };
    }

    let rendered: string;
    try {
      rendered = this.template.render({
        ...turn.templateVariables,
        ...turn.settings,
        messages: turn.messages,
        tools: turn.tools,
        add_generation_prompt: turn.generationPrompt,
      });
    } catch {
      return { status: 'unavailable', reason: 'template-rendering-unavailable', reusedTokens: 0 };
    }

    const key = cacheKey(turn);
    try {
      const full = await this.baselineTokenizer.encode(rendered, null, { addSpecialTokens: false });
      const incremental = await this.counter.encode(rendered, key);
      const fullIds = full.getIds();
      const idsMatch = sameIds(fullIds, incremental.ids);
      const fullTokenCount = fullIds.length;
      const incrementalTokenCount = incremental.ids.length;
      const common = {
        fullTokenCount,
        incrementalTokenCount,
        reusedTokens: incremental.reusedTokens,
        observedGenerationPromptCount: turn.observedGenerationPromptCount,
        idsMatch,
      };

      if (!idsMatch) return { ...common, status: 'mismatch', reason: 'token-id-mismatch' };
      if (turn.observedGenerationPromptCount === undefined) {
        return { ...common, status: 'unavailable', reason: 'generation-count-unavailable' };
      }
      if (turn.observedGenerationPromptCount !== fullTokenCount) {
        return { ...common, status: 'mismatch', reason: 'observed-count-mismatch' };
      }
      return { ...common, status: 'parity', reason: 'verified' };
    } catch {
      return { status: 'unavailable', reason: 'tokenization-unavailable', reusedTokens: 0 };
    }
  }
}
