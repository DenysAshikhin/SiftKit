import type { ImageMetadata } from '@siftkit/contracts';
import type { ChatQueuedMessage } from '../../state/chat-message-queue.ts';
import type { JsonLogger } from '../types.ts';
import type { ProgressReporter } from './progress-reporter.ts';
import type { TranscriptManager } from './transcript-manager.ts';

/** A claimed queue entry after admission: its images are the accepted payloads with their metadata. */
export type ChatDeliveredMessage = ChatQueuedMessage & { imageMeta: ImageMetadata[] };

/** The one server-owned dependency used by a running loop to consume queued steering. */
export type ChatMessageQueueDelivery = {
  initial(): ChatDeliveredMessage[];
  consume(turn: number, transcript: TranscriptManager): ChatDeliveredMessage[];
};

/** Logs and streams delivered messages under the boundary the run recorder persists for their turn. */
export function announceQueuedUserMessages(
  messages: readonly ChatDeliveredMessage[],
  turn: number,
  taskId: string,
  logger: JsonLogger | null,
  progress: ProgressReporter,
): void {
  for (const message of messages) {
    const event = {
      kind: 'queued_user_message' as const,
      id: message.id,
      turn,
      boundary: turn === 0 ? 'successor_start' as const : 'post_tool_batch' as const,
      content: message.content,
      images: message.images,
      imageMeta: message.imageMeta,
    };
    logger?.write({ ...event, taskId });
    progress.queuedUserMessage(event);
  }
}
