import { existsSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';

import {
  ChatOperationIdSchema,
  ChatQueueOperationKindSchema,
  ChatMessageStreamRequestSchema,
  ChatRepoStreamRequestSchema,
  ChatRepoAgentStreamRequestSchema,
  ChatStreamSubmissionIdentitySchema,
  type ChatRunEffectiveSettings,
  type ChatRecoveryReport,
  type ChatSessionOperationKind,
} from '@siftkit/contracts';

import { toError } from '../../lib/errors.ts';
import { JsonObjectSchema, type JsonObject } from '../../lib/json-types.ts';
import type { ChatSession } from '../../state/chat-sessions.ts';
import type { ChatQueuedMessage } from '../../state/chat-message-queue.ts';
import { getRuntimeRoot } from '../paths.ts';
import {
  getChatSessionPath,
  readChatSessionFromPath,
  saveChatSessionMetadata,
} from '../../state/chat-sessions.ts';
import {
  parseChatMessageRequest,
  parseChatRepoRequest,
  type ChatMessageRequest,
} from '../chat-route-request-normalizers.ts';
import type { ChatSessionOperation } from '../chat-session-operation-registry.ts';
import { applySkillToBody } from '../chat-skill-invocation.ts';
import { parseJsonBody, readBody, sendBodyReadError, sendJson } from '../http-utils.ts';
import { ChatRunRecorder } from '../chat-run-recorder.ts';
import { QuestionGate } from '../../repo-search/engine/question-gate.ts';
import { importChatSessionBaseline } from '../chat-history-import.ts';
import { readChatHistoryRevisionCount } from '../../state/chat-history-revisions.ts';
import { readConfig } from '../config-store.ts';
import { admitChatImages } from '../../llm-protocol/preset-image-admission.ts';
import { serverLogger } from '../server-logger.ts';
import type { ServerContext } from '../server-types.ts';
import type { ModelRequestContext } from '../model-request-context.ts';
import { ModelRequestTargetError, previewModelRequestTarget } from '../server-ops.ts';
import { buildChatModelRequestIntent, type ChatModelSelection } from '../chat-model-selection.ts';
import { type RouteEndpoint, type RouteMatch } from '../route-table.ts';
import { SseResponseWriter } from '../sse-response-writer.ts';
import { buildChatSessionResponse } from '../chat-session-response.ts';
import { chatGmailFor } from '../chat-operation-preset.ts';
import { ChatOperationSseSubscriber, writeChatProjectionFailure } from '../chat-operation-sse-subscriber.ts';
import { z } from '../../lib/zod.ts';
import { ChatSubmissionStore, digestChatSubmission } from '../../state/chat-submissions.ts';
import { streamRecordedChatOperation } from './chat-operation-attach.ts';
import { ChatMessageScreeningError, requireScreenedChatMessage, resolveChatWebAvailability, screenQueuedMessages } from '../chat-admission.ts';

const ChatOperationOutcomeSchema = z.strictObject({ failure: z.string().min(1).nullable() });
export type ChatOperationOutcome = z.infer<typeof ChatOperationOutcomeSchema>;

class ChatImageAdmissionError extends Error {
  constructor(cause: Error) { super(cause.message, { cause }); this.name = 'ChatImageAdmissionError'; }
}

class ChatRecoveryAdmissionError extends Error {
  readonly report: ChatRecoveryReport;

  constructor(report: ChatRecoveryReport) {
    super(`Chat recovery requires repair for run ${report.operationId}.`);
    this.report = report;
    this.name = 'ChatRecoveryAdmissionError';
  }
}

export type ResolvedChatRepoRequest = {
  webSearchAvailable?: boolean;
  content: string;
  images: string[];
  repoRoot: string;
  maxTurns: number | undefined;
};

export type ChatRunSubmission = {
  settings: ChatRunEffectiveSettings;
  /** The model the operation resolves to at submission; images are validated against it. */
  target: ModelRequestContext;
  content: string;
  images: string[];
};

/**
 * What a run commits about itself before it is allowed to publish or dispatch anything. An
 * operation that only edits history returns null: it is a revision, not a model run.
 */
export type ChatSessionOperationRequest<TParsed> = {
  queuedMessages?: ChatQueuedMessage[];
  queueIntentId?: string;
  sessionId: string;
  sessionPath: string;
  session: ChatSession;
  parsedBody: JsonObject;
  value: TParsed;
  lease: ChatSessionOperation | null;
  /** The run's durable writer, present whenever `describeRun` claimed this is a model run. */
  recorder: ChatRunRecorder | null;
  /** The run's question channel; present exactly when `recorder` is. */
  questionGate: QuestionGate | null;
};

type AdmittedChatOperationRequest<TParsed> = Omit<ChatSessionOperationRequest<TParsed>, 'questionGate'>;

/** Previews the chat's model choice; admission re-resolves and records the executed model. */
export function previewChatOperationTarget(ctx: ServerContext, selection: ChatModelSelection): ModelRequestContext {
  return previewModelRequestTarget(ctx, buildChatModelRequestIntent(selection));
}

export function requireChatRunRecorder(request: { recorder: ChatRunRecorder | null }): ChatRunRecorder {
  if (request.recorder === null) throw new Error('Web model operation has no admitted chat recorder.');
  return request.recorder;
}

export function requireQuestionGate(request: { questionGate: QuestionGate | null }): QuestionGate {
  if (request.questionGate === null) throw new Error('Web model operation has no question gate.');
  return request.questionGate;
}

function readChatSessionIdFromMatch(routeMatch: RouteMatch): string {
  const [rawSessionId] = routeMatch.captures;
  if (!rawSessionId) {
    throw new Error(`Chat route ${routeMatch.pathname} did not capture a session id.`);
  }
  return decodeURIComponent(rawSessionId);
}

function parseCompleteChatStreamRequest(
  operationKind: ChatSessionOperationKind,
  body: JsonObject,
): JsonObject | null {
  const parsed = operationKind === 'message'
    ? ChatMessageStreamRequestSchema.safeParse(body)
    : operationKind === 'plan' || operationKind === 'repo-search'
      ? ChatRepoStreamRequestSchema.safeParse(body)
      : operationKind === 'repo-agent'
        ? ChatRepoAgentStreamRequestSchema.safeParse(body)
        : null;
  return parsed?.success ? JsonObjectSchema.parse(parsed.data) : null;
}

function rejectBusyChatSession(
  ctx: ServerContext,
  res: ServerResponse,
  sessionId: string,
  requestedOperationKind: ChatSessionOperationKind,
  active: ChatSessionOperation,
): void {
  serverLogger.dim({
    scope: 'chat',
    id: sessionId,
    event: 'session_busy_rejected',
    fields: `requested=${requestedOperationKind} active=${active.operationKind} `
      + `active_duration_ms=${Date.now() - active.startedAtMs} active_sessions=${ctx.chatSessionOperations.getActiveCount()}`,
  });
  sendJson(res, 409, {
    error: 'Chat session already has an active operation.',
    sessionId,
    operationKind: active.operationKind,
  });
}

/** Sends a 400 and returns null when the body is not a valid chat message request. */
export function parseChatMessageOperationRequest(
  res: ServerResponse,
  parsedBody: JsonObject,
): ChatMessageRequest | null {
  const applied = applySkillToBody(parsedBody);
  if (!('body' in applied)) {
    sendJson(res, 400, applied);
    return null;
  }
  const messageRequest = parseChatMessageRequest(applied.body);
  if ('error' in messageRequest) {
    sendJson(res, 400, messageRequest);
    return null;
  }
  return messageRequest;
}

/** Falls back to the session's saved root, exactly as the endpoints did. */
function resolveChatRepoRoot(requestedRepoRoot: string | undefined, session: ChatSession): string {
  return resolve(requestedRepoRoot || session.planRepoRoot);
}

/** Sends a 400 and returns null when the body is not a valid repo operation request. */
export function parseChatRepoOperationRequest(
  res: ServerResponse,
  session: ChatSession,
  parsedBody: JsonObject,
): ResolvedChatRepoRequest | null {
  const applied = applySkillToBody(parsedBody);
  if (!('body' in applied)) {
    sendJson(res, 400, applied);
    return null;
  }
  const repoRequest = parseChatRepoRequest(applied.body);
  if ('error' in repoRequest) {
    sendJson(res, 400, repoRequest);
    return null;
  }
  const repoRoot = resolveChatRepoRoot(repoRequest.repoRoot, session);
  if (!existsSync(repoRoot) || !statSync(repoRoot).isDirectory()) {
    sendJson(res, 400, { error: 'Expected existing repoRoot directory.' });
    return null;
  }
  return { content: repoRequest.content, images: repoRequest.images, repoRoot, maxTurns: repoRequest.maxTurns };
}

/**
 * Owns session lookup, body parsing, and the per-session operation lease so no chat
 * endpoint can run concurrently with another operation on the same session.
 */
export abstract class ChatSessionOperationEndpoint<TParsed> implements RouteEndpoint {
  protected abstract readonly operationKind: ChatSessionOperationKind;
  protected readonly useSessionOperationLease: boolean = true;
  protected readonly clientOwnedOperation: boolean = false;

  /**
   * What this operation records as a run, or null when it is not one. Every endpoint answers
   * explicitly: a Web run that silently skipped its recorder would not be recoverable.
   */
  protected abstract describeRun(
    ctx: ServerContext,
    session: ChatSession,
    value: TParsed,
  ): ChatRunSubmission | null;

  /** The session as this run changes it; repo runs make their directory the session's directory. */
  protected bindSessionToRun(session: ChatSession, _value: TParsed): ChatSession {
    return session;
  }

  /** Persists what an admitted run changed on its session, so a reload restores it. */
  private admitSession(session: ChatSession, value: TParsed): ChatSession {
    const bound = this.bindSessionToRun(session, value);
    if (bound.planRepoRoot !== session.planRepoRoot) saveChatSessionMetadata(getRuntimeRoot(), bound);
    return bound;
  }

  /** Returns null after sending its own 4xx response. */
  protected abstract parseRequest(
    res: ServerResponse,
    session: ChatSession,
    parsedBody: JsonObject,
  ): TParsed | null;

  /** Settle screening before publishing a stream or writing any user content to the journal. */
  private async prepareRequest(session: ChatSession, value: TParsed, operationId: string, queued = false): Promise<TParsed> {
    if (!value || typeof value !== 'object' || !('content' in value) || typeof value.content !== 'string') return value;
    if (!queued) await requireScreenedChatMessage(session.screenMessages === true, value.content, operationId);
    const override = 'webSearchOverride' in value ? value.webSearchOverride : undefined;
    const requested = override === undefined ? session.webSearchEnabled === true : override === 'on';
    const allowed = this.operationKind !== 'message' || this.clientOwnedOperation;
    return { ...value, webSearchAvailable: await resolveChatWebAvailability(allowed && requested) };
  }

  protected abstract run(
    ctx: ServerContext,
    req: IncomingMessage | null,
    res: ServerResponse | null,
    request: ChatSessionOperationRequest<TParsed>,
  ): Promise<ChatOperationOutcome>;

  /** A successor opens its own run record: it is a separate operation, not a continuation. */
  async executeDetached(
    ctx: ServerContext,
    request: Omit<AdmittedChatOperationRequest<TParsed>, 'recorder'>,
  ): Promise<void> {
    if (!this.clientOwnedOperation || !request.lease) throw new Error('This operation cannot execute detached.');
    const value = await this.prepareRequest(request.session, request.value, request.lease.operationId, Boolean(request.queuedMessages?.length));
    const current = readChatSessionFromPath(request.sessionPath);
    if (!current) throw new Error('Chat session no longer exists.');
    if (current.screenMessages && request.queuedMessages?.length) {
      const store = ctx.chatMessageQueue.store;
      const ids = new Set(request.queuedMessages.map(message => message.id));
      const pending = store.listPending(request.sessionId).filter(message => ids.has(message.id));
      if (pending.length !== ids.size) throw new Error('Queued continuation is no longer pending.');
      await screenQueuedMessages(store, request.sessionId, pending, request.lease.operationId);
    }
    const session = this.admitSession(current, value);
    const recorder = this.beginRun(ctx, request.sessionId, session, value, request.queuedMessages?.[0]?.id);
    await this.runRecorded(ctx, null, null, { ...request, value, session, recorder });
  }

  /**
   * Opens the run's journal record before the body can publish a frame or dispatch a model, and
   * closes it with whatever outcome the body reached. A run that cannot be recorded never starts.
   */
  private async runRecorded(
    ctx: ServerContext,
    req: IncomingMessage | null,
    res: ServerResponse | null,
    admitted: AdmittedChatOperationRequest<TParsed>,
  ): Promise<void> {
    const recorder = admitted.recorder;
    if (recorder === null) {
      const outcome = ChatOperationOutcomeSchema.parse(await this.run(ctx, req, res, { ...admitted, questionGate: null }));
      if (outcome.failure && admitted.lease) admitted.lease.failure = outcome.failure;
      return;
    }
    // One question channel per run, built beside the lease that the answer route and live views read.
    const request = { ...admitted, questionGate: new QuestionGate(recorder) };
    if (request.lease) {
      request.lease.recorder = recorder;
      request.lease.questionGate = request.questionGate;
    }
    // The memoized verdict was computed against the journals this run is about to write, so it dies
    // with the run: whichever read comes next — a detail GET or the following turn's admission gate —
    // replays against what this run actually persisted instead of repeating a stale verdict.
    try {
      await this.closeRunRecord(ctx, req, res, request, recorder);
    } finally {
      ctx.chatSessionRecovery.invalidate(request.sessionId);
    }
  }

  private async closeRunRecord(
    ctx: ServerContext,
    req: IncomingMessage | null,
    res: ServerResponse | null,
    request: ChatSessionOperationRequest<TParsed>,
    recorder: ChatRunRecorder,
  ): Promise<void> {
    let outcome: ChatOperationOutcome;
    try {
      outcome = ChatOperationOutcomeSchema.parse(await this.run(ctx, req, res, request));
    } catch (error) {
      if (recorder.sessionDeleted) {
        if (res && !res.headersSent) sendJson(res, 404, { error: 'Session not found.' });
        return;
      }
      if (recorder.stopRequested && recorder.terminalCause === null) {
        this.finishStopped(ctx, req, res, request, recorder);
        return;
      }
      if (recorder.terminalCause === null) recorder.finish({
        terminalCause: 'execution_failure',
        detail: toError(error).message,
        usage: null,
        recoveryStatus: 'recovery_needed',
      });
      throw error;
    }
    if (recorder.sessionDeleted) {
      if (res && !res.headersSent) sendJson(res, 404, { error: 'Session not found.' });
      return;
    }
    if (recorder.stopRequested && recorder.terminalCause === null) {
      this.finishStopped(ctx, req, res, request, recorder);
      return;
    }
    if (outcome.failure && request.lease) request.lease.failure = outcome.failure;
    if (recorder.terminalCause !== null) return;
    if (!this.clientOwnedOperation && res?.destroyed) {
      recorder.cancelUndispatchedSubmission();
      return;
    }
    const failure = outcome.failure;
    recorder.finish({
      terminalCause: request.lease?.stopRequested ? 'user_stop' : failure ? 'execution_failure' : 'completed',
      detail: failure,
      usage: null,
      recoveryStatus: failure ? 'recovery_needed' : 'ok',
    });
  }

  private finishStopped(ctx: ServerContext, req: IncomingMessage | null, res: ServerResponse | null,
    request: ChatSessionOperationRequest<TParsed>, recorder: ChatRunRecorder): void {
    if (recorder.terminalCause !== null) return;
    const session = recorder.stop('user_stop', null);
    if (this.clientOwnedOperation) {
      const broadcast = ctx.chatSessionOperations.getBroadcast(request.sessionId);
      if (!broadcast) throw new Error('Stopped chat operation lost its lease.');
      if (req && res && !res.headersSent && !res.destroyed) {
        const writer = new SseResponseWriter(req, res);
        writer.open();
        const subscriber = new ChatOperationSseSubscriber(writer, { ctx, sessionId: request.sessionId,
          operationId: recorder.operationId, database: ctx.runtimeDatabase });
        broadcast.attach(subscriber);
        subscriber.start();
        res.on('close', () => broadcast.detach(subscriber));
      }
    } else if (res && !res.writableEnded && !res.destroyed) {
      sendJson(res, 200, buildChatSessionResponse(readConfig(ctx.configPath), getRuntimeRoot(), session, chatGmailFor(ctx).surface));
    }
  }

  /**
   * Begins the run record, or returns null when this operation is not a model run. The run's id is
   * minted here: a client's operation id is a reusable lease handle, not a durable run identity.
   */
  private beginRun(
    ctx: ServerContext,
    sessionId: string,
    session: ChatSession,
    value: TParsed,
    userMessageId: string = randomUUID(),
    submissionReceipt: { submissionId: string; requestDigest: string } | null = null,
  ): ChatRunRecorder | null {
    const config = readConfig(ctx.configPath);
    ctx.chatRuntimeOwner.assertOwned();
    const submission = this.describeRun(ctx, session, value);
    if (submission === null) return null;
    let admitted: ReturnType<typeof admitChatImages>;
    try { admitted = admitChatImages(submission.target.modelPreset, submission.images); }
    catch (error) { throw new ChatImageAdmissionError(toError(error)); }
    const database = ctx.runtimeDatabase;
    importChatSessionBaseline(database, session, config);
    // The gate replays rather than answering from the read memo: a journal can be corrupted from
    // outside this process, and closing the run below retires the memo so no read repeats a verdict
    // older than this run.
    const recovery = ctx.chatSessionRecovery.forRunAdmission(sessionId);
    const failed = recovery.find(report => report.status === 'recovery_failed');
    if (failed) throw new ChatRecoveryAdmissionError(failed);
    return ChatRunRecorder.begin(database, {
      operationId: randomUUID(),
      sessionId,
      ownerEpoch: ctx.chatRunOwnerEpoch,
      operationKind: this.operationKind,
      userMessageId,
      content: submission.content,
      images: admitted.images,
      imageMeta: admitted.imageMeta,
      settings: submission.settings,
      retainedHistoryRevision: readChatHistoryRevisionCount(database, sessionId),
      startedAtUtc: new Date().toISOString(),
      ...(submissionReceipt ? { submission: submissionReceipt } : {}),
    });
  }

  async handle(
    ctx: ServerContext,
    req: IncomingMessage,
    res: ServerResponse,
    routeMatch: RouteMatch,
  ): Promise<void> {
    const sessionId = readChatSessionIdFromMatch(routeMatch);
    let parsedBody: JsonObject;
    try {
      parsedBody = parseJsonBody(await readBody(req));
    } catch (error) {
      sendBodyReadError(res, toError(error), { error: 'Expected valid JSON object.' });
      return;
    }
    if (this.clientOwnedOperation) {
      const completeBody = parseCompleteChatStreamRequest(this.operationKind, parsedBody);
      if (!completeBody) {
        sendJson(res, 400, { error: 'Invalid streaming chat request.' });
        return;
      }
      parsedBody = completeBody;
    }
    const identity = this.clientOwnedOperation
      ? ChatStreamSubmissionIdentitySchema.safeParse({
          submissionId: parsedBody.submissionId,
          operationId: parsedBody.operationId,
        })
      : null;
    if (identity && !identity.success) {
      sendJson(res, 400, { error: 'submissionId and operationId must be UUIDs.' });
      return;
    }
    const requestDigest = identity ? digestChatSubmission(this.operationKind, parsedBody) : null;
    if (identity?.success && requestDigest) {
      const receipt = new ChatSubmissionStore(ctx.runtimeDatabase).read(sessionId, identity.data.submissionId);
      if (receipt) {
        if (receipt.requestDigest !== requestDigest) {
          sendJson(res, 409, { error: 'Submission identity was already used with different content.', code: 'submission_conflict' });
          return;
        }
        streamRecordedChatOperation(ctx, req, res, sessionId, receipt.runOperationId);
        return;
      }
    }
    const sessionPath = getChatSessionPath(getRuntimeRoot(), sessionId);
    const session = readChatSessionFromPath(sessionPath);
    if (!session) {
      sendJson(res, 404, { error: 'Session not found.' });
      return;
    }
    let value = this.parseRequest(res, session, parsedBody);
    if (value === null) {
      return;
    }
    const operationId = this.clientOwnedOperation ? ChatOperationIdSchema.safeParse(parsedBody.operationId) : null;
    if (operationId && !operationId.success) {
      sendJson(res, 400, { error: 'operationId must be a UUID.' });
      return;
    }
    const admissionOperationId = operationId?.data ?? randomUUID();
    try {
      value = await this.prepareRequest(session, value, admissionOperationId);
    } catch (error) {
      if (error instanceof ChatMessageScreeningError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      throw error;
    }
    if (this.useSessionOperationLease && ChatQueueOperationKindSchema.safeParse(this.operationKind).success
      && !ctx.chatSessionOperations.getActive(sessionId)
      && ctx.chatMessageQueue.store.state(sessionId).messages.some((message) => message.state === 'pending')) {
      sendJson(res, 409, { error: 'Pending messages must be sent first with Force now.', queue: ctx.chatMessageQueue.state(sessionId) });
      return;
    }
    const acquisition = this.useSessionOperationLease
      ? ctx.chatSessionOperations.acquire(
          sessionId,
          this.operationKind,
          admissionOperationId,
          Date.now(),
        )
      : null;
    if (acquisition?.kind === 'conflict') {
      rejectBusyChatSession(ctx, res, sessionId, this.operationKind, acquisition.active);
      return;
    }
    const lease = acquisition?.kind === 'acquired' ? acquisition.lease : null;
    try {
      const runSession = this.admitSession(session, value);
      const recorder = this.beginRun(ctx, sessionId, runSession, value, randomUUID(), identity?.success && requestDigest
        ? { submissionId: identity.data.submissionId, requestDigest }
        : null);
      if (lease && recorder) lease.recorder = recorder;
      // A fresh send is the documented way out of a pause left by Stop or a failed run.
      if (lease && recorder && ChatQueueOperationKindSchema.safeParse(this.operationKind).success
        && ctx.chatMessageQueue.store.state(sessionId).paused) ctx.chatMessageQueue.store.setPaused(sessionId, false);
      if (lease) ctx.chatMessageQueue.publish(sessionId);
      await this.runRecorded(ctx, req, res, {
        sessionId,
        sessionPath,
        session: runSession,
        parsedBody,
        value,
        lease,
        recorder,
      });
      if (lease && !ctx.chatSessionOperations.finish(lease, { kind: 'completed' })) {
        throw new Error(`Failed to finish chat session operation ${lease.sessionId}.`);
      }
      if (lease && !recorder?.sessionDeleted) {
        if (ctx.chatSessionOperations.getCompletion(sessionId, lease.operationId)?.kind === 'completed') await ctx.chatQueueSuccessor?.startPending(sessionId);
        else ctx.chatMessageQueue.store.setPaused(sessionId, true);
        ctx.chatMessageQueue.publish(sessionId);
      }
    } catch (error) {
      if (lease) {
        ctx.chatSessionOperations.finish(lease, { kind: 'failed', error: toError(error).message });
        if (!lease.recorder?.sessionDeleted) {
          ctx.chatMessageQueue.store.setPaused(sessionId, true);
          ctx.chatMessageQueue.publish(sessionId);
        }
      }
      if (error instanceof ChatImageAdmissionError || error instanceof ModelRequestTargetError) {
        if (this.clientOwnedOperation) {
          const writer = new SseResponseWriter(req, res);
          writer.open();
          await writeChatProjectionFailure(writer, { error: error.message });
        } else {
          sendJson(res, 400, { error: error.message });
        }
        return;
      }
      if (error instanceof ChatRecoveryAdmissionError) {
        sendJson(res, 409, { error: error.message, recovery: error.report });
        return;
      }
      throw error;
    }
  }
}

/** A repository operation remembers the directory it ran in, once its run is admitted. */
export abstract class ChatRepoRootOperationEndpoint<TParsed extends ResolvedChatRepoRequest> extends ChatSessionOperationEndpoint<TParsed> {
  protected override bindSessionToRun(session: ChatSession, value: TParsed): ChatSession {
    return { ...session, planRepoRoot: value.repoRoot };
  }
}
