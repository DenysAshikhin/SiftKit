import test from 'node:test';
import assert from 'node:assert/strict';
import { getActiveModelPreset, getConfiguredEngineNumCtx } from '../src/config/getters.ts';
import { createTestChatRunRecorder } from './helpers/chat-run-recorder.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  saveChatSession,
  readChatSessions,
  readChatSessionFromPath,
  getChatSessionPath,
  deleteChatSession,
  linkChatSessionToOrchestratorRun,
} from '../src/state/chat-sessions.ts';
import type { ChatMessage, ChatSession } from '../src/state/chat-sessions.ts';
import { PersistedChatTranscriptMessageSchema, buildChatRunMessageIdPrefix, buildChatMessageId } from '@siftkit/contracts';
import { condenseChatSession } from '../src/status-server/chat.ts';
import { buildChatHistoryMessages } from '../src/status-server/chat-history-import.ts';
import type { JsonSerializable } from '../src/lib/json-types.ts';
import { buildCompactionSummaryMessage } from '../src/repo-search/engine/transcript-compactor.ts';
import { closeAllRuntimeDatabases, getRuntimeDatabase, runtimeDatabaseExists } from '../src/state/runtime-db.ts';
import { ChatToolResultsError } from '../src/status-server/chat-tool-results.ts';
import { JsonValueSchema } from '../src/lib/json-types.ts';
import { z } from '../src/lib/zod.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';
import { readTabbyThroughput } from '../src/lib/inference-throughput.ts';

const TYPED_THROUGHPUT = readTabbyThroughput({ usage: {
  prompt_tokens: 12, prompt_tokens_details: { cached_tokens: 2 },
  prompt_time: 0.04, prompt_tokens_per_sec: 250,
  completion_tokens: 5, completion_time: 0.05, completion_tokens_per_sec: 100,
} });
import { mockModelPreset, mockOfflineSiftConfig } from './helpers/mock-config.ts';
import {
  LEGACY_FIXTURE_SESSION_ID,
  readChatMessageRows,
  seedLegacyChatDatabase,
} from './helpers/legacy-chat-schema-fixture.ts';
import type { ChatMessageRow } from './helpers/legacy-chat-schema-fixture.ts';
import { openStoredRuntimeDatabase } from './helpers/stored-runtime-database.ts';

const SnapshotRowSchema = z.object({ model_preset_json: z.string() });

const COMPACTION_FIXTURE_TIMESTAMP = '2026-08-20T00:00:00.000Z';

type NonToolChatMessage = Exclude<ChatMessage, { kind: 'assistant_tool_call' }>;

function compactionMessage(overrides: Partial<NonToolChatMessage> & { id: string }): ChatMessage {
  return PersistedChatTranscriptMessageSchema.parse({
    content: '',
    inputTokensEstimate: 0,
    outputTokensEstimate: 0,
    thinkingTokens: 0,
    createdAtUtc: COMPACTION_FIXTURE_TIMESTAMP,
    sourceRunId: null,
    ...overrides,
    role: overrides.role ?? 'assistant',
    kind: overrides.kind ?? 'assistant_answer',
  });
}

function saveCompactionSession(runtimeRoot: string, messages: ChatMessage[]): ChatSession {
  const session: ChatSession = {
    id: 'compaction-session',
    title: 'Compaction session',
    modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'default',
    modelPreset: mockModelPreset({ id: 'default' }),
    thinkingEnabled: true,
    presetId: 'chat',
    mode: 'chat',
    planRepoRoot: runtimeRoot,
    orchestratorRunId: null,
    createdAtUtc: COMPACTION_FIXTURE_TIMESTAMP,
    updatedAtUtc: COMPACTION_FIXTURE_TIMESTAMP,
    messages,
  };
  saveChatSession(runtimeRoot, session);
  return session;
}

