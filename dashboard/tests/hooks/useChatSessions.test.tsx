import { test, vi } from 'vitest';
import { z } from 'zod';
import { chatProjectionCapture, chatSnapshotFrames, projectionPackets, singleRecordFrames, terminalRecord } from '../chat-snapshot-fixture.ts';
import { createLiveMessage } from '../../src/lib/chat-live-messages.ts';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ActiveChatOperation,
  ActiveChatRepoAgentResponse,
  ChatOperationSnapshot,
  ChatRepoAgentApprovalModeResponse,
  ChatQuestionAnswerResponse,
  ChatRepoAgentDecideResponse,
} from '@siftkit/contracts';
import { ChatQueueEnqueueRequestSchema, DurableChatApprovalSchema, DurableChatQuestionSchema, type ChatQueueEnqueueRequest } from '@siftkit/contracts';
import { renderHook, waitFor } from '../react-test-environment.ts';

import {
  findSessionByIdStrict,
  pickFirstSessionId,
  summarizeChatSession,
  upsertSession,
  useChatSessions,
} from '../../src/hooks/useChatSessions.ts';
import { ChatSessionRuntimeStore } from '../../src/lib/chat-session-runtime-store.ts';
import { useChatRuntimeSelector } from '../../src/hooks/useChatRuntimeSelector.ts';
import { selectLive } from '../../src/lib/chat-runtime-selectors.ts';
import { CONTEXT_USAGE as BASE_CONTEXT_USAGE, MANAGED_PRESET } from '../fixtures.ts';
import type { ChatMessage, ChatSession } from '../../src/types.ts';

const OPERATION_ID = '4f9c1f9a-0000-4000-8000-000000000000';

const RUN_ID = '4f9c1f9a-0000-4000-8000-000000000001';
const APPROVAL_ID = '4f9c1f9a-0000-4000-8000-000000000002';

/** The SSE body of one complete snapshot transfer; `sequence` lets a later view supersede an earlier one. */
function snapshotBody(overrides: Partial<ChatOperationSnapshot> = {}, sequence = 1): string {
  const operationId = overrides.operationId ?? OPERATION_ID;
  return projectionPackets(chatSnapshotFrames(chatProjectionCapture({ ...overrides, cursor: { operationId, sequence } })));
}

/** The terminal record that closes an operation stream, as its own transfer. */
function terminalBody(operationId = OPERATION_ID, terminalCause: 'completed' | 'user_stop' = 'completed'): string {
  return projectionPackets(singleRecordFrames(terminalRecord({ operationId, sequence: 1, historyRevision: 0 }, terminalCause)));
}

const StreamRequestSchema = z.object({ operationId: z.string().uuid(), submissionId: z.string().uuid() });

const PENDING_APPROVAL = DurableChatApprovalSchema.parse({
  runId: RUN_ID, approvalId: APPROVAL_ID, toolName: 'bash', command: 'npm test', reviewPayload: null,
  toolCallId: 'native-call', mode: 'interactive', requestedAtUtc: '2026-09-04T09:59:00.000Z',
  expiresAtUtc: '2026-09-04T10:09:00.000Z', outcome: null, decidedAtUtc: null, actionable: true,
});

const PENDING_APPROVAL_BODY = snapshotBody({ approval: PENDING_APPROVAL });

const SESSION: ChatSession = {
  id: 's1',
  title: 'Session',
  modelPresetId: 'vision',
  modelPresetOverrideId: null,
  reasoningEffortOverride: null, reasoningEffort: 'xhigh',
  defaultModelPreset: { id: 'vision', label: 'Vision' },
  modelPreset: {
    ...MANAGED_PRESET,
    id: 'vision',
    Backend: 'exl3',
    VisionEnabled: true,
    VisionMaxImagePixels: 2_097_152,
  },
  model: null,
  contextWindowTokens: 100,
  planRepoRoot: 'C:/repo',
  orchestratorRunId: null,
  createdAtUtc: '2026-06-03T12:00:00.000Z',
  updatedAtUtc: '2026-06-03T12:00:00.000Z',
  sessionThroughput: { promptTokensPerSecond: null, generationTokensPerSecond: null },
  messages: [],
};

function chatMessage(
  overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'content'>,
): ChatMessage {
  return {
    id: overrides.id,
    role: overrides.role,
    kind: overrides.kind ?? (overrides.role === 'user' ? 'user_text' : 'assistant_answer'),
    content: overrides.content,
    inputTokensEstimate: 0,
    outputTokensEstimate: 0,
    thinkingTokens: 0,
    createdAtUtc: '2026-06-03T12:00:00.000Z',
    sourceRunId: null,
    ...overrides,
  };
}

test('pickFirstSessionId returns the first id or empty string', () => {
  assert.equal(pickFirstSessionId([]), '');
  assert.equal(pickFirstSessionId([SESSION, { ...SESSION, id: 's2' }]), 's1');
});

test('findSessionByIdStrict returns the matching session', () => {
  const other = { ...SESSION, id: 's2' };
  assert.equal(findSessionByIdStrict([SESSION, other], 's2'), other);
});

test('findSessionByIdStrict throws when the id is unknown', () => {
  assert.throws(
    () => findSessionByIdStrict([SESSION], 'ghost'),
    /unknown session id "ghost"/,
  );
});

test('upsertSession updates A without replacing selected B', () => {
  const sessionA = { ...SESSION, id: 'session-a' };
  const sessionB = { ...SESSION, id: 'session-b' };
  const updated = upsertSession([sessionA, sessionB], { ...sessionA, title: 'A updated' });
  assert.equal(findSessionByIdStrict(updated, 'session-a').title, 'A updated');
  assert.equal(findSessionByIdStrict(updated, 'session-b'), sessionB);
});

test('adding a new session leaves another session streaming', () => {
  const runtimeStore = new ChatSessionRuntimeStore()
    .ensureSession('session-a', '')
    .apply({ kind: 'begin', sessionId: 'session-a', operationKind: 'message', operationId: OPERATION_ID });
  const sessions = upsertSession(
    [{ ...SESSION, id: 'session-a' }],
    { ...SESSION, id: 'session-b' },
  );
  assert.equal(sessions[0]?.id, 'session-b');
  assert.deepEqual(runtimeStore.get('session-a').activity, {
    kind: 'local', operationKind: 'message', operationId: OPERATION_ID,
  });
});

test('useChatSessions surfaces the initial selected session id without an immediate fetch result', () => {
  function Probe(): React.JSX.Element {
    const result = useChatSessions({
      initialSelectedSessionId: 's-preselected',
      refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }),
      confirmDeleteSession: () => true,
      enqueueToast: () => {},
    });
    return React.createElement('output', {
      dangerouslySetInnerHTML: {
        __html: JSON.stringify({
          selectedSessionId: result.selectedSessionId,
          sessions: result.sessions,
          selectedSession: result.selectedSession,
        }),
      },
    });
  }
  const markup = renderToStaticMarkup(React.createElement(Probe));
  assert.match(markup, /"selectedSessionId":"s-preselected"/);
  assert.match(markup, /"sessions":\[\]/);
  assert.match(markup, /"selectedSession":null/);
});

const CONTEXT_USAGE = { ...BASE_CONTEXT_USAGE, warnThresholdTokens: 50 };

const RUNTIME_STATUS = {
  activePresetId: 'vision',
  activePresetLabel: 'Vision',
  backend: 'exl3',
  idleAction: 'unload',
  processState: 'ready',
  modelState: 'ready',
  model: 'vision',
  idleDeadlineUtc: null,
  errorPhase: null,
  error: null,
  rollback: null,
  imageTokenBudget: {
    maxPixels: 2_097_152,
    maxImageTokens: 2048,
    pixelsPerToken: 1024,
    encoder: { hiddenSize: 1152, intermediateSize: 4304, patchesPerToken: 4 },
    source: 'preprocessor_config',
  },
  gpuFreeBytes: 100 * 1_048_576,
};

const LOW_CAP_SESSION: ChatSession = {
  ...SESSION,
  modelPreset: { ...SESSION.modelPreset, VisionMaxImagePixels: 409_600 },
};

type ChatFixtureResponse = {
  session: ChatSession;
  contextUsage: typeof CONTEXT_USAGE;
};

