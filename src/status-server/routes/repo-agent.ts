import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { toError } from '../../lib/errors.ts';
import type { JsonObject } from '../../lib/json-types.ts';
import { reasoningEffortIntent } from '../../lib/model-request-intent.ts';
import { readBody, parseJsonBody, sendBodyReadError, sendJson } from '../http-utils.ts';
import { sendServerErrorJson, recordServerError } from '../error-response.ts';
import { rejectNestedAgentSelfCall } from '../nested-agent-call-guard.ts';
import { readConfig } from '../config-store.ts';
import type { ChatProjection } from '../projection-maps.ts';
import { INTERACTIVE_REPO_TOOL_NAMES } from '../../planner-protocol/repo-search.ts';
import {
  RepoAgentRunIdSchema,
  RepoAgentRunRequestSchema,
  isTerminalStatus,
  repoAgentStateToResult,
} from '../../repo-agent/run-schemas.ts';
import {
  RepoAgentDecideRequestSchema,
  RepoAgentStartRequestSchema,
} from '../../repo-agent/api-schemas.ts';
import { ServerModelLockAdapter } from '../repo-agent-lock-adapter.ts';
import { ModelRequestTargetError, previewModelRequestTarget } from '../server-ops.ts';
import {
  createRepoSearchAdmissionRecord,
  upsertRepoSearchAdmission,
} from '../repo-search-admissions.ts';
import type { RepoSearchRouteRequest } from '../route-request-normalizers.ts';
import type { ModelQueueTimeout, ServerContext } from '../server-types.ts';
import { SseResponseWriter } from '../sse-response-writer.ts';
import { streamSessionBoundary } from './repo-search.ts';
import type { RouteEndpoint, RouteMatch } from '../route-table.ts';
import type { RepoAgentApprovalDelivery, RepoAgentSession } from '../repo-agent-sessions.ts';
import type { RepoSearchAdmissionRecord } from '../repo-search-admissions.ts';
import { APPROVAL_MODE_ERROR, OPERATION_STREAM_EVENTS, type ApprovalMode, type ReasoningEffort } from '@siftkit/contracts';
import type { RepoSearchExecutionRequest, RepoSearchMockCommandResult } from '../../repo-search/types.ts';
import type { MockPlannerResponseInput } from '../../planner-protocol/mock-response.ts';
import type { ChatRunRecorder } from '../chat-run-recorder.ts';
import type { QuestionGate } from '../../repo-search/engine/question-gate.ts';
import type { SubmissionGate } from '../../repo-search/engine/submission-gate.ts';
import { requireChatRunRecorder } from './chat-session-operation-endpoint.ts';
import type { ChatMessageQueue } from '../chat-message-queue.ts';
import type { RepositoryAccess } from '../orchestrator-runs.ts';

export class RepoAgentStartEndpoint implements RouteEndpoint {
  async handle(ctx: ServerContext, req: IncomingMessage, res: ServerResponse, _match: RouteMatch): Promise<void> {
    let parsedBody: JsonObject;
    try {
      parsedBody = parseJsonBody(await readBody(req));
    } catch (error) {
      sendBodyReadError(res, toError(error), { error: 'Expected valid JSON object.' });
      return;
    }
    if (rejectNestedAgentSelfCall(ctx, req, res, 'repo-search')) {
      return;
    }
    const parsedRequest = RepoAgentStartRequestSchema.safeParse(parsedBody);
    if (!parsedRequest.success) {
      const approvalIssue = parsedRequest.error.issues.some((issue) => issue.path[0] === 'approval');
      sendJson(res, 400, {
        error: approvalIssue
          ? APPROVAL_MODE_ERROR
          : 'Invalid repo-agent request.',
      });
      return;
    }
    const input = parsedRequest.data;
    try {
      previewModelRequestTarget(ctx, { presetId: 'repo-agent', model: input.model ?? null });
    } catch (error) {
      if (!(error instanceof ModelRequestTargetError)) throw error;
      sendJson(res, 400, { error: error.message });
      return;
    }
    const { session } = startRepoWorkerRun(ctx, {
      projection: undefined,
      statusUpdates: false,
      taskKind: 'repo-agent',
      repositoryAccess: 'exclusive',
      presetId: 'repo-agent',
      reasoningEffortOverride: null,
      prompt: input.prompt, repoRoot: input.repoRoot,
      approvalMode: input.approval,
      approvalDelivery: input.approval === 'interactive' ? 'progress' : 'boundary',
      model: input.model, maxTurns: input.maxTurns, logFile: input.logFile,
      images: input.images, promptPrefix: input.promptPrefix,
      // A standalone run has no chat session to read a toggle from, so the web tool policy
      // falls back to the configured default.
      webToolsEnabled: undefined,
      allowedTools: [...INTERACTIVE_REPO_TOOL_NAMES],
      availableModels: input.availableModels,
      mockResponses: input.mockResponses, mockCommandResults: input.mockCommandResults,
    });
    await streamSessionBoundary(session, req, res, 0);
  }
}

