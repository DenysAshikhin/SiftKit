import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { getDefaultConfigObject } from '../src/config/defaults.ts';
import { getConfiguredEngineNumCtx, getConfiguredModel } from '../src/config/getters.ts';
import { mockModelPreset } from './helpers/mock-config.ts';
import { ProgressWriter } from '../src/lib/progress-writer.ts';
import type {
  RepoSearchExecutionRequest,
  RepoSearchExecutionResult,
  RepoSearchProgressEvent,
} from '../src/repo-search/types.ts';
import {
  ChatRepoOperationRunner,
  type ChatRepoOperationRequest,
} from '../src/status-server/chat-repo-operation-runner.ts';
import { StatusEngineService } from '../src/status-server/engine-service.ts';
import {
  closeAllRuntimeDatabases,
} from '../src/state/runtime-db.ts';
import type { ChatMessage, ChatSession } from '../src/state/chat-sessions.ts';
import { buildMockScorecard } from './_test-helpers.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';
import { rasterBuffer, toDataUrl } from './helpers/image-fixtures.ts';
import { readImageDimensions } from '../src/llm-protocol/image-admission.ts';
import { buildChatHistoryMessages } from '../src/status-server/chat-history-import.ts';
import { ChatOperationPresetSelector } from '../src/status-server/chat-operation-preset.ts';
import type { GmailTools } from '../src/gmail/tools-types.ts';
import { createTestChatRunRecorder } from './helpers/chat-run-recorder.ts';
import { QuestionGate } from '../src/repo-search/engine/question-gate.ts';
import { ChatJournalStore } from '../src/state/chat-journal.ts';
import { getRuntimeDatabase } from '../src/state/runtime-db.ts';
import { getActiveModelPreset } from '../src/config/getters.ts';
import { admitImagesForPreset } from '../src/llm-protocol/preset-image-admission.ts';
import { ChatStreamProgressWriter } from '../src/status-server/chat-stream-progress-writer.ts';
import { ChatOperationBroadcast } from '../src/status-server/chat-operation-broadcast.ts';
import { CompositeRepoSearchProgressWriter } from '../src/status-server/operation-progress-writers.ts';
import { TranscriptManager } from '../src/repo-search/engine/transcript-manager.ts';

class RecordingProgressWriter extends ProgressWriter<RepoSearchProgressEvent> {
  readonly events: RepoSearchProgressEvent[] = [];

  get enabled(): boolean {
    return true;
  }

  write(event: RepoSearchProgressEvent): void {
    this.events.push(event);
  }
}

class StubStatusEngineService extends StatusEngineService {
  request: RepoSearchExecutionRequest | null = null;

  private readonly result: RepoSearchExecutionResult;
  private readonly failure: Error | null;

  constructor(
    result: RepoSearchExecutionResult,
    failure: Error | null = null,
  ) {
    super();
    this.result = result;
    this.failure = failure;
  }