test('a broken attach refetches and reconnects without resubmitting the user turn', async () => {
  const fixture = new ChatFetchFixture({ session: SESSION, detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    operationStreams: [
      snapshotBody({ messages: [createLiveMessage('answer', 'assistant_answer', 'assistant', 'partial')] })
        + 'event: chat_projection\ndata: {not-json}\n\n',
      snapshotBody({ messages: [createLiveMessage('answer', 'assistant_answer', 'assistant', 'recovered answer')] }, 2),
    ],
    holdOperationStream: true,
  });
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.equal(hook.result.current.runtimeHub.getStore().getLive('s1').liveMessages[0]?.content, 'recovered answer'), { timeout: 3000 });
    assert.equal(fixture.attachRequestCount, 2);
    assert.equal(fixture.streamRequestCount, 0);
    assert.ok(fixture.detailRequestCount >= 2);
  } finally { fixture.restore(); }
});

test('the rail picks up a session the server created elsewhere, busy with its run, without a reload', async () => {
  const runId = '6c1f0e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
  const cliSession: ChatSession = { ...SESSION, id: 's-cli', title: 'Add a greeting module.', presetId: 'orchestrator', orchestratorRunId: runId };
  const listed: ChatSession[] = [SESSION];
  const active: ActiveChatOperation[] = [];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const fixture = new ChatFetchFixture({ session: SESSION, sessions: listed, activeOperations: active,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE }, streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE } });
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.deepEqual(hook.result.current.sessions.map((session) => session.id), ['s1']));

    listed.push(cliSession);
    active.push({ sessionId: 's-cli', operationKind: 'orchestrator', operationId: runId, startedAtUtc: '2026-10-23T00:00:00.000Z' });
    await act(async () => { vi.advanceTimersByTime(3000); });

    await waitFor(() => assert.deepEqual(hook.result.current.sessions.map((session) => session.id), ['s1', 's-cli']));
    assert.deepEqual(hook.result.current.runtimeHub.getStore().get('s-cli').activity, { kind: 'remote', operationKind: 'orchestrator' });
    assert.equal(hook.result.current.selectedSessionId, 's1', 'a new session never steals the selection');
  } finally {
    vi.useRealTimers();
    fixture.restore();
  }
});

// A session keeps its run link after the run settles; skipping the attach for it lost every later chat turn's reattach.
test('a session that has shown a run still reattaches its chat turn, and an idle journal keeps its run busy', async () => {
  const runId = '6c1f0e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
  const linked: ChatSession = { ...SESSION, orchestratorRunId: runId };
  const fixture = new ChatFetchFixture({ session: linked, sessions: [linked],
    activeOperations: [{ sessionId: 's1', operationKind: 'orchestrator', operationId: runId, startedAtUtc: '2026-10-23T00:00:00.000Z' }],
    detailResponse: { session: linked, contextUsage: CONTEXT_USAGE }, streamResponse: { session: linked, contextUsage: CONTEXT_USAGE } });
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.ok(fixture.attachRequestCount >= 1, 'the journal is attached like any session'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    assert.deepEqual(hook.result.current.runtimeHub.getStore().get('s1').activity, { kind: 'remote', operationKind: 'orchestrator' },
      'an idle journal says nothing about the run');
  } finally { fixture.restore(); }
});

test('a terminal refresh failure retains the committed live view for retry', async () => {
  const committedBody = snapshotBody({ terminalCause: 'completed', messages: [createLiveMessage('answer', 'assistant_answer', 'assistant', 'committed answer')] })
    + terminalBody();
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    operationStreams: [committedBody],
    detailFailureRequestNumbers: [2],
  });
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => {
      assert.ok(fixture.detailRequestCount >= 2);
      assert.equal(hook.result.current.runtimeHub.getStore().getLive('s1').liveMessages[0]?.content, 'committed answer');
    }, { timeout: 3000 });
    assert.notEqual(hook.result.current.runtimeHub.getStore().getLive('s1').journalSnapshot, null);
  } finally { fixture.restore(); }
});

test('an owned terminal refresh failure reattaches after ownership is released', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    holdStream: true,
    detailFailureRequestNumbers: [2],
  });
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.id, 's1'));
    act(() => hook.result.current.setSessionDraft('s1', 'owned turn'));
    let run: Promise<void> = Promise.resolve();
    act(() => { run = hook.result.current.sendMessage(); });
    await waitFor(() => assert.equal(fixture.streamRequestCount, 1));
    act(() => { fixture.deliverHeldStream(); });
    await waitFor(() => assert.equal(fixture.detailFailureCount, 1));
    assert.equal(fixture.attachRequestCount, 1);
    act(() => { fixture.closeHeldStream(); });
    await act(async () => { await run; });
    await waitFor(() => assert.ok(fixture.attachRequestCount >= 2), { timeout: 3000 });
  } finally { fixture.restore(); }
});

class ChatFetchFixture {
  readonly queuedBodies: ChatQueueEnqueueRequest[] = [];
  readonly forcedBodies: string[] = [];
  readonly requestedUrls: string[] = [];
  readonly sentBodies: string[] = [];
  readonly streamBodies: z.infer<typeof StreamRequestSchema>[] = [];
  detailRequestCount = 0;
  detailFailureCount = 0;
  streamRequestCount = 0;
  attachRequestCount = 0;
  conflictCount = 0;
  stopRequestCount = 0;
  /** Set once a submitted turn has been settled; the session detail then reflects that turn. */
  private settled = false;
  private ownedOperation: { operationId: string; operationKind: ChatOperationSnapshot['operationKind'] } | null = null;
  private streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  private operationStreamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  private readonly originalFetch = globalThis.fetch;
  private restored = false;
  private releaseDetail: (() => void) | null = null;

  private readonly options: {
    session: ChatSession;
    sessions?: ChatSession[];
    detailResponse: ChatFixtureResponse;
    streamResponse: ChatFixtureResponse;
    runtimeStatus?: typeof RUNTIME_STATUS;
    activeRun?: ActiveChatRepoAgentResponse;
    activeOperations?: ActiveChatOperation[];
    operationStream?: string;
    operationStreams?: string[];
    detailFailureRequestNumbers?: number[];
    holdOperationStream?: boolean;
    /** Holds the selected session's detail response until `releaseHeldDetail()` runs. */
    holdDetail?: boolean;
    /** Rejects the first submitted turn as another client's, the way a live server would. */
    conflictOperationKind?: ActiveChatOperation['operationKind'];
    decideResponse?: ChatRepoAgentDecideResponse;
    questionResponse?: ChatQuestionAnswerResponse;
    approvalModeResponse?: ChatRepoAgentApprovalModeResponse;
    holdStream?: boolean;
    stopStatus?: number;
    queueStatus?: number;
    loseFirstForceResponse?: boolean;
    loseFirstStreamResponse?: boolean;
    /** Serves the settled session detail once the attached run's stream has been read. */
    settleAfterAttach?: boolean;
  };

