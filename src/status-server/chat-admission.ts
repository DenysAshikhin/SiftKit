import { randomUUID } from 'node:crypto';

import { webGateway } from '../web-search/gateway-client.ts';
import { screenText } from '../web-search/screening.ts';
import { digestText } from '../lib/text-digest.ts';
import type { ChatMessageQueueStore, ChatQueuedMessage } from '../state/chat-message-queue.ts';

export const CHAT_SCREENING_BLOCKED_MESSAGE = 'Message blocked by prompt screening.';
export const CHAT_SCREENING_UNAVAILABLE_MESSAGE = 'Message screening is unavailable. Try again.';

export async function screenQueuedMessages(
  store: ChatMessageQueueStore, sessionId: string, pending: ChatQueuedMessage[], operationId?: string,
): Promise<void> {
  for (const message of pending) {
    if (!message.content.trim()) continue;
    const digest = digestText(message.content);
    if (message.options.screenedContentDigest === digest) continue;
    await requireScreenedChatMessage(true, message.content, operationId);
    store.markScreened(sessionId, message.id, digest);
  }
}

export class ChatMessageScreeningError extends Error {
  readonly status: 422 | 503;

  constructor(status: 422 | 503, message: string) {
    super(message);
    this.name = 'ChatMessageScreeningError';
    this.status = status;
  }
}

export async function requireScreenedChatMessage(
  enabled: boolean,
  text: string,
  operationId: string = randomUUID(),
  signal?: AbortSignal,
): Promise<void> {
  if (!enabled || !text.trim()) return;
  const verdict = await screenText(text, { operationId, kind: 'prompt' }, signal);
  if (verdict === 'blocked') throw new ChatMessageScreeningError(422, CHAT_SCREENING_BLOCKED_MESSAGE);
  if (verdict === 'unavailable') throw new ChatMessageScreeningError(503, CHAT_SCREENING_UNAVAILABLE_MESSAGE);
}

// The synchronous prompt preview follows the most recent probe. Admission always checks again.
let gatewayAvailable = false;

export function webPreviewAvailable(): boolean {
  return gatewayAvailable;
}

export async function resolveChatWebAvailability(requested: boolean, signal?: AbortSignal): Promise<boolean> {
  if (!requested) return false;
  const health = await webGateway.health(signal);
  gatewayAvailable = health.ok;
  return gatewayAvailable;
}