  override async executeRepoSearch(request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    assert.ok(request.evidenceRecorder, 'repository Web operations require their admitted recorder');
    assert.ok(request.questionGate, 'repository Web operations are given their question gate');
    this.request = request;
    const transcript = new TranscriptManager({ systemPromptContent: 'system', historyMessages: request.history ?? [],
      initialUserContent: request.prompt, initialUserImages: request.initialUserImages ?? [], liveImagePathKeys: new Set(), contextRecorder: request.evidenceRecorder });
    const call = { toolCallId: 'native-1', displayToolCallId: 'tool-1', batchId: 'batch-1', turn: 1, indexInBatch: 0 };
    request.progressWriter?.write({ kind: 'context_warning', warningText: 'autoload skipped', elapsedMs: 0 });
    request.progressWriter?.write({ kind: 'thinking', thinkingText: this.result.scorecard.tasks[0]?.turnThinking?.[1] ?? '', turn: 1, maxTurns: 7 });
    request.evidenceRecorder.recordToolProposed({ call, toolName: 'grep', arguments: { pattern: 'target', path: 'src' },
      command: 'rg -n "target" src', activityKind: 'search', activitySubject: { kind: 'none' }, maxTurns: 7,
      promptTokenCount: 1200, executionState: 'proposed' });
    request.evidenceRecorder.recordToolStarted({ call, startedAtUtc: new Date().toISOString() });
    request.progressWriter?.write({
      kind: 'tool_start',
      toolCallId: 'tool-1',
      turn: 1,
      maxTurns: 7,
      activityKind: 'search',
      activitySubject: { kind: 'none' },
      command: 'rg -n "target" src',
      promptTokenCount: 1_200,
      thinkingTokenCount: 0,
      elapsedMs: 10,
    });
    request.evidenceRecorder.recordToolResult({ call, executionState: 'completed', exitCode: 0, output: 'src/main.ts:4:target',
      images: [], imageMeta: [], outputTokens: 8, outputTokensEstimated: false, promptTokenCount: 1200, finishedAtUtc: new Date().toISOString() });
    request.progressWriter?.write({
      kind: 'tool_result',
      toolCallId: 'tool-1',
      turn: 1,
      maxTurns: 7,
      activityKind: 'search',
      activitySubject: { kind: 'none' },
      command: 'rg -n "target" src',
      exitCode: 0,
      outputSnippet: 'src/main.ts:4:target',
      outputTokens: 8,
      outputTokensEstimated: false,
      promptTokenCount: 1_200,
      thinkingTokenCount: 0,
      elapsedMs: 20,
    });
    if (this.failure) {
      throw this.failure;
    }
    transcript.appendBatchExchange([{ action: { toolName: 'grep', args: { pattern: 'target', path: 'src' } }, toolCallId: 'native-1', toolContent: 'src/main.ts:4:target' }], '');
    transcript.beginTurn(2);
    transcript.pushAssistant({ role: 'assistant', content: this.result.scorecard.tasks[0]?.finalOutput ?? '' });
    return this.result;
  }
}

function buildResult(finalOutput: string): RepoSearchExecutionResult {
  const scorecard = buildMockScorecard(finalOutput);
  const task = scorecard.tasks[0];
  if (!task) {
    throw new Error('Mock scorecard must contain a task.');
  }
  task.turnThinking = { 1: 'inspect files' };
  task.commands = [{
    toolCallId: 'tc_0',
    command: 'rg -n "target" src',
    activityKind: 'search',
    activitySubject: { kind: 'none' },
    turn: 1,
    modelVisibleCommand: 'rg -n "target" src',
    safe: true,
    reason: null,
    exitCode: 0,
    output: 'src/main.ts:4:target',
    promptOutput: 'src/main.ts:4:target',
    outputTokens: 4,
    outputTokensEstimated: false,
  }];
  scorecard.totals.promptTokens = 20;
  scorecard.totals.promptCacheTokens = 3;
  scorecard.totals.promptEvalTokens = 10;
  scorecard.totals.promptEvalDurationMs = 500;
  scorecard.totals.outputTokens = 8;
  scorecard.totals.outputTokensEstimatedCount = 1;
  scorecard.totals.thinkingTokens = 2;
  scorecard.totals.thinkingTokensEstimatedCount = 1;
  scorecard.totals.generationDurationMs = 1_000;
  scorecard.totals.speculativeAcceptedTokens = 4;
  scorecard.totals.speculativeGeneratedTokens = 5;
  scorecard.throughput = {
    pp: { tokenCount: 10, durationMs: 500, tabbyWeightedTokens: 10, tabbyDurationMs: 500, requestCount: 1, missingInternalRequests: 0, missingTabbyRequests: 0 },
    decode: { tokenCount: 10, durationMs: 1_000, tabbyWeightedTokens: 10, tabbyDurationMs: 1_000, requestCount: 1, missingInternalRequests: 0, missingTabbyRequests: 0 },
  };
  task.groundingStatus = 'fetched';
  return {
    requestId: 'engine-request',
    transcriptPath: 'transcript.jsonl',
    artifactPath: 'artifact.json',
    scorecard,
    // The engine's per-turn records are what the answer row is built from; the scorecard totals
    // above only feed the rate and cache fields.
    turnRecords: [{
      turn: 1, promptTokens: 20, thinkingTokens: 2, outputTokens: 8, toolTokens: 4,
      generatedChars: 32, thinkingTokensEstimated: true, outputTokensEstimated: true,
    }],
  };
}