  constructor(options: {
    session: ChatSession;
    sessions?: ChatSession[];
    detailResponse: ChatFixtureResponse;
    streamResponse: ChatFixtureResponse;
    runtimeStatus?: typeof RUNTIME_STATUS;
    activeRun?: ActiveChatRepoAgentResponse;
    activeOperations?: ActiveChatOperation[];
    operationStream?: string;
    operationStreams?: string[];
    detailFailureRequestNumbers?: number[];
    holdOperationStream?: boolean;
    /** Holds the selected session's detail response until `releaseHeldDetail()` runs. */
    holdDetail?: boolean;
    /** Rejects the first submitted turn as another client's, the way a live server would. */
    conflictOperationKind?: ActiveChatOperation['operationKind'];
    decideResponse?: ChatRepoAgentDecideResponse;
    questionResponse?: ChatQuestionAnswerResponse;
    approvalModeResponse?: ChatRepoAgentApprovalModeResponse;
    holdStream?: boolean;
    stopStatus?: number;
    queueStatus?: number;
    loseFirstForceResponse?: boolean;
    loseFirstStreamResponse?: boolean;
    /** Serves the settled session detail once the attached run's stream has been read. */
    settleAfterAttach?: boolean;
  }) {
    this.options = options;
    const sessions = this.options.sessions ?? [this.options.session];
    const hasMultipleSessions = this.options.sessions !== undefined;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      this.requestedUrls.push(url);
      if (typeof init?.body === 'string') {
        this.sentBodies.push(init.body);
      }
      if (url === '/dashboard/chat/sessions' && init?.method !== 'POST') {
        return new Response(JSON.stringify({ sessions: sessions.map(summarizeChatSession) }), { status: 200 });
      }
      if (url === '/dashboard/chat/operations') {
        return new Response(JSON.stringify({ operations: this.options.activeOperations ?? [] }), { status: 200 });
      }
      const requestedSession = sessions.find((session) => url.startsWith(`/dashboard/chat/sessions/${session.id}`));
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/queue/force`) {
        this.forcedBodies.push(String(init?.body));
        if (this.options.loseFirstForceResponse && this.forcedBodies.length === 1) throw new Error('response lost');
        return new Response(JSON.stringify({ ok: true, successorOperationId: RUN_ID, queue: { sessionId: requestedSession.id, revision: 1, paused: false, force: null, messages: [] } }));
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/queue` && init?.method !== 'POST') {
        return new Response(JSON.stringify({ queue: { sessionId: requestedSession.id, revision: 0, paused: false, force: null, messages: [] } }));
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/queue` && init?.method === 'POST') {
        const body = ChatQueueEnqueueRequestSchema.parse(JSON.parse(String(init.body)));
        this.queuedBodies.push(body);
        return new Response(JSON.stringify(this.options.queueStatus === 409 ? { error: 'overflow' } : { queue: {
          sessionId: requestedSession.id, revision: this.queuedBodies.length, paused: false, force: null,
          messages: this.queuedBodies.map((message, position) => ({ id: message.id, preview: message.content.slice(0, 200), contentChars: message.content.length, imageCount: message.images.length, revision: 1, state: 'pending', position, createdAtUtc: '2026-09-09T00:00:00Z' })),
        } }), { status: this.options.queueStatus ?? 200 });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/queue/stream`) {
        return new Response(new ReadableStream<Uint8Array>({
          start: (controller) => {
            controller.enqueue(new TextEncoder().encode(`event: queue\ndata: ${JSON.stringify({ sessionId: requestedSession.id, revision: 0, paused: false, force: null, messages: [], activeOperationId: null, activeOperationKind: null })}\n\n`));
            init?.signal?.addEventListener('abort', () => controller.close(), { once: true });
          },
        }), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}` && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true, deleted: true, id: requestedSession.id }), { status: 200 });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}`) {
        this.detailRequestCount += 1;
        if (this.options.detailFailureRequestNumbers?.includes(this.detailRequestCount)) {
          this.detailFailureCount += 1;
          return new Response(JSON.stringify({ error: 'Session refresh failed.' }), { status: 503 });
        }
        if (this.options.holdDetail && this.releaseDetail === null) {
          await new Promise<void>(resolve => { this.releaseDetail = resolve; });
        }
        const detail = this.settled ? this.options.streamResponse : this.options.detailResponse;
        const response = hasMultipleSessions ? { ...detail, session: requestedSession } : detail;
        return new Response(JSON.stringify(response), { status: 200 });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/repo-agent/active`) {
        return this.options.activeRun
          ? new Response(JSON.stringify(this.options.activeRun), { status: 200 })
          : new Response(JSON.stringify({ error: 'No active run' }), { status: 404 });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/operation/stream`) {
        const attempt = this.attachRequestCount++;
        // Until the conflict is served there is nothing to latch onto, so the run this client
        // ends up attaching to is unambiguously the one that rejected its turn.
        const frames = this.options.conflictOperationKind && this.conflictCount === 0
          ? undefined
          : this.options.operationStreams?.[attempt] ?? this.options.operationStream;
        if (frames === undefined) {
          return new Response(JSON.stringify({ error: 'No active operation for this session.' }), { status: 404 });
        }
        if (this.options.settleAfterAttach) this.settled = true;
        return new Response(new ReadableStream<Uint8Array>({
          start: (controller) => {
            controller.enqueue(new TextEncoder().encode(frames));
            if (this.options.holdOperationStream) {
              this.operationStreamController = controller;
              return;
            }
            controller.close();
          },
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      const streamUrl = requestedSession
        ? `/dashboard/chat/sessions/${requestedSession.id}`
        : '';
      if (requestedSession && (
        url === `${streamUrl}/messages/stream`
        || url === `${streamUrl}/plan/stream`
        || url === `${streamUrl}/repo-search/stream`
      )) {
        this.streamRequestCount += 1;
        const streamRequest = StreamRequestSchema.parse(JSON.parse(String(init?.body)));
        this.streamBodies.push(streamRequest);
        this.ownedOperation = {
          operationId: streamRequest.operationId,
          operationKind: url.endsWith('/plan/stream') ? 'plan' : url.endsWith('/repo-search/stream') ? 'repo-search' : 'message',
        };
        if (this.options.loseFirstStreamResponse && this.streamRequestCount === 1) {
          this.settled = true;
          throw new Error('stream response lost');
        }
        const conflictOperationKind = this.options.conflictOperationKind;
        if (conflictOperationKind) {
          this.conflictCount += 1;
          return new Response(JSON.stringify({
            error: 'Chat session already has an active operation.',
            sessionId: requestedSession.id,
            operationKind: conflictOperationKind,
          }), { status: 409 });
        }
        if (this.options.holdStream) {
          return new Response(new ReadableStream<Uint8Array>({
            start: (controller) => { this.streamController = controller; },
          }), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return new Response(this.settledOwnedBody(requestedSession.id), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/stop`) {
        this.stopRequestCount += 1;
        const status = this.options.stopStatus ?? 200;
        return new Response(
          JSON.stringify(status === 200
            ? { ok: true, operationKind: 'message' }
            : { error: 'Stop transport failed.' }),
          { status },
        );
      }
      if (url === '/runtime/inference' && this.options.runtimeStatus) {
        return new Response(JSON.stringify(this.options.runtimeStatus), { status: 200 });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/repo-agent/decide` && this.options.decideResponse) {
        return new Response(JSON.stringify(this.options.decideResponse), { status: 200 });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/question` && this.options.questionResponse) {
        return new Response(JSON.stringify(this.options.questionResponse), { status: 200 });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/repo-agent/approval-mode` && this.options.approvalModeResponse) {
        return new Response(JSON.stringify(this.options.approvalModeResponse), { status: 200 });
      }
      if (requestedSession && url === `/dashboard/chat/sessions/${requestedSession.id}/repo-agent/stream`) {
        this.streamRequestCount += 1;
        this.ownedOperation = { operationId: StreamRequestSchema.parse(JSON.parse(String(init?.body))).operationId, operationKind: 'repo-agent' };
        return new Response(new ReadableStream<Uint8Array>({
          start: (controller) => { this.streamController = controller; },
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
  }

  /** The whole body of a turn that ran to completion: its journal view, then the terminal record. */
  private settledOwnedBody(sessionId: string): string {
    const owned = this.ownedOperation;
    if (!owned) throw new Error('No owned operation was submitted.');
    this.settled = true;
    return snapshotBody({ sessionId, ...owned, controlOperationId: owned.operationId, terminalCause: 'completed' }) + terminalBody(owned.operationId);
  }

  finishHeldStream(): void {
    this.deliverHeldStream();
    this.closeHeldStream();
  }

  deliverHeldStream(): void {
    const controller = this.streamController;
    if (!controller) {
      throw new Error('No held stream is active.');
    }
    controller.enqueue(new TextEncoder().encode(this.settledOwnedBody(this.options.session.id)));
  }

  closeHeldStream(): void {
    const controller = this.streamController;
    if (!controller) {
      throw new Error('No held stream is active.');
    }
    controller.close();
    this.streamController = null;
  }

  /** Pushes one more frame onto a held attach stream, as the server would on a live event. */
  pushOperationFrame(frame: string): void {
    const controller = this.operationStreamController;
    if (!controller) {
      throw new Error('No held operation stream is active.');
    }
    controller.enqueue(new TextEncoder().encode(frame));
  }

  /** Resolves the held detail response; only meaningful with `holdDetail`. */
  releaseHeldDetail(): void { this.releaseDetail?.(); this.releaseDetail = null; }

  restore(): void {
    if (this.restored) return;
    this.restored = true;
    globalThis.fetch = this.originalFetch;
  }
}

test('moving a prompt to draft keeps its strength, rejects a failed deletion and submits the prompt once', async () => {
  const prompt = chatMessage({ id: 'question', role: 'user', content: 'repeat this' });
  const empty = { ...SESSION, projectionEnabled: true, projectionStrengthOverride: 0.15 };
  const session = { ...empty, messages: [prompt] };
  const fixture = new ChatFetchFixture({ session, detailResponse: { session, contextUsage: CONTEXT_USAGE },
    streamResponse: { session, contextUsage: CONTEXT_USAGE } });
  const fetchFixture = globalThis.fetch;
  let deletes = 0;
  globalThis.fetch = (input, init) => {
    if (init?.method !== 'DELETE') return fetchFixture(input, init);
    assert.equal(String(input), '/dashboard/chat/sessions/s1/messages/question');
    return Promise.resolve(++deletes === 1 ? Response.json({ error: 'busy' }, { status: 409 })
      : Response.json({ session: empty, contextUsage: CONTEXT_USAGE }));
  };
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.id, 's1'));
    const runtime = () => hook.result.current.runtimeHub.getStore().get('s1');
    await act(async () => { await hook.result.current.movePromptToDraft(prompt.id); });
    assert.equal(runtime().draft, '');
    assert.equal(hook.result.current.selectedSession?.messages.length, 1);
    await act(async () => { await hook.result.current.movePromptToDraft(prompt.id); });
    assert.equal(runtime().draft, 'repeat this');
    assert.equal(hook.result.current.selectedSession?.messages.length, 0);
    assert.equal(hook.result.current.selectedSession?.projectionStrengthOverride, 0.15);
    assert.equal(fixture.streamRequestCount, 0);
    await act(async () => { await hook.result.current.sendMessage(); });
    assert.equal(fixture.streamRequestCount, 1);
    hook.unmount();
  } finally { fixture.restore(); }
});

for (const mutation of ['condense', 'delete-image'] as const) test(`a pending ${mutation} blocks a conflicting projection save`, async () => {
  const detail = { session: SESSION, contextUsage: CONTEXT_USAGE };
  const fixture = new ChatFetchFixture({ session: SESSION, detailResponse: detail, streamResponse: detail });
  const fetchFixture = globalThis.fetch;
  const gate = Promise.withResolvers<Response>();
  let saves = 0;
  globalThis.fetch = (input, init) => {
    if (init?.method === 'PUT') { saves++; return Promise.resolve(Response.json(detail)); }
    if (init?.method === 'DELETE' || String(input).endsWith('/condense')) return gate.promise;
    return fetchFixture(input, init);
  };
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.id, 's1'));
    await act(async () => {
      const chat = hook.result.current;
      const pending = mutation === 'condense' ? chat.condense() : chat.deleteMessageImage('image', 0);
      await chat.updateSessionPreferences({ projectionStrengthOverride: 0.2 });
      gate.resolve(Response.json(detail));
      await pending;
    });
    assert.equal(saves, 0);
    assert.equal(hook.result.current.sessionPreferencesSaving, false);
    hook.unmount();
  } finally { fixture.restore(); }
});

test('failed strength saves surface non-JSON HTTP errors and keep the previous value', async () => {
  const session = { ...SESSION, projectionEnabled: true, projectionStrengthOverride: 0.1 };
  const fixture = new ChatFetchFixture({ session, detailResponse: { session, contextUsage: CONTEXT_USAGE },
    streamResponse: { session, contextUsage: CONTEXT_USAGE } });
  const fetchFixture = globalThis.fetch;
  const errors: string[] = [];
  globalThis.fetch = (input, init) => init?.method === 'PUT'
    ? Promise.resolve(new Response('Bad gateway', { status: 502 })) : fetchFixture(input, init);
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: (level, message) => { if (level === 'error') errors.push(message); } }));
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.id, 's1'));
    await act(async () => { await hook.result.current.updateSessionPreferences({ projectionStrengthOverride: 0.2 }); });
    assert.match(errors.join(' '), /502/u);
    assert.equal(hook.result.current.selectedSession?.projectionStrengthOverride, 0.1);
    hook.unmount();
  } finally { fixture.restore(); }
});