function withTempRepo(fn: (repoRoot: string) => void): void {
  const tempRoot = createManagedTempDir('siftkit-chat-db-');
  const previousCwd = process.cwd();
  try {
    fs.writeFileSync(
      path.join(tempRoot, 'package.json'),
      JSON.stringify({ name: 'siftkit', version: '0.1.0' }, null, 2),
      'utf8',
    );
    process.chdir(tempRoot);
    fn(tempRoot);
  } finally {
    closeAllRuntimeDatabases();
    process.chdir(previousCwd);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function withTempRepoAsync(fn: (repoRoot: string) => Promise<void>): Promise<void> {
  const tempRoot = createManagedTempDir('siftkit-chat-db-');
  const previousCwd = process.cwd();
  try {
    fs.writeFileSync(
      path.join(tempRoot, 'package.json'),
      JSON.stringify({ name: 'siftkit', version: '0.1.0' }, null, 2),
      'utf8',
    );
    process.chdir(tempRoot);
    await fn(tempRoot);
  } finally {
    closeAllRuntimeDatabases();
    process.chdir(previousCwd);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

test('chat sessions are persisted in runtime sqlite instead of JSON files', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-db-test';
    const sessionPath = getChatSessionPath(runtimeRoot, sessionId);

    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'DB Session',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ Model: 'model-a', NumCtx: 4096 }),
      thinkingEnabled: true,
      presetId: 'chat',
      mode: 'chat',
      planRepoRoot: repoRoot,
      orchestratorRunId: null,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      messages: [{
        id: 'm1',
        role: 'user',
        kind: 'user_text',
        content: 'hello',
        inputTokensEstimate: 1,
        outputTokensEstimate: 0,
        thinkingTokens: 0,
        promptCacheTokens: null,
        promptEvalTokens: null,
        promptTokensPerSecond: null,
        generationTokensPerSecond: null,
        requestDurationMs: null,
        promptEvalDurationMs: null,
        generationDurationMs: null,
        speculativeAcceptedTokens: null,
        speculativeGeneratedTokens: null,
        createdAtUtc: new Date().toISOString(),
        sourceRunId: 'run-1',
        groundingStatus: 'fetched',
      }],
    });

    const sessions = readChatSessions(runtimeRoot);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.id, sessionId);
    assert.equal(sessions[0]?.modelPresetId, 'preset-a');
    assert.equal(sessions[0]?.presetId, 'chat');
    assert.equal(sessions[0]?.messages?.length, 1);
    assert.equal(sessions[0]?.messages?.[0]?.promptCacheTokens, null);
    assert.equal(sessions[0]?.messages?.[0]?.promptEvalTokens, null);
    assert.equal(sessions[0]?.messages?.[0]?.promptTokensPerSecond, null);
    assert.equal(sessions[0]?.messages?.[0]?.generationTokensPerSecond, null);
    assert.equal(sessions[0]?.messages?.[0]?.requestDurationMs, null);
    assert.equal(sessions[0]?.messages?.[0]?.promptEvalDurationMs, null);
    assert.equal(sessions[0]?.messages?.[0]?.generationDurationMs, null);
    assert.equal(sessions[0]?.messages?.[0]?.speculativeAcceptedTokens, null);
    assert.equal(sessions[0]?.messages?.[0]?.speculativeGeneratedTokens, null);
    assert.equal(sessions[0]?.messages?.[0]?.sourceRunId, 'run-1');
    assert.equal(sessions[0]?.messages?.[0]?.groundingStatus, 'fetched');

    const loadedFromPath = readChatSessionFromPath(sessionPath);
    assert.equal(loadedFromPath?.id, sessionId);
    assert.equal(loadedFromPath?.messages?.[0]?.promptEvalDurationMs, null);
    assert.equal(loadedFromPath?.messages?.[0]?.generationDurationMs, null);
    assert.equal(loadedFromPath?.messages?.[0]?.groundingStatus, 'fetched');
    assert.equal(runtimeDatabaseExists(path.join(runtimeRoot, 'runtime.sqlite')), true);
    assert.equal(fs.existsSync(sessionPath), false);
  });
});

test('chat sessions round-trip the full model preset snapshot', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-preset-snapshot';

    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'Snapshot Session',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({
        id: 'preset-a',
        Model: 'snap-model',
        NumCtx: 12_345,
        Temperature: 0.5,
        Reasoning: 'on',
      }),
      presetId: 'chat',
      mode: 'chat',
      planRepoRoot: repoRoot,
      orchestratorRunId: null,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      messages: [],
    });

    const loaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId));
    assert.equal(loaded?.modelPreset.id, 'preset-a');
    assert.equal(loaded?.modelPreset.Model, 'snap-model');
    assert.equal(loaded?.modelPreset.NumCtx, 12_345);
    assert.equal(loaded?.modelPreset.Temperature, 0.5);
    assert.equal(loaded?.modelPreset.Reasoning, 'on');
  });
});

