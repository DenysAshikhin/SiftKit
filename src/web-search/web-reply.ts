import { completeLiveContent } from '../llm-protocol/live-narration.ts';
import type { InferenceToolCall, LiveContentResult } from '../llm-protocol/types.ts';

export const fallback = 'I couldn’t verify an answer from the available web sources.';
const marker = /<\/?tool_call/iu;
const prefixes = ['<tool_call', '</tool_call'];

export function webNarration(text: string): string {
  const start = text.search(marker);
  if (start >= 0) return text.slice(0, start);
  const last = text.lastIndexOf('<');
  if (last < 0) return text;
  const suffix = text.slice(last).toLowerCase();
  return prefixes.some((tag) => tag.startsWith(suffix)) ? text.slice(0, last) : text;
}

export function webReply(content: LiveContentResult, calls: InferenceToolCall[], final: boolean) {
  const raw = content.rawText.trimEnd();
  const unsafe = webNarration(raw) !== raw;
  if ((final && calls.length) || (unsafe && !calls.length)) {
    return { ...completeLiveContent(fallback), toolCalls: [] };
  }
  return { ...(unsafe ? completeLiveContent(webNarration(content.narrationText)) : content), toolCalls: calls };
}
