import { SIFT_IMAGE_TOKEN_ESTIMATE } from '../config/constants.ts';
import type { JsonObject, JsonSerializable } from '../lib/json-types.ts';
import type { TokenEncodeTarget } from '../llm-protocol/inference-client.ts';
import type { InferenceTokenCountResult } from './inference.ts';
import type { PromptSegment, PromptTokenCounter } from './prompt-token-counter.ts';

/** Most template markup (role, tool-call wrappers) a plain-text tail misses per message. */
export const CHAT_MESSAGE_DRIFT_TOKENS = 32;

type CountablePart = { readonly [key: string]: JsonSerializable };

/** A chat message as both the passthrough body and the inference protocol carry it. */
export type CountableChatMessage = {
  readonly role: string;
  readonly content?: string | readonly CountablePart[] | null;
  readonly reasoning_content?: string | readonly CountablePart[] | null;
  readonly tool_calls?: readonly { readonly function: { readonly name: string; readonly arguments: JsonSerializable } }[] | null;
};

/** Plain text of every message plus the tool schemas, and the flat image allowance. */
type ChatPromptShape = { plainText: string; imageTokens: number };

export type ChatPromptCount = ChatPromptShape & (
  /** Exact base plus plain-text tail; the tail can undercount by at most `driftTokens`. */
  | { ok: true; tokenCount: number; driftTokens: number; tokenization: InferenceTokenCountResult | null }
  | { ok: false; tokenization: InferenceTokenCountResult }
);

function isImagePart(part: CountablePart): boolean {
  return part.type === 'image_url';
}

function contentParts(message: CountableChatMessage): readonly CountablePart[] | null {
  return typeof message.content === 'string' ? null : message.content ?? null;
}

function withoutImages(message: CountableChatMessage): CountableChatMessage {
  const parts = contentParts(message);
  return parts === null ? message : { ...message, content: parts.filter((part) => !isImagePart(part)) };
}

function countImages(messages: readonly CountableChatMessage[]): number {
  return messages.reduce((total, message) => total + (contentParts(message) ?? []).filter(isImagePart).length, 0);
}

function partsText(value: string | readonly CountablePart[] | null | undefined): string {
  return typeof value === 'string'
    ? value
    : (value ?? []).map((part) => (typeof part.text === 'string' ? part.text : '')).join('');
}

/** A message's text without template markup. */
function plainMessageText(message: CountableChatMessage): string {
  const toolCalls = (message.tool_calls ?? []).map(({ function: call }) => (
    `${call.name}${typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments)}`
  ));
  return `${[message.role, partsText(message.reasoning_content), partsText(message.content), ...toolCalls].join('\n')}\n`;
}

/** TabbyAPI preserves reasoning whenever a message carries it, so every sent reasoning block counts. */
function promptSegments(messages: readonly CountableChatMessage[]): PromptSegment[] {
  return messages.map((message) => ({ identity: JSON.stringify(message), text: plainMessageText(message) }));
}

/** A chat prompt's per-message segments, plain text and image allowance, without counting it. */
export function chatPromptShape(
  messages: readonly CountableChatMessage[],
  tools: readonly JsonObject[],
): ChatPromptShape & { segments: PromptSegment[] } {
  const segments = promptSegments(messages);
  return {
    segments,
    plainText: `${segments.map((segment) => segment.text).join('')}${tools.length > 0 ? JSON.stringify(tools) : ''}`,
    imageTokens: countImages(messages) * SIFT_IMAGE_TOKEN_ESTIMATE,
  };
}

/** Counts a chat prompt as the engine renders it: an exact message-body base plus a plain-text tail. */
export async function countChatPromptTokens(counter: PromptTokenCounter, request: {
  target: TokenEncodeTarget;
  model: string;
  messages: readonly CountableChatMessage[];
  tools: readonly JsonObject[];
  templateKwargs: JsonObject;
  limitTokens: number;
}): Promise<ChatPromptCount> {
  const { messages, tools, templateKwargs } = request;
  const hasTools = tools.length > 0;
  const { segments, plainText, imageTokens } = chatPromptShape(messages, tools);
  const counted = await counter.count({
    target: request.target,
    contextKey: JSON.stringify([request.model, hasTools ? tools : null, templateKwargs]),
    segments,
    exactBody: {
      text: messages.map(withoutImages),
      chat_template_kwargs: hasTools ? { ...templateKwargs, tools: [...tools] } : templateKwargs,
    },
    limitTokens: request.limitTokens - imageTokens,
    segmentDriftTokens: CHAT_MESSAGE_DRIFT_TOKENS,
  });
  return counted.ok
    ? { ok: true, tokenCount: counted.tokenCount, driftTokens: counted.driftTokens, imageTokens, plainText, tokenization: counted.tokenization }
    : { ok: false, imageTokens, plainText, tokenization: counted.tokenization };
}