// The link has one writer; a save from a snapshot taken before a run started used to unlink it.
test('saving a session snapshot taken before a run was linked keeps the run link', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const runId = '0b9e1c52-8f0a-4a4e-9a51-3c1f2d6b7e10';
    const stale: ChatSession = {
      id: 'session-stale-link', title: 'Before', modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ id: 'preset-a' }), presetId: 'chat', mode: 'chat', planRepoRoot: repoRoot,
      orchestratorRunId: null, createdAtUtc: new Date().toISOString(), updatedAtUtc: new Date().toISOString(), messages: [],
    };
    saveChatSession(runtimeRoot, stale);
    linkChatSessionToOrchestratorRun(getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite')), stale.id, runId);

    saveChatSession(runtimeRoot, { ...stale, title: 'After' });

    const loaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, stale.id));
    assert.equal(loaded?.title, 'After');
    assert.equal(loaded?.orchestratorRunId, runId);
  });
});

test('reading a chat session row without a preset snapshot fails loudly', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-no-snapshot';

    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'Legacy Session',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ Model: 'model-a', NumCtx: 4096 }),
      presetId: 'chat',
      mode: 'chat',
      planRepoRoot: repoRoot,
      orchestratorRunId: null,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      messages: [],
    });
    getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite'))
      .prepare('UPDATE chat_sessions SET model_preset_json = NULL WHERE id = ?')
      .run(sessionId);

    assert.throws(
      () => readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId)),
      /session-no-snapshot has no model preset snapshot/u,
    );
  });
});

/**
 * A session snapshot is stored preset JSON, exactly like the config's preset list, so it
 * must go through the same normalization: a field added to the preset contract after the
 * row was written resolves to the current default instead of failing the whole read.
 */
test('a preset snapshot written before a field existed loads with that field defaulted', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-pre-field-snapshot';

    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'Pre-field Session',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ id: 'preset-a', Model: 'model-a', NumCtx: 4096 }),
      presetId: 'chat',
      mode: 'chat',
      planRepoRoot: repoRoot,
      orchestratorRunId: null,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      messages: [],
    });
    const database = getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite'));
    const stored = SnapshotRowSchema.parse(
      database.prepare('SELECT model_preset_json FROM chat_sessions WHERE id = ?').get(sessionId),
    );
    const snapshot = z.record(z.string(), JsonValueSchema).parse(JSON.parse(stored.model_preset_json));
    delete snapshot.SpeculativeDynamic;
    database
      .prepare('UPDATE chat_sessions SET model_preset_json = ? WHERE id = ?')
      .run(JSON.stringify(snapshot), sessionId);

    const loaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId));
    assert.equal(loaded?.modelPreset.SpeculativeDynamic, mockModelPreset().SpeculativeDynamic);
    assert.equal(loaded?.modelPreset.id, 'preset-a');
    assert.equal(loaded?.modelPreset.Model, 'model-a');
    assert.equal(readChatSessions(runtimeRoot).length, 1);
  });
});

test('a preset snapshot carrying a field this repo removed still fails loudly', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-unsupported-field';

    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'Unsupported Session',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ id: 'preset-a', Model: 'model-a', NumCtx: 4096 }),
      presetId: 'chat',
      mode: 'chat',
      planRepoRoot: repoRoot,
      orchestratorRunId: null,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      messages: [],
    });
    const database = getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite'));
    const stored = SnapshotRowSchema.parse(
      database.prepare('SELECT model_preset_json FROM chat_sessions WHERE id = ?').get(sessionId),
    );
    const snapshot = z.record(z.string(), JsonValueSchema).parse(JSON.parse(stored.model_preset_json));
    snapshot.PenaltyRange = 4096;
    database
      .prepare('UPDATE chat_sessions SET model_preset_json = ? WHERE id = ?')
      .run(JSON.stringify(snapshot), sessionId);

    assert.throws(
      () => readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId)),
      /Unsupported model preset field PenaltyRange/u,
    );
  });
});

test('chat sessions persist webSearchEnabled', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-web-search';

    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'Web Session',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ Model: 'model-a', NumCtx: 4096 }),
      thinkingEnabled: true,
      webSearchEnabled: true,
      presetId: 'chat',
      mode: 'chat',
      planRepoRoot: repoRoot,
      orchestratorRunId: null,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      messages: [],
    });

    const loaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId));
    assert.ok(loaded);
    assert.equal(loaded.webSearchEnabled, true);

    saveChatSession(runtimeRoot, { ...loaded, webSearchEnabled: false });
    const reloaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId));
    assert.equal(reloaded?.webSearchEnabled, false);
  });
});

