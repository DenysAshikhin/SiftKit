import { randomUUID } from 'node:crypto';
import { basename, dirname, join, parse, resolve } from 'node:path';
import {
  ImageMetadataSchema,
  ModelRuntimePresetSchema,
  ChatRepoAgentApprovalMessageSchema,
  ChatTranscriptMessageKindSchema,
  ChatTranscriptRoleSchema,
  PersistedChatTranscriptMessageSchema,
  ChatToolExecutionStateSchema,
  ToolCallStatusSchema,
  type ChatToolExecutionState,
  ToolActivityKindSchema,
  ToolActivitySubjectSchema,
  ChatSessionSchema,
  ChatRunTerminalCauseSchema,
  InferenceThroughputSchema,
  ActiveChatOperationSchema,
  ORCHESTRATOR_TERMINAL_PHASES,
} from '@siftkit/contracts';
import type { ActiveChatOperation, ChatSessionOperationKind, ChatTurnTokenRecord, ImageMetadata, PersistedChatTranscriptMessage } from '@siftkit/contracts';
import { z } from '../lib/zod.ts';
import type { ModelRuntimePreset } from '../config/types.ts';
import { normalizeModelRuntimePresetRecord } from '../config/normalization.ts';
import {
  toNullableNonNegativeInteger,
  toNullableNonNegativeNumber,
} from '../lib/telemetry-metrics.ts';
import { getRuntimeRootDatabase } from './runtime-db.ts';
import type { RuntimeDatabase } from './database-handle.ts';
import { ChatJournalStore } from './chat-journal.ts';
import { chatMetadataKey } from './chat-metadata-keys.ts';
import { CHAT_MESSAGES_COLUMNS } from './runtime-schema.ts';
import { recordChatHistoryRevision, removeChatImageEvidence, resolveOriginalChatImageIndex } from './chat-history-revisions.ts';
import { parseImageDataUrls } from '../llm-protocol/image-attachments.ts';
import { parseJsonValueText } from '../lib/json.ts';

export type ChatSessionMode = 'chat' | 'plan' | 'repo-search';
export type ChatMessageRole = PersistedChatTranscriptMessage['role'];
export type ChatMessageKind = PersistedChatTranscriptMessage['kind'];
export type ChatGroundingStatus = NonNullable<PersistedChatTranscriptMessage['groundingStatus']>;

export class ChatMessageImageNotFoundError extends Error {
  constructor() {
    super('Image not found.');
    this.name = 'ChatMessageImageNotFoundError';
  }
}

export type ChatMessage = PersistedChatTranscriptMessage;

export const StoredChatSessionSchema = ChatSessionSchema.pick({
  projectionEnabled: true,
  projectionStrengthOverride: true,
  id: true, title: true, modelPresetId: true, modelPresetOverrideId: true, reasoningEffortOverride: true, thinkingEnabled: true, webSearchEnabled: true, screenMessages: true,
  presetId: true, mode: true, planRepoRoot: true, orchestratorRunId: true, promptContext: true,
  createdAtUtc: true, updatedAtUtc: true, messages: true,
}).extend({
  /** Full request-shaping preset captured when the session was created. */
  modelPreset: ModelRuntimePresetSchema,
});
export type ChatSession = z.infer<typeof StoredChatSessionSchema>;

export const StoredChatSessionSummarySchema = StoredChatSessionSchema
  .omit({ messages: true, promptContext: true })
  .extend({ lastToolCallExitCode: z.number().int().nullable() });
export type StoredChatSessionSummary = z.infer<typeof StoredChatSessionSummarySchema>;

const SessionIdRowSchema = z.object({ id: z.string().nullable() });

const SessionRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  model_preset_id: z.string().trim().min(1),
  model_preset_json: z.string().nullable(),
  model_preset_override_id: StoredChatSessionSchema.shape.modelPresetOverrideId,
  reasoning_effort_override: StoredChatSessionSchema.shape.reasoningEffortOverride,
  thinking_enabled: z.number(),
  projection_enabled: z.union([z.literal(0), z.literal(1)]),
  projection_strength_override: StoredChatSessionSchema.shape.projectionStrengthOverride.unwrap(),
  web_search_enabled: z.number(),
  screen_messages: z.number(),
  preset_id: z.string().nullable(),
  mode: z.string(),
  plan_repo_root: z.string(),
  orchestrator_run_id: z.string().nullable(),
  created_at_utc: z.string(),
  updated_at_utc: z.string(),
});

const SessionSummaryRowSchema = SessionRowSchema.extend({ last_tool_call_exit_code: z.number().int().nullable() });

const SESSION_SELECT_COLUMNS = `id, title, model_preset_id, model_preset_json, model_preset_override_id, reasoning_effort_override, thinking_enabled,
      projection_enabled, projection_strength_override, web_search_enabled, screen_messages, preset_id, mode, plan_repo_root, orchestrator_run_id, created_at_utc, updated_at_utc`;