function createSession(): ChatSession {
  return {
    id: 'session-1',
    title: 'Session',
    modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'default',
    modelPreset: mockModelPreset({ id: 'default', Model: 'test-model', NumCtx: 4096 }),
    thinkingEnabled: true,
    webSearchEnabled: false,
    presetId: 'summary',
    mode: 'chat',
    planRepoRoot: process.cwd(),
    orchestratorRunId: null,
    createdAtUtc: '2026-07-28T00:00:00.000Z',
    updatedAtUtc: '2026-07-28T00:00:00.000Z',
    messages: [],
  };
}

type ChatFixtureMessageOverrides = {
  id: string;
  role?: 'user' | 'assistant';
  kind?: 'user_text' | 'assistant_answer' | 'compaction_summary';
  content?: string;
  compressedIntoSummary?: boolean;
};

function chatFixtureMessage(overrides: ChatFixtureMessageOverrides): ChatMessage {
  return {
    id: overrides.id,
    role: overrides.role ?? 'assistant',
    kind: overrides.kind ?? 'assistant_answer',
    content: overrides.content ?? '',
    inputTokensEstimate: 0,
    outputTokensEstimate: 0,
    thinkingTokens: 0,
    createdAtUtc: '2026-07-28T00:00:00.000Z',
    ...(overrides.compressedIntoSummary === undefined ? {} : { compressedIntoSummary: overrides.compressedIntoSummary }),
  };
}

type RunnerTestRequest = Omit<ChatRepoOperationRequest, 'recorder' | 'questionGate'> & { maxTurns?: number };

/** The mail capability the runner threads to the engine; no test here asks a mailbox anything. */
const noMailGmail: GmailTools = {
  offersTools: () => false,
  accounts: () => [],
  describe: async () => {
    throw new Error('a chat-launched plan run has no reason to describe the mailbox');
  },
  search: async () => '',
  read: async () => '',
  labels: async () => '',
};

function createRequest(
  runtimeRoot: string,
  engineService: StatusEngineService,
  progressWriter: ProgressWriter<RepoSearchProgressEvent>,
): RunnerTestRequest {
  const config = getDefaultConfigObject();
  const activeModelPreset = config.Server.ModelPresets.Presets.find(
    (preset) => preset.id === config.Server.ModelPresets.ActivePresetId,
  );
  if (!activeModelPreset) {
    throw new Error('Default config must contain its active model preset.');
  }
  activeModelPreset.Model = 'test-model';
  const session = createSession();
  session.modelPresetId = activeModelPreset.id;
  return {
    runtimeRoot,
    session,
    config,
    content: 'find target',
    images: [],
    repoRoot: process.cwd(),
    statusBackendUrl: 'http://127.0.0.1:4765/status',
    engineService,
    gmail: noMailGmail,
    progressWriter,
    requestId: 'route-request',
    maxTurns: 7,
    logFile: 'operation.log',
    availableModels: ['test-model'],
    mockResponses: [{ content: "done" }],
    mockCommandResults: {},
  };
}