test('chat timeline bubbles persist typed tool payload fields', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-timeline-bubbles';

    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'Timeline Session',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ Model: 'model-a', NumCtx: 4096 }),
      thinkingEnabled: true,
      presetId: 'repo-search',
      mode: 'repo-search',
      planRepoRoot: repoRoot,
      orchestratorRunId: null,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      messages: [{
        id: 'tool-1',
        role: 'assistant',
        kind: 'assistant_tool_call',
        content: 'rg -n "timeline" .',
        inputTokensEstimate: 0,
        outputTokensEstimate: 9,
        thinkingTokens: 0,
        promptCacheTokens: null,
        promptEvalTokens: 44,
        toolCallCommand: 'rg -n "timeline" .',
        toolCallActivityKind: 'search',
        toolCallActivitySubject: { kind: 'none' },
        toolCallTurn: 2,
        toolCallMaxTurns: 5,
        toolCallExitCode: 0,
        toolCallPromptTokenCount: 44,
        toolCallOutputSnippet: 'src/chat.ts:1:timeline',
        toolCallOutput: 'src/chat.ts:1:timeline\nsrc/ui.tsx:2:bubble',
        toolCallExecutionState: 'completed',
        toolCallStatus: 'done',
        createdAtUtc: new Date().toISOString(),
        sourceRunId: 'run-tool',
      }],
    });

    const loaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId));
    const message = loaded?.messages?.[0];
    assert.equal(message?.kind, 'assistant_tool_call');
    assert.equal(message?.toolCallCommand, 'rg -n "timeline" .');
    assert.equal(message?.toolCallActivityKind, 'search');
    assert.equal(message?.toolCallTurn, 2);
    assert.equal(message?.toolCallMaxTurns, 5);
    assert.equal(message?.toolCallExitCode, 0);
    assert.equal(message?.toolCallPromptTokenCount, 44);
    assert.equal(message?.toolCallOutputSnippet, 'src/chat.ts:1:timeline');
    assert.equal(message?.toolCallOutput, 'src/chat.ts:1:timeline\nsrc/ui.tsx:2:bubble');
  });
});

test('chat session persistence keeps typed tool and timing fields', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const session: ChatSession = {
      id: 'typed-session',
      title: 'Typed Session',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ Model: 'model-a', NumCtx: 4096 }),
      thinkingEnabled: true,
      webSearchEnabled: false,
      presetId: 'repo-search',
      mode: 'repo-search',
      planRepoRoot: runtimeRoot,
      orchestratorRunId: null,
      createdAtUtc: '2026-01-01T00:00:00.000Z',
      updatedAtUtc: '2026-01-01T00:00:00.000Z',
      messages: [{
        id: 'm1',
        role: 'assistant',
        kind: 'assistant_tool_call',
        content: 'rg -n Dict src',
        inputTokensEstimate: 3,
        outputTokensEstimate: 5,
        thinkingTokens: 7,
        inputTokensEstimated: false,
        outputTokensEstimated: false,
        thinkingTokensEstimated: false,
        promptCacheTokens: 1,
        promptEvalTokens: 2,
        promptTokensPerSecond: 10,
        generationTokensPerSecond: 20,
        requestDurationMs: 30,
        promptEvalDurationMs: 40,
        generationDurationMs: 50,
        requestStartedAtUtc: '2026-01-01T00:00:01.000Z',
        thinkingStartedAtUtc: '2026-01-01T00:00:02.000Z',
        thinkingEndedAtUtc: '2026-01-01T00:00:03.000Z',
        answerStartedAtUtc: '2026-01-01T00:00:04.000Z',
        answerEndedAtUtc: '2026-01-01T00:00:05.000Z',
        speculativeAcceptedTokens: 6,
        speculativeGeneratedTokens: 8,
        throughput: TYPED_THROUGHPUT,
        thinkingContent: 'thinking',
        toolCallCommand: 'rg -n Dict src',
        toolCallActivityKind: 'search',
        toolCallActivitySubject: { kind: 'file', value: 'Dict.ts' },
        toolCallExecutionState: 'completed',
        toolCallStatus: 'done',
        toolCallTurn: 1,
        toolCallMaxTurns: 2,
        toolCallExitCode: 0,
        toolCallPromptTokenCount: 11,
        toolCallOutputSnippet: 'snippet',
        toolCallOutput: 'full output',
        createdAtUtc: '2026-01-01T00:00:06.000Z',
        sourceRunId: 'run-1',
        compressedIntoSummary: false,
        groundingStatus: 'fetched',
      }],
    };

    saveChatSession(runtimeRoot, session);

    const reloaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, 'typed-session'));
    assert.equal(reloaded?.messages?.[0]?.kind, 'assistant_tool_call');
    assert.equal(reloaded?.messages?.[0]?.toolCallCommand, 'rg -n Dict src');
    assert.equal(reloaded?.messages?.[0]?.toolCallActivityKind, 'search');
    assert.equal(reloaded?.messages?.[0]?.groundingStatus, 'fetched');
    assert.equal(reloaded?.messages?.[0]?.promptEvalDurationMs, 40);
    assert.equal(reloaded?.messages?.[0]?.generationTokensPerSecond, 20);
    assert.deepEqual(reloaded?.messages?.[0]?.throughput, TYPED_THROUGHPUT);
    assert.deepEqual(reloaded?.messages?.[0]?.throughput, TYPED_THROUGHPUT);
  });
});

