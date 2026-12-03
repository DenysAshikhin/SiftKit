import { randomUUID } from 'node:crypto';
import {
  ActiveStatusRunSchema,
  ChatOperationProjection,
  ChatQuestionAnswerResponseSchema,
  ChatRepoAgentApprovalModeResponseSchema,
  ChatRepoAgentDecideResponseSchema,
  ChatSessionBusyResponseSchema,
  ChatSessionResponseSchema,
  ChatSessionsResponseSchema,
  ChatStreamReader,
  InferenceRuntimeStatusSchema,
  ServerModelPresetsConfigSchema,
  SkillListResponseSchema,
  SkillNameSchema,
  StopChatOperationResponseSchema,
  type ApprovalMode,
  type ChatMessageStreamRequest,
  type ChatProjectionDelivery,
  type ChatQuestionAnswerRequest,
  type ChatQuestionAnswerResponse,
  type ChatRepoAgentApprovalModeResponse,
  type ChatRepoAgentDecideResponse,
  type ChatRepoAgentStreamRequest,
  type ChatRepoStreamRequest,
  type ChatSession,
  type ChatSessionBusyResponse,
  type ChatSessionResponse,
  type ChatSessionSummary,
  type ChatSessionUpdateRequest,
  type ModelRuntimePreset,
  type ReasoningEffort,
  type RepoAgentDecision,
  type SkillSummary,
  type StopChatOperationResponse,
} from '@siftkit/contracts';
import { httpClient, type HttpMethod } from '../../lib/http-client.ts';
import { JsonValueSchema, type JsonValue } from '../../lib/json-types.ts';
import { parseJsonValueText } from '../../lib/json.ts';
import { z } from '../../lib/zod.ts';

/** Builtin preset ids map 1:1 to the interactive modes; the server derives session mode from `presetId`. */
const MODE_ROUTES = {
  agent: { presetId: 'repo-agent', streamPath: 'repo-agent/stream' },
  chat: { presetId: 'chat', streamPath: 'messages/stream' },
  plan: { presetId: 'plan', streamPath: 'plan/stream' },
  search: { presetId: 'repo-search', streamPath: 'repo-search/stream' },
} as const;

export type InteractiveMode = keyof typeof MODE_ROUTES;
const INTERACTIVE_MODES = ['agent', 'chat', 'plan', 'search'] as const satisfies readonly InteractiveMode[];

export function streamPathForMode(mode: InteractiveMode): (typeof MODE_ROUTES)[InteractiveMode]['streamPath'] {
  return MODE_ROUTES[mode].streamPath;
}

export function presetIdForMode(mode: InteractiveMode): (typeof MODE_ROUTES)[InteractiveMode]['presetId'] {
  return MODE_ROUTES[mode].presetId;
}

/** A custom preset id falls back to the server-derived mode. */
export function modeForSession(session: Pick<ChatSession, 'presetId' | 'mode'>): InteractiveMode {
  const builtin = INTERACTIVE_MODES.find((mode) => MODE_ROUTES[mode].presetId === session.presetId);
  if (builtin) return builtin;
  if (session.mode === 'plan') return 'plan';
  return session.mode === 'repo-search' ? 'search' : 'chat';
}

export type SendRequest = {
  mode: InteractiveMode;
  content: string;
  skill?: z.infer<typeof SkillNameSchema>;
  approval: ApprovalMode;
  maxTurns?: number;
  repoRoot: string;
};

const ModelPresetsConfigSchema = z.object({ Server: z.object({ ModelPresets: ServerModelPresetsConfigSchema }) });
const StatusSliceSchema = z.object({ running: z.boolean(), status: z.string(), activeRuns: z.array(ActiveStatusRunSchema) });
const InferenceSliceSchema = InferenceRuntimeStatusSchema.pick({
  activePresetLabel: true, backend: true, processState: true, modelState: true, model: true, error: true,
});
export type InteractiveServerStatus = z.infer<typeof StatusSliceSchema> & { inference: z.infer<typeof InferenceSliceSchema> | null };