test('a rejected projection toggle reports the server reason and leaves the session off', async () => {
  const fixture = new ChatFetchFixture({ session: SESSION, detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE }, streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE } });
  const fetchFixture = globalThis.fetch;
  const errors: string[] = [];
  globalThis.fetch = (input, init) => init?.method === 'PUT'
    ? Promise.resolve(Response.json({ error: 'Projection map is missing.' }, { status: 422 }))
    : fetchFixture(input, init);
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0, buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: (level, text) => { if (level === 'error') errors.push(text); } }));
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.id, 's1'));
    await act(async () => { await hook.result.current.updateSessionPreferences({ projectionEnabled: true }); });
    assert.deepEqual(errors, ['Projection map is missing.']);
    assert.equal(hook.result.current.selectedSession?.projectionEnabled ?? false, false);
    assert.equal(hook.result.current.sessionPreferencesSaving, false);
    hook.unmount();
  } finally { fixture.restore(); }
});

for (const initialChange of [{ modelPresetOverrideId: 'chosen' }, { thinkingEnabled: false }, { projectionStrengthOverride: 0.2 }]) {
for (const status of [200, 503]) test(`a pending ${Object.keys(initialChange)[0]} save blocks mutations and submissions until status ${status}`, async () => {
  const fixture = new ChatFetchFixture({ session: SESSION, detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE }, streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE } });
  const fetchFixture = globalThis.fetch;
  const gate: { resolve?: (response: Response) => void } = {};
  const pending = new Promise<Response>(resolve => { gate.resolve = resolve; });
  let updates = 0;
  let deletes = 0;
  globalThis.fetch = (input, init) => {
    if (String(input) === '/dashboard/chat/sessions/s1' && init?.method === 'PUT') { updates += 1; return pending; }
    if (init?.method === 'DELETE') { deletes += 1; return Promise.resolve(new Response(null, { status: 204 })); }
    return fetchFixture(input, init);
  };
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0, buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.id, 's1'));
    act(() => hook.result.current.setSessionDraft('s1', 'preserved draft'));
    let saving = Promise.resolve();
    act(() => { saving = hook.result.current.updateSessionPreferences(initialChange); });
    await waitFor(() => assert.equal(hook.result.current.sessionPreferencesSaving, true));
    await act(async () => {
      await hook.result.current.updateSessionPreferences({ modelPresetOverrideId: 'other' });
      await hook.result.current.updateSessionPreferences({ thinkingEnabled: true });
      await hook.result.current.updateSessionPreferences({ webSearchEnabled: false });
      await hook.result.current.updateSessionPreferences({ presetId: 'other-preset' });
      await hook.result.current.savePlanRepoRoot('C:/other-repo', undefined);
      await hook.result.current.deleteSession();
      await hook.result.current.sendMessage();
      await hook.result.current.sendPlan();
      await hook.result.current.sendRepoSearch();
      await hook.result.current.sendRepoAgent();
      await hook.result.current.forceQueue();
      await assert.rejects(hook.result.current.editQueueMessage('queued', 'changed', 1), /preferences to finish saving/u);
      await assert.rejects(hook.result.current.removeQueueMessage('queued'), /preferences to finish saving/u);
    });
    assert.equal(updates, 1);
    assert.equal(deletes, 0);
    assert.equal(fixture.streamRequestCount, 0);
    assert.equal(fixture.forcedBodies.length, 0);
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').draft, 'preserved draft');
    await act(async () => {
      assert.ok(gate.resolve);
      gate.resolve(new Response(JSON.stringify(status === 200
        ? { session: { ...SESSION, ...initialChange }, contextUsage: CONTEXT_USAGE }
        : { error: 'Model save failed.' }), { status }));
      await saving;
    });
    assert.equal(hook.result.current.sessionPreferencesSaving, false);
    assert.equal(hook.result.current.selectedSession?.modelPresetOverrideId, status === 200 && 'modelPresetOverrideId' in initialChange ? 'chosen' : null);
    assert.equal(hook.result.current.selectedSession?.thinkingEnabled, status === 200 && 'thinkingEnabled' in initialChange ? false : SESSION.thinkingEnabled);
    hook.unmount();
  } finally { fixture.restore(); }
});
}