test('deleteChatSession removes DB rows and reports existence correctly', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-delete-test';

    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'Delete Me',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ Model: null, NumCtx: 1024 }),
      planRepoRoot: 'C:/repo',
      orchestratorRunId: null,
      presetId: 'chat',
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      messages: [],
    });

    assert.equal(deleteChatSession(runtimeRoot, sessionId), true);
    assert.equal(deleteChatSession(runtimeRoot, sessionId), false);
    assert.equal(readChatSessions(runtimeRoot).length, 0);
  });
});

test('saveChatSession rejects a missing preset id instead of deriving it from mode', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');

    assert.throws(
      () => saveChatSession(runtimeRoot, {
        id: 'missing-preset',
        title: 'Missing preset',
        modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
        modelPreset: mockModelPreset({ Model: null, NumCtx: 1024 }),
        planRepoRoot: 'C:/repo',
        orchestratorRunId: null,
        mode: 'plan',
        createdAtUtc: new Date().toISOString(),
        updatedAtUtc: new Date().toISOString(),
        messages: [],
      }),
      /Chat session presetId is required\./u,
    );
  });
});

test('chat messages round-trip their image data URIs', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-images';

    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'Image Session',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ Model: 'model-a', NumCtx: 4096 }),
      thinkingEnabled: true,
      presetId: 'chat',
      mode: 'chat',
      planRepoRoot: repoRoot,
      orchestratorRunId: null,
      createdAtUtc: new Date().toISOString(),
      updatedAtUtc: new Date().toISOString(),
      messages: [{
        id: 'user-1',
        role: 'user',
        kind: 'user_text',
        content: 'what is this?',
        images: ['data:image/png;base64,AAAA'],
        inputTokensEstimate: 4,
        outputTokensEstimate: 0,
        thinkingTokens: 0,
        promptCacheTokens: null,
        promptEvalTokens: null,
        createdAtUtc: new Date().toISOString(),
        sourceRunId: null,
      }],
    });

    const loaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId));
    assert.deepEqual(loaded?.messages?.[0]?.images, ['data:image/png;base64,AAAA']);
  });
});

test('buildChatHistoryMessages replays the compacted shape without the dropped turns', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const session = saveCompactionSession(runtimeRoot, [
      compactionMessage({ id: 'u0', role: 'user', kind: 'user_text', content: 'first question', compressedIntoSummary: true }),
      compactionMessage({ id: 'a0', kind: 'assistant_answer', content: 'first answer', compressedIntoSummary: true }),
      compactionMessage({ id: 's0', kind: 'compaction_summary', content: 'SUMMARY OF THE FIRST EXCHANGE' }),
      compactionMessage({ id: 'u1', role: 'user', kind: 'user_text', content: 'second question' }),
      compactionMessage({ id: 'a1', kind: 'assistant_answer', content: 'second answer' }),
    ]);

    const history = buildChatHistoryMessages(mockOfflineSiftConfig(), session);

    assert.deepEqual(history.map((message) => message.role), ['assistant', 'user', 'assistant']);
    assert.match(String(history[0].content), /^\[CONTEXT COMPACTED/u);
    assert.match(String(history[0].content), /SUMMARY OF THE FIRST EXCHANGE/u);
    assert.equal(history.some((message) => String(message.content).includes('first answer')), false);
  });
});