export type StartRepoWorkerRunInput = {
  projection: ChatProjection;
  requestId?: string;
  /** A run ID the caller already reserved (orchestrator children); standalone runs get a fresh one. */
  runId?: string;
  /** repo-search workers get the read-only loop; everything else runs as a repo-agent. */
  taskKind: 'repo-agent' | 'repo-search';
  /** Repository ownership to take before the model; null only when the caller's task already owns it. */
  repositoryAccess: RepositoryAccess | null;
  /** The operation preset the engine resolves its prompt from; chat runs pass their admitted one. */
  presetId: string;
  prompt: string;
  repoRoot: string | undefined;
  approvalMode: ApprovalMode;
  approvalDelivery: RepoAgentApprovalDelivery;
  model?: string | null;
  modelPresetId?: string | null;
  /** Chat runs pass their session's override; null keeps the model preset's own effort. */
  reasoningEffortOverride: ReasoningEffort | null;
  maxTurns?: number;
  logFile?: string;
  images?: string[];
  promptPrefix?: string;
  /** Explicit per-run web intent; `undefined` defers to `WebSearch.EnabledDefault`. */
  webToolsEnabled: boolean | undefined;
  allowedTools: string[];
  /** Chat-launched runs pass the session's replayed conversation; standalone callers omit it. */
  history?: RepoSearchExecutionRequest['history'];
  availableModels?: string[];
  mockResponses?: MockPlannerResponseInput[];
  mockCommandResults?: Record<string, RepoSearchMockCommandResult>;
  /** Chat-launched runs consume their session's queue; queued images are admitted against the run's admitted model. */
  queue?: { owner: ChatMessageQueue; sessionId: string; forceId?: string };
  /** Durable chat evidence writer; supplied by Web operations, absent for standalone runs. */
  evidenceRecorder?: ChatRunRecorder;
  /** The Web run's question channel; supplied with the recorder, absent for standalone runs. */
  questionGate?: QuestionGate;
  /** Model queue deadline; Web runs wait until admitted, standalone runs omit it for the server default. */
  modelQueueTimeout?: ModelQueueTimeout;
  /** An orchestrator child's checks, run by code on every finish before the run accepts it. */
  submissionGate?: SubmissionGate;
  /** The run was started from the dashboard, so someone can read its status updates. */
  statusUpdates: boolean;
};

/** The one server-side worker start: run-store record, session, model routing, and repository ownership. */
export function startRepoWorkerRun(ctx: ServerContext, input: StartRepoWorkerRunInput): {
  runId: string;
  session: RepoAgentSession;
  admission: RepoSearchAdmissionRecord;
} {
  const repoSearchRequest: RepoSearchRouteRequest = {
    prompt: input.prompt,
    repoRoot: input.repoRoot ?? process.cwd(),
    model: input.model ?? null,
    ...(input.maxTurns === undefined ? {} : { maxTurns: input.maxTurns }),
    images: input.images ?? [],
  };
  const admission = createRepoSearchAdmissionRecord(repoSearchRequest, readConfig(ctx.configPath));
  if (input.requestId) admission.requestId = input.requestId;
  upsertRepoSearchAdmission(admission);
  const runId = input.runId ?? randomUUID();
  input.evidenceRecorder?.bindEngine({ requestId: admission.requestId, repoAgentSessionId: runId });
  ctx.repoAgentRunStore.create(RepoAgentRunRequestSchema.parse({
    runId,
    task: repoSearchRequest.prompt,
    repoRoot: admission.repoRoot,
    approval: input.approvalMode,
    ...(repoSearchRequest.model === null ? {} : { model: repoSearchRequest.model }),
    ...(input.logFile === undefined ? {} : { logFile: input.logFile }),
    images: repoSearchRequest.images,
  }));
  const session = ctx.repoAgentSessions.start({
    projection: input.projection,
    runId,
    requestId: admission.requestId,
    admission,
    approvalMode: input.approvalMode,
    approvalDelivery: input.approvalDelivery,
    locks: new ServerModelLockAdapter(ctx, input.taskKind === 'repo-search' ? 'repo_search' : 'repo_agent', input.modelQueueTimeout,
      { presetId: input.presetId, model: repoSearchRequest.model, modelPresetId: input.modelPresetId, ...reasoningEffortIntent(input.reasoningEffortOverride) }),
    repository: input.repositoryAccess === null ? null
      : { gate: ctx.orchestratorRuns.repositoryGate, repoRoot: admission.repoRoot, access: input.repositoryAccess },
    approvalGates: ctx.approvalGates,
    engineRequest: {
      presetId: input.presetId,
      taskKind: input.taskKind,
      prompt: repoSearchRequest.prompt,
      requestId: admission.requestId,
      startedAtUtc: admission.startedAtUtc,
      additionalPromptPrefix: input.promptPrefix,
      repoRoot: admission.repoRoot,
      statusBackendUrl: `${ctx.getServiceBaseUrl()}/status`,
      allowedTools: input.allowedTools,
      ...(input.webToolsEnabled === undefined ? {} : { webToolsEnabled: input.webToolsEnabled }),
      maxTurns: input.maxTurns,
      logFile: input.logFile,
      availableModels: input.availableModels,
      mockResponses: input.mockResponses,
      mockCommandResults: input.mockCommandResults,
      ...(input.history === undefined ? {} : { history: input.history }),
      ...(input.evidenceRecorder === undefined ? {} : { evidenceRecorder: input.evidenceRecorder }),
      ...(input.questionGate === undefined ? {} : { questionGate: input.questionGate }),
      ...(input.submissionGate === undefined ? {} : { submissionGate: input.submissionGate }),
      statusUpdates: input.statusUpdates,
      initialUserImages: repoSearchRequest.images.length > 0 ? repoSearchRequest.images : undefined,
      ...(input.queue
        ? {
          queueDelivery: input.queue.owner.createDelivery({
            recorder: requireChatRunRecorder({ recorder: input.evidenceRecorder ?? null }),
            sessionId: input.queue.sessionId,
            requestId: admission.requestId,
            operationKind: 'repo-agent',
            forceId: input.queue.forceId,
          }),
        }
        : {}),
    },
  });
  return { runId, session, admission };
}