for (const queueStatus of [200, 409]) test(`busy submission queues server-side and ${queueStatus === 200 ? 'clears only the submitted draft' : 'preserves a rejected draft'}`, async () => {
  const fixture = new ChatFetchFixture({ session: SESSION, detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE }, streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE }, holdStream: true, queueStatus });
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0, buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.id, 's1'));
    act(() => hook.result.current.setSessionDraft('s1', 'original'));
    let running = Promise.resolve();
    act(() => { running = hook.result.current.sendMessage(); });
    await waitFor(() => assert.equal(fixture.streamRequestCount, 1));
    act(() => hook.result.current.setSessionDraft('s1', 'queued follow-up'));
    await act(async () => hook.result.current.sendMessage());
    assert.equal(fixture.streamRequestCount, 1);
    assert.equal(fixture.queuedBodies[0]?.content, 'queued follow-up');
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').draft, queueStatus === 200 ? '' : 'queued follow-up');
    act(() => hook.result.current.setSessionDraft('s1', 'next draft'));
    await act(async () => { fixture.finishHeldStream(); await running; });
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').draft, 'next draft');
  } finally { fixture.restore(); }
});

test('a lost Force now response retries the same idempotency request', async () => {
  const fixture = new ChatFetchFixture({ session: SESSION, detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE }, streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE }, loseFirstForceResponse: true });
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0, buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.id, 's1'));
    await act(async () => hook.result.current.forceQueue());
    await act(async () => hook.result.current.forceQueue());
    assert.equal(fixture.forcedBodies.length, 2);
    assert.equal(fixture.forcedBodies[0], fixture.forcedBodies[1]);
  } finally { fixture.restore(); }
});

test('a lost submission response reconnects the same submission and preserves a newer draft', async () => {
  const completed = { ...SESSION, messages: [
    chatMessage({ id: 'user', role: 'user', content: 'perform once' }),
    chatMessage({ id: 'answer', role: 'assistant', content: 'Executed successfully' }),
  ] };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: completed, contextUsage: CONTEXT_USAGE },
    loseFirstStreamResponse: true,
  });
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.id, 's1'));
    act(() => hook.result.current.setSessionDraft('s1', 'perform once'));
    let run = Promise.resolve();
    act(() => { run = hook.result.current.sendMessage(); });
    await waitFor(() => assert.equal(fixture.streamRequestCount, 1));
    act(() => hook.result.current.setSessionDraft('s1', 'new unsent draft'));
    await act(async () => { await run; });
    assert.equal(fixture.streamRequestCount, 2);
    assert.deepEqual(fixture.streamBodies[1], fixture.streamBodies[0]);
    assert.equal(hook.result.current.selectedSession?.messages.at(-1)?.content, 'Executed successfully');
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').draft, 'new unsent draft');
  } finally { fixture.restore(); }
});

test('sendRepoAgent forwards a valid session-local turns override', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    act(() => {
      hook.result.current.setSessionDraft('s1', 'do the thing');
      hook.result.current.setSessionPlanInputs('s1', 'C:/repo', '10000');
    });
    let run: Promise<void> = Promise.resolve();
    act(() => { run = hook.result.current.sendRepoAgent(); });
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'local'); });
    fixture.finishHeldStream();
    await act(async () => { await run; });
    assert.equal(fixture.sentBodies.at(-1)?.includes('"maxTurns":10000'), true);
  } finally {
    fixture.restore();
  }
});

test('sendRepoAgent omits maxTurns after the session-local input is cleared', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    act(() => {
      hook.result.current.setSessionDraft('s1', 'first run');
      hook.result.current.setSessionPlanInputs('s1', 'C:/repo', '10000');
    });
    let firstRun: Promise<void> = Promise.resolve();
    act(() => { firstRun = hook.result.current.sendRepoAgent(); });
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'local'); });
    fixture.finishHeldStream();
    await act(async () => { await firstRun; });
    act(() => {
      hook.result.current.setSessionDraft('s1', 'second run');
      hook.result.current.setSessionPlanInputs('s1', 'C:/repo', '');
    });
    let secondRun: Promise<void> = Promise.resolve();
    act(() => { secondRun = hook.result.current.sendRepoAgent(); });
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'local'); });
    fixture.finishHeldStream();
    await act(async () => { await secondRun; });
    assert.equal(fixture.sentBodies.at(-1)?.includes('"maxTurns"'), false);
  } finally {
    fixture.restore();
  }
});

test('sendPlan and sendRepoSearch forward the same validated turns override', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    act(() => {
      hook.result.current.setSessionDraft('s1', 'plan this');
      hook.result.current.setSessionPlanInputs('s1', 'C:/repo', '10000');
    });
    await act(async () => { await hook.result.current.sendPlan(); });
    assert.equal(fixture.sentBodies.at(-1)?.includes('"maxTurns":10000'), true);

    act(() => { hook.result.current.setSessionDraft('s1', 'search this'); });
    await act(async () => { await hook.result.current.sendRepoSearch(); });
    assert.equal(fixture.sentBodies.at(-1)?.includes('"maxTurns":10000'), true);
  } finally {
    fixture.restore();
  }
});

test('invalid session-local turns input preserves draft and images without starting activity', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    const images = [{ dataUrl: 'data:image/png;base64,AAAA', note: null }];
    act(() => {
      hook.result.current.setSessionDraft('s1', 'keep this draft');
      hook.result.current.setSessionImages('s1', images);
      hook.result.current.setSessionPlanInputs('s1', 'C:/repo', '1k');
    });
    let operationError: Error | null = null;
    await act(async () => {
      try {
        await hook.result.current.sendRepoAgent();
      } catch (error) {
        operationError = error instanceof Error ? error : new Error(String(error));
      }
    });
    const runtime = hook.result.current.runtimeHub.getStore().get('s1');
    assert.equal(operationError, null);
    assert.equal(fixture.streamRequestCount, 0);
    assert.equal(runtime.activity.kind, 'idle');
    assert.equal(runtime.draft, 'keep this draft');
    assert.deepEqual(runtime.pendingImages, images);
    assert.equal(runtime.error, 'Enter a whole number from 1 to 9007199254740991.');
    act(() => { hook.result.current.setSessionPlanInputs('s1', 'C:/repo', '1.5'); });
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').error, runtime.error);
    act(() => { hook.result.current.setSessionPlanInputs('s1', 'C:/repo', ''); });
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').error, null);
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').draft, 'keep this draft');
    assert.deepEqual(hook.result.current.runtimeHub.getStore().get('s1').pendingImages, images);
    act(() => {
      hook.result.current.failSessionOperation('s1', 'Connection lost');
      hook.result.current.setSessionPlanInputs('s1', 'C:/repo', '10000');
    });
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').error, 'Connection lost');
  } finally {
    fixture.restore();
  }
});

test('session-local turns inputs remain isolated while switching sessions', async () => {
  const secondSession = { ...SESSION, id: 's2', title: 'Second session' };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    sessions: [SESSION, secondSession],
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    act(() => {
      hook.result.current.setSessionPlanInputs('s1', 'C:/repo-a', '1000');
      hook.result.current.selectSession('s2');
    });
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's2'); });
    act(() => { hook.result.current.setSessionPlanInputs('s2', 'C:/repo-b', '2000'); });
    act(() => { hook.result.current.selectSession('s1'); });
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').planMaxTurnsInput, '1000');
    assert.equal(hook.result.current.runtimeHub.getStore().get('s2').planMaxTurnsInput, '2000');
  } finally {
    fixture.restore();
  }
});

test('a session with a run in flight latches onto the live stream on mount', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    activeRun: { runId: RUN_ID, status: 'running', approvalMode: 'interactive' },
    operationStream: snapshotBody({ approval: PENDING_APPROVAL, messages: [
      createLiveMessage('submitted', 'user_text', 'user', 'fix the build'),
      createLiveMessage('answer', 'assistant_answer', 'assistant', 'resumed'),
    ] }),
    holdOperationStream: true,
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => {
      const runtime = hook.result.current.runtimeHub.getStore().get('s1');
      const live = hook.result.current.runtimeHub.getStore().getLive('s1');
      assert.deepEqual(runtime.activity, { kind: 'local', operationKind: 'repo-agent', operationId: OPERATION_ID });
      assert.equal(runtime.pendingApproval?.command, 'npm test');
      assert.equal(runtime.repoAgentApprovalMode, 'interactive');
      assert.equal(live.liveMessages.some((message) => message.role === 'user' && message.content === 'fix the build'), true);
      assert.equal(live.liveMessages.some((message) => message.content.includes('resumed')), true);
    });
    assert.equal(fixture.requestedUrls.includes('/dashboard/chat/sessions/s1/operation/stream'), true);
  } finally {
    fixture.restore();
  }
});

