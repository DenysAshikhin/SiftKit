import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { DashboardModelQueueHarness } from './helpers/dashboard-model-queue-harness.ts';
import { asObject, asObjectArray, fireAndAbortJsonRequest, requestJson, type SseResponse } from './helpers/dashboard-http.ts';
import { readChatStream, readSettledChatSession } from './helpers/chat-stream-views.ts';
import { mockWebGatewayForTests } from './helpers/mock-web-gateway.ts';

test.beforeEach(mockWebGatewayForTests);

/** The stream's views name the session it belongs to; the settled transcript is read back over REST. */
function readStreamSessionId(response: SseResponse, sessionId: string): string {
  const { views, terminal } = readChatStream(response, sessionId);
  assert.ok(terminal, 'Expected the stream to settle with a terminal record.');
  const streamed = views.at(-1)?.snapshot.sessionId;
  if (!streamed) throw new Error('Expected a committed view naming the session.');
  return streamed;
}

async function readDoneAssistantContent(baseUrl: string, sessionId: string, response: SseResponse): Promise<string> {
  const messages = asObjectArray(asObject((await readSettledChatSession(baseUrl, sessionId, response)).session).messages);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'assistant' && typeof message.content === 'string') {
      return message.content;
    }
  }
  throw new Error('Expected persisted assistant content.');
}

test('exl3 streams different chat sessions concurrently without mixing results', async () => {
  const harness = new DashboardModelQueueHarness('siftkit-chat-parallel-', { exl3ActivePreset: true, parallelSlots: 4 });
  await harness.start();
  try {
    const sessionA = await harness.createChatSession('A', 'model-a');
    const sessionB = await harness.createChatSession('B', 'model-a');
    const streamA = harness.startChatStream(sessionA, 'prompt-a');
    await harness.waitForActiveRequests('dashboard_chat_stream', 1);
    const streamB = harness.startChatStream(sessionB, 'prompt-b');
    await harness.waitForActiveRequests('dashboard_chat_stream', 2);
    harness.releaseChatResponse('answer-a');
    harness.releaseChatResponse('answer-b');
    const [resultA, resultB] = await Promise.all([streamA, streamB]);
    assert.equal(readStreamSessionId(resultA, sessionA), sessionA);
    assert.equal(readStreamSessionId(resultB, sessionB), sessionB);
    assert.equal(await readDoneAssistantContent(harness.getBaseUrl(), sessionA, resultA), 'answer-a');
    assert.equal(await readDoneAssistantContent(harness.getBaseUrl(), sessionB, resultB), 'answer-b');
  } finally {
    await harness.close();
  }
});

test('inference requests serialize fifo and keep session status independent', async () => {
  const harness = new DashboardModelQueueHarness('siftkit-chat-fifo-', { parallelSlots: 1 });
  await harness.start();
  try {
    const sessionA = await harness.createChatSession('A', 'model-a');
    const sessionB = await harness.createChatSession('B', 'model-a');
    const streamA = harness.startChatStream(sessionA, 'prompt-a');
    await harness.waitForActiveRequests('dashboard_chat_stream', 1);
    const streamB = harness.startChatStream(sessionB, 'prompt-b');
    await harness.waitForQueuedRequest('dashboard_chat_stream');
    harness.releaseChatResponse('answer-a');
    const resultA = await streamA;
    assert.equal(readStreamSessionId(resultA, sessionA), sessionA);
    assert.equal(await readDoneAssistantContent(harness.getBaseUrl(), sessionA, resultA), 'answer-a');
    await harness.waitForActiveRequests('dashboard_chat_stream', 1);
    harness.releaseChatResponse('answer-b');
    const resultB = await streamB;
    assert.equal(readStreamSessionId(resultB, sessionB), sessionB);
    assert.equal(await readDoneAssistantContent(harness.getBaseUrl(), sessionB, resultB), 'answer-b');
  } finally {
    await harness.close();
  }
});