const ErrorBodySchema = z.object({ error: z.string() });
const DeleteSessionResponseSchema = z.object({ ok: z.literal(true), deleted: z.literal(true), id: z.string() });

export class ChatClientHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'ChatClientHttpError';
  }
}

/** Another client is running an operation on the session. */
export class ChatSessionBusyError extends ChatClientHttpError {
  constructor(response: ChatSessionBusyResponse) {
    super(409, response.error);
    this.name = 'ChatSessionBusyError';
  }
}

function toHttpError(status: number, body: JsonValue): ChatClientHttpError {
  const busy = ChatSessionBusyResponseSchema.safeParse(body);
  if (status === 409 && busy.success) return new ChatSessionBusyError(busy.data);
  const error = ErrorBodySchema.safeParse(body);
  return new ChatClientHttpError(status, error.success ? error.data.error : `Request failed (${status}).`);
}

/** A non-JSON error body (proxy HTML, empty) still yields an error carrying the status. */
function parseErrorBody(text: string): JsonValue {
  try {
    return parseJsonValueText(text);
  } catch {
    return null;
  }
}

function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}

/** Typed client for the status server's chat session API; streams yield committed projection deliveries. */
export class SessionClient {
  private readonly baseUrl: string;
  private operationId: string | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  /** The operation the current `send`/`attach` stream follows, or null when none is open. */
  get activeOperationId(): string | null {
    return this.operationId;
  }

  async listSessions(): Promise<ChatSessionSummary[]> {
    return (await this.request('GET', '/dashboard/chat/sessions', ChatSessionsResponseSchema)).sessions;
  }

  /** The server's create handler ignores the caller's cwd, so the repo root is set by a follow-up update. */
  /** A null `reasoningEffortOverride` thinks at the model preset's own level. */
  async createSession(planRepoRoot: string, mode: InteractiveMode, reasoningEffortOverride: ReasoningEffort | null): Promise<ChatSessionResponse> {
    const created = await this.request('POST', '/dashboard/chat/sessions', ChatSessionResponseSchema,
      { title: 'New Session', presetId: presetIdForMode(mode) });
    return await this.updateSession(created.session.id, { planRepoRoot, reasoningEffortOverride });
  }

  getSession(id: string): Promise<ChatSessionResponse> {
    return this.request('GET', sessionPath(id), ChatSessionResponseSchema);
  }

  updateSession(id: string, update: ChatSessionUpdateRequest): Promise<ChatSessionResponse> {
    return this.request('PUT', sessionPath(id), ChatSessionResponseSchema, update);
  }

  async deleteSession(id: string): Promise<void> {
    await this.request('DELETE', sessionPath(id), DeleteSessionResponseSchema);
  }

  condense(id: string): Promise<ChatSessionResponse> {
    return this.request('POST', `${sessionPath(id)}/condense`, ChatSessionResponseSchema, {});
  }

