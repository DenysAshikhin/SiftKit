import { randomUUID } from 'node:crypto';
import { chatProjection } from '../projection-maps.ts';
import type { IncomingMessage,ServerResponse } from 'node:http';

import {
ActiveChatRepoAgentResponseSchema,
APPROVAL_MODE_ERROR,
ApprovalModeSchema,
ChatRepoAgentApprovalModeRequestSchema,
ChatRepoAgentApprovalModeResponseSchema,
ChatRepoAgentDecideResponseSchema,
type RepoAgentApproval,
type RepoAgentDecision,
} from '@siftkit/contracts';
import { toError } from '../../lib/errors.ts';
import type { JsonObject } from '../../lib/json-types.ts';
import { z } from '../../lib/zod.ts';
import {
MockPlannerResponsesSchema,
} from '../../planner-protocol/mock-response.ts';
import { RepoAgentDecisionSchema } from '../../repo-agent/api-schemas.ts';
import {
RepoSearchMockCommandResultSchema,
} from '../../repo-search/types.ts';
import type { ChatSession } from '../../state/chat-sessions.ts';
import { readChatSessionFromPath } from '../../state/chat-sessions.ts';
import type { ChatOperationBroadcast } from '../chat-operation-broadcast.ts';
import { ChatOperationPresetSelector, resolveChatRunAllowedTools } from '../chat-operation-preset.ts';
import { ChatOperationSseSubscriber } from '../chat-operation-sse-subscriber.ts';
import type { ChatRepoAgentDecisionRecord, ChatRepoAgentRunBinding } from '../chat-repo-agent-types.ts';
import { buildChatAnswerCompletion,buildChatRunSettings,type ChatRunRecorder } from '../chat-run-recorder.ts';
import type { QuestionGate } from '../../repo-search/engine/question-gate.ts';
import type { ChatSessionOperation } from '../chat-session-operation-registry.ts';
import { ChatStreamProgressWriter } from '../chat-stream-progress-writer.ts';
import { auditCompletedChatSessionThroughput } from '../chat-turn-telemetry.ts';
import {
buildRepoAgentResultMarkdown,
} from '../chat.ts';
import { readConfig } from '../config-store.ts';
import type { ChatMessage as PlannerChatMessage } from '../../repo-search/planner-chat-message.ts';
import {
parseJsonBody,
readBody,
sendBodyReadError,
sendJson,
} from '../http-utils.ts';
import { rejectNestedAgentSelfCall } from '../nested-agent-call-guard.ts';
import type { RepoAgentSession } from '../repo-agent-sessions.ts';
import { normalizeRepoSearchMockCommandResults } from '../repo-search-request-normalizers.ts';
import type { RouteEndpoint,RouteMatch } from '../route-table.ts';
import type { ServerContext } from '../server-types.ts';
import { SseResponseWriter } from '../sse-response-writer.ts';
import type { ChatRunSubmission, ChatOperationOutcome } from './chat-session-operation-endpoint.ts';
import {
ChatRepoRootOperationEndpoint,
parseChatRepoOperationRequest,
previewChatOperationTarget,
requireChatRunRecorder,
requireQuestionGate,
type ChatSessionOperationRequest,
type ResolvedChatRepoRequest,
} from './chat-session-operation-endpoint.ts';
import { requireChatOperationBroadcast } from './chat.ts';
import { startRepoWorkerRun } from './repo-agent.ts';
import { WEB_UI_MODEL_QUEUE_TIMEOUT } from '../server-ops.ts';

const ChatRepoAgentRequestExtrasSchema = z.strictObject({
  approval: ApprovalModeSchema,
  mockResponses: MockPlannerResponsesSchema.optional(),
  mockCommandResults: z.record(z.string(), RepoSearchMockCommandResultSchema).optional(),
});

type ChatRepoAgentRequest = ResolvedChatRepoRequest & z.infer<typeof ChatRepoAgentRequestExtrasSchema>;

export class StreamChatRepoAgentEndpoint extends ChatRepoRootOperationEndpoint<ChatRepoAgentRequest> {
  protected readonly operationKind = 'repo-agent' as const;
  protected readonly clientOwnedOperation = true;

  protected describeRun(ctx: ServerContext, session: ChatSession, value: ChatRepoAgentRequest): ChatRunSubmission {
    // The session's own repo-agent preset supplies the default turn limit; other kinds run built-in.
    const selected = new ChatOperationPresetSelector(readConfig(ctx.configPath).Presets).select(session, 'repo-agent');
    const preset = selected.preset;
    const target = previewChatOperationTarget(ctx, selected.session);
    return {
      target,
      settings: buildChatRunSettings({
        session: selected.session,
        target,
        operationKind: 'repo-agent',
        presetId: preset.id,
        repoRoot: value.repoRoot,
        approval: value.approval,
        maxTurns: value.maxTurns ?? preset.maxTurns,
        webSearchEnabled: value.webSearchAvailable === true,
      }),
      content: value.content,
      images: value.images,
    };
  }