test('switching away from an attached run releases it and switching back latches on again', async () => {
  const secondSession = { ...SESSION, id: 's2', title: 'Second session' };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    sessions: [SESSION, secondSession],
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    operationStream: PENDING_APPROVAL_BODY,
    holdOperationStream: true,
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => {
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'local');
    });
    act(() => { hook.result.current.selectSession('s2'); });
    // The aborted attach must un-own s1, or it stays pinned as streaming with no stream behind it.
    await waitFor(() => {
      assert.equal(hook.result.current.selectedSession?.id, 's2');
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'idle');
    });
    act(() => { hook.result.current.selectSession('s1'); });
    await waitFor(() => {
      assert.deepEqual(hook.result.current.runtimeHub.getStore().get('s1').activity, {
        kind: 'local', operationKind: 'repo-agent', operationId: OPERATION_ID,
      });
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').pendingApproval?.approvalId, APPROVAL_ID);
    });
    assert.equal(
      fixture.requestedUrls.filter((url) => url === '/dashboard/chat/sessions/s1/operation/stream').length,
      2,
    );
  } finally {
    fixture.restore();
  }
});

test('invalid direct submission preserves an attached operation and its approval', async () => {
  const approval = {
    approvalId: '4f9c1f9a-0000-4000-8000-000000000001',
    toolName: 'bash', command: 'npm test', reviewPayload: null,
  };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    activeRun: {
      runId: RUN_ID, status: 'approval_required', approvalMode: 'interactive', approval,
    },
    operationStream: PENDING_APPROVAL_BODY,
    holdOperationStream: true,
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => {
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'local');
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').pendingApproval?.approvalId, APPROVAL_ID);
    });
    act(() => {
      hook.result.current.setSessionDraft('s1', 'keep the draft');
      hook.result.current.setSessionPlanInputs('s1', 'C:/repo', '1k');
    });
    const before = hook.result.current.runtimeHub.getStore().get('s1');
    await act(async () => { await hook.result.current.sendRepoAgent(); });
    assert.deepEqual(hook.result.current.runtimeHub.getStore().get('s1'), {
      ...before, error: 'Enter a whole number from 1 to 9007199254740991.',
    });
    assert.equal(fixture.streamRequestCount, 0);
  } finally {
    fixture.restore();
  }
});

test('an attached stream that ends without a payload refreshes the session and idles', async () => {
  const response = { session: SESSION, contextUsage: CONTEXT_USAGE };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: response,
    streamResponse: response,
    operationStream: snapshotBody({ operationKind: 'condense', terminalCause: 'completed' }) + terminalBody(),
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => {
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'idle');
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').error, null);
      assert.ok(fixture.detailRequestCount >= 2);
    });
  } finally {
    fixture.restore();
  }
});

test('a compacting stream completion installs the boundary and corrected usage without refetching', async () => {
  const compactedSession: ChatSession = {
    ...SESSION,
    messages: [
      chatMessage({ id: 'old-user', role: 'user', kind: 'user_text', content: 'old question', compressedIntoSummary: true }),
      chatMessage({ id: 'old-answer', role: 'assistant', kind: 'assistant_answer', content: 'old answer', compressedIntoSummary: true }),
      chatMessage({ id: 'summary', role: 'assistant', kind: 'compaction_summary', content: 'compact summary' }),
      chatMessage({ id: 'live-user', role: 'user', kind: 'user_text', content: 'trigger question' }),
      chatMessage({ id: 'live-answer', role: 'assistant', kind: 'assistant_answer', content: 'fresh answer' }),
    ],
  };
  const correctedUsage = {
    ...CONTEXT_USAGE,
    chatUsedTokens: 12,
    totalUsedTokens: 12,
    remainingTokens: 88,
    shouldCondense: false,
  };
  const initialResponse = { session: SESSION, contextUsage: CONTEXT_USAGE };
  const doneResponse = { session: compactedSession, contextUsage: correctedUsage };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: initialResponse,
    streamResponse: doneResponse,
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1',
      refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }),
      confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.notEqual(hook.result.current.selectedSession, null); });
    act(() => { hook.result.current.setSessionDraft('s1', 'trigger question'); });
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s1').draft, 'trigger question'); });
    // Mount fetches the session once; the claim under test is that the terminal record costs
    // exactly one more fetch, which installs the result.
    await waitFor(() => { assert.equal(fixture.detailRequestCount, 1); });
    const detailRequestsBeforeSend = fixture.detailRequestCount;
    await act(async () => { await hook.result.current.sendMessage(); });

    const selectedSession = hook.result.current.selectedSession;
    assert.ok(selectedSession);
    assert.equal(fixture.streamRequestCount, 1, fixture.requestedUrls.join(', '));
    assert.equal(
      selectedSession.messages.some(
        (message) => message.kind === 'compaction_summary' && message.compressedIntoSummary !== true,
      ),
      true,
    );
    assert.equal(selectedSession.messages.some((message) => message.compressedIntoSummary === true), true);
    const runtime = hook.result.current.runtimeHub.getStore().get('s1');
    assert.equal(runtime.contextUsage?.totalUsedTokens, 12);
    assert.equal(runtime.contextUsage?.shouldCondense, false);
    assert.equal(fixture.detailRequestCount, detailRequestsBeforeSend + 1);
  } finally {
    fixture.restore();
  }
});

test('a stopped stream completion replaces live state with the complete persisted transcript', async () => {
  const runId = '4f9c1f9a-0000-4000-8000-000000000002';
  const stoppedSession: ChatSession = {
    ...SESSION,
    messages: [
      chatMessage({ id: 'stopped-user', role: 'user', kind: 'user_text', content: 'inspect it' }),
      chatMessage({
        id: 'stopped-thinking', role: 'assistant', kind: 'assistant_thinking',
        content: 'partial thought', sourceRunId: runId,
      }),
      chatMessage({
        id: 'stopped-narration', role: 'assistant', kind: 'assistant_narration',
        content: 'Inspecting files.', sourceRunId: runId,
      }),
      {
        ...chatMessage({
          id: 'stopped-tool', role: 'assistant', kind: 'assistant_tool_call',
          content: 'read path="index.ts"', sourceRunId: runId,
        }),
        kind: 'assistant_tool_call',
        toolCallCommand: 'read path="index.ts"',
        toolCallActivityKind: 'read',
        toolCallActivitySubject: { kind: 'file', value: 'index.ts' },
        toolCallTurn: 1,
        toolCallMaxTurns: 2,
        toolCallExitCode: null,
        toolCallExecutionState: 'uncertain',
        toolCallStatus: 'stopped',
      },
      chatMessage({
        id: 'stopped-answer', role: 'assistant', kind: 'assistant_answer',
        content: 'partial answer\n\n*Stopped by user.*', sourceRunId: runId,
      }),
    ],
  };
  const initialResponse = { session: SESSION, contextUsage: CONTEXT_USAGE };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: initialResponse,
    streamResponse: { session: stoppedSession, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1',
      refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }),
      confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.notEqual(hook.result.current.selectedSession, null); });
    act(() => { hook.result.current.setSessionDraft('s1', 'inspect it'); });
    await act(async () => { await hook.result.current.sendMessage(); });

    assert.deepEqual(
      hook.result.current.selectedSession?.messages.map((message) => message.kind),
      ['user_text', 'assistant_thinking', 'assistant_narration', 'assistant_tool_call', 'assistant_answer'],
    );
    assert.deepEqual(
      hook.result.current.selectedSession?.messages.map((message) => message.content),
      ['inspect it', 'partial thought', 'Inspecting files.', 'read path="index.ts"', 'partial answer\n\n*Stopped by user.*'],
    );
    assert.equal(
      hook.result.current.selectedSession?.messages.find(
        (message) => message.kind === 'assistant_tool_call',
      )?.toolCallStatus,
      'stopped',
    );
    assert.deepEqual(hook.result.current.runtimeHub.getStore().getLive('s1').liveMessages, []);
  } finally {
    fixture.restore();
  }
});

test('stopOperation posts for the selected session', async () => {
  const response = { session: SESSION, contextUsage: CONTEXT_USAGE };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: response,
    streamResponse: response,
    holdStream: true,
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1',
      refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }),
      confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.notEqual(hook.result.current.selectedSession, null); });
    act(() => { hook.result.current.setSessionDraft('s1', 'stop this'); });
    let sendPromise: Promise<void> | null = null;
    act(() => { sendPromise = hook.result.current.sendMessage(); });
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'local'); });
    await act(async () => { await hook.result.current.stopOperation(); });
    assert.equal(fixture.stopRequestCount, 1);
    fixture.finishHeldStream();
    if (!sendPromise) {
      throw new Error('Expected send promise.');
    }
    await act(async () => { await sendPromise; });
  } finally {
    fixture.restore();
  }
});

