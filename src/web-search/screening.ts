import { webGateway } from './gateway-client.ts';
import { recordScreening } from './screening-log.ts';

export async function screenText(
  text: string,
  context: { operationId: string; toolCallId?: string; kind: 'prompt' | 'external' },
  signal?: AbortSignal,
  client = webGateway,
): Promise<'pass' | 'blocked' | 'unavailable'> {
  signal?.throwIfAborted();
  const start = Date.now();
  const reply = text.length > 100_000 ? null : await client.scan(text, signal);
  const verdict =
    reply === null || reply.status === 413
      ? 'blocked'
      : !reply.ok
        ? 'unavailable'
        : reply.data.blocked
          ? 'blocked'
          : 'pass';
  recordScreening({
    ...context,
    status: reply?.status ?? 413,
    gatewayRequestId: reply?.gatewayRequestId,
    verdict,
    elapsedMs: Date.now() - start,
    ...(reply?.ok
      ? { score: reply.data.score, backend: reply.data.backend, windowsScanned: reply.data.windowsScanned }
      : {}),
  });
  return verdict;
}