const MessageRowSchema = z.object({
  id: z.string(),
  role: z.string(),
  kind: z.string(),
  content: z.string(),
  input_tokens_estimate: z.number(),
  output_tokens_estimate: z.number(),
  thinking_tokens: z.number(),
  input_tokens_estimated: z.number(),
  output_tokens_estimated: z.number(),
  thinking_tokens_estimated: z.number(),
  prompt_cache_tokens: z.number().nullable(),
  prompt_eval_tokens: z.number().nullable(),
  prompt_tokens_per_second: z.number().nullable(),
  output_tokens_per_second: z.number().nullable(),
  request_duration_ms: z.number().nullable(),
  prompt_eval_duration_ms: z.number().nullable(),
  generation_duration_ms: z.number().nullable(),
  request_started_at_utc: z.string().nullable(),
  thinking_started_at_utc: z.string().nullable(),
  thinking_ended_at_utc: z.string().nullable(),
  answer_started_at_utc: z.string().nullable(),
  answer_ended_at_utc: z.string().nullable(),
  speculative_accepted_tokens: z.number().nullable(),
  speculative_generated_tokens: z.number().nullable(),
  throughput_json: z.string().nullable(),
  thinking_content: z.string().nullable(),
  tool_call_command: z.string().nullable(),
  tool_call_activity_kind: z.string().nullable(),
  tool_call_activity_subject_kind: z.string().nullable(),
  tool_call_activity_subject_value: z.string().nullable(),
  tool_call_turn: z.number().nullable(),
  tool_call_max_turns: z.number().nullable(),
  tool_call_exit_code: z.number().nullable(),
  tool_call_prompt_token_count: z.number().nullable(),
  tool_call_output_snippet: z.string().nullable(),
  tool_call_output: z.string().nullable(),
  tool_call_status: z.string().nullable(),
  tool_call_execution_state: z.string().nullable(),
  approval_decision: z.string().nullable(),
  approval_tool_name: z.string().nullable(),
  approval_command: z.string().nullable(),
  approval_reason: z.string().nullable(),
  created_at_utc: z.string(),
  source_run_id: z.string().nullable(),
  source_request_id: z.string().nullable().optional(),
  compressed_into_summary: z.number(),
  grounding_status: z.string().nullable(),
  images: z.string().nullable(),
  image_meta: z.string().nullable(),
  removed_image_count: z.number().nullable(),
  position: z.number(),
});
type MessageRow = z.infer<typeof MessageRowSchema>;

const MessageImageRowSchema = z.object({
  id: z.string(),
  images: z.string().nullable(),
  image_meta: z.string().nullable(),
});
type MessageImageRow = z.infer<typeof MessageImageRowSchema>;

const MessageImageRemovalRowSchema = MessageImageRowSchema.extend({
  removed_image_count: z.number().nullable(),
});

function parseSessionId(targetPath: string): string | null {
  const raw = String(targetPath || '').trim();
  if (!raw) {
    return null;
  }
  const base = basename(raw);
  const match = /^session_(.+)\.json$/iu.exec(base);
  if (match && match[1] && match[1].trim()) {
    return match[1].trim();
  }
  if (raw.startsWith('db://session/')) {
    return raw.replace('db://session/', '').trim() || null;
  }
  return null;
}

function normalizeMode(value: string | null | undefined): ChatSessionMode {
  return value === 'plan' || value === 'repo-search' ? value : 'chat';
}

function requirePresetId(value: string | null | undefined): string {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!normalized) {
    throw new Error('Chat session presetId is required.');
  }
  return normalized;
}

function requireModelPresetId(value: string): string {
  const modelPresetId = value.trim();
  if (!modelPresetId) {
    throw new Error('Chat session modelPresetId is required.');
  }
  return modelPresetId;
}

/**
 * A snapshot is stored preset JSON, read through the config's preset normalization: a field a schema
 * upgrade added must already be in the row (the upgrade fills it), and a removed field fails loudly.
 */