test('a failed Stop request preserves the locally active stream state', async () => {
  const response = { session: SESSION, contextUsage: CONTEXT_USAGE };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: response,
    streamResponse: response,
    holdStream: true,
    stopStatus: 503,
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.notEqual(hook.result.current.selectedSession, null); });
    act(() => { hook.result.current.setSessionDraft('s1', 'keep running'); });
    let sendPromise: Promise<void> | null = null;
    act(() => { sendPromise = hook.result.current.sendMessage(); });
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'local'); });

    await act(async () => { await hook.result.current.stopOperation(); });
    const afterStopFailure = hook.result.current.runtimeHub.getStore().get('s1');
    assert.equal(afterStopFailure.activity.kind, 'local');
    assert.equal(afterStopFailure.error, 'Request failed (503): {"error":"Stop transport failed."}');
    assert.equal(afterStopFailure.submittedInput?.content, 'keep running');

    fixture.finishHeldStream();
    if (!sendPromise) {
      throw new Error('Expected send promise.');
    }
    await act(async () => { await sendPromise; });
  } finally {
    fixture.restore();
  }
});

async function sendImageForHeadroom(
  session: ChatSession,
  runtimeStatus: typeof RUNTIME_STATUS,
): Promise<{ toasts: Array<[string, string]>; sentBodies: string[] }> {
  const toasts: Array<[string, string]> = [];
  const doneResponse = { session, contextUsage: CONTEXT_USAGE };
  const fixture = new ChatFetchFixture({
    session,
    detailResponse: doneResponse,
    streamResponse: doneResponse,
    runtimeStatus,
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1',
      refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }),
      confirmDeleteSession: () => true,
      enqueueToast: (level, text) => toasts.push([level, text]),
    }));
    await waitFor(() => { assert.notEqual(hook.result.current.selectedSession, null); });
    act(() => {
      hook.result.current.setSessionImages('s1', [{ dataUrl: 'data:image/png;base64,AAAA', note: null }]);
    });
    await act(async () => { await hook.result.current.sendMessage(); });
    return { toasts, sentBodies: fixture.sentBodies };
  } finally {
    fixture.restore();
  }
}

test('sending images with a low selected-session cap uses that cap for the advisory grade', async () => {
  const result = await sendImageForHeadroom(LOW_CAP_SESSION, RUNTIME_STATUS);
  assert.deepEqual(result.toasts, []);
  assert.equal(result.sentBodies.some((body) => body.includes('"images":["data:image/png;base64,AAAA"]')), true);
});

test('sending images with insufficient headroom enqueues an error toast and still sends', async () => {
  const result = await sendImageForHeadroom(SESSION, RUNTIME_STATUS);
  assert.equal(result.toasts[0]?.[0], 'error');
  assert.match(result.toasts[0]?.[1] ?? '', /likely to fail/u);
  assert.equal(result.sentBodies.some((body) => body.includes('"images":["data:image/png;base64,AAAA"]')), true);
});

test('sending images with comfortable headroom enqueues no toast', async () => {
  const result = await sendImageForHeadroom(SESSION, { ...RUNTIME_STATUS, gpuFreeBytes: 8 * 1_073_741_824 });
  assert.deepEqual(result.toasts, []);
});

test('selecting a session with a running repo-agent restores the live approval mode', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    activeRun: { runId: OPERATION_ID, status: 'running', approvalMode: 'off' },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => {
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').repoAgentApprovalMode, 'off');
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').pendingApproval, null);
    });
  } finally {
    fixture.restore();
  }
});

test('changing the approval mode on an idle session updates local state without a server call', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => {
      assert.equal(hook.result.current.selectedSession?.id, 's1');
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').repoAgentApprovalMode, 'auto');
    });
    await act(async () => { await hook.result.current.setRepoAgentApprovalMode('interactive'); });
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').repoAgentApprovalMode, 'interactive');
    assert.equal(fixture.requestedUrls.some((url) => url.endsWith('/repo-agent/approval-mode')), false);
  } finally {
    fixture.restore();
  }
});

test('a repo-agent decision is posted and the journal view that records it clears the pending card', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    activeRun: {
      runId: OPERATION_ID,
      status: 'approval_required',
      approvalMode: 'interactive',
      approval: {
        approvalId: '4f9c1f9a-0000-4000-8000-000000000001',
        toolName: 'bash', command: 'npm test', reviewPayload: null,
      },
    },
    operationStream: PENDING_APPROVAL_BODY,
    holdOperationStream: true,
    decideResponse: { ok: true, runId: OPERATION_ID, decidedAtUtc: '2026-09-04T10:00:00.000Z' },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => {
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').pendingApproval?.command, 'npm test');
    });
    await act(async () => { await hook.result.current.submitRepoAgentDecision({ decision: 'approve' }); });
    assert.equal(fixture.sentBodies.at(-1), JSON.stringify({ decision: 'approve' }));
    act(() => { fixture.pushOperationFrame(snapshotBody({ approval: {
      ...PENDING_APPROVAL, outcome: 'approved', decidedAtUtc: '2026-09-04T10:00:00.000Z', actionable: false,
    } }, 2)); });
    await waitFor(() => {
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').pendingApproval, null);
    });
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'local');
  } finally {
    fixture.restore();
  }
});

test('changing the approval mode while this client owns a repo-agent run syncs it to the server', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    approvalModeResponse: { ok: true, runId: OPERATION_ID, approval: 'off', released: null },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    act(() => {
      hook.result.current.setSessionDraft('s1', 'do the thing');
      hook.result.current.setSessionPlanInputs('s1', 'C:/repo', '');
    });
    let run: Promise<void> = Promise.resolve();
    act(() => { run = hook.result.current.sendRepoAgent(); });
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'local'); });
    await act(async () => { await hook.result.current.setRepoAgentApprovalMode('off'); });
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').repoAgentApprovalMode, 'off');
    assert.equal(fixture.sentBodies.at(-1), JSON.stringify({ approval: 'off' }));
    assert.equal(fixture.requestedUrls.filter((url) => url.endsWith('/repo-agent/approval-mode')).length, 1);
    fixture.finishHeldStream();
    await act(async () => { await run; });
  } finally {
    fixture.restore();
  }
});

test('a turn rejected because another client owns the session latches onto that run', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    conflictOperationKind: 'repo-agent',
    operationStream: PENDING_APPROVAL_BODY,
    holdOperationStream: true,
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'idle'); });
    act(() => { hook.result.current.setSessionDraft('s1', 'my turn'); });
    await act(async () => { await hook.result.current.sendMessage(); });
    await waitFor(() => {
      assert.deepEqual(hook.result.current.runtimeHub.getStore().get('s1').activity, {
        kind: 'local', operationKind: 'repo-agent', operationId: OPERATION_ID,
      });
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').pendingApproval?.approvalId, APPROVAL_ID);
    });
    assert.equal(fixture.conflictCount, 1);
  } finally {
    fixture.restore();
  }
});

test('an idle session leaves the runtime idle when nothing is running', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => {
      assert.equal(fixture.requestedUrls.includes('/dashboard/chat/sessions/s1/operation/stream'), true);
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').activity.kind, 'idle');
      assert.equal(hook.result.current.runtimeHub.getStore().get('s1').error, null);
    });
  } finally {
    fixture.restore();
  }
});

test('a run on an unselected session marks that session busy in the rail', async () => {
  const other = { ...SESSION, id: 's2' };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    sessions: [SESSION, other],
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    activeOperations: [{
      sessionId: 's2',
      operationKind: 'repo-agent',
      operationId: OPERATION_ID,
      startedAtUtc: '2026-09-08T12:00:00.000Z',
    }],
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => {
      assert.deepEqual(hook.result.current.runtimeHub.getStore().get('s2').activity, {
        kind: 'remote',
        operationKind: 'repo-agent',
      });
    });
  } finally {
    fixture.restore();
  }
});