/** Mirrors route admission: the selected preset and turn limit are recorded before the runner sees them. */
function admitRequest(request: RunnerTestRequest, operation: 'plan' | 'repo-search'): ChatRepoOperationRequest {
  const selected = new ChatOperationPresetSelector(request.config.Presets).select(request.session, operation);
  const admitted = admitImagesForPreset(getActiveModelPreset(request.config), request.images);
  const { maxTurns, ...runnerRequest } = request;
  const recorder = createTestChatRunRecorder(request.runtimeRoot, request.session, request.config, {
    operationKind: operation, content: request.content, images: admitted.map(image => image.dataUrl), imageMeta: admitted.map(image => image.metadata),
  }, { presetId: selected.preset.id, maxTurns: maxTurns ?? selected.preset.maxTurns, webSearchEnabled: selected.session.webSearchEnabled === true });
  recorder.recordModelAdmitted(getActiveModelPreset(request.config), getConfiguredEngineNumCtx(request.config));
  return { ...runnerRequest, recorder, questionGate: new QuestionGate(recorder), progressWriter: new CompositeRepoSearchProgressWriter(
    new ChatStreamProgressWriter(new ChatOperationBroadcast(), null, true, recorder), request.progressWriter) };
}

test('chat repo operation runner executes and persists equivalent plan and repo-search data', async () => {
  for (const operation of ['plan', 'repo-search'] as const) {
    const runtimeRoot = createManagedTempDir(`siftkit-chat-${operation}-`);
    const progressWriter = new RecordingProgressWriter();
    const engineResult = buildResult(`${operation} complete`);
    if (operation === 'plan') {
      const task = engineResult.scorecard.tasks[0];
      if (!task) {
        throw new Error('Mock scorecard must contain a task.');
      }
      task.turnThinking = { 1: '' };
    }
    const engineService = new StubStatusEngineService(engineResult);
    try {
      const runner = new ChatRepoOperationRunner();
      const request = createRequest(runtimeRoot, engineService, progressWriter);
      request.images = [toDataUrl('image/png', rasterBuffer('png', 1, 1))];
      const activePreset = request.config.Server.ModelPresets.Presets.find(
        (preset) => preset.id === request.config.Server.ModelPresets.ActivePresetId,
      );
      if (!activePreset) {
        throw new Error('Default config must contain its active model preset.');
      }
      activePreset.Backend = 'exl3';
      activePreset.VisionEnabled = true;
      if (operation === 'repo-search') {
        request.maxTurns = undefined;
        request.session.webSearchEnabled = true;
      }
      const result = operation === 'plan'
        ? await runner.run('plan', admitRequest(request, 'plan'))
        : await runner.run('repo-search', admitRequest(request, 'repo-search'));
      const engineRequest = engineService.request;
      if (!engineRequest) {
        throw new Error('Expected the engine request to be captured.');
      }

      assert.equal(engineRequest.presetId, operation);
      assert.equal(engineRequest.taskKind, operation);
      assert.equal(engineRequest.repoRoot, process.cwd());
      assert.deepEqual(engineRequest.initialUserImages, request.images);
      assert.equal(engineRequest.requestId, 'route-request');
      assert.equal(engineRequest.maxTurns, operation === 'plan' ? 7 : 45);
      // The admitted config alone decides the model; there is no separate model argument.
      if (!engineRequest.config) {
        throw new Error('Expected the engine request to carry a config.');
      }
      assert.equal(getConfiguredModel(engineRequest.config), 'test-model');
      // Web tools are always in the surface; per-session intent travels on webToolsEnabled
      // and the web tool policy decides whether they are actually offered.
      assert.equal(engineRequest.allowedTools?.includes('web_search'), true);
      assert.equal(engineRequest.allowedTools?.includes('web_fetch'), false);
      assert.equal(engineRequest.webToolsEnabled, operation === 'repo-search');
      assert.match(engineRequest.prompt, operation === 'plan' ? /implementation plan/u : /^find target$/u);
      assert.equal(result.updatedSession.presetId, operation);
      assert.equal(result.updatedSession.mode, operation);
      assert.equal(result.updatedSession.planRepoRoot, process.cwd());
      assert.deepEqual(
        result.updatedSession.messages?.map((message) => message.kind),
        operation === 'plan'
          ? ['user_text', 'assistant_tool_call', 'assistant_answer']
          : ['user_text', 'assistant_thinking', 'assistant_tool_call', 'assistant_answer'],
      );
      assert.deepEqual(
        result.updatedSession.messages?.find((message) => message.kind === 'user_text')?.images,
        request.images,
      );
      const answer = result.updatedSession.messages?.find((message) => message.kind === 'assistant_answer');
      const tool = result.updatedSession.messages?.find((message) => message.kind === 'assistant_tool_call');
      assert.equal(tool?.toolCallActivityKind, 'search');
      assert.equal(answer?.outputTokensEstimate, 8);
      assert.equal(answer?.outputTokensEstimated, true);
      // Per-step rows own thinking; the answer row owns only the answer.
      assert.equal(answer?.thinkingTokens, 0);
      assert.equal(answer?.thinkingTokensEstimated, false);
      assert.equal(answer?.promptCacheTokens, 3);
      assert.equal(answer?.promptEvalTokens, 10);
      assert.equal(answer?.promptTokensPerSecond, 20);
      assert.equal(answer?.generationTokensPerSecond, 10);
      assert.equal(answer?.speculativeAcceptedTokens, 4);
      assert.equal(answer?.speculativeGeneratedTokens, 5);
      assert.equal(answer?.groundingStatus, operation === 'repo-search' ? 'fetched' : null);
      assert.equal(result.repoSearch.requestId, 'engine-request');
      assert.equal(result.repoSearch.transcriptPath, 'transcript.jsonl');
      assert.equal(result.repoSearch.artifactPath, 'artifact.json');
      assert.equal(result.repoSearch.scorecard.tasks[0]?.finalOutput, `${operation} complete`);
      assert.deepEqual(
        progressWriter.events.map((event) => event.kind),
        ['context_warning', 'thinking', 'tool_start', 'tool_result'],
      );
    } finally {
      closeAllRuntimeDatabases();
      fs.rmSync(runtimeRoot, { force: true, recursive: true });
    }
  }
});