test('chat replay reuses the engine compaction message, so both paths frame the summary identically', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const session = saveCompactionSession(runtimeRoot, [
      compactionMessage({ id: 'u0', role: 'user', kind: 'user_text', content: 'dropped question', compressedIntoSummary: true }),
      compactionMessage({ id: 's0', kind: 'compaction_summary', content: 'SUMMARY TEXT' }),
      compactionMessage({ id: 'u1', role: 'user', kind: 'user_text', content: 'live question' }),
    ]);

    const history = buildChatHistoryMessages(mockOfflineSiftConfig(), session);

    assert.deepEqual(history[0], { ...buildCompactionSummaryMessage('SUMMARY TEXT'), chatMessageId: 's0' });
  });
});

test('manual condense reports the summarizer retry through the logger it is given', async () => {
  await withTempRepoAsync(async (repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const session = saveCompactionSession(runtimeRoot, [
      compactionMessage({ id: 'u0', role: 'user', kind: 'user_text', content: 'a question' }),
      compactionMessage({ id: 'a0', kind: 'assistant_answer', content: 'an answer' }),
    ]);
    const logged: Array<Record<string, JsonSerializable>> = [];

    const recorder = createTestChatRunRecorder(runtimeRoot, session, mockOfflineSiftConfig(), { operationKind: 'condense', content: '', images: [], imageMeta: [] });
    // Mirrors route admission, which journals the granted model before condense runs.
    recorder.recordModelAdmitted(getActiveModelPreset(mockOfflineSiftConfig()), getConfiguredEngineNumCtx(mockOfflineSiftConfig()));
    const updated = await condenseChatSession(
      recorder,
      mockOfflineSiftConfig(),
      session,
      [{ content: '' }, { content: 'RECOVERED SUMMARY' }],
      { path: 'memory', write: (event) => { logged.push(event); } },
    );

    const summaryRow = updated.messages?.find((message) => message.kind === 'compaction_summary');
    assert.equal(summaryRow?.content, 'RECOVERED SUMMARY');
    const retry = logged.find((event) => event.kind === 'turn_compaction_summary_retry');
    assert.ok(retry);
    // Condense is not a loop turn, so it must not claim one.
    assert.equal(retry.turn, null);
    assert.deepEqual(
      logged.filter((event) => event.kind === 'prompt_cache_epoch_reset'),
      [{
        kind: 'prompt_cache_epoch_reset',
        taskId: session.id,
        turn: null,
        reason: 'context_compaction',
        droppedMessageCount: 2,
      }],
    );
  });
});

test('stopped transcript segments round-trip through the chat database', () => {
  withTempRepo((repoRoot) => {
    const runtimeRoot = path.join(repoRoot, '.siftkit');
    const sessionId = 'session-stopped-transcript';
    const savedAt = new Date().toISOString();
    saveChatSession(runtimeRoot, {
      id: sessionId,
      title: 'Stopped transcript',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ Model: 'model-a', NumCtx: 4096 }),
      presetId: 'chat',
      mode: 'chat',
      planRepoRoot: repoRoot,
      orchestratorRunId: null,
      createdAtUtc: savedAt,
      updatedAtUtc: savedAt,
      messages: [
        {
          id: 'stopped-user', role: 'user', kind: 'user_text', content: 'do the thing',
          inputTokensEstimate: 1, outputTokensEstimate: 0, thinkingTokens: 0,
          createdAtUtc: savedAt, sourceRunId: null,
        },
        {
          id: 'stopped-narration', role: 'assistant', kind: 'assistant_narration', content: 'Inspecting files.',
          inputTokensEstimate: 0, outputTokensEstimate: 2, thinkingTokens: 0,
          createdAtUtc: savedAt, sourceRunId: null,
        },
        {
          id: 'stopped-tool', role: 'assistant', kind: 'assistant_tool_call', content: 'read path="index.ts"',
          inputTokensEstimate: 0, outputTokensEstimate: 0, thinkingTokens: 0,
          toolCallCommand: 'read path="index.ts"',
          toolCallActivityKind: 'read',
          toolCallActivitySubject: { kind: 'file', value: 'index.ts' },
          toolCallTurn: 1,
          toolCallMaxTurns: 2,
          toolCallExitCode: null,
          toolCallExecutionState: 'uncertain',
          toolCallStatus: 'stopped',
          createdAtUtc: savedAt,
          sourceRunId: null,
        },
        {
          id: 'stopped-answer', role: 'assistant', kind: 'assistant_answer', content: 'partial\n\n*Stopped by user.*',
          inputTokensEstimate: 0, outputTokensEstimate: 3, thinkingTokens: 0,
          createdAtUtc: savedAt, sourceRunId: null,
        },
      ],
    });

    const loaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId));
    assert.deepEqual(
      (loaded?.messages ?? []).map((message) => message.kind),
      ['user_text', 'assistant_narration', 'assistant_tool_call', 'assistant_answer'],
    );
    const toolMessage = (loaded?.messages ?? []).find((message) => message.kind === 'assistant_tool_call');
    assert.equal(toolMessage?.toolCallStatus, 'stopped');

    getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite'))
      .prepare(`UPDATE chat_messages SET role = 'system' WHERE id = 'stopped-user'`)
      .run();
    assert.throws(
      () => readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId)),
      /user|assistant/u,
    );
    getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite'))
      .prepare(`UPDATE chat_messages SET role = 'user' WHERE id = 'stopped-user'`)
      .run();
    getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite'))
      .prepare(`UPDATE chat_messages SET kind = 'assistant_bogus' WHERE id = 'stopped-user'`)
      .run();
    assert.throws(
      () => readChatSessionFromPath(getChatSessionPath(runtimeRoot, sessionId)),
      /Invalid option/u,
    );
  });
});