function parseModelPresetSnapshot(sessionId: string, modelPresetId: string, raw: string | null): ModelRuntimePreset {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Chat session ${sessionId} has no model preset snapshot; re-create the session.`);
  }
  return normalizeModelRuntimePresetRecord(parseJsonValueText(raw), modelPresetId, modelPresetId);
}

function normalizeGroundingStatus(value: string | null | undefined): ChatGroundingStatus | null {
  if (value === 'ungrounded' || value === 'snippet_only' || value === 'fetched') {
    return value;
  }
  return null;
}

function mapMessageRow(row: MessageRow): ChatMessage {
  const kind = ChatTranscriptMessageKindSchema.parse(row.kind);
  return PersistedChatTranscriptMessageSchema.parse({
    id: row.id,
    role: ChatTranscriptRoleSchema.parse(row.role),
    kind,
    content: row.content,
    inputTokensEstimate: row.input_tokens_estimate,
    outputTokensEstimate: row.output_tokens_estimate,
    thinkingTokens: row.thinking_tokens,
    inputTokensEstimated: row.input_tokens_estimated === 1,
    outputTokensEstimated: row.output_tokens_estimated === 1,
    thinkingTokensEstimated: row.thinking_tokens_estimated === 1,
    promptCacheTokens: row.prompt_cache_tokens,
    promptEvalTokens: row.prompt_eval_tokens,
    promptTokensPerSecond: row.prompt_tokens_per_second,
    generationTokensPerSecond: row.output_tokens_per_second,
    requestDurationMs: row.request_duration_ms,
    promptEvalDurationMs: row.prompt_eval_duration_ms,
    generationDurationMs: row.generation_duration_ms,
    requestStartedAtUtc: row.request_started_at_utc,
    thinkingStartedAtUtc: row.thinking_started_at_utc,
    thinkingEndedAtUtc: row.thinking_ended_at_utc,
    answerStartedAtUtc: row.answer_started_at_utc,
    answerEndedAtUtc: row.answer_ended_at_utc,
    speculativeAcceptedTokens: row.speculative_accepted_tokens,
    speculativeGeneratedTokens: row.speculative_generated_tokens,
    throughput: row.throughput_json === null ? null : InferenceThroughputSchema.parse(parseJsonValueText(row.throughput_json)),
    thinkingContent: row.thinking_content,
    toolCallCommand: row.tool_call_command,
    toolCallActivityKind: kind === 'assistant_tool_call'
      ? ToolActivityKindSchema.parse(row.tool_call_activity_kind)
      : undefined,
    toolCallActivitySubject: kind === 'assistant_tool_call'
      ? ToolActivitySubjectSchema.parse(
        row.tool_call_activity_subject_kind === 'none'
          ? { kind: row.tool_call_activity_subject_kind }
          : {
              kind: row.tool_call_activity_subject_kind,
              value: row.tool_call_activity_subject_value,
            },
      )
      : undefined,
    toolCallTurn: row.tool_call_turn,
    toolCallMaxTurns: row.tool_call_max_turns,
    toolCallExitCode: row.tool_call_exit_code,
    toolCallPromptTokenCount: row.tool_call_prompt_token_count,
    toolCallOutputSnippet: row.tool_call_output_snippet,
    toolCallOutput: row.tool_call_output,
    toolCallStatus: kind === 'assistant_tool_call'
      ? ToolCallStatusSchema.parse(row.tool_call_status)
      : undefined,
    toolCallExecutionState: kind === 'assistant_tool_call'
      ? readToolExecutionState(row)
      : undefined,
    approvalDecision: kind === 'repo_agent_approval'
      ? ChatRepoAgentApprovalMessageSchema.shape.approvalDecision.parse(row.approval_decision)
      : undefined,
    approvalToolName: kind === 'repo_agent_approval'
      ? ChatRepoAgentApprovalMessageSchema.shape.approvalToolName.parse(row.approval_tool_name)
      : undefined,
    approvalCommand: kind === 'repo_agent_approval'
      ? ChatRepoAgentApprovalMessageSchema.shape.approvalCommand.parse(row.approval_command)
      : undefined,
    approvalReason: kind === 'repo_agent_approval'
      ? ChatRepoAgentApprovalMessageSchema.shape.approvalReason.parse(row.approval_reason)
      : undefined,
    createdAtUtc: row.created_at_utc,
    sourceRunId: row.source_run_id,
    ...(row.source_request_id ? { sourceRequestId: row.source_request_id } : {}),
    compressedIntoSummary: row.compressed_into_summary === 1,
    groundingStatus: normalizeGroundingStatus(row.grounding_status),
    images: row.images === null ? [] : parseImageDataUrls(parseJsonValueText(row.images)),
    imageMeta: row.image_meta === null
      ? []
      : z.array(ImageMetadataSchema).parse(parseJsonValueText(row.image_meta)),
    removedImageCount: row.removed_image_count ?? 0,
  });
}

/** Every tool row carries its execution state: the 69 -> 70 upgrade backfilled pre-journal rows. */
function readToolExecutionState(row: MessageRow): ChatToolExecutionState {
  if (row.tool_call_execution_state === null) {
    throw new Error(`Chat tool row ${row.id} has no recorded execution state.`);
  }
  return ChatToolExecutionStateSchema.parse(row.tool_call_execution_state);
}

function toNullableInteger(value: number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

export function estimateTokenCount(value: string): number {
  if (!value.trim()) {
    return 0;
  }
  return Math.max(1, Math.ceil(value.length / 4));
}

export function getChatSessionsRoot(runtimeRoot: string): string {
  return join(runtimeRoot, 'chat', 'sessions');
}

export function listChatSessionPaths(runtimeRoot: string): string[] {
  const database = getRuntimeRootDatabase(runtimeRoot);
  const rows = z.array(SessionIdRowSchema).parse(
    database.prepare('SELECT id FROM chat_sessions ORDER BY updated_at_utc DESC').all(),
  );
  return rows
    .map((row) => (typeof row.id === 'string' ? row.id.trim() : ''))
    .filter((id) => id.length > 0)
    .map((id) => getChatSessionPath(runtimeRoot, id));
}

/** Every transcript column, shared by the session reader and the per-run projection reader. */
const CHAT_MESSAGE_SELECT_COLUMNS = [
  'id',
  'role',
  'kind',
  'content',
  'input_tokens_estimate',
  'output_tokens_estimate',
  'thinking_tokens',
  'input_tokens_estimated',
  'output_tokens_estimated',
  'thinking_tokens_estimated',
  'prompt_cache_tokens',
  'prompt_eval_tokens',
  'prompt_tokens_per_second',
  'output_tokens_per_second',
  'request_duration_ms',
  'prompt_eval_duration_ms',
  'generation_duration_ms',
  'request_started_at_utc',
  'thinking_started_at_utc',
  'thinking_ended_at_utc',
  'answer_started_at_utc',
  'answer_ended_at_utc',
  'speculative_accepted_tokens',
  'speculative_generated_tokens',
  'throughput_json',
  'thinking_content',
  'tool_call_command',
  'tool_call_activity_kind',
  'tool_call_activity_subject_kind',
  'tool_call_activity_subject_value',
  'tool_call_turn',
  'tool_call_max_turns',
  'tool_call_exit_code',
  'tool_call_prompt_token_count',
  'tool_call_output_snippet',
  'tool_call_output',
  'tool_call_status',
  'tool_call_execution_state',
  'approval_decision',
  'approval_tool_name',
  'approval_command',
  'approval_reason',
  'created_at_utc',
  'source_run_id',
  'compressed_into_summary',
  'grounding_status',
  'images',
  'image_meta',
  'removed_image_count',
  'position',
].join(', ');
function readSessionById(runtimeRoot: string, sessionId: string): ChatSession | null {
  return readChatSessionFromDatabase(getRuntimeRootDatabase(runtimeRoot), sessionId);
}

/** Reads an already-open, current-schema database without opening or migrating another file. */
export function readChatSessionFromDatabase(database: RuntimeDatabase, sessionId: string): ChatSession | null {
  const row = database.prepare(`SELECT ${SESSION_SELECT_COLUMNS} FROM chat_sessions WHERE id = ?`).get(sessionId);
  if (row === undefined || row === null) {
    return null;
  }
  const session = SessionRowSchema.parse(row);

  const messageRows = database.prepare(`
    SELECT ${CHAT_MESSAGE_SELECT_COLUMNS},
      (SELECT request_id FROM chat_runs WHERE operation_id = chat_messages.source_run_id) AS source_request_id
    FROM chat_messages
    WHERE session_id = ?
    ORDER BY position ASC
  `).all(sessionId);
  const messages = z.array(MessageRowSchema).parse(messageRows);

  return {
    ...mapSessionRow(session),
    messages: attachRunOutcomes(database, sessionId, messages.map((message) => mapMessageRow(message))),
  };
}

/** Whether a run's final turn is the prompt the next request re-sends; condense measures its own summary prompt. */
const MEASURES_NEXT_PROMPT = {
  message: true, plan: true, 'repo-search': true, 'repo-agent': true, condense: false,
} as const satisfies Record<ChatSessionOperationKind, boolean>;

/**
 * The final measured turn of the session's latest settled run: what the next request re-sends.
 * Null when that run did not complete, does not measure the next prompt, or a baseline/history edit came after it.
 */
export function readChatMeasuredContext(runtimeRoot: string, sessionId: string): ChatTurnTokenRecord | null {
  const store = new ChatJournalStore(getRuntimeRootDatabase(runtimeRoot));
  const latest = store.listSessionRuns(sessionId)
    .filter(run => run.recordKind !== 'execution' || run.terminalCause !== null)
    .at(-1);
  if (!latest || latest.recordKind !== 'execution' || latest.operationKind === null
    || !MEASURES_NEXT_PROMPT[latest.operationKind] || latest.terminalCause !== 'completed') {
    return null;
  }
  return store.readLatestUsage(latest.operationId)?.record ?? null;
}

function mapSessionRow(session: z.infer<typeof SessionRowSchema>): Omit<ChatSession, 'messages' | 'promptContext'> {
  return {
    id: session.id,
    title: session.title,
    modelPresetId: session.model_preset_id,
    modelPresetOverrideId: session.model_preset_override_id,
    reasoningEffortOverride: session.reasoning_effort_override,
    modelPreset: parseModelPresetSnapshot(session.id, session.model_preset_id, session.model_preset_json),
    thinkingEnabled: session.thinking_enabled === 1,
    projectionEnabled: session.projection_enabled === 1,
    projectionStrengthOverride: session.projection_strength_override,
    webSearchEnabled: session.web_search_enabled === 1,
    screenMessages: session.screen_messages === 1,
    presetId: requirePresetId(session.preset_id),
    mode: normalizeMode(session.mode),
    planRepoRoot: session.plan_repo_root,
    orchestratorRunId: session.orchestrator_run_id,
    createdAtUtc: session.created_at_utc,
    updatedAtUtc: session.updated_at_utc,
  };
}

/** One query for the whole rail: no transcripts, only what a session row plus its last message says. */
export function readChatSessionSummaries(runtimeRoot: string): StoredChatSessionSummary[] {
  const rows = getRuntimeRootDatabase(runtimeRoot).prepare(`
    SELECT ${SESSION_SELECT_COLUMNS},
      (SELECT tool_call_exit_code FROM chat_messages WHERE session_id = chat_sessions.id ORDER BY position DESC LIMIT 1) AS last_tool_call_exit_code
    FROM chat_sessions
    ORDER BY updated_at_utc DESC
  `).all();
  return z.array(SessionSummaryRowSchema).parse(rows)
    .map(row => ({ ...mapSessionRow(row), lastToolCallExitCode: row.last_tool_call_exit_code }));
}

export function readChatSessionFromPath(targetPath: string): ChatSession | null {
  const sessionId = parseSessionId(targetPath);
  if (!sessionId) {
    return null;
  }
  const runtimeRoot = resolve(dirname(dirname(dirname(targetPath))));
  if (!runtimeRoot || runtimeRoot === parse(runtimeRoot).root) {
    return null;
  }
  return readSessionById(runtimeRoot, sessionId);
}

export function readChatSessions(runtimeRoot: string): ChatSession[] {
  const ids = listChatSessionPaths(runtimeRoot)
    .map((targetPath) => parseSessionId(targetPath))
    .filter((sessionId): sessionId is string => Boolean(sessionId));
  return ids
    .map((sessionId) => readSessionById(runtimeRoot, sessionId))
    .filter((entry): entry is ChatSession => entry !== null)
    .sort((left, right) => String(right.updatedAtUtc || '').localeCompare(String(left.updatedAtUtc || '')));
}

export function getChatSessionPath(runtimeRoot: string, sessionId: string): string {
  return join(getChatSessionsRoot(runtimeRoot), `session_${sessionId}.json`);
}

export function deleteChatSession(runtimeRoot: string, sessionId: string): boolean {
  const normalizedId = String(sessionId || '').trim();
  if (!normalizedId) {
    return false;
  }
  const database = getRuntimeRootDatabase(runtimeRoot);
  return database.transaction(() => {
    database.prepare('DELETE FROM chat_messages WHERE session_id = ?').run(normalizedId);
    database.prepare('DELETE FROM runtime_metadata WHERE key = ?').run(chatMetadataKey.queue(normalizedId));
    const receiptPrefix = chatMetadataKey.receiptPrefix(normalizedId);
    database.prepare('DELETE FROM runtime_metadata WHERE substr(key, 1, ?) = ?').run(receiptPrefix.length, receiptPrefix);
    const result = database.prepare('DELETE FROM chat_sessions WHERE id = ?').run(normalizedId);
    return Number(result.changes || 0) > 0;
  }).immediate();
}

export function deleteChatMessage(runtimeRoot: string, sessionId: string, messageId: string): { session: ChatSession; deletedMessage: ChatMessage } | null {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedMessageId = String(messageId || '').trim();
  if (!normalizedSessionId || !normalizedMessageId) {
    return null;
  }
  const database = getRuntimeRootDatabase(runtimeRoot);
  return database.transaction(() => {
  const current = readSessionById(runtimeRoot, normalizedSessionId);
  if (!current || !Array.isArray(current.messages)) {
    return null;
  }
  const deletedMessage = current.messages.find((message) => String(message.id || '') === normalizedMessageId);
  if (!deletedMessage) {
    return null;
  }
  for (let imageIndex = (deletedMessage.images?.length ?? 0) - 1; imageIndex >= 0; imageIndex -= 1) {
    const payload = deletedMessage.images?.[imageIndex];
    if (payload === undefined) throw new Error('Deleted image lost its payload.');
    removeChatImageEvidence(database, normalizedSessionId, normalizedMessageId, imageIndex, payload);
  }
  recordChatHistoryRevision(database, normalizedSessionId, { action: 'message_deleted', messageIds: [normalizedMessageId] });
  database.prepare('DELETE FROM chat_messages WHERE session_id = ? AND id = ?').run(normalizedSessionId, normalizedMessageId);
  touchChatSession(runtimeRoot, normalizedSessionId);
  const updatedSession: ChatSession = {
    ...current,
    updatedAtUtc: new Date().toISOString(),
    messages: current.messages.filter((message) => String(message.id || '') !== normalizedMessageId),
  };
  return { session: updatedSession, deletedMessage };
  }).immediate();
}

export function updateChatMessageImageCaption(
  runtimeRoot: string,
  sessionId: string,
  messageId: string,
  imageIndex: number,
  caption: string,
): void {
  const normalizedSessionId = sessionId.trim();
  const normalizedMessageId = messageId.trim();
  const normalizedCaption = caption.trim();
  if (!normalizedSessionId || !normalizedMessageId) {
    throw new Error('Session id and message id are required.');
  }
  if (!Number.isInteger(imageIndex) || imageIndex < 0) {
    throw new Error('Image index must be a non-negative integer.');
  }
  if (!normalizedCaption) {
    throw new Error('Image caption is required.');
  }

  const database = getRuntimeRootDatabase(runtimeRoot);
  const rowValue = database.prepare(`
    SELECT id, images, image_meta
    FROM chat_messages
    WHERE session_id = ? AND id = ?
  `).get(normalizedSessionId, normalizedMessageId);
  if (rowValue === undefined || rowValue === null) {
    throw new ChatMessageImageNotFoundError();
  }
  const row: MessageImageRow = MessageImageRowSchema.parse(rowValue);
  const images = row.images === null ? [] : parseImageDataUrls(parseJsonValueText(row.images));
  if (!images[imageIndex]) {
    throw new ChatMessageImageNotFoundError();
  }
  if (row.image_meta === null) {
    throw new ChatMessageImageNotFoundError();
  }
  const imageMeta = z.array(ImageMetadataSchema).parse(parseJsonValueText(row.image_meta));
  const metadata = imageMeta[imageIndex];
  if (!metadata) {
    throw new ChatMessageImageNotFoundError();
  }
  const updatedImageMeta: ImageMetadata[] = imageMeta.map((entry, index) => (
    index === imageIndex ? { ...entry, caption: normalizedCaption } : entry
  ));
  const parsedUpdatedImageMeta = z.array(ImageMetadataSchema).parse(updatedImageMeta);
  recordChatHistoryRevision(database, normalizedSessionId, { action: 'image_caption_updated', messageId: normalizedMessageId,
    imageIndex, originalImageIndex: resolveOriginalChatImageIndex(database, normalizedSessionId, normalizedMessageId, imageIndex), caption: normalizedCaption });
  const result = database.prepare(`
    UPDATE chat_messages
    SET image_meta = ?
    WHERE session_id = ? AND id = ?
  `).run(JSON.stringify(parsedUpdatedImageMeta), normalizedSessionId, normalizedMessageId);
  if (Number(result.changes || 0) !== 1) {
    throw new ChatMessageImageNotFoundError();
  }
}

function touchChatSession(runtimeRoot: string, sessionId: string): void {
  getRuntimeRootDatabase(runtimeRoot)
    .prepare('UPDATE chat_sessions SET updated_at_utc = ? WHERE id = ?')
    .run(new Date().toISOString(), sessionId);
}

/**
 * Drops one attachment from a persisted message so its tokens stop replaying into every
 * later request. The removal is recorded as a count rather than written into the text:
 * the user's words stay theirs, and the replay notice is composed from the count so a
 * message that referred to "this screenshot" does not dangle.
 */
export function deleteChatMessageImage(
  runtimeRoot: string,
  sessionId: string,
  messageId: string,
  imageIndex: number,
): void {
  const normalizedSessionId = sessionId.trim();
  const normalizedMessageId = messageId.trim();
  if (!normalizedSessionId || !normalizedMessageId) {
    throw new Error('Session id and message id are required.');
  }
  if (!Number.isInteger(imageIndex) || imageIndex < 0) {
    throw new Error('Image index must be a non-negative integer.');
  }

  const database = getRuntimeRootDatabase(runtimeRoot);
  database.transaction(() => {
  const rowValue = database.prepare(`
    SELECT id, images, image_meta, removed_image_count
    FROM chat_messages
    WHERE session_id = ? AND id = ?
  `).get(normalizedSessionId, normalizedMessageId);
  if (rowValue === undefined || rowValue === null) {
    throw new ChatMessageImageNotFoundError();
  }
  const row = MessageImageRemovalRowSchema.parse(rowValue);
  const images = row.images === null ? [] : parseImageDataUrls(parseJsonValueText(row.images));
  if (!images[imageIndex]) {
    throw new ChatMessageImageNotFoundError();
  }
  const imageMeta = row.image_meta === null
    ? []
    : z.array(ImageMetadataSchema).parse(parseJsonValueText(row.image_meta));
  const remainingImages = images.filter((_, index) => index !== imageIndex);
  const remainingImageMeta = imageMeta.filter((_, index) => index !== imageIndex);
  removeChatImageEvidence(database, normalizedSessionId, normalizedMessageId, imageIndex, images[imageIndex]);
  const result = database.prepare(`
    UPDATE chat_messages
    SET images = ?, image_meta = ?, removed_image_count = ?
    WHERE session_id = ? AND id = ?
  `).run(
    JSON.stringify(remainingImages),
    remainingImageMeta.length > 0 ? JSON.stringify(remainingImageMeta) : null,
    (row.removed_image_count ?? 0) + 1,
    normalizedSessionId,
    normalizedMessageId,
  );
  if (Number(result.changes || 0) !== 1) {
    throw new ChatMessageImageNotFoundError();
  }
  touchChatSession(runtimeRoot, normalizedSessionId);
  }).immediate();
}

/**
 * Writes a whole session including its transcript. Only a pre-journal transcript is ever authored
 * this way (fixtures, legacy seeds); runtime writers persist preferences with
 * {@link saveChatSessionMetadata} and leave message rows to the projector.
 */
export function saveChatSession(runtimeRoot: string, session: ChatSession): void {
  const messages = z.array(PersistedChatTranscriptMessageSchema).parse(session.messages ?? []);
  const database = getRuntimeRootDatabase(runtimeRoot);
  database.transaction(() => {
    saveChatSessionMetadata(runtimeRoot, session);
    database.prepare('DELETE FROM chat_messages WHERE session_id = ?').run(session.id.trim());
    insertChatMessages(database, session.id.trim(), messages, 0, new Date().toISOString());
  }).immediate();
}

/** The model the session last ran on; the next operation resolves its own at admission. */
export function recordChatSessionModel(database: RuntimeDatabase, sessionId: string, modelPreset: ModelRuntimePreset): void {
  database.prepare('UPDATE chat_sessions SET model_preset_id = ?, model_preset_json = ? WHERE id = ?')
    .run(modelPreset.id, JSON.stringify(ModelRuntimePresetSchema.parse(modelPreset)), sessionId);
}

/** Session preferences have no authority over journal-derived message rows. */
export function saveChatSessionMetadata(runtimeRoot: string, session: ChatSession): void {
  const sessionId = String(session.id || '').trim();
  if (!sessionId) {
    throw new Error('Session id is required.');
  }
  const now = new Date().toISOString();
  const modelPresetId = requireModelPresetId(session.modelPresetId);
  const modelPresetJson = JSON.stringify(ModelRuntimePresetSchema.parse(session.modelPreset));
  const mode = normalizeMode(session.mode);
  const presetId = requirePresetId(session.presetId);

  const database = getRuntimeRootDatabase(runtimeRoot);
  // orchestrator_run_id is not written here: linkChatSessionToOrchestratorRun is its one writer, so a stale snapshot cannot unlink a run.
  database.transaction(() => {
    database.prepare(`
      INSERT INTO chat_sessions (
        id,
        title,
        model_preset_id,
        model_preset_json,
        model_preset_override_id,
        reasoning_effort_override,
        thinking_enabled,
        projection_enabled,
        projection_strength_override,
        web_search_enabled,
        screen_messages,
        preset_id,
        mode,
        plan_repo_root,
        created_at_utc,
        updated_at_utc
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        model_preset_id = excluded.model_preset_id,
        model_preset_json = excluded.model_preset_json,
        model_preset_override_id = excluded.model_preset_override_id,
        reasoning_effort_override = excluded.reasoning_effort_override,
        thinking_enabled = excluded.thinking_enabled,
        projection_enabled = excluded.projection_enabled,
        projection_strength_override = excluded.projection_strength_override,
        web_search_enabled = excluded.web_search_enabled,
        screen_messages = excluded.screen_messages,
        preset_id = excluded.preset_id,
        mode = excluded.mode,
        plan_repo_root = excluded.plan_repo_root,
        updated_at_utc = excluded.updated_at_utc
    `).run(
      sessionId,
      typeof session.title === 'string' && session.title.trim() ? session.title.trim() : 'New Session',
      modelPresetId,
      modelPresetJson,
      StoredChatSessionSchema.shape.modelPresetOverrideId.parse(session.modelPresetOverrideId),
      StoredChatSessionSchema.shape.reasoningEffortOverride.parse(session.reasoningEffortOverride),
      session.thinkingEnabled === false ? 0 : 1,
      session.projectionEnabled === true ? 1 : 0,
      SessionRowSchema.shape.projection_strength_override.parse(session.projectionStrengthOverride ?? null),
      session.webSearchEnabled === true ? 1 : 0,
      session.screenMessages === true ? 1 : 0,
      presetId,
      mode,
      resolve(session.planRepoRoot),
      typeof session.createdAtUtc === 'string' && session.createdAtUtc.trim() ? session.createdAtUtc : now,
      typeof session.updatedAtUtc === 'string' && session.updatedAtUtc.trim() ? session.updatedAtUtc : now,
    );

  }).immediate();
}

export function chatSessionProjection(database: RuntimeDatabase, sessionId: string) {
  const row = database.prepare('SELECT projection_enabled, projection_strength_override FROM chat_sessions WHERE id = ?').get(sessionId);
  if (row === undefined) throw new Error(`Chat session '${sessionId}' does not exist.`);
  const settings = SessionRowSchema.pick({ projection_enabled: true, projection_strength_override: true }).parse(row);
  return { projectionEnabled: settings.projection_enabled === 1, projectionStrengthOverride: settings.projection_strength_override };
}

/** The session whose board shows this run, if any; a run belongs to exactly one session. */
export function sessionShowingOrchestratorRun(database: RuntimeDatabase, runId: string): string | null {
  const row = database.prepare('SELECT id FROM chat_sessions WHERE orchestrator_run_id = ?').get(runId);
  return row === undefined ? null : SessionIdRowSchema.parse(row).id;
}

/** Points a session's board at an orchestrator run; the session is the only place the link is kept. */
export function linkChatSessionToOrchestratorRun(database: RuntimeDatabase, sessionId: string, runId: string): void {
  const changed = database.prepare('UPDATE chat_sessions SET orchestrator_run_id = ?, updated_at_utc = ? WHERE id = ?')
    .run(runId, new Date().toISOString(), sessionId).changes;
  if (changed !== 1) throw new Error(`Chat session ${sessionId} does not exist to link to orchestrator run ${runId}.`);
}

/** Sessions whose board shows a run that has not settled, as the busy work the rail reports; the run ID is the operation. */
export function listActiveChatSessionOrchestratorRuns(database: RuntimeDatabase): ActiveChatOperation[] {
  return z.array(ActiveChatOperationSchema).parse(database.prepare(`
    SELECT chat_sessions.id AS sessionId, 'orchestrator' AS operationKind, orchestrator_runs.run_id AS operationId,
      orchestrator_runs.created_at_utc AS startedAtUtc
    FROM chat_sessions
    JOIN orchestrator_runs ON orchestrator_runs.run_id = chat_sessions.orchestrator_run_id
    WHERE orchestrator_runs.phase NOT IN (SELECT value FROM json_each(?))
    ORDER BY chat_sessions.updated_at_utc DESC, chat_sessions.rowid DESC
  `).all(JSON.stringify(ORCHESTRATOR_TERMINAL_PHASES)));
}

/**
 * Writes transcript rows for one session. `startPosition` is where this batch begins, so a run
 * projected on its own lands after the rows already there instead of renumbering them.
 */
export function insertChatMessages(
  database: RuntimeDatabase,
  sessionId: string,
  messages: readonly PersistedChatTranscriptMessage[],
  startPosition: number,
  now: string,
): void {
  const insertMessage = database.prepare(`
    INSERT INTO chat_messages (
      session_id,
      id,
      role,
      kind,
      content,
      input_tokens_estimate,
      output_tokens_estimate,
      thinking_tokens,
      input_tokens_estimated,
      output_tokens_estimated,
      thinking_tokens_estimated,
      prompt_cache_tokens,
      prompt_eval_tokens,
      prompt_tokens_per_second,
      output_tokens_per_second,
      request_duration_ms,
      prompt_eval_duration_ms,
      generation_duration_ms,
      request_started_at_utc,
      thinking_started_at_utc,
      thinking_ended_at_utc,
      answer_started_at_utc,
      answer_ended_at_utc,
      speculative_accepted_tokens,
      speculative_generated_tokens,
      throughput_json,
      thinking_content,
      tool_call_command,
      tool_call_activity_kind,
      tool_call_activity_subject_kind,
      tool_call_activity_subject_value,
      tool_call_turn,
      tool_call_max_turns,
      tool_call_exit_code,
      tool_call_prompt_token_count,
      tool_call_output_snippet,
      tool_call_output,
      tool_call_status,
      tool_call_execution_state,
      approval_decision,
      approval_tool_name,
      approval_command,
      approval_reason,
      created_at_utc,
      source_run_id,
      compressed_into_summary,
      grounding_status,
      images,
      image_meta,
      removed_image_count,
      position
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(session_id, id) DO UPDATE SET
      ${CHAT_MESSAGES_COLUMNS.filter(column => column !== 'session_id' && column !== 'id')
        .map(column => `${column} = excluded.${column}`).join(', ')}
  `);

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const messageKind = ChatTranscriptMessageKindSchema.parse(message.kind);
    const activitySubject = messageKind === 'assistant_tool_call'
      ? ToolActivitySubjectSchema.parse(message.toolCallActivitySubject)
      : null;
    const approvalMessage = message.kind === 'repo_agent_approval' ? message : null;
    insertMessage.run(
      sessionId,
      typeof message.id === 'string' && message.id.trim() ? message.id.trim() : randomUUID(),
      ChatTranscriptRoleSchema.parse(message.role),
      messageKind,
      typeof message.content === 'string' ? message.content : '',
      toNullableNonNegativeInteger(message.inputTokensEstimate) ?? estimateTokenCount(message.content),
      toNullableNonNegativeInteger(message.outputTokensEstimate) ?? estimateTokenCount(message.content),
      toNullableNonNegativeInteger(message.thinkingTokens) ?? 0,
      message.inputTokensEstimated === false ? 0 : 1,
      message.outputTokensEstimated === false ? 0 : 1,
      message.thinkingTokensEstimated === false ? 0 : 1,
      toNullableNonNegativeInteger(message.promptCacheTokens),
      toNullableNonNegativeInteger(message.promptEvalTokens),
      toNullableNonNegativeNumber(message.promptTokensPerSecond),
      toNullableNonNegativeNumber(message.generationTokensPerSecond),
      toNullableNonNegativeInteger(message.requestDurationMs),
      toNullableNonNegativeInteger(message.promptEvalDurationMs),
      toNullableNonNegativeInteger(message.generationDurationMs),
      typeof message.requestStartedAtUtc === 'string' && message.requestStartedAtUtc.trim() ? message.requestStartedAtUtc : null,
      typeof message.thinkingStartedAtUtc === 'string' && message.thinkingStartedAtUtc.trim() ? message.thinkingStartedAtUtc : null,
      typeof message.thinkingEndedAtUtc === 'string' && message.thinkingEndedAtUtc.trim() ? message.thinkingEndedAtUtc : null,
      typeof message.answerStartedAtUtc === 'string' && message.answerStartedAtUtc.trim() ? message.answerStartedAtUtc : null,
      typeof message.answerEndedAtUtc === 'string' && message.answerEndedAtUtc.trim() ? message.answerEndedAtUtc : null,
      toNullableNonNegativeInteger(message.speculativeAcceptedTokens),
      toNullableNonNegativeInteger(message.speculativeGeneratedTokens),
      message.throughput == null ? null : JSON.stringify(message.throughput),
      typeof message.thinkingContent === 'string' ? message.thinkingContent : null,
      typeof message.toolCallCommand === 'string' ? message.toolCallCommand : null,
      messageKind === 'assistant_tool_call'
        ? ToolActivityKindSchema.parse(message.toolCallActivityKind)
        : null,
      activitySubject?.kind ?? null,
      // Every subject kind but `none` carries its value, so a new kind cannot be persisted nameless.
      activitySubject !== null && activitySubject.kind !== 'none'
        ? activitySubject.value
        : null,
      toNullableNonNegativeInteger(message.toolCallTurn),
      toNullableNonNegativeInteger(message.toolCallMaxTurns),
      toNullableInteger(message.toolCallExitCode),
      toNullableNonNegativeInteger(message.toolCallPromptTokenCount),
      typeof message.toolCallOutputSnippet === 'string' ? message.toolCallOutputSnippet : null,
      typeof message.toolCallOutput === 'string' ? message.toolCallOutput : null,
      message.kind === 'assistant_tool_call' ? message.toolCallStatus : null,
      message.kind === 'assistant_tool_call' ? message.toolCallExecutionState : null,
      approvalMessage?.approvalDecision ?? null,
      approvalMessage?.approvalToolName ?? null,
      approvalMessage?.approvalCommand ?? null,
      approvalMessage?.approvalReason ?? null,
      typeof message.createdAtUtc === 'string' && message.createdAtUtc.trim() ? message.createdAtUtc : now,
      typeof message.sourceRunId === 'string' && message.sourceRunId.trim() ? message.sourceRunId : null,
      message.compressedIntoSummary === true ? 1 : 0,
      normalizeGroundingStatus(message.groundingStatus),
      JSON.stringify(message.images ?? []),
      message.imageMeta && message.imageMeta.length > 0 ? JSON.stringify(message.imageMeta) : null,
      toNullableNonNegativeInteger(message.removedImageCount) ?? 0,
      startPosition + index,
    );
  }
}

/** The transcript rows one run owns, in display order, so a rebuild can replace exactly those. */
export function readChatRunMessages(
  database: RuntimeDatabase,
  sessionId: string,
  sourceRunId: string,
): PersistedChatTranscriptMessage[] {
  const rows = z.array(MessageRowSchema).parse(database.prepare(`
    SELECT ${CHAT_MESSAGE_SELECT_COLUMNS}
    FROM chat_messages
    WHERE session_id = ? AND source_run_id = ?
    ORDER BY position ASC
  `).all(sessionId, sourceRunId));
  return attachRunOutcomes(database, sessionId, rows.map((row) => PersistedChatTranscriptMessageSchema.parse(mapMessageRow(row))));
}

/** Like sourceRequestId, outcome is derived from the journal owner rather than stored in message content. */
function attachRunOutcomes(database: RuntimeDatabase, sessionId: string, messages: ChatMessage[]): ChatMessage[] {
  const rows = z.array(z.object({ operation_id: z.string(), terminal_cause: ChatRunTerminalCauseSchema, detail: z.string().nullable() })).parse(database.prepare(`
    SELECT operation_id, terminal_cause,
      (SELECT CASE WHEN json_valid(body_json) THEN CASE WHEN json_type(body_json, '$.detail') = 'text'
        THEN json_extract(body_json, '$.detail') END END
        FROM chat_run_events WHERE operation_id=chat_runs.operation_id AND kind='run_finished' ORDER BY sequence DESC LIMIT 1) AS detail
    FROM chat_runs WHERE session_id=? AND terminal_cause IS NOT NULL AND terminal_cause!='completed'
  `).all(sessionId));
  const outcomes = new Map(rows.map(row => [row.operation_id, row]));
  const lastIndex = new Map<string, number>();
  messages.forEach((message, index) => { if (message.sourceRunId) lastIndex.set(message.sourceRunId, index); });
  return messages.map((message, index) => {
    const outcome = message.sourceRunId ? outcomes.get(message.sourceRunId) : undefined;
    return outcome && message.sourceRunId && lastIndex.get(message.sourceRunId) === index
      ? { ...message, runTerminalCause: outcome.terminal_cause, runTerminalDetail: outcome.detail } : message;
  });
}

/** The position a new run's rows start at: after everything already written for the session. */
export function nextChatMessagePosition(
  database: RuntimeDatabase,
  sessionId: string,
): number {
  const row = z.object({ next: z.number().int() }).parse(database.prepare(
    'SELECT COALESCE(MAX(position), -1) + 1 AS next FROM chat_messages WHERE session_id = ?',
  ).get(sessionId));
  return row.next;
}