test('aborting one concurrent session releases only that session lease', async () => {
  const harness = new DashboardModelQueueHarness('siftkit-chat-abort-', { exl3ActivePreset: true, parallelSlots: 4 });
  await harness.start();
  try {
    const sessionA = await harness.createChatSession('A', 'model-a');
    const sessionB = await harness.createChatSession('B', 'model-a');
    const streamA = harness.startChatStream(sessionA, 'prompt-a');
    await harness.waitForActiveRequests('dashboard_chat_stream', 1);
    const streamB = harness.startChatStream(sessionB, 'prompt-b');
    await harness.waitForActiveRequests('dashboard_chat_stream', 2);
    harness.abortChatStream(sessionA);
    const busySession = await requestJson(`${harness.getBaseUrl()}/dashboard/chat/sessions/${sessionB}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'while active', assistantContent: 'blocked' }),
    });
    assert.equal(busySession.statusCode, 409);
    harness.releaseChatResponse('answer-b');
    const resultB = await streamB;
    assert.equal(readStreamSessionId(resultB, sessionB), sessionB);
    try {
      const resultA = await streamA;
      const outcome = readChatStream(resultA, sessionA);
      assert.equal(outcome.terminal, null);
      assert.ok(outcome.failure);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      assert.match(message, /aborted|hang up|econnreset|socket/iu);
    }
    const availableSession = await requestJson(`${harness.getBaseUrl()}/dashboard/chat/sessions/${sessionA}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'after abort', assistantContent: 'available' }),
    });
    assert.equal(availableSession.statusCode, 200);
  } finally {
    await harness.close();
  }
});

test('condense is rejected while the same session is streaming and allowed once it settles', async () => {
  const harness = new DashboardModelQueueHarness('siftkit-chat-condense-', { exl3ActivePreset: true, parallelSlots: 4 });
  await harness.start();
  try {
    const sessionA = await harness.createChatSession('A', 'model-a');
    const sessionB = await harness.createChatSession('B', 'model-a');
    const streamA = harness.startChatStream(sessionA, 'prompt-a');
    await harness.waitForActiveRequests('dashboard_chat_stream', 1);

    const busyCondense = await requestJson(
      `${harness.getBaseUrl()}/dashboard/chat/sessions/${sessionA}/condense`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    assert.equal(busyCondense.statusCode, 409);
    assert.equal(asObject(busyCondense.body).operationKind, 'message');

    // Condense now issues its own summarization request, so it needs a mock response
    // exactly like any other turn driven through this harness.
    const otherCondense = await requestJson(
      `${harness.getBaseUrl()}/dashboard/chat/sessions/${sessionB}/condense`,
      { method: 'POST', body: JSON.stringify({ mockResponses: [{ content: 'summary-b' }] }) },
    );
    assert.equal(otherCondense.statusCode, 200);

    harness.releaseChatResponse('answer-a');
    await streamA;

    const settledCondense = await requestJson(
      `${harness.getBaseUrl()}/dashboard/chat/sessions/${sessionA}/condense`,
      { method: 'POST', body: JSON.stringify({ mockResponses: [{ content: 'summary-a' }] }) },
    );
    assert.equal(settledCondense.statusCode, 200);
    const condensedMessages = asObjectArray(asObject(asObject(settledCondense.body).session).messages);
    assert.equal(condensedMessages.at(-1)?.kind, 'compaction_summary');
    assert.equal(condensedMessages.at(-1)?.content, 'summary-a');
  } finally {
    await harness.close();
  }
});

test('a stream request that loses its client while queued still completes its turn', async () => {
  const harness = new DashboardModelQueueHarness('siftkit-chat-queued-reload-', { exl3ActivePreset: true, parallelSlots: 1 });
  await harness.start();
  try {
    const sessionA = await harness.createChatSession('A', 'model-a');
    const sessionB = await harness.createChatSession('B', 'model-a');
    const streamA = harness.startChatStream(sessionA, 'prompt-a');
    await harness.waitForActiveRequests('dashboard_chat_stream', 1);
    harness.registerChatPrompt(sessionB, 'prompt-b');
    const aborter = new AbortController();
    const queued = fireAndAbortJsonRequest(
      `${harness.getBaseUrl()}/dashboard/chat/sessions/${sessionB}/messages/stream`,
      JSON.stringify({ content: 'prompt-b', operationId: randomUUID(), submissionId: randomUUID() }),
      aborter.signal,
    );
    await harness.waitForQueuedRequest('dashboard_chat_stream');
    aborter.abort();
    await queued;
    // The lease survives the socket: the observable proof the turn was not cancelled with its client.
    const active = await requestJson(`${harness.getBaseUrl()}/dashboard/chat/operations`);
    assert.equal(active.statusCode, 200);
    assert.equal(
      asObjectArray(active.body.operations).some((operation) => operation.sessionId === sessionB),
      true,
    );
    harness.releaseChatResponse('answer-a');
    await streamA;
    harness.releaseChatResponse('answer-b');
    await harness.waitForModelQueueIdle();
    const session = await requestJson(`${harness.getBaseUrl()}/dashboard/chat/sessions/${sessionB}`);
    const messages = asObjectArray(asObject(session.body.session).messages);
    assert.equal(messages.some((message) => message.content === 'answer-b'), true);
  } finally {
    await harness.close();
  }
});