test('chat repo operations inherit the chat conversation history without a system prompt', async () => {
  for (const operation of ['plan', 'repo-search'] as const) {
    const runtimeRoot = createManagedTempDir(`siftkit-chat-history-${operation}-`);
    const engineService = new StubStatusEngineService(buildResult(`${operation} complete`));
    try {
      const runner = new ChatRepoOperationRunner();
      const request = createRequest(runtimeRoot, engineService, new RecordingProgressWriter());
      request.session.messages = [
        chatFixtureMessage({ id: 'u0', role: 'user', kind: 'user_text', content: 'pre-compaction question', compressedIntoSummary: true }),
        chatFixtureMessage({ id: 's0', kind: 'compaction_summary', content: 'SUMMARY OF THE FIRST EXCHANGE' }),
        chatFixtureMessage({ id: 'u1', role: 'user', kind: 'user_text', content: 'post-compaction question' }),
        chatFixtureMessage({ id: 'a1', kind: 'assistant_answer', content: 'post-compaction answer' }),
      ];
      if (operation === 'plan') {
        await runner.run('plan', admitRequest(request, 'plan'));
      } else {
        await runner.run('repo-search', admitRequest(request, 'repo-search'));
      }
      const engineRequest = engineService.request;
      if (!engineRequest) {
        throw new Error('Expected the engine request to be captured.');
      }
      const selected = new ChatOperationPresetSelector(request.config.Presets).select(request.session, operation);
      const expectedHistory = buildChatHistoryMessages(
        request.config,
        { ...selected.session, planRepoRoot: request.repoRoot },
      );
      assert.deepEqual(engineRequest.history, expectedHistory);
      const contents = expectedHistory.map((message) => String(message.content));
      assert.ok(contents.some((content) => content.includes('SUMMARY OF THE FIRST EXCHANGE')));
      assert.ok(contents.some((content) => content.includes('post-compaction question')));
      assert.ok(contents.some((content) => content.includes('post-compaction answer')));
      assert.ok(!contents.some((content) => content.includes('pre-compaction question')));
      assert.equal('systemPrompt' in engineRequest, false);
    } finally {
      closeAllRuntimeDatabases();
      fs.rmSync(runtimeRoot, { force: true, recursive: true });
    }
  }
});