export class RepoAgentDecideEndpoint implements RouteEndpoint {
  async handle(ctx: ServerContext, req: IncomingMessage, res: ServerResponse, _match: RouteMatch): Promise<void> {
    let parsedBody: JsonObject;
    try {
      parsedBody = parseJsonBody(await readBody(req));
    } catch (error) {
      sendBodyReadError(res, toError(error), { error: 'Expected valid JSON object.' });
      return;
    }
    const parsed = RepoAgentDecideRequestSchema.safeParse(parsedBody);
    if (!parsed.success) {
      sendJson(res, 400, { error: 'Expected runId, decision (approve|deny|abort), and a reason for deny.' });
      return;
    }
    const { runId } = parsed.data;
    const session = ctx.repoAgentSessions.get(runId);
    if (session) {
      const state = session.getState();
      if (isTerminalStatus(state.status)) {
        const writer = new SseResponseWriter(req, res);
        writer.open();
        writer.writeEvent(OPERATION_STREAM_EVENTS.result, repoAgentStateToResult(state));
        writer.end();
        return;
      }
      const observedRevision = session.currentRevision();
      if (!session.submitDecision(parsed.data)) {
        const payload = recordServerError(
          req,
          409,
          new Error(`Run ${runId} has no pending approval.`),
          { taskKind: 'repo-search' },
        );
        sendJson(res, 409, payload);
        return;
      }
      await streamSessionBoundary(session, req, res, observedRevision);
      return;
    }
    try {
      if (!ctx.repoAgentRunStore.hasRun(runId)) {
        sendJson(res, 404, { error: `Unknown repo-agent run ${runId}.` });
        return;
      }
      const state = ctx.repoAgentRunStore.reconcile(runId);
      const finalState = isTerminalStatus(state.status)
        ? state
        : ctx.repoAgentRunStore.markNotResumable(runId);
      const writer = new SseResponseWriter(req, res);
      writer.open();
      writer.writeEvent(OPERATION_STREAM_EVENTS.result, repoAgentStateToResult(finalState));
      writer.end();
    } catch (error) {
      sendServerErrorJson(req, res, 500, error, { taskKind: 'repo-search', requestId: runId });
    }
  }
}

export class RepoAgentStatusEndpoint implements RouteEndpoint {
  async handle(
    _ctx: ServerContext,
    req: IncomingMessage,
    res: ServerResponse,
    _match: RouteMatch,
  ): Promise<void> {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const parsedRunId = RepoAgentRunIdSchema.safeParse(parsedUrl.searchParams.get('runId'));
    if (!parsedRunId.success) {
      sendJson(res, 400, { error: 'Expected a valid repo-agent runId.' });
      return;
    }
    const runId = parsedRunId.data;
    const session = _ctx.repoAgentSessions.get(runId);
    if (session) {
      sendJson(res, 200, session.getState());
      return;
    }
    try {
      if (!_ctx.repoAgentRunStore.hasRun(runId)) {
        sendJson(res, 404, { error: `Unknown repo-agent run ${runId}.` });
        return;
      }
      sendJson(res, 200, _ctx.repoAgentRunStore.reconcile(runId));
    } catch (error) {
      sendServerErrorJson(req, res, 500, error, { taskKind: 'repo-agent', requestId: runId });
    }
  }
}