function completedToolRow(requestId: string, toolCallId: string, options: { output?: string; snippet: string; createdAtUtc: string }): ChatMessage {
  return PersistedChatTranscriptMessageSchema.parse({
    id: buildChatMessageId(buildChatRunMessageIdPrefix(requestId), { kind: 'tool', toolCallId: toolCallId }),
    role: 'assistant', kind: 'assistant_tool_call', content: 'read path="doc.txt"',
    inputTokensEstimate: 0, outputTokensEstimate: 0, thinkingTokens: 0,
    toolCallCommand: 'read path="doc.txt"', toolCallActivityKind: 'read',
    toolCallActivitySubject: { kind: 'file', value: 'doc.txt' },
    toolCallTurn: 1, toolCallMaxTurns: 2, toolCallExitCode: 0,
    toolCallOutputSnippet: options.snippet,
    ...(options.output === undefined ? {} : { toolCallOutput: options.output }),
    toolCallExecutionState: 'completed',
    toolCallStatus: 'done', createdAtUtc: options.createdAtUtc, sourceRunId: requestId,
  });
}

function stoppedTurnSession(id: string, createdAtUtc: string): ChatSession {
  return {
    id, title: 'Stopped writer', modelPresetId: 'default', modelPresetOverrideId: null, reasoningEffortOverride: null,
    modelPreset: mockModelPreset({ id: 'default', Model: 'managed.exl3', NumCtx: 8192 }),
    planRepoRoot: 'C:/repo', presetId: 'chat', mode: 'chat', createdAtUtc, updatedAtUtc: createdAtUtc, messages: [],
    orchestratorRunId: null,
  };
}

test('replay refuses a preview-only completed row and replays an empty full result verbatim', () => {
  const createdAtUtc = '2026-09-03T12:00:00.000Z';
  const config = mockOfflineSiftConfig();
  const previewOnlySession: ChatSession = {
    ...stoppedTurnSession('replay-preview', createdAtUtc),
    messages: [completedToolRow('run-replay', 'tc_0', { snippet: 'a preview', createdAtUtc })],
  };
  assert.throws(
    () => buildChatHistoryMessages(config, previewOnlySession),
    (error: Error) => error instanceof ChatToolResultsError && error.reason === 'missing_result' && error.message.includes('tc_0'),
  );
  const emptyOutputSession: ChatSession = {
    ...stoppedTurnSession('replay-empty', createdAtUtc),
    messages: [completedToolRow('run-replay', 'tc_1', { snippet: '', output: '', createdAtUtc })],
  };
  const emptyOutputReplay = buildChatHistoryMessages(config, emptyOutputSession).find((message) => message.role === 'tool');
  assert.ok(emptyOutputReplay);
  assert.equal(emptyOutputReplay.content, '');
});