test('chat repo operation runner propagates engine failures while retaining the admitted submission', async () => {
  const runtimeRoot = createManagedTempDir('siftkit-chat-failure-');
  const engineService = new StubStatusEngineService(buildResult('unused'), new Error('engine failed'));
  try {
    const runner = new ChatRepoOperationRunner();
    await assert.rejects(
      runner.run('plan', admitRequest(createRequest(runtimeRoot, engineService, new RecordingProgressWriter()), 'plan')),
      /engine failed/u,
    );
    const journal = new ChatJournalStore(getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite')));
    const run = journal.listSessionRuns(createSession().id)[0];
    assert.ok(run);
    assert.equal(journal.readAfter(run.operationId, 0, 1)[0]?.event.kind, 'run_started');
  } finally {
    closeAllRuntimeDatabases();
    fs.rmSync(runtimeRoot, { force: true, recursive: true });
  }
});

test('chat repo operation runner keeps text-only GPU OOMs unlabelled as image encoding', async () => {
  const runtimeRoot = createManagedTempDir('siftkit-chat-text-oom-');
  const engineService = new StubStatusEngineService(
    buildResult('unused'),
    new Error('cudaMalloc failed: out of memory'),
  );
  try {
    const request = createRequest(runtimeRoot, engineService, new RecordingProgressWriter());

    await assert.rejects(
      () => new ChatRepoOperationRunner().run('plan', admitRequest(request, 'plan')),
      (error: Error) => {
        assert.equal(error.message, 'cudaMalloc failed: out of memory');
        assert.doesNotMatch(error.message, /encoding an image/u);
        return true;
      },
    );
  } finally {
    closeAllRuntimeDatabases();
    fs.rmSync(runtimeRoot, { force: true, recursive: true });
  }
});

test('chat repo operation runner admits oversized images before engine and persistence for both operations', async () => {
  const oversizedUrl = toDataUrl('image/png', rasterBuffer('png', 2000, 1000));
  for (const operation of ['plan', 'repo-search'] as const) {
    const runtimeRoot = createManagedTempDir(`siftkit-chat-admit-${operation}-`);
    const engineService = new StubStatusEngineService(buildResult(`${operation} complete`));
    try {
      const request = createRequest(runtimeRoot, engineService, new RecordingProgressWriter());
      const activePreset = request.config.Server.ModelPresets.Presets.find(
        (preset) => preset.id === request.config.Server.ModelPresets.ActivePresetId,
      );
      if (!activePreset) {
        throw new Error('Default config must contain its active model preset.');
      }
      activePreset.Backend = 'exl3';
      activePreset.VisionEnabled = true;
      activePreset.VisionMaxImagePixels = 500_000;
      request.images = [oversizedUrl];
      const result = operation === 'plan'
        ? await new ChatRepoOperationRunner().run('plan', admitRequest(request, 'plan'))
        : await new ChatRepoOperationRunner().run('repo-search', admitRequest(request, 'repo-search'));
      const engineRequest = engineService.request;
      if (!engineRequest) {
        throw new Error('Expected the engine request to be captured.');
      }
      const admittedUrl = engineRequest.initialUserImages?.[0];
      assert.ok(admittedUrl);
      assert.notEqual(admittedUrl, oversizedUrl);
      const separator = admittedUrl.indexOf(';base64,');
      const dimensions = readImageDimensions(
        Buffer.from(admittedUrl.slice(separator + ';base64,'.length), 'base64'),
        admittedUrl.slice('data:'.length, separator),
      );
      assert.ok(dimensions.width * dimensions.height <= 500_000);
      const persisted = result.updatedSession.messages?.find((message) => message.kind === 'user_text');
      assert.deepEqual(persisted?.images, [admittedUrl]);
      assert.notDeepEqual(persisted?.images, request.images);
    } finally {
      closeAllRuntimeDatabases();
      fs.rmSync(runtimeRoot, { force: true, recursive: true });
    }
  }
});

test('chat repo operation runner rejects repo-search images when the selected model lacks vision', async () => {
  const runtimeRoot = createManagedTempDir('siftkit-chat-vision-off-');
  const engineService = new StubStatusEngineService(buildResult('unused'));
  try {
    const request = createRequest(runtimeRoot, engineService, new RecordingProgressWriter());
    const activePreset = request.config.Server.ModelPresets.Presets.find(
      (preset) => preset.id === request.config.Server.ModelPresets.ActivePresetId,
    );
    if (!activePreset) {
      throw new Error('Default config must contain its active model preset.');
    }
    activePreset.Backend = 'exl3';
    activePreset.VisionEnabled = false;
    request.images = ['data:image/png;base64,AAAA'];

    await assert.rejects(
      async () => new ChatRepoOperationRunner().run('repo-search', admitRequest(request, 'repo-search')),
      /Vision is not enabled for this preset/u,
    );
    assert.equal(engineService.request, null);
  } finally {
    closeAllRuntimeDatabases();
    fs.rmSync(runtimeRoot, { force: true, recursive: true });
  }
});

test('chat repo operation runner rejects plan images when image retention is zero', async () => {
  const runtimeRoot = createManagedTempDir('siftkit-chat-retention-zero-');
  const engineService = new StubStatusEngineService(buildResult('unused'));
  try {
    const request = createRequest(runtimeRoot, engineService, new RecordingProgressWriter());
    const activePreset = request.config.Server.ModelPresets.Presets.find(
      (preset) => preset.id === request.config.Server.ModelPresets.ActivePresetId,
    );
    if (!activePreset) {
      throw new Error('Default config must contain its active model preset.');
    }
    activePreset.Backend = 'exl3';
    activePreset.VisionEnabled = true;
    activePreset.VisionImageRetention = 0;
    request.images = ['data:image/png;base64,AAAA'];

    await assert.rejects(
      async () => new ChatRepoOperationRunner().run('plan', admitRequest(request, 'plan')),
      /Image input is disabled for this preset \(VisionImageRetention = 0\)/u,
    );
    assert.equal(engineService.request, null);
  } finally {
    closeAllRuntimeDatabases();
    fs.rmSync(runtimeRoot, { force: true, recursive: true });
  }
});

test('chat repo operation runner executes on the admitted config, not the session snapshot', async () => {
  const runtimeRoot = createManagedTempDir('siftkit-chat-identity-');
  const engineService = new StubStatusEngineService(buildResult('done'));
  try {
    const request = createRequest(runtimeRoot, engineService, new RecordingProgressWriter());
    request.session.modelPresetId = 'session-snapshot';
    request.session.modelPreset = mockModelPreset({ id: 'session-snapshot', Model: 'session-model', NumCtx: 4096 });
    assert.notEqual(request.session.modelPresetId, request.config.Server.ModelPresets.ActivePresetId);

    await new ChatRepoOperationRunner().run('repo-search', admitRequest(request, 'repo-search'));

    const engineRequest = engineService.request;
    if (!engineRequest) {
      throw new Error('Expected the engine request to be captured.');
    }
    assert.ok(engineRequest.config);
    assert.equal(getActiveModelPreset(engineRequest.config).id, request.config.Server.ModelPresets.ActivePresetId);
    assert.notEqual(getConfiguredModel(engineRequest.config), 'session-model');
  } finally {
    closeAllRuntimeDatabases();
    fs.rmSync(runtimeRoot, { force: true, recursive: true });
  }
});