  protected parseRequest(
    res: ServerResponse,
    session: ChatSessionOperationRequest<ChatRepoAgentRequest>['session'],
    parsedBody: JsonObject,
  ): ChatRepoAgentRequest | null {
    const base = parseChatRepoOperationRequest(res, session, parsedBody);
    if (!base) {
      return null;
    }
    const approval = ApprovalModeSchema.safeParse(parsedBody.approval);
    if (!approval.success) {
      sendJson(res, 400, { error: APPROVAL_MODE_ERROR });
      return null;
    }
    const mockResponses = MockPlannerResponsesSchema.optional().safeParse(parsedBody.mockResponses);
    const mockCommandResults = z.record(
      z.string(),
      RepoSearchMockCommandResultSchema,
    ).optional().safeParse(parsedBody.mockCommandResults);
    if (!mockResponses.success || !mockCommandResults.success) {
      sendJson(res, 400, { error: 'Invalid repo-agent request.' });
      return null;
    }
    const extras = ChatRepoAgentRequestExtrasSchema.parse({
      approval: approval.data,
      mockResponses: mockResponses.data,
      mockCommandResults: mockCommandResults.data,
    });
    return { ...base, ...extras };
  }

  protected async run(
    ctx: ServerContext,
    req: IncomingMessage | null,
    res: ServerResponse | null,
    request: ChatSessionOperationRequest<ChatRepoAgentRequest>,
  ): Promise<ChatOperationOutcome> {
    if (req && res && rejectNestedAgentSelfCall(ctx, req, res, 'repo-search')) {
      return { failure: 'Nested repo-agent execution is not allowed.' };
    }
    const activeSession = readChatSessionFromPath(request.sessionPath);
    if (!activeSession) {
      if (!res) throw new Error('Session not found.');
      sendJson(res, 404, { error: 'Session not found.' });
      return { failure: 'Session not found.' };
    }
    // Replay enforces the full-result contract itself; a row it refuses is reported here, before
    // any engine dispatch, as the actionable conflict it is.
    let history;
    try {
      history = requireChatRunRecorder(request).readHistory();
    } catch (error) {
      if (!res) throw error;
      sendJson(res, 409, { error: `${toError(error).message} Repair the history before continuing.` });
      return { failure: toError(error).message };
    }
    const stream = requireChatOperationBroadcast(ctx, request);
    const sse = req && res ? new SseResponseWriter(req, res) : null;
    try {
      const { failure } = await executeChatRepoAgentOperation({
        ctx,
        recorder: requireChatRunRecorder(request),
        questionGate: requireQuestionGate(request),
        sessionId: request.sessionId,
        session: activeSession,
        content: request.value.content,
        images: request.value.images,
        repoRoot: request.value.repoRoot,
        approval: request.value.approval,
        mockResponses: request.value.mockResponses,
        mockCommandResults: request.value.mockCommandResults,
        history,
        stream,
        ...(sse ? { connection: sse } : {}),
        queueStart: request,
        lease: request.lease ?? undefined,
        queueOwner: ctx.chatMessageQueue,
      });
      return { failure };
    } catch (error) {
      stream.fail(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
}

/** Shared chat repo-agent execution used by attached streams and detached Force successors. */
export async function executeChatRepoAgentOperation(options: {
  recorder: ChatRunRecorder;
  questionGate: QuestionGate;
  ctx: ServerContext;
  sessionId: string;
  session: ChatSessionOperationRequest<ChatRepoAgentRequest>['session'];
  content: string;
  images: string[];
  repoRoot: string;
  approval: ChatRepoAgentRequest['approval'];
  mockResponses?: ChatRepoAgentRequest['mockResponses'];
  mockCommandResults?: ChatRepoAgentRequest['mockCommandResults'];
  history: PlannerChatMessage[];
  queueOwner: ServerContext['chatMessageQueue'];
  stream: ChatOperationBroadcast;
  connection?: SseResponseWriter;
  queueStart?: Pick<ChatSessionOperationRequest<ChatRepoAgentRequest>, 'sessionId' | 'queuedMessages' | 'queueIntentId'>;
  lease?: ChatSessionOperation;
}): Promise<{ updatedSession: ChatSession } & ChatOperationOutcome> {
  const engineRequestId = options.lease?.operationId ?? randomUUID();
  const settings = options.recorder.settings;
  const progressWriter = new ChatStreamProgressWriter(options.stream, null, true, options.recorder);
  const started = startRepoWorkerRun(options.ctx, {
    projection: chatProjection(options.ctx, settings),
    statusUpdates: true,
    taskKind: 'repo-agent',
    repositoryAccess: 'exclusive',
    evidenceRecorder: options.recorder,
    questionGate: options.questionGate,
    allowedTools: resolveChatRunAllowedTools({ operation: 'repo-agent' }),
    modelQueueTimeout: WEB_UI_MODEL_QUEUE_TIMEOUT,
    requestId: engineRequestId,
    presetId: settings.presetId,
    modelPresetId: settings.modelPresetOverrideId,
    reasoningEffortOverride: settings.reasoningEffortOverride,
    prompt: options.content,
    repoRoot: options.repoRoot,
    approvalMode: options.approval,
    approvalDelivery: 'progress',
    images: options.images,
    maxTurns: settings.maxTurns ?? undefined,
    history: options.history,
    webToolsEnabled: settings.webSearchEnabled,
    mockResponses: options.mockResponses,
    mockCommandResults: normalizeRepoSearchMockCommandResults(options.mockCommandResults),
    queue: { owner: options.queueOwner, sessionId: options.sessionId, forceId: options.queueStart?.queueIntentId },
  });
  if (!options.lease || !options.ctx.chatSessionOperations.registerAbort(options.lease, () => started.session.abort())) {
    started.session.abort();
    throw new Error(`Failed to register repo-agent abort for chat session ${options.sessionId}.`);
  }
  const binding: ChatRepoAgentRunBinding = { runId: started.runId, decisions: [] };
  options.ctx.chatRepoAgentRuns.set(options.sessionId, binding);
  if (options.connection) {
    options.connection.open();
    const subscriber = new ChatOperationSseSubscriber(options.connection, { ctx: options.ctx, sessionId: options.sessionId,
      operationId: options.recorder.operationId, database: options.ctx.runtimeDatabase });
    options.stream.attach(subscriber);
    subscriber.start();
  }
  const detach = started.session.attach({
    wantsLiveText: true,
    writeProgress: (event) => {
      if (event.kind === 'approval_request') {
        options.stream.publish();
        return;
      }
      if (event.kind === 'lock_wait') return;
      progressWriter.write(event);
    },
  });
  try {
    const result = await started.session.waitForBoundary(0);
    await started.session.settled;
    progressWriter.flushPending();
    const executionResult = started.session.getExecutionResult();
    const text = buildRepoAgentResultMarkdown(result);
    const cause = result.status === 'completed' ? 'completed' : result.status === 'aborted' ? 'user_stop'
      : result.status === 'approval_timeout' ? 'approval_timeout' : 'execution_failure';
    const updatedSession = result.status === 'completed'
      ? options.recorder.completeAnswer(executionResult ? buildChatAnswerCompletion(executionResult, text, {
        operationType: 'repo-agent',
        operationId: executionResult.scorecard.runId,
        requestId: executionResult.requestId,
        model: executionResult.scorecard.model,
        presetId: options.recorder.admittedModel.id,
      }) : { content: text })
      : options.recorder.stop(cause, cause === 'user_stop' ? null : text);
    if (result.status === 'completed' && executionResult) {
      auditCompletedChatSessionThroughput(updatedSession, {
        requestId: executionResult.requestId,
        model: executionResult.scorecard.model,
        presetId: options.recorder.admittedModel.id,
      });
    }
    return { updatedSession, failure: cause === 'completed' || cause === 'user_stop' ? null : text };
  } finally {
    detach();
    options.ctx.chatRepoAgentRuns.delete(options.sessionId);
  }
}

function resolveActiveChatRepoAgentRun(
  ctx: ServerContext,
  sessionId: string,
  res: ServerResponse,
): { binding: ChatRepoAgentRunBinding; session: RepoAgentSession } | null {
  const binding = ctx.chatRepoAgentRuns.get(sessionId);
  if (!binding) {
    sendJson(res, 409, { error: `Session ${sessionId} has no active repo-agent run.` });
    return null;
  }
  const session = ctx.repoAgentSessions.get(binding.runId);
  if (!session) {
    sendJson(res, 404, { error: `Unknown repo-agent run ${binding.runId}.` });
    return null;
  }
  return { binding, session };
}

function recordChatRepoAgentDecision(
  binding: ChatRepoAgentRunBinding,
  decision: RepoAgentDecision,
  approval: RepoAgentApproval,
): ChatRepoAgentDecisionRecord {
  const record: ChatRepoAgentDecisionRecord = { decision, approval, decidedAtUtc: new Date().toISOString() };
  binding.decisions.push(record);
  return record;
}



export class ChatRepoAgentDecideEndpoint implements RouteEndpoint {
  async handle(
    ctx: ServerContext,
    req: IncomingMessage,
    res: ServerResponse,
    match: RouteMatch,
  ): Promise<void> {
    const sessionId = decodeURIComponent(match.captures[0] ?? '');
    let parsedBody: JsonObject;
    try {
      parsedBody = parseJsonBody(await readBody(req));
    } catch (error) {
      sendBodyReadError(res, toError(error), { error: 'Expected valid JSON object.' });
      return;
    }
    const parsed = RepoAgentDecisionSchema.safeParse(parsedBody);
    if (!parsed.success) {
      sendJson(res, 400, { error: 'Expected decision (approve|deny|abort) and a reason for deny.' });
      return;
    }
    const active = resolveActiveChatRepoAgentRun(ctx, sessionId, res);
    if (!active) {
      return;
    }
    const { binding, session } = active;
    const state = session.getState();
    if (state.status !== 'approval_required') {
      sendJson(res, 409, { error: `Run ${binding.runId} has no pending approval.` });
      return;
    }
    const approval = state.approval;
    if (!session.submitDecision({ ...parsed.data, runId: binding.runId })) {
      sendJson(res, 409, { error: `Run ${binding.runId} has no pending approval.` });
      return;
    }
    const record = recordChatRepoAgentDecision(binding, parsed.data, approval);
    // The gate journaled the resolution; readers re-read it from the journal.
    ctx.chatSessionOperations.getBroadcast(sessionId)?.publish();
    sendJson(res, 200, ChatRepoAgentDecideResponseSchema.parse({
      ok: true, runId: binding.runId, decidedAtUtc: record.decidedAtUtc,
    }));
  }
}

export class ChatRepoAgentApprovalModeEndpoint implements RouteEndpoint {
  async handle(
    ctx: ServerContext,
    req: IncomingMessage,
    res: ServerResponse,
    match: RouteMatch,
  ): Promise<void> {
    const sessionId = decodeURIComponent(match.captures[0] ?? '');
    let parsedBody: JsonObject;
    try {
      parsedBody = parseJsonBody(await readBody(req));
    } catch (error) {
      sendBodyReadError(res, toError(error), { error: 'Expected valid JSON object.' });
      return;
    }
    const parsed = ChatRepoAgentApprovalModeRequestSchema.safeParse(parsedBody);
    if (!parsed.success) {
      sendJson(res, 400, { error: APPROVAL_MODE_ERROR });
      return;
    }
    const active = resolveActiveChatRepoAgentRun(ctx, sessionId, res);
    if (!active) {
      return;
    }
    const { binding, session } = active;
    const released = session.setApprovalMode(parsed.data.approval);
    const record = released ? recordChatRepoAgentDecision(binding, { decision: 'approve' }, released) : null;
    if (record) ctx.chatSessionOperations.getBroadcast(sessionId)?.publish();
    sendJson(res, 200, ChatRepoAgentApprovalModeResponseSchema.parse({
      ok: true,
      runId: binding.runId,
      approval: session.getApprovalMode(),
      released: record ? { approvalId: record.approval.approvalId, decidedAtUtc: record.decidedAtUtc } : null,
    }));
  }
}

export class GetChatRepoAgentActiveEndpoint implements RouteEndpoint {
  handle(
    ctx: ServerContext,
    _req: IncomingMessage,
    res: ServerResponse,
    match: RouteMatch,
  ): void {
    const sessionId = decodeURIComponent(match.captures[0] ?? '');
    const binding = ctx.chatRepoAgentRuns.get(sessionId);
    const session = binding ? ctx.repoAgentSessions.get(binding.runId) : undefined;
    if (!binding || !session) {
      sendJson(res, 404, { error: 'No active repo-agent run for this session.' });
      return;
    }
    const state = session.getState();
    if (state.status === 'running' || state.status === 'approval_required') {
      sendJson(res, 200, ActiveChatRepoAgentResponseSchema.parse(state.status === 'running'
        ? { runId: binding.runId, status: state.status, approvalMode: session.getApprovalMode() }
        : {
            runId: binding.runId,
            status: state.status,
            approvalMode: session.getApprovalMode(),
            approval: state.approval,
          }));
      return;
    }
    sendJson(res, 404, { error: 'No active repo-agent run for this session.' });
  }
}