  async *send(sessionId: string, request: SendRequest, signal: AbortSignal): AsyncGenerator<ChatProjectionDelivery> {
    const identity = { submissionId: randomUUID(), operationId: randomUUID() };
    const common = { ...identity, content: request.content, skill: request.skill, maxTurns: request.maxTurns };
    const body = request.mode === 'agent'
      ? { ...common, repoRoot: request.repoRoot, approval: request.approval } satisfies ChatRepoAgentStreamRequest
      : request.mode === 'chat'
        ? common satisfies ChatMessageStreamRequest
        : { ...common, repoRoot: request.repoRoot } satisfies ChatRepoStreamRequest;
    this.operationId = identity.operationId;
    try {
      const response = await fetch(`${this.baseUrl}${sessionPath(sessionId)}/${streamPathForMode(request.mode)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
      });
      yield* this.readStream(sessionId, response);
    } finally {
      this.operationId = null;
    }
  }

  /** Latches onto the session's running operation; ends at once when the session is idle (404). */
  async *attach(sessionId: string, signal: AbortSignal): AsyncGenerator<ChatProjectionDelivery> {
    try {
      const response = await fetch(`${this.baseUrl}${sessionPath(sessionId)}/operation/stream`, { signal });
      if (response.status === 404) return;
      yield* this.readStream(sessionId, response);
    } finally {
      this.operationId = null;
    }
  }

  stop(sessionId: string, operationId: string): Promise<StopChatOperationResponse> {
    return this.request('POST', `${sessionPath(sessionId)}/stop`, StopChatOperationResponseSchema, { operationId });
  }

  /** Stops the operation the open stream follows. */
  async stopActive(sessionId: string): Promise<StopChatOperationResponse> {
    if (this.operationId === null) throw new Error('No active run to stop.');
    return await this.stop(sessionId, this.operationId);
  }

  decide(sessionId: string, decision: RepoAgentDecision): Promise<ChatRepoAgentDecideResponse> {
    return this.request('POST', `${sessionPath(sessionId)}/repo-agent/decide`, ChatRepoAgentDecideResponseSchema, decision);
  }

  setApprovalMode(sessionId: string, approval: ApprovalMode): Promise<ChatRepoAgentApprovalModeResponse> {
    return this.request('POST', `${sessionPath(sessionId)}/repo-agent/approval-mode`, ChatRepoAgentApprovalModeResponseSchema, { approval });
  }

  answerQuestion(sessionId: string, request: ChatQuestionAnswerRequest): Promise<ChatQuestionAnswerResponse> {
    return this.request('POST', `${sessionPath(sessionId)}/question`, ChatQuestionAnswerResponseSchema, request);
  }

  /** `skip_ready` reads the stored config without waiting for the engine to come up. */
  async listModelPresets(): Promise<ModelRuntimePreset[]> {
    return (await this.request('GET', '/config?skip_ready=1', ModelPresetsConfigSchema)).Server.ModelPresets.Presets;
  }

  async listSkills(): Promise<SkillSummary[]> {
    return (await this.request('GET', '/dashboard/skills', SkillListResponseSchema)).skills;
  }

  async readStatus(): Promise<InteractiveServerStatus> {
    const [status, inference] = await Promise.all([
      this.request('GET', '/status', StatusSliceSchema),
      this.readInference(),
    ]);
    return { ...status, inference };
  }

  /** 503 means the server runs without an inference coordinator; any other failure stays loud. */
  private async readInference(): Promise<InteractiveServerStatus['inference']> {
    try {
      return await this.request('GET', '/runtime/inference', InferenceSliceSchema);
    } catch (error) {
      if (error instanceof ChatClientHttpError && error.status === 503) return null;
      throw error;
    }
  }

  private async request<T>(method: HttpMethod, path: string, schema: z.ZodType<T>, body?: object): Promise<T> {
    const response = await httpClient.requestJsonFull({
      url: `${this.baseUrl}${path}`, method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, JsonValueSchema);
    if (!isOk(response.statusCode)) throw toHttpError(response.statusCode, response.body);
    return schema.parse(response.body);
  }

  /** Uses global fetch: `httpClient.fetch` buffers the whole body, which would hold every delivery until the run ends. */
  private async *readStream(sessionId: string, response: Response): AsyncGenerator<ChatProjectionDelivery> {
    if (!isOk(response.status)) throw toHttpError(response.status, parseErrorBody(await response.text()));
    if (!response.body) throw new Error('Chat stream response body was empty.');
    const projection = new ChatOperationProjection(sessionId);
    for await (const event of new ChatStreamReader(response.body.getReader()).events()) {
      if (event.kind !== 'projection') continue;
      const delivery = projection.acceptFrame(event.frame);
      if (delivery === null) continue;
      // Stop takes the client lease key; `snapshot.operationId` is the server-minted journal id.
      if (delivery.kind === 'view' && delivery.snapshot.controlOperationId !== null) this.operationId = delivery.snapshot.controlOperationId;
      yield delivery;
    }
  }
}

function sessionPath(id: string): string {
  return `/dashboard/chat/sessions/${encodeURIComponent(id)}`;
}