test('with no preselected session the running session is chosen over the first listed', async () => {
  const other = { ...SESSION, id: 's2' };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    sessions: [SESSION, other],
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    activeOperations: [{
      sessionId: 's2',
      operationKind: 'plan',
      operationId: OPERATION_ID,
      startedAtUtc: '2026-09-08T12:00:00.000Z',
    }],
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: '', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSessionId, 's2'); });
  } finally {
    fixture.restore();
  }
});

test('re-selecting a loaded session reuses the cached detail and never refetches the list', async () => {
  const secondSession: ChatSession = { ...SESSION, id: 's2', title: 'Second' };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    sessions: [SESSION, secondSession],
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    await act(async () => { hook.result.current.selectSession('s2'); });
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's2'); });
    await act(async () => { hook.result.current.selectSession('s1'); });
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    assert.equal(fixture.requestedUrls.filter(url => url === '/dashboard/chat/sessions').length, 1);
    assert.equal(fixture.requestedUrls.filter(url => url === '/dashboard/chat/sessions/s1').length, 1);
    assert.equal(fixture.requestedUrls.filter(url => url === '/dashboard/chat/sessions/s2').length, 1);
  } finally {
    fixture.restore();
  }
});

test('selectedSessionLoading is true until the detail arrives', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    holdDetail: true,
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSessionId, 's1'); });
    assert.equal(hook.result.current.selectedSessionLoading, true);
    assert.equal(hook.result.current.selectedSession, null);
    await act(async () => { fixture.releaseHeldDetail(); });
    await waitFor(() => { assert.equal(hook.result.current.selectedSessionLoading, false); });
    assert.equal(hook.result.current.selectedSession?.id, 's1');
  } finally {
    fixture.restore();
  }
});

test('deleting a session drops it locally and selects the next one without refetching the list', async () => {
  const secondSession: ChatSession = { ...SESSION, id: 's2', title: 'Second' };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    sessions: [SESSION, secondSession],
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
    await act(async () => { await hook.result.current.deleteSession(); });
    assert.deepEqual(hook.result.current.sessions.map(session => session.id), ['s2']);
    assert.equal(hook.result.current.selectedSessionId, 's2');
    assert.equal(fixture.requestedUrls.filter(url => url === '/dashboard/chat/sessions').length, 1);
    assert.ok(fixture.requestedUrls.includes('/dashboard/chat/sessions/s1')); // the DELETE
  } finally {
    fixture.restore();
  }
});

test('returning to a session last seen busy refetches it once the attach finds it idle', async () => {
  const other = { ...SESSION, id: 's2' };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    sessions: [SESSION, other],
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    activeOperations: [{
      sessionId: 's2',
      operationKind: 'repo-agent',
      operationId: OPERATION_ID,
      startedAtUtc: '2026-09-08T12:00:00.000Z',
    }],
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s2').activity.kind, 'remote'); });
    await act(async () => { hook.result.current.selectSession('s2'); });
    // The operation stream reports nothing running: the run finished while this client was away.
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().get('s2').activity.kind, 'idle'); });
    assert.equal(fixture.requestedUrls.filter(url => url === '/dashboard/chat/sessions/s2').length, 2);
    assert.equal(fixture.requestedUrls.filter(url => url === '/dashboard/chat/sessions/s1').length, 1);
  } finally {
    fixture.restore();
  }
});

test('a reload whose URL names a deleted session falls back to an existing session', async () => {
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
  });
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 'deleted-session', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: () => {},
    }));
    await waitFor(() => { assert.equal(hook.result.current.selectedSessionId, 's1'); });
    await waitFor(() => { assert.equal(hook.result.current.selectedSession?.id, 's1'); });
  } finally {
    fixture.restore();
  }
});

test('a failure for a session with no runtime becomes a toast instead of a crash', async () => {
  const toasts: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('server restarting'); };
  try {
    const hook = renderHook(() => useChatSessions({
      initialSelectedSessionId: 'never-listed', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true,
      enqueueToast: (_level, text) => { toasts.push(text); },
    }));
    await waitFor(() => { assert.ok(toasts.includes('server restarting')); });
    assert.equal(hook.result.current.selectedSession, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('answering a pending question posts its id and reply', async () => {
  const question = DurableChatQuestionSchema.parse({
    questionId: '4f9c1f9a-0000-4000-8000-00000000000c', toolCallId: 'call', question: 'Which?', choices: ['a', 'b'],
    requestedAtUtc: '2026-09-04T09:59:00.000Z', expiresAtUtc: '2026-09-04T10:09:00.000Z', outcome: null, decidedAtUtc: null, actionable: true,
  });
  const fixture = new ChatFetchFixture({
    session: SESSION, detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE }, streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    activeOperations: [{ sessionId: 's1', operationKind: 'message', operationId: OPERATION_ID, startedAtUtc: '2026-09-04T09:58:00.000Z' }],
    operationStream: snapshotBody({ question, operationKind: 'message' }), holdOperationStream: true,
    questionResponse: { ok: true, answeredAtUtc: '2026-09-04T10:00:00.000Z' },
  });
  try {
    const hook = renderHook(() => useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
      buildCreateSessionRequest: () => ({ title: 'x' }), confirmDeleteSession: () => true, enqueueToast: () => {} }));
    await waitFor(() => { assert.equal(hook.result.current.runtimeHub.getStore().getLive('s1').journalSnapshot?.question?.questionId, question.questionId); });
    await act(async () => { await hook.result.current.answerQuestion({ choiceIndex: 1, note: 'because' }); });
    assert.ok(fixture.sentBodies.includes(JSON.stringify({ questionId: question.questionId, reply: { choiceIndex: 1, note: 'because' } })));
  } finally { fixture.restore(); }
});

test('runtime transitions never re-render the hook that owns the hub', async () => {
  const fixture = new ChatFetchFixture({ session: SESSION, detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: SESSION, contextUsage: CONTEXT_USAGE } });
  try {
    let renders = 0;
    const hook = renderHook(() => {
      renders += 1;
      return useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
        buildCreateSessionRequest: () => null, confirmDeleteSession: () => true, enqueueToast: () => {} });
    });
    await waitFor(() => {
      assert.notEqual(hook.result.current.selectedSession, null);
      assert.equal(hook.result.current.selectedSessionLoading, false);
    });
    const before = renders;
    await act(async () => {
      hook.result.current.runtimeHub.apply({ kind: 'draft', sessionId: 's1', draft: 'typing' });
      hook.result.current.runtimeHub.apply({ kind: 'plan-inputs', sessionId: 's1', planRepoRootInput: 'C:/x', planMaxTurnsInput: '5' });
    });
    assert.equal(renders, before);
    assert.equal(hook.result.current.runtimeHub.getStore().get('s1').draft, 'typing');
    hook.unmount();
  } finally {
    fixture.restore();
  }
});

test('a finished run hands its rows from the live view to the stored transcript without an empty frame', async () => {
  const answer = createLiveMessage('answer', 'assistant_answer', 'assistant', 'final answer');
  const settled: ChatSession = { ...SESSION,
    messages: [chatMessage({ id: 'answer', role: 'assistant', content: 'final answer', sourceRunId: OPERATION_ID })] };
  const fixture = new ChatFetchFixture({
    session: SESSION,
    detailResponse: { session: SESSION, contextUsage: CONTEXT_USAGE },
    streamResponse: { session: settled, contextUsage: CONTEXT_USAGE },
    operationStream: snapshotBody({ terminalCause: 'completed', messages: [answer] }) + terminalBody(),
    settleAfterAttach: true,
  });
  const frames: string[] = [];
  try {
    const hook = renderHook(() => {
      const chat = useChatSessions({ initialSelectedSessionId: 's1', refreshToken: 0,
        buildCreateSessionRequest: () => null, confirmDeleteSession: () => true, enqueueToast: () => {} });
      const live = useChatRuntimeSelector(chat.runtimeHub, (store) => selectLive(store, 's1'));
      frames.push(`${chat.selectedSession?.messages.length ?? 0}/${live?.liveMessages.length ?? 0}`);
      return chat;
    });
    await waitFor(() => assert.equal(hook.result.current.selectedSession?.messages.length, 1));
    await waitFor(() => assert.equal(hook.result.current.runtimeHub.getStore().getLive('s1').liveMessages.length, 0));
    const firstLive = frames.indexOf('0/1');
    assert.notEqual(firstLive, -1, frames.join(' '));
    assert.equal(frames.slice(firstLive).includes('0/0'), false, frames.join(' '));
    hook.unmount();
  } finally {
    fixture.restore();
  }
});