test('a migrated stale marker-67 database accepts stopped tool rows and keeps its existing history', () => {
  const runtimeRoot = createManagedTempDir('siftkit-legacy-check-store-');
  const databasePath = path.join(runtimeRoot, 'runtime.sqlite');
  seedLegacyChatDatabase(databasePath);
  closeAllRuntimeDatabases();

  const reader = openStoredRuntimeDatabase(databasePath);
  let rowsBeforeUpgrade: ChatMessageRow[];
  try {
    rowsBeforeUpgrade = readChatMessageRows(reader);
  } finally {
    reader.close();
  }

  const savedAt = '2026-09-10T12:19:37.005Z';
  try {
    saveChatSession(runtimeRoot, {
      id: 'stopped-after-migration',
      title: 'Stopped after migration',
      modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
      modelPreset: mockModelPreset({ Model: 'model-a', NumCtx: 4096 }),
      presetId: 'chat',
      mode: 'chat',
      planRepoRoot: 'C:/repo',
      orchestratorRunId: null,
      createdAtUtc: savedAt,
      updatedAtUtc: savedAt,
      messages: [
        {
          id: 'stopped-user', role: 'user', kind: 'user_text', content: 'remove the file',
          inputTokensEstimate: 1, outputTokensEstimate: 0, thinkingTokens: 0,
          createdAtUtc: savedAt, sourceRunId: null,
        },
        {
          id: 'stopped-tool', role: 'assistant', kind: 'assistant_tool_call',
          content: 'Remove-Item research/brawl_sim/physics.py',
          inputTokensEstimate: 0, outputTokensEstimate: 0, thinkingTokens: 0,
          toolCallCommand: 'Remove-Item research/brawl_sim/physics.py',
          toolCallActivityKind: 'command',
          toolCallActivitySubject: { kind: 'file', value: 'research/brawl_sim/physics.py' },
          toolCallTurn: 41,
          toolCallMaxTurns: 120,
          toolCallExitCode: null,
          toolCallExecutionState: 'uncertain',
          toolCallStatus: 'stopped',
          createdAtUtc: savedAt,
          sourceRunId: null,
        },
      ],
    });
  } finally {
    closeAllRuntimeDatabases();
  }

  const reopened = openStoredRuntimeDatabase(databasePath);
  try {
    const legacyRows = readChatMessageRows(reopened).filter((row) => row.session_id === LEGACY_FIXTURE_SESSION_ID);
    // The upgrade records the execution state the legacy tool row never had; everything else is untouched.
    assert.deepEqual(legacyRows, rowsBeforeUpgrade.map((row) => row.kind === 'assistant_tool_call' && row.tool_call_status === 'done'
      ? { ...row, tool_call_execution_state: 'completed' } : row));
  } finally {
    reopened.close();
  }

  try {
    const loaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, 'stopped-after-migration'));
    const toolMessage = (loaded?.messages ?? []).find((message) => message.kind === 'assistant_tool_call');
    assert.equal(toolMessage?.toolCallStatus, 'stopped');
    assert.equal(readChatSessions(runtimeRoot).length, 2);
  } finally {
    closeAllRuntimeDatabases();
  }
});

test('a tool row with no recorded execution state is refused instead of inferred from its display status', () => {
  const runtimeRoot = createManagedTempDir('siftkit-tool-state-required-');
  const at = '2026-09-10T12:19:37.005Z';
  saveChatSession(runtimeRoot, {
    id: 'state-required', title: 'State required', modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'preset-a',
    modelPreset: mockModelPreset({ Model: 'model-a', NumCtx: 4096 }), presetId: 'chat', mode: 'chat',
    planRepoRoot: 'C:/repo', createdAtUtc: at, updatedAtUtc: at,
    orchestratorRunId: null,
    messages: [{
      id: 'tool', role: 'assistant', kind: 'assistant_tool_call', content: 'rg physics',
      inputTokensEstimate: 0, outputTokensEstimate: 0, thinkingTokens: 0,
      toolCallCommand: 'rg physics', toolCallActivityKind: 'command', toolCallActivitySubject: { kind: 'none' },
      toolCallTurn: 1, toolCallMaxTurns: 10, toolCallExitCode: 0, toolCallExecutionState: 'completed', toolCallStatus: 'done',
      createdAtUtc: at, sourceRunId: null,
    }],
  });
  getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite'))
    .prepare("UPDATE chat_messages SET tool_call_execution_state = NULL WHERE id = 'tool'").run();
  assert.throws(() => readChatSessionFromPath(getChatSessionPath(runtimeRoot, 'state-required')), /no recorded execution state/u);
});
