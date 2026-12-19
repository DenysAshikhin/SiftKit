import { webGateway } from '../src/web-search/gateway-client.ts';
import { ProjectionMaps } from '../src/status-server/projection-maps.ts';
import { mockWebGatewayForTests } from './helpers/mock-web-gateway.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { ImageMetadataSchema } from '@siftkit/contracts';

import {
  ChatMessageImageNotFoundError,
  deleteChatMessage,
  deleteChatMessageImage,
  updateChatMessageImageCaption,
  readChatSessionFromPath,
  saveChatSession,
  saveChatSessionMetadata,
  getChatSessionPath,
} from '../src/state/chat-sessions.ts';
import { createTestChatSession } from './helpers/chat-sessions.ts';
import { ChatMessageQueueStore } from '../src/state/chat-message-queue.ts';
import { writeFakeModelConfig } from './helpers/fake-model-config.ts';
import { createManagedTempDir, removeDirectoryWithRetries } from './helpers/temp-dirs.ts';
import { startStatusServer } from '../src/status-server/index.ts';
import { closeRuntimeDatabase, getRuntimeDatabase } from '../src/state/runtime-db.ts';
import { z } from '../src/lib/zod.ts';
import { getAddressInfo, requestJson, requestSse, asObject } from './helpers/dashboard-http.ts';
import { configureDashboardTestEnv, enterDashboardTestRepo, restoreDashboardTestRepo } from './helpers/dashboard-test-repo.ts';
import path from 'node:path';
import { readConfig, writeConfig } from '../src/status-server/config-store.ts';
import { getDefaultServerConfig } from './helpers/mock-config.ts';
import { getConfigPath } from '../src/config/index.ts';
import { getActiveModelPreset } from '../src/config/getters.ts';
import { DEAD_BASE_URL } from './helpers/dead-endpoints.ts';
import { rasterBuffer, toDataUrl } from './helpers/image-fixtures.ts';
import { StatusEngineService } from '../src/status-server/engine-service.ts';
import type { RepoSearchExecutionRequest, RepoSearchExecutionResult } from '../src/repo-search/types.ts';
import { ScorecardSchema } from '../src/repo-search/engine.ts';
import { emptyInferenceThroughput } from '../src/lib/inference-throughput.ts';
import { buildCompactionSummaryMessage } from '../src/repo-search/engine/transcript-compactor.ts';
import { ChatJournalStore } from '../src/state/chat-journal.ts';

function imageMetadata(width = 1, height = 1, caption: string | null = null) {
  return ImageMetadataSchema.parse({
    width,
    height,
    originalWidth: width,
    originalHeight: height,
    mime: 'image/png',
    byteLength: 1,
    tokenEstimate: 1,
    resized: false,
    caption,
  });
}

function seedCaptionSession(options: {
  modelPath?: string;
  visionEnabled?: boolean;
  visionImageRetention?: number;
  routedPreset?: boolean;
  withMetadata?: boolean;
} = {}) {
  const runtimeRoot = path.dirname(getConfigPath());
  const config = getDefaultServerConfig();
  const configuredPreset = getActiveModelPreset(config);
  if (options.modelPath) {
    configuredPreset.ModelPath = options.modelPath;
    config.Server.Engines.Exl3.ModelRoot = path.dirname(options.modelPath);
  }
  configuredPreset.Backend = 'exl3';
  // Unmocked turns tokenize their input against the preset engine; a dead one keeps that offline.
  configuredPreset.BaseUrl = DEAD_BASE_URL;
  configuredPreset.VisionEnabled = options.visionEnabled ?? true;
  configuredPreset.VisionImageRetention = options.visionImageRetention ?? 8;
  const routedPreset = {
    ...configuredPreset,
    id: 'caption-routed',
    VisionEnabled: true,
    VisionImageRetention: 8,
  };
  const globalPreset = {
    ...configuredPreset,
    id: 'caption-global',
    VisionEnabled: false,
    VisionImageRetention: 8,
  };
  if (options.routedPreset) {
    config.Server.ModelPresets.Presets = [globalPreset, routedPreset];
    // Without a coordinator only the resident model is admissible, so the routed model is resident.
    config.Server.ModelPresets.ActivePresetId = routedPreset.id;
    config.Presets = config.Presets.map((preset) => preset.id === 'chat' ? { ...preset, modelPresetId: routedPreset.id } : preset);
  }
  writeConfig(getConfigPath(), config);
  const session = createTestChatSession(runtimeRoot);
  if (options.routedPreset) {
    // The stored snapshot names the vision-less global model; routing, not the snapshot, decides.
    session.modelPresetId = globalPreset.id;
    session.modelPreset = globalPreset;
  } else {
    session.modelPresetId = configuredPreset.id;
    session.modelPreset = configuredPreset;
  }
  const image = toDataUrl('image/png', rasterBuffer('png', 1, 1));
  const message = {
    id: 'caption-message',
    role: 'user' as const,
    kind: 'user_text' as const,
    content: 'describe this',
    inputTokensEstimate: 1,
    outputTokensEstimate: 1,
    thinkingTokens: 0,
    createdAtUtc: '2026-08-08T00:00:00.000Z',
    images: [image],
    ...(options.withMetadata === false ? {} : {
      imageMeta: [imageMetadata()],
    }),
  };
  saveChatSession(runtimeRoot, { ...session, messages: [message] });
  return { runtimeRoot, session, message };
}

async function closeCaptionTestServer(
  server: ReturnType<typeof startStatusServer>,
  previousCwd: string,
  envBackup: ReturnType<typeof configureDashboardTestEnv>,
  tempRoot: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  restoreDashboardTestRepo(previousCwd);
  await removeDirectoryWithRetries(tempRoot);
}

async function withCaptionServer(
  options: Parameters<typeof seedCaptionSession>[0] = {},
  engineService?: StatusEngineService,
): Promise<{
  tempRoot: string;
  previousCwd: string;
  envBackup: ReturnType<typeof configureDashboardTestEnv>;
  fixture: ReturnType<typeof seedCaptionSession>;
  server: ReturnType<typeof startStatusServer>;
  baseUrl: string;
}> {
  const tempRoot = createManagedTempDir('siftkit-caption-route-');
  const previousCwd = enterDashboardTestRepo(tempRoot);
  const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
  const configPath = path.join(tempRoot, '.siftkit', 'config.json');
  const envBackup = configureDashboardTestEnv(tempRoot, statusPath, configPath);
  const fixture = seedCaptionSession(options);
  const server = startStatusServer({ disableManagedEngineStartup: true, engineService });
  await server.startupPromise;
  const address = getAddressInfo(server);
  return { tempRoot, previousCwd, envBackup, fixture, server, baseUrl: `http://127.0.0.1:${address.port}` };
}

function mockedCaptionExecution(finalOutput: string, compactionSummary = ''): RepoSearchExecutionResult {
  const scorecard = ScorecardSchema.parse({
    runId: 'caption-test',
    model: 'caption-model',
    tasks: [{
      id: 'caption',
      question: 'caption',
      reason: 'finish',
      turnsUsed: 1,
      maxTurns: 1,
      safetyRejects: 0,
      invalidResponses: 0,
      rejectedCalls: 0,
      nonZeroExits: 0,
      mutatedPaths: [],
      commands: [],
      turnThinking: {},
      finalOutput,
      compactionSummary,
      promptTokens: 0,
      outputTokens: 0,
      toolTokens: 0,
      thinkingTokens: 0,
      outputTokensEstimatedCount: 0,
      thinkingTokensEstimatedCount: 0,
      promptCacheTokens: 0,
      promptEvalTokens: 0,
      promptEvalDurationMs: 0,
      generationDurationMs: 0,
      speculativeAcceptedTokens: 0,
      speculativeGeneratedTokens: 0,
      toolStats: {},
      readOverlapSummary: {
        byFile: [],
        totalLinesRead: 0,
        totalUniqueLinesRead: 0,
        totalOverlapLines: 0,
        overlapRatePct: 0,
      },
      throughput: emptyInferenceThroughput(),
    }],
    totals: {},
    toolStats: {},
    readOverlapSummary: {
      byFile: [],
      totalLinesRead: 0,
      totalUniqueLinesRead: 0,
      totalOverlapLines: 0,
      overlapRatePct: 0,
    },
    throughput: emptyInferenceThroughput(),
    verdict: 'pass',
    failureReasons: [],
  });
  return { requestId: 'caption-test', transcriptPath: '', artifactPath: '', scorecard, turnRecords: [] };
}

class InjectedCaptionEngineService extends StatusEngineService {
  requestCount = 0;

  override executeRepoSearch(_request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    this.requestCount += 1;
    return Promise.resolve(mockedCaptionExecution('injected caption'));
  }
}

class CountingCaptionEngineService extends StatusEngineService {
  requestCount = 0;
  private readonly delayMs: number;

  constructor(delayMs = 0) {
    super();
    this.delayMs = delayMs;
  }

  override async executeRepoSearch(request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    this.requestCount += 1;
    if (this.delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.delayMs));
    }
    return await super.executeRepoSearch(request);
  }
}

class StaticCaptionEngineService extends StatusEngineService {
  private readonly finalOutput: string;
  private readonly compactionSummary: string;

  constructor(
    finalOutput: string,
    compactionSummary = '',
  ) {
    super();
    this.finalOutput = finalOutput;
    this.compactionSummary = compactionSummary;
  }

  override executeRepoSearch(request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    const messages = [...(request.history ?? []), { role: 'user' as const, content: request.prompt }];
    request.evidenceRecorder?.recordContextInitialized({ messages, contextRevision: 0, turnBoundary: messages.length - 1 });
    if (this.compactionSummary) request.evidenceRecorder?.recordContextSpliced({
      expectedRevision: 0, contextRevision: 1, startIndex: 0, deleteCount: messages.length,
      inserted: [buildCompactionSummaryMessage(this.compactionSummary), { role: 'user', content: request.prompt }],
      turnBoundary: 1, reason: 'compacted', coalescedToolCallIds: [],
    });
    return Promise.resolve(mockedCaptionExecution(this.finalOutput, this.compactionSummary));
  }
}

class DeletingCaptionEngineService extends StatusEngineService {
  private target: { runtimeRoot: string; sessionId: string; messageId: string } | null = null;

  setTarget(target: { runtimeRoot: string; sessionId: string; messageId: string }): void {
    this.target = target;
  }

  override async executeRepoSearch(request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    if (!this.target) {
      throw new Error('Deleting caption engine target was not configured.');
    }
    deleteChatMessage(this.target.runtimeRoot, this.target.sessionId, this.target.messageId);
    return await super.executeRepoSearch(request);
  }
}

mockWebGatewayForTests();

test('status server routes use the explicitly injected engine service', async () => {
  const tempRoot = createManagedTempDir('siftkit-caption-injected-engine-');
  const previousCwd = enterDashboardTestRepo(tempRoot);
  const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
  const configPath = path.join(tempRoot, '.siftkit', 'config.json');
  const envBackup = configureDashboardTestEnv(tempRoot, statusPath, configPath);
  const fixture = seedCaptionSession();
  const engineService = new InjectedCaptionEngineService();
  const server = startStatusServer({ disableManagedEngineStartup: true, engineService });
  try {
    await server.startupPromise;
    const baseUrl = `http://127.0.0.1:${getAddressInfo(server).port}`;
    const response = await requestJson(`${baseUrl}/dashboard/chat/sessions/${fixture.session.id}/images/caption`, {
      method: 'POST', body: JSON.stringify({ messageId: fixture.message.id, imageIndex: 0 }),
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.caption, 'injected caption');
    assert.equal(engineService.requestCount, 1);
  } finally {
    await closeCaptionTestServer(server, previousCwd, envBackup, tempRoot);
  }
});
test('prompt preview reflects the gateway probe while retaining the saved web preference', async t => {
  const context = await withCaptionServer({}, new SettingsCapturingEngineService());
  try {
    const url = context.baseUrl + '/dashboard/chat/sessions/' + context.fixture.session.id;
    const updated = await requestJson(url, { method: 'PUT', body: JSON.stringify({webSearchEnabled:true}) });
    assert.equal(updated.statusCode,200);
    let available = false;
    t.mock.method(webGateway,'health',async()=>({ok:available,status:available?200:503}));
    for(available of [false,true]){
      const probe=await requestJson(context.baseUrl+'/dashboard/web-health');
      assert.deepEqual(probe.body,{available});
      const snapshot=asObject((await requestJson(url)).body.session);
      assert.equal(snapshot.webSearchEnabled,true);
      const preview=asObject(snapshot.promptContext);
      assert.equal(String(preview.content).includes('"web_search"'),available);
    }
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});
test('enabling screening checks pending drafts and rejected edits never replace an approved revision', async t => {
  const context = await withCaptionServer({}, new SettingsCapturingEngineService());
  try {
    const url = context.baseUrl + '/dashboard/chat/sessions/' + context.fixture.session.id;
    const id = randomUUID();
    const scan = t.mock.method(webGateway, 'scan', async (text: string) => ({
      ok: true, status: 200, gatewayRequestId: 'test-scan',
      data: { blocked: text === 'flagged', score: text === 'flagged' ? 1 : 0, backend: 'cpu', windowsScanned: 1 },
    }));
    const forged = await requestJson(url + '/queue', {method: 'POST', body: JSON.stringify({
      id, content: 'draft', images: [], options: {operationKind: 'message',screenedContentDigest:'a'.repeat(64)},
    })});
    assert.equal(forged.statusCode,400);
    const enqueue = await requestJson(url + '/queue', {method: 'POST', body: JSON.stringify({
      id, content: 'draft', images: [], options: {operationKind: 'message'},
    })});
    assert.equal(enqueue.statusCode, 200);
    assert.equal(scan.mock.callCount(), 0);
    const enabled = await requestJson(url, {method:'PUT', body:JSON.stringify({screenMessages:true})});
    assert.equal(enabled.statusCode, 200);
    assert.equal(scan.mock.callCount(), 1);
    const edit = await requestJson(url + '/queue/' + id, {method: 'PUT',body:JSON.stringify({content:'flagged',revision:1})});
    assert.equal(edit.statusCode, 422);
    assert.equal(scan.mock.callCount(), 2);
    const read = await requestJson(url + '/queue/' + id);
    assert.equal(asObject(read.body.message).content,'draft');
    assert.equal(asObject(read.body.message).revision,1);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('updates only the requested persisted image caption', () => {
  const runtimeRoot = createManagedTempDir('siftkit-caption-db-');
  const session = createTestChatSession(runtimeRoot);
  const firstMessage = {
    id: 'message-1',
    role: 'user' as const,
    kind: 'user_text' as const,
    content: 'two images',
    inputTokensEstimate: 1,
    outputTokensEstimate: 1,
    thinkingTokens: 0,
    createdAtUtc: '2026-08-08T00:00:00.000Z',
    images: ['data:image/png;base64,AA==', 'data:image/png;base64,BB=='],
    imageMeta: [
      imageMetadata(),
      imageMetadata(2, 2, 'keep me'),
    ],
  };
  saveChatSession(runtimeRoot, { ...session, messages: [firstMessage] });

  updateChatMessageImageCaption(runtimeRoot, session.id, firstMessage.id, 0, 'new caption');

  const reloaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, session.id));
  assert.deepEqual(reloaded?.messages?.[0]?.images, firstMessage.images);
  assert.equal(reloaded?.messages?.[0]?.imageMeta?.[0]?.caption, 'new caption');
  assert.equal(reloaded?.messages?.[0]?.imageMeta?.[1]?.caption, 'keep me');
});

test('caption persistence helper rejects missing targets and invalid boundaries', () => {
  const runtimeRoot = createManagedTempDir('siftkit-caption-db-boundaries-');
  const session = createTestChatSession(runtimeRoot);
  const message = {
    id: 'boundary-message',
    role: 'user' as const,
    kind: 'user_text' as const,
    content: 'one image',
    inputTokensEstimate: 1,
    outputTokensEstimate: 1,
    thinkingTokens: 0,
    createdAtUtc: '2026-08-08T00:00:00.000Z',
    images: ['data:image/png;base64,AA=='],
    imageMeta: [imageMetadata()],
  };
  saveChatSession(runtimeRoot, { ...session, messages: [message] });

  assert.throws(
    () => updateChatMessageImageCaption(runtimeRoot, session.id, 'missing', 0, 'caption'),
    ChatMessageImageNotFoundError,
  );
  assert.throws(
    () => updateChatMessageImageCaption(runtimeRoot, session.id, message.id, 7, 'caption'),
    /Image not found/u,
  );
  assert.throws(
    () => updateChatMessageImageCaption(runtimeRoot, session.id, message.id, -1, 'caption'),
    /non-negative integer/u,
  );
  assert.throws(
    () => updateChatMessageImageCaption(runtimeRoot, session.id, message.id, 0, '   '),
    /caption is required/u,
  );
  assert.throws(
    () => updateChatMessageImageCaption(runtimeRoot, session.id, 'missing-session-message', 0, 'caption'),
    ChatMessageImageNotFoundError,
  );
  const missingSessionRoot = createManagedTempDir('siftkit-caption-db-missing-session-');
  assert.throws(
    () => updateChatMessageImageCaption(missingSessionRoot, session.id, message.id, 0, 'caption'),
    ChatMessageImageNotFoundError,
  );

  const noMetaMessage = { ...message, id: 'no-meta', imageMeta: undefined };
  saveChatSession(runtimeRoot, { ...session, messages: [noMetaMessage] });
  assert.throws(
    () => updateChatMessageImageCaption(runtimeRoot, session.id, noMetaMessage.id, 0, 'caption'),
    ChatMessageImageNotFoundError,
  );
  const noImageMessage = { ...message, id: 'no-image', images: [], imageMeta: message.imageMeta };
  saveChatSession(runtimeRoot, { ...session, messages: [noImageMessage] });
  assert.throws(
    () => updateChatMessageImageCaption(runtimeRoot, session.id, noImageMessage.id, 0, 'caption'),
    ChatMessageImageNotFoundError,
  );
});

test('caption route reports an unknown message as an image-not-found error', async () => {
  const tempRoot = createManagedTempDir('siftkit-caption-route-');
  const previousCwd = enterDashboardTestRepo(tempRoot);
  const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
  const configPath = path.join(tempRoot, '.siftkit', 'config.json');
  const envBackup = configureDashboardTestEnv(tempRoot, statusPath, configPath);
  const server = startStatusServer({ disableManagedEngineStartup: true });
  await server.startupPromise;
  const address = getAddressInfo(server);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const created = await requestJson(`${baseUrl}/dashboard/chat/sessions`, {
      method: 'POST',
      body: JSON.stringify({ title: 'caption route' }),
    });
    assert.equal(created.statusCode, 200);
    const sessionId = String(asObject(created.body.session).id);
    const response = await requestJson(`${baseUrl}/dashboard/chat/sessions/${sessionId}/images/caption`, {
      method: 'POST',
      body: JSON.stringify({ messageId: 'missing', imageIndex: 0 }),
    });
    assert.equal(response.statusCode, 404);
    assert.equal(response.body.error, 'Image not found.');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    restoreDashboardTestRepo(previousCwd);
    await removeDirectoryWithRetries(tempRoot);
  }
});

test('caption route performs one mocked vision pass and persists its caption', async () => {
  const tempRoot = createManagedTempDir('siftkit-caption-inference-');
  const previousCwd = enterDashboardTestRepo(tempRoot);
  const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
  const configPath = path.join(tempRoot, '.siftkit', 'config.json');
  const envBackup = configureDashboardTestEnv(tempRoot, statusPath, configPath);
  const config = getDefaultServerConfig();
  const activePreset = getActiveModelPreset(config);
  activePreset.Backend = 'exl3';
  activePreset.VisionEnabled = true;
  activePreset.VisionImageRetention = 8;
  writeConfig(getConfigPath(), config);
  const runtimeRoot = path.dirname(getConfigPath());
  const session = createTestChatSession(runtimeRoot);
  session.modelPresetId = activePreset.id;
  session.modelPreset = activePreset;
  const image = toDataUrl('image/png', rasterBuffer('png', 1, 1));
  const message = {
    id: 'caption-message',
    role: 'user' as const,
    kind: 'user_text' as const,
    content: 'describe this',
    inputTokensEstimate: 1,
    outputTokensEstimate: 1,
    thinkingTokens: 0,
    createdAtUtc: '2026-08-08T00:00:00.000Z',
    images: [image],
    imageMeta: [imageMetadata()],
  };
  saveChatSession(runtimeRoot, { ...session, messages: [message] });
  const server = startStatusServer({ disableManagedEngineStartup: true });
  await server.startupPromise;
  const address = getAddressInfo(server);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const response = await requestJson(`${baseUrl}/dashboard/chat/sessions/${session.id}/images/caption`, {
      method: 'POST',
      body: JSON.stringify({ messageId: message.id, imageIndex: 0, mockResponses: [{ content: "  A login screen.  " }] }),
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.caption, 'A login screen.');
    const reloaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, session.id));
    assert.equal(reloaded?.messages?.[0]?.imageMeta?.[0]?.caption, 'A login screen.');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    restoreDashboardTestRepo(previousCwd);
    await removeDirectoryWithRetries(tempRoot);
  }
});

test('a sequential caption request returns the persisted caption without a second engine pass', async () => {
  const engineService = new CountingCaptionEngineService();
  const harness = await withCaptionServer({}, engineService);
  try {
    const url = `${harness.baseUrl}/dashboard/chat/sessions/${harness.fixture.session.id}/images/caption`;
    const first = await requestJson(url, {
      method: 'POST',
      body: JSON.stringify({ messageId: harness.fixture.message.id, imageIndex: 0, mockResponses: [{ content: "first caption" }] }),
    });
    const second = await requestJson(url, {
      method: 'POST',
      body: JSON.stringify({ messageId: harness.fixture.message.id, imageIndex: 0, mockResponses: [{ content: "second caption" }] }),
    });
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(first.body.caption, 'first caption');
    assert.equal(second.body.caption, 'first caption');
    assert.equal(engineService.requestCount, 1);
  } finally {
    await closeCaptionTestServer(harness.server, harness.previousCwd, harness.envBackup, harness.tempRoot);
  }
});

test('concurrent duplicate caption requests execute one vision pass and share its persisted result', async () => {
  const engineService = new CountingCaptionEngineService(30);
  const harness = await withCaptionServer({}, engineService);
  try {
    const url = `${harness.baseUrl}/dashboard/chat/sessions/${harness.fixture.session.id}/images/caption`;
    const [first, second] = await Promise.all([
      requestJson(url, {
        method: 'POST',
        body: JSON.stringify({ messageId: harness.fixture.message.id, imageIndex: 0, mockResponses: [{ content: "concurrent caption" }] }),
      }),
      requestJson(url, {
        method: 'POST',
        body: JSON.stringify({ messageId: harness.fixture.message.id, imageIndex: 0, mockResponses: [{ content: "other caption" }] }),
      }),
    ]);
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(first.body.caption, 'concurrent caption');
    assert.equal(second.body.caption, 'concurrent caption');
    assert.equal(engineService.requestCount, 1);
  } finally {
    await closeCaptionTestServer(harness.server, harness.previousCwd, harness.envBackup, harness.tempRoot);
  }
});

test('caption route rejects malformed bodies and missing image targets with explicit 4xx statuses', async () => {
  const harness = await withCaptionServer();
  try {
    const url = `${harness.baseUrl}/dashboard/chat/sessions/${harness.fixture.session.id}/images/caption`;
    const malformed = await requestJson(url, {
      method: 'POST',
      body: JSON.stringify({ messageId: harness.fixture.message.id }),
    });
    const missingIndex = await requestJson(url, {
      method: 'POST',
      body: JSON.stringify({ messageId: harness.fixture.message.id, imageIndex: 7 }),
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(missingIndex.statusCode, 404);
    assert.equal(missingIndex.body.error, 'Image not found.');
  } finally {
    await closeCaptionTestServer(harness.server, harness.previousCwd, harness.envBackup, harness.tempRoot);
  }

  const noMetaHarness = await withCaptionServer({ withMetadata: false });
  try {
    const response = await requestJson(`${noMetaHarness.baseUrl}/dashboard/chat/sessions/${noMetaHarness.fixture.session.id}/images/caption`, {
      method: 'POST',
      body: JSON.stringify({ messageId: noMetaHarness.fixture.message.id, imageIndex: 0 }),
    });
    assert.equal(response.statusCode, 404);
    assert.equal(response.body.error, 'Image not found.');
  } finally {
    await closeCaptionTestServer(noMetaHarness.server, noMetaHarness.previousCwd, noMetaHarness.envBackup, noMetaHarness.tempRoot);
  }
});

test('caption route runs on the model its chat preset is assigned to, not the session snapshot', async () => {
  const harness = await withCaptionServer({ routedPreset: true });
  try {
    const response = await requestJson(`${harness.baseUrl}/dashboard/chat/sessions/${harness.fixture.session.id}/images/caption`, {
      method: 'POST',
      body: JSON.stringify({ messageId: harness.fixture.message.id, imageIndex: 0, mockResponses: [{ content: "snapshot caption" }] }),
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.caption, 'snapshot caption');
  } finally {
    await closeCaptionTestServer(harness.server, harness.previousCwd, harness.envBackup, harness.tempRoot);
  }
});

test('caption route uses the chat model choice ahead of its operation preset', async () => {
  const harness = await withCaptionServer({ routedPreset: true });
  try {
    const config = readConfig(getConfigPath());
    config.Presets = config.Presets.map(preset => preset.id === 'chat' ? { ...preset, modelPresetId: 'caption-global' } : preset);
    writeConfig(getConfigPath(), config);
    saveChatSessionMetadata(harness.fixture.runtimeRoot, { ...harness.fixture.session, modelPresetOverrideId: 'caption-routed' });
    const response = await requestJson(`${harness.baseUrl}/dashboard/chat/sessions/${harness.fixture.session.id}/images/caption`, {
      method: 'POST', body: JSON.stringify({ messageId: harness.fixture.message.id, imageIndex: 0, mockResponses: [{ content: 'chosen vision model' }] }),
    });
    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    assert.equal(response.body.caption, 'chosen vision model');
  } finally {
    await closeCaptionTestServer(harness.server, harness.previousCwd, harness.envBackup, harness.tempRoot);
  }
});

test('caption route reports distinct vision and retention guards', async () => {
  const visionOffHarness = await withCaptionServer({ visionEnabled: false });
  try {
    const response = await requestJson(`${visionOffHarness.baseUrl}/dashboard/chat/sessions/${visionOffHarness.fixture.session.id}/images/caption`, {
      method: 'POST',
      body: JSON.stringify({ messageId: visionOffHarness.fixture.message.id, imageIndex: 0 }),
    });
    assert.equal(response.statusCode, 500);
    assert.match(String(response.body.error), /Vision is not enabled for this preset/u);
  } finally {
    await closeCaptionTestServer(visionOffHarness.server, visionOffHarness.previousCwd, visionOffHarness.envBackup, visionOffHarness.tempRoot);
  }

  const retentionOffHarness = await withCaptionServer({ visionImageRetention: 0 });
  try {
    const response = await requestJson(`${retentionOffHarness.baseUrl}/dashboard/chat/sessions/${retentionOffHarness.fixture.session.id}/images/caption`, {
      method: 'POST',
      body: JSON.stringify({ messageId: retentionOffHarness.fixture.message.id, imageIndex: 0 }),
    });
    assert.equal(response.statusCode, 500);
    assert.match(String(response.body.error), /VisionImageRetention = 0/u);
  } finally {
    await closeCaptionTestServer(retentionOffHarness.server, retentionOffHarness.previousCwd, retentionOffHarness.envBackup, retentionOffHarness.tempRoot);
  }
});

test('caption route returns 500 when inference produces an empty final output', async () => {
  const harness = await withCaptionServer({}, new StaticCaptionEngineService('   '));
  try {
    const response = await requestJson(`${harness.baseUrl}/dashboard/chat/sessions/${harness.fixture.session.id}/images/caption`, {
      method: 'POST',
      body: JSON.stringify({ messageId: harness.fixture.message.id, imageIndex: 0 }),
    });
    assert.equal(response.statusCode, 500);
    assert.match(String(response.body.error), /empty caption/u);
  } finally {
    await closeCaptionTestServer(harness.server, harness.previousCwd, harness.envBackup, harness.tempRoot);
  }
});

test('caption route returns 404 when the image disappears during inference', async () => {
  const engineService = new DeletingCaptionEngineService();
  const harness = await withCaptionServer({}, engineService);
  engineService.setTarget({
    runtimeRoot: harness.fixture.runtimeRoot,
    sessionId: harness.fixture.session.id,
    messageId: harness.fixture.message.id,
  });
  try {
    const response = await requestJson(`${harness.baseUrl}/dashboard/chat/sessions/${harness.fixture.session.id}/images/caption`, {
      method: 'POST',
      body: JSON.stringify({ messageId: harness.fixture.message.id, imageIndex: 0, mockResponses: [{ content: "will be discarded" }] }),
    });
    assert.equal(response.statusCode, 404);
    assert.equal(response.body.error, 'Image not found.');
  } finally {
    await closeCaptionTestServer(harness.server, harness.previousCwd, harness.envBackup, harness.tempRoot);
  }
});

test('the message route persists admitted image metadata on the user message', async () => {
  const context = await withCaptionServer();
  try {
    const image = toDataUrl('image/png', rasterBuffer('png', 4, 4));
    const response = await requestJson(
      `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ content: 'what is this', images: [image], assistantContent: 'a tiny square' }),
      },
    );
    assert.equal(response.statusCode, 200);

    const stored = readChatSessionFromPath(
      getChatSessionPath(context.fixture.runtimeRoot, context.fixture.session.id),
    );
    const appendedUserMessage = stored?.messages?.filter((message) => message.role === 'user').at(-1);
    assert.equal(appendedUserMessage?.images?.length, 1);
    assert.equal(appendedUserMessage?.imageMeta?.length, 1);
    assert.ok((appendedUserMessage?.imageMeta?.[0]?.tokenEstimate ?? 0) > 0);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('a chat turn whose run compacted persists the summary row and flags earlier messages', async () => {
  const context = await withCaptionServer(
    {},
    new StaticCaptionEngineService('the fresh answer', 'SUMMARY OF PRIOR CONVERSATION'),
  );
  saveChatSession(context.fixture.runtimeRoot, {
    ...context.fixture.session,
    messages: [{ ...context.fixture.message, content: 'X'.repeat(32_000) }],
  });
  try {
    const response = await requestJson(
      `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages`,
      { method: 'POST', body: JSON.stringify({ content: 'a new question' }) },
    );
    assert.equal(response.statusCode, 200);
    const usage = asObject(response.body.contextUsage);
    assert.equal(usage.shouldCondense, false);
    assert.ok(Number(usage.totalUsedTokens) < 2000);
    assert.ok(Number(usage.remainingTokens) > Number(usage.warnThresholdTokens));

    const stored = readChatSessionFromPath(
      getChatSessionPath(context.fixture.runtimeRoot, context.fixture.session.id),
    );
    const messages = stored?.messages ?? [];
    const summaryIndex = messages.findIndex((message) => message.kind === 'compaction_summary');
    assert.ok(summaryIndex >= 0);
    assert.equal(messages[summaryIndex]?.content, 'SUMMARY OF PRIOR CONVERSATION');
    assert.ok(summaryIndex > 0);
    assert.equal(messages.slice(0, summaryIndex).every((message) => message.compressedIntoSummary === true), true);
    assert.equal(messages.slice(summaryIndex).every((message) => message.compressedIntoSummary !== true), true);
    assert.equal(
      messages.filter(
        (message) => message.kind === 'compaction_summary' && message.compressedIntoSummary !== true,
      ).length,
      1,
    );
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('deleteChatMessageImage strips one image and records the removal without editing the text', () => {
  const runtimeRoot = createManagedTempDir('siftkit-delete-image-db-');
  const session = createTestChatSession(runtimeRoot);
  const message = {
    id: 'two-images',
    role: 'user' as const,
    kind: 'user_text' as const,
    content: 'compare these',
    inputTokensEstimate: 1,
    outputTokensEstimate: 1,
    thinkingTokens: 0,
    createdAtUtc: '2026-08-08T00:00:00.000Z',
    images: ['data:image/png;base64,AA==', 'data:image/png;base64,BB=='],
    imageMeta: [imageMetadata(), imageMetadata(2, 2, 'keep me')],
  };
  saveChatSession(runtimeRoot, { ...session, messages: [message] });

  deleteChatMessageImage(runtimeRoot, session.id, message.id, 0);

  const reloaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, session.id));
  assert.deepEqual(reloaded?.messages?.[0]?.images, ['data:image/png;base64,BB==']);
  assert.equal(reloaded?.messages?.[0]?.imageMeta?.length, 1);
  assert.equal(reloaded?.messages?.[0]?.imageMeta?.[0]?.caption, 'keep me');
  assert.equal(reloaded?.messages?.[0]?.content, 'compare these');
  assert.equal(reloaded?.messages?.[0]?.removedImageCount, 1);
});

test('deleteChatMessageImage rejects missing targets and invalid boundaries', () => {
  const runtimeRoot = createManagedTempDir('siftkit-delete-image-boundaries-');
  const session = createTestChatSession(runtimeRoot);
  const message = {
    id: 'one-image',
    role: 'user' as const,
    kind: 'user_text' as const,
    content: 'one image',
    inputTokensEstimate: 1,
    outputTokensEstimate: 1,
    thinkingTokens: 0,
    createdAtUtc: '2026-08-08T00:00:00.000Z',
    images: ['data:image/png;base64,AA=='],
    imageMeta: [imageMetadata()],
  };
  saveChatSession(runtimeRoot, { ...session, messages: [message] });

  assert.throws(
    () => deleteChatMessageImage(runtimeRoot, session.id, 'missing', 0),
    ChatMessageImageNotFoundError,
  );
  assert.throws(
    () => deleteChatMessageImage(runtimeRoot, session.id, message.id, 7),
    ChatMessageImageNotFoundError,
  );
  assert.throws(
    () => deleteChatMessageImage(runtimeRoot, session.id, message.id, -1),
    /non-negative integer/u,
  );
});

test('deleteChatMessageImage counts every removal separately', () => {
  const runtimeRoot = createManagedTempDir('siftkit-delete-image-marker-');
  const session = createTestChatSession(runtimeRoot);
  const message = {
    id: 'two-images-marker',
    role: 'user' as const,
    kind: 'user_text' as const,
    content: 'compare these',
    inputTokensEstimate: 1,
    outputTokensEstimate: 1,
    thinkingTokens: 0,
    createdAtUtc: '2026-08-08T00:00:00.000Z',
    images: ['data:image/png;base64,AA==', 'data:image/png;base64,BB=='],
    imageMeta: [imageMetadata(), imageMetadata()],
  };
  saveChatSession(runtimeRoot, { ...session, messages: [message] });

  deleteChatMessageImage(runtimeRoot, session.id, message.id, 0);
  deleteChatMessageImage(runtimeRoot, session.id, message.id, 0);

  const reloaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, session.id));
  assert.deepEqual(reloaded?.messages?.[0]?.images, []);
  assert.equal(reloaded?.messages?.[0]?.content, 'compare these');
  assert.equal(reloaded?.messages?.[0]?.removedImageCount, 2);
});

test('deleteChatMessageImage leaves a literal removal phrase typed by the user alone', () => {
  const runtimeRoot = createManagedTempDir('siftkit-delete-image-literal-');
  const session = createTestChatSession(runtimeRoot);
  const message = {
    id: 'literal-marker',
    role: 'user' as const,
    kind: 'user_text' as const,
    content: 'the log line reads [image removed] verbatim',
    inputTokensEstimate: 1,
    outputTokensEstimate: 1,
    thinkingTokens: 0,
    createdAtUtc: '2026-08-08T00:00:00.000Z',
    images: ['data:image/png;base64,AA=='],
    imageMeta: [imageMetadata()],
  };
  saveChatSession(runtimeRoot, { ...session, messages: [message] });

  deleteChatMessageImage(runtimeRoot, session.id, message.id, 0);

  const reloaded = readChatSessionFromPath(getChatSessionPath(runtimeRoot, session.id));
  assert.equal(reloaded?.messages?.[0]?.content, 'the log line reads [image removed] verbatim');
  assert.equal(reloaded?.messages?.[0]?.removedImageCount, 1);
});

test('deleting one image returns the session with reduced context usage', async () => {
  const context = await withCaptionServer();
  try {
    const before = await requestJson(
      `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}`,
    );
    assert.equal(before.statusCode, 200);
    assert.ok(Number(asObject(before.body.contextUsage).imageUsedTokens) > 0);

    const response = await requestJson(
      `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages/${context.fixture.message.id}/images/0`,
      { method: 'DELETE' },
    );

    assert.equal(response.statusCode, 200);
    assert.equal(Number(asObject(response.body.contextUsage).imageUsedTokens), 0);

    const stored = readChatSessionFromPath(
      getChatSessionPath(context.fixture.runtimeRoot, context.fixture.session.id),
    );
    assert.deepEqual(stored?.messages?.[0]?.images, []);
    assert.equal(stored?.messages?.[0]?.removedImageCount, 1);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('deleting an out-of-range image index answers 404', async () => {
  const context = await withCaptionServer();
  try {
    const response = await requestJson(
      `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages/${context.fixture.message.id}/images/7`,
      { method: 'DELETE' },
    );
    assert.equal(response.statusCode, 404);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('deleting an image on an unknown message answers 404', async () => {
  const context = await withCaptionServer();
  try {
    const response = await requestJson(
      `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages/no-such-message/images/0`,
      { method: 'DELETE' },
    );
    assert.equal(response.statusCode, 404);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

const ChatRunRowSchema = z.object({
  operation_id: z.string(),
  run_order: z.number(),
  terminal_cause: z.string().nullable(),
});

test('two sequential turns reusing one client operationId record two distinct runs', async () => {
  const context = await withCaptionServer({}, new StaticCaptionEngineService('an answer'));
  const clientOperationId = '4f9c1f9a-0000-4000-8000-000000000000';
  const streamUrl = `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages/stream`;
  try {
    for (const content of ['first question', 'second question']) {
      const response = await requestSse(streamUrl, {
        method: 'POST',
        body: JSON.stringify({ content, operationId: clientOperationId, submissionId: randomUUID() }),
      });
      assert.equal(response.statusCode, 200, JSON.stringify(response.events));
      assert.equal(response.events.some((event) => event.event === 'error'), false, JSON.stringify(response.events));
    }

    const runs = ChatRunRowSchema.array().parse(
      getRuntimeDatabase(path.join(context.fixture.runtimeRoot, 'runtime.sqlite'))
        .prepare("SELECT operation_id, run_order, terminal_cause FROM chat_runs WHERE session_id = ? AND record_kind = 'execution' ORDER BY run_order")
        .all(context.fixture.session.id),
    );
    assert.equal(runs.length, 2);
    assert.notEqual(runs[0]?.operation_id, runs[1]?.operation_id);
    assert.equal(runs[1]?.run_order, (runs[0]?.run_order ?? 0) + 1);
    assert.deepEqual(runs.map((run) => run.terminal_cause), ['completed', 'completed']);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('repeating one streamed submission replays its durable run without executing twice', async () => {
  const engine = new StaticCaptionEngineService('one answer');
  const context = await withCaptionServer({}, engine);
  const body = { content: 'perform once', operationId: randomUUID(), submissionId: randomUUID() };
  const streamUrl = `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages/stream`;
  try {
    const first = await requestSse(streamUrl, { method: 'POST', body: JSON.stringify(body) });
    const repeated = await requestSse(streamUrl, { method: 'POST', body: JSON.stringify(body) });
    assert.equal(first.statusCode, 200, JSON.stringify(first.events));
    assert.equal(repeated.statusCode, 200, JSON.stringify(repeated.events));
    const runs = new ChatJournalStore(getRuntimeDatabase(path.join(context.fixture.runtimeRoot, 'runtime.sqlite')))
      .listSessionRuns(context.fixture.session.id).filter(run => run.recordKind === 'execution');
    assert.equal(runs.length, 1);
    const conflict = await requestJson(streamUrl, {
      method: 'POST', body: JSON.stringify({ ...body, content: 'changed' }),
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(asObject(conflict.body).code, 'submission_conflict');
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('streaming admission rejects fields outside the authoritative request schema', async () => {
  const context = await withCaptionServer({}, new StaticCaptionEngineService('must not run'));
  const streamUrl = `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages/stream`;
  try {
    const response = await requestJson(streamUrl, { method: 'POST', body: JSON.stringify({
      content: 'invalid request', operationId: randomUUID(), submissionId: randomUUID(), unexpected: true,
    }) });
    assert.equal(response.statusCode, 400);
    const runs = new ChatJournalStore(getRuntimeDatabase(path.join(context.fixture.runtimeRoot, 'runtime.sqlite')))
      .listSessionRuns(context.fixture.session.id).filter(run => run.recordKind === 'execution');
    assert.equal(runs.length, 0);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

class ForeignDatabaseFailureEngineService extends StatusEngineService {
  override executeRepoSearch(_request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    // Another root's database opens and closes mid-run; the admitted run keeps its own handle.
    const foreignPath = path.join(createManagedTempDir('siftkit-caption-foreign-db-'), 'runtime.sqlite');
    getRuntimeDatabase(foreignPath);
    closeRuntimeDatabase(foreignPath);
    return Promise.reject(new Error('engine exploded'));
  }
}

class RecordedChatEngineService extends StatusEngineService {
  override executeRepoSearch(request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    assert.ok(request.evidenceRecorder, 'Web engine dispatch requires its admitted recorder');
    request.evidenceRecorder.recordContextInitialized({
      messages: [{ role: 'user', content: request.prompt }], contextRevision: 0, turnBoundary: 0,
    });
    return Promise.resolve(mockedCaptionExecution('recorded answer'));
  }
}

test('streaming and non-streaming message dispatch commit engine context to their admitted run', async () => {
  const context = await withCaptionServer({}, new RecordedChatEngineService());
  try {
    const url = `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages`;
    const normal = await requestJson(url, { method: 'POST', body: JSON.stringify({ content: 'normal' }) });
    assert.equal(normal.statusCode, 200, JSON.stringify(normal.body));
    const streamed = await requestSse(`${url}/stream`, {
      method: 'POST', body: JSON.stringify({ content: 'streamed', operationId: '4f9c1f9a-0000-4000-8000-000000000000', submissionId: randomUUID() }),
    });
    assert.equal(streamed.events.some(event => event.event === 'error'), false, JSON.stringify(streamed.events));
    const rows = z.array(z.object({ kind: z.string() })).parse(
      getRuntimeDatabase(path.join(context.fixture.runtimeRoot, 'runtime.sqlite'))
        .prepare("SELECT kind FROM chat_run_events WHERE kind = 'context_initialized'").all(),
    );
    assert.equal(rows.length, 2);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('an engine failure records its terminal cause on the admitted database while a foreign root opens and closes', async () => {
  const context = await withCaptionServer({}, new ForeignDatabaseFailureEngineService());
  try {
    const response = await requestJson(
      `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}/messages`,
      { method: 'POST', body: JSON.stringify({ content: 'a question' }) },
    );
    assert.equal(response.statusCode, 500);
    assert.equal(String(asObject(response.body).error), 'engine exploded');
    const runs = ChatRunRowSchema.array().parse(getRuntimeDatabase(path.join(context.fixture.runtimeRoot, 'runtime.sqlite'))
      .prepare("SELECT operation_id, run_order, terminal_cause FROM chat_runs WHERE session_id = ? AND record_kind = 'execution'").all(context.fixture.session.id));
    assert.deepEqual(runs.map(run => run.terminal_cause), ['execution_failure']);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

class SettingsCapturingEngineService extends StatusEngineService {
  readonly requests: RepoSearchExecutionRequest[] = [];

  override executeRepoSearch(request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    this.requests.push(request);
    const messages = [...(request.history ?? []), { role: 'user' as const, content: request.prompt }];
    request.evidenceRecorder?.recordContextInitialized({ messages, contextRevision: 0, turnBoundary: messages.length - 1 });
    return Promise.resolve(mockedCaptionExecution('captured answer'));
  }
}

test('admission records the preset, turn limit, web override and history revision the engine executes under', async () => {
  const engine = new SettingsCapturingEngineService();
  const context = await withCaptionServer({}, engine);
  try {
    const sessionUrl = `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}`;
    const first = await requestSse(`${sessionUrl}/messages/stream`, { method: 'POST', body: JSON.stringify({
      content: 'explicit limits', operationId: '4f9c1f9a-0000-4000-8000-000000000000', submissionId: randomUUID(), maxTurns: 3, webSearchOverride: 'on',
    }) });
    assert.equal(first.events.some(event => event.event === 'error'), false, JSON.stringify(first.events));
    const deleted = await requestJson(`${sessionUrl}/messages/${context.fixture.message.id}`, { method: 'DELETE' });
    assert.equal(deleted.statusCode, 200, JSON.stringify(deleted.body));
    const second = await requestJson(`${sessionUrl}/messages`, { method: 'POST', body: JSON.stringify({ content: 'preset defaults' }) });
    assert.equal(second.statusCode, 200, JSON.stringify(second.body));

    const store = new ChatJournalStore(getRuntimeDatabase(path.join(context.fixture.runtimeRoot, 'runtime.sqlite')));
    const runs = store.listSessionRuns(context.fixture.session.id).filter(run => run.recordKind === 'execution');
    assert.equal(runs.length, 2);
    assert.equal(engine.requests.length, 2);
    runs.forEach((run, index) => {
      const request = engine.requests[index];
      assert.ok(request);
      assert.equal(run.settings?.presetId, request.presetId);
      assert.equal(run.settings?.maxTurns, request.maxTurns ?? null);
      assert.equal(run.settings?.webSearchEnabled, request.webToolsEnabled);
      assert.ok(request.config);
      assert.equal(run.settings?.modelPresetId, getActiveModelPreset(request.config).id);
    });
    assert.equal(runs[0]?.settings?.maxTurns, 3);
    assert.equal(runs[0]?.settings?.webSearchEnabled, true);
    assert.equal(runs[1]?.settings?.webSearchEnabled, false);
    const started = runs.map(run => store.readAfter(run.operationId, 0, 1)[0]?.event).map(event => event?.kind === 'run_started' ? event : null);
    // Deleting the fixture's image-bearing message records an image purge and the deletion itself.
    assert.deepEqual(started.map(event => event?.retainedHistoryRevision), [0, 2]);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('admission rejects an invalid turn limit or web override instead of silently running under defaults', async () => {
  const engine = new SettingsCapturingEngineService();
  const context = await withCaptionServer({}, engine);
  try {
    const sessionUrl = `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}`;
    for (const body of [{ content: 'zero turns', maxTurns: 0 }, { content: 'text turns', maxTurns: '5' }, { content: 'bad override', webSearchOverride: 'yes' }]) {
      const response = await requestJson(`${sessionUrl}/messages`, { method: 'POST', body: JSON.stringify(body) });
      assert.equal(response.statusCode, 400, JSON.stringify(response.body));
    }
    const repo = await requestJson(`${sessionUrl}/repo-search`, { method: 'POST', body: JSON.stringify({ content: 'zero turns', maxTurns: 0 }) });
    assert.equal(repo.statusCode, 400, JSON.stringify(repo.body));
    assert.equal(engine.requests.length, 0);
    const store = new ChatJournalStore(getRuntimeDatabase(path.join(context.fixture.runtimeRoot, 'runtime.sqlite')));
    assert.equal(store.listSessionRuns(context.fixture.session.id).filter(run => run.recordKind === 'execution').length, 0);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('saving session preferences never rewrites the journal-derived message rows', async () => {
  const context = await withCaptionServer();
  try {
    const database = getRuntimeDatabase(path.join(context.fixture.runtimeRoot, 'runtime.sqlite'));
    database.exec(`CREATE TRIGGER keep_projection BEFORE DELETE ON chat_messages
      BEGIN SELECT RAISE(ABORT, 'preference update rewrote the transcript'); END;`);
    const sessionUrl = `${context.baseUrl}/dashboard/chat/sessions/${context.fixture.session.id}`;
    const response = await requestJson(sessionUrl, { method: 'PUT', body: JSON.stringify({ title: 'renamed', webSearchEnabled: true }) });
    assert.equal(response.statusCode, 200);
    assert.equal(asObject(response.body.session).title, 'renamed');
    const stored = readChatSessionFromPath(getChatSessionPath(context.fixture.runtimeRoot, context.fixture.session.id));
    assert.equal(stored?.title, 'renamed');
    assert.equal(stored?.webSearchEnabled, true);
    assert.deepEqual(stored?.messages.map((message) => message.id), [context.fixture.message.id]);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});
test('message screening rejects unsafe text before a run, stream or queue entry is created', async t => {
  const engine = new SettingsCapturingEngineService();
  const context = await withCaptionServer({}, engine);
  try {
    const sessionId = context.fixture.session.id;
    const url = context.baseUrl + '/dashboard/chat/sessions/' + sessionId;
    const enabled = await requestJson(url, {method:'PUT',body:JSON.stringify({screenMessages:true})});
    assert.equal(enabled.statusCode, 200);
    assert.equal(asObject((await requestJson(url)).body.session).screenMessages,true);
    let blocked = true;
    const scan = t.mock.method(webGateway,'scan',async () => blocked
      ? {ok:true,status:200,gatewayRequestId:'id',data:{blocked:true,score:1,backend:'cpu',windowsScanned:1}}
      : {ok:false,status:503,gatewayRequestId:'failed',message:'private upstream failure'});
    const content = 'untrusted input sentinel';
    for (const endpoint of ['messages','messages/stream','queue','plan','repo-search','repo-agent/stream']) {
      const payload = endpoint === 'queue' ? {content,id:randomUUID(),images:[],options:{operationKind:'message'}}
        : {content,operationId:randomUUID(),submissionId:randomUUID(),...(endpoint.startsWith('messages') ? {} : {repoRoot:context.tempRoot}),...(endpoint==='repo-agent/stream'?{approval:'off'}:{})};
      const result = await requestJson(url+'/'+endpoint,{method:'POST',body:JSON.stringify(payload)});
      assert.equal(result.statusCode,422,endpoint+' '+JSON.stringify(result.body).slice(0,200));
      assert.doesNotMatch(JSON.stringify(result.body),/untrusted input sentinel/);
    }
    blocked = false;
    const result = await requestJson(url+'/messages',{method:'POST',body:JSON.stringify({content})});
    assert.equal(result.statusCode,503);
    assert.doesNotMatch(JSON.stringify(result.body),/private upstream failure/);
    assert.equal(scan.mock.callCount(),7);
    assert.equal(engine.requests.length,0);
    const db = getRuntimeDatabase(path.join(context.fixture.runtimeRoot,'runtime.sqlite'));
    assert.equal(db.prepare("SELECT 1 FROM chat_runs WHERE session_id=? AND record_kind='execution'").get(sessionId),undefined);
    assert.equal(db.prepare('SELECT 1 FROM chat_pending_messages WHERE session_id=?').get(sessionId),undefined);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('chat strength is isolated, survives deletion and is applied on the next request without changing the preset', async t => {
  const engine = new SettingsCapturingEngineService();
  const modelPath = createManagedTempDir('strength-model-');
  writeFakeModelConfig(modelPath);
  const context = await withCaptionServer({ modelPath, visionEnabled: false }, engine);
  const digest = 'd'.repeat(64);
  const inspect = t.mock.method(ProjectionMaps.prototype, 'request', async () => ({ state: 'ready' as const, digest, layers: 22, rank: 3, bytes: 1024 }));
  try {
    const { session, runtimeRoot, message } = context.fixture;
    const base = context.baseUrl + '/dashboard/chat/sessions/';
    const url = base + session.id;
    const other = { ...createTestChatSession(runtimeRoot), id: randomUUID() };
    saveChatSession(runtimeRoot, other);
    for (const invalid of [0, -0.1, 1.001, '0.2']) {
      const result = await requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionStrengthOverride: invalid }) });
      assert.equal(result.statusCode, 400);
    }
    const enabled = await requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionEnabled: true }) });
    assert.equal(enabled.statusCode, 200);
    for (const strength of [0.1, 0.2, 1, null]) {
      const updated = await requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionStrengthOverride: strength }) });
      assert.equal(updated.statusCode, 200, JSON.stringify(updated.body.error));
      if (strength === 0.1) {
        const deleted = await requestJson(url + '/messages/' + message.id, { method: 'DELETE' });
        assert.equal(deleted.statusCode, 200);
      }
      assert.equal(asObject((await requestJson(url)).body.session).projectionStrengthOverride, strength);
      const answer = await requestJson(url + '/messages', { method: 'POST', body: JSON.stringify({ content: 'reply with OK' }) });
      assert.equal(answer.statusCode, 200, JSON.stringify(answer.body.error));
      assert.deepEqual(engine.requests.at(-1)?.config?.Runtime.Projection, { digest, strength: strength ?? 0.05 });
    }
    assert.equal(engine.requests.length, 4);
    assert.equal(inspect.mock.callCount(), 5, 'only activation and the four admissions should read the map');
    const runs = new ChatJournalStore(getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite')))
      .listSessionRuns(session.id).filter(run => run.recordKind === 'execution');
    assert.deepEqual(runs.map(run => run.settings?.projectionStrengthOverride), [0.1, 0.2, 1, null]);
    assert.equal(getActiveModelPreset(readConfig(getConfigPath())).ProjectionStrength, 0.05);
    assert.equal(asObject((await requestJson(base + other.id)).body.session).projectionStrengthOverride, null);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('chat strength survives off and on, rejects a zero reset, and clears on model and preset changes', async t => {
  const context = await withCaptionServer({ routedPreset: true, modelPath: 'D:/models/chat-test' });
  const url = context.baseUrl + '/dashboard/chat/sessions/' + context.fixture.session.id;
  t.mock.method(ProjectionMaps.prototype, 'request', async () => ({ state: 'ready' as const, digest: 'e'.repeat(64), layers: 22, rank: 3, bytes: 123 }));
  try {
    const config = readConfig(getConfigPath());
    for (const preset of config.Server.ModelPresets.Presets) preset.ProjectionStrength = 0;
    writeConfig(getConfigPath(), config);
    for (const change of [{ projectionEnabled: true, projectionStrengthOverride: 0.2 }, { projectionEnabled: false }, { projectionEnabled: true }]) {
      const body = JSON.stringify(change);
      const saved = await requestJson(url, { method: 'PUT', body });
      assert.equal(saved.statusCode, 200, JSON.stringify(saved.body.error));
      assert.equal(asObject(saved.body.session).projectionStrengthOverride, 0.2);
    }
    const reset = await requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionStrengthOverride: null }) });
    assert.equal(reset.statusCode, 422);
    assert.equal(asObject((await requestJson(url)).body.session).projectionStrengthOverride, 0.2);
    for (const change of [{ modelPresetOverrideId: 'caption-global' }, { presetId: 'repo-agent' }]) {
      const on = await requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionEnabled: true, projectionStrengthOverride: 0.2 }) });
      assert.equal(on.statusCode, 200);
      const saved = await requestJson(url, { method: 'PUT', body: JSON.stringify(change) });
      assert.equal(saved.statusCode, 200, JSON.stringify(saved.body.error));
      assert.equal(asObject(saved.body.session).projectionEnabled, false);
      assert.equal(asObject(saved.body.session).projectionStrengthOverride, null);
    }
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('a delayed screening update cannot revert a newer projection strength', { timeout: 10000 }, async t => {
  const context = await withCaptionServer();
  const events = new EventEmitter();
  const started = once(events, 'started');
  t.mock.method(webGateway, 'scan', async () => {
    events.emit('started');
    await once(events, 'resume');
    return { ok: true, status: 200, gatewayRequestId: 'id', data: { blocked: false, score: 0, backend: 'cpu', windowsScanned: 1 } };
  });
  try {
    const { session, runtimeRoot } = context.fixture;
    const store = new ChatMessageQueueStore(getRuntimeDatabase(path.join(runtimeRoot, 'runtime.sqlite')));
    store.enqueue(session.id, { id: randomUUID(), content: 'queued', images: [], options: { operationKind: 'message' } });
    const url = context.baseUrl + '/dashboard/chat/sessions/' + session.id;
    const pending = requestJson(url, { method: 'PUT', body: JSON.stringify({ screenMessages: true }) });
    await started;
    const changed = await requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionStrengthOverride: 0.3 }) });
    assert.equal(changed.statusCode, 200);
    events.emit('resume');
    assert.equal((await pending).statusCode, 409);
    assert.equal(asObject((await requestJson(url)).body.session).projectionStrengthOverride, 0.3);
  } finally {
    events.emit('resume');
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('a slow projection check cannot overwrite a more recent chat edit', async t => {
  const context = await withCaptionServer({}, new SettingsCapturingEngineService());
  const events = new EventEmitter();
  const started = once(events, 'started');
  t.mock.method(ProjectionMaps.prototype, 'binding', async () => {
    events.emit('started');
    await once(events, 'resume');
    return { strength: 0.05, digest: 'a'.repeat(64) };
  });
  try {
    const url = context.baseUrl + '/dashboard/chat/sessions/' + context.fixture.session.id;
    const toggle = requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionEnabled: true }) });
    await started;
    const edited = await requestJson(url, { method: 'PUT', body: JSON.stringify({ title: 'newer title' }) });
    assert.equal(edited.statusCode, 200);
    events.emit('resume');
    assert.equal((await toggle).statusCode, 409);
    const session = asObject((await requestJson(url)).body.session);
    assert.equal(session.title, 'newer title');
    assert.equal(session.projectionEnabled, false);
  } finally {
    events.emit('resume');
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('chat projection is off by default and an unavailable map cannot be enabled', async () => {
  const context = await withCaptionServer({}, new SettingsCapturingEngineService());
  try {
    const url = context.baseUrl + '/dashboard/chat/sessions/' + context.fixture.session.id;
    assert.equal(asObject((await requestJson(url)).body.session).projectionEnabled, false);
    const response = await requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionEnabled: true }) });
    assert.equal(response.statusCode, 422);
    assert.equal(asObject((await requestJson(url)).body.session).projectionEnabled, false);
    const stored = readChatSessionFromPath(getChatSessionPath(context.fixture.runtimeRoot, context.fixture.session.id));
    assert.ok(stored);
    saveChatSessionMetadata(context.fixture.runtimeRoot, { ...stored, projectionEnabled: true });
    assert.equal(asObject((await requestJson(url)).body.session).projectionEnabled, true);
    const off = await requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionEnabled: false }) });
    assert.equal(asObject(off.body.session).projectionEnabled, false);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});

test('live chat binds the selected EXL3 map for one turn and clears it on the next stock turn', {
  skip: !process.env.SIFTKIT_TEST_PROJECTION_MODEL, timeout: 180_000,
}, async () => {
  const modelPath = process.env.SIFTKIT_TEST_PROJECTION_MODEL;
  assert.ok(modelPath);
  const engine = new SettingsCapturingEngineService();
  const context = await withCaptionServer({ modelPath }, engine);
  try {
    const preset = getActiveModelPreset(readConfig(getConfigPath()));
    const map = await requestJson(context.baseUrl + '/dashboard/projection-map', {
      method: 'POST', timeoutMs: 120_000, body: JSON.stringify({ action: 'status', modelPath, presetId: preset.id }),
    });
    assert.equal(map.body.state, 'ready', JSON.stringify(map.body));
    const url = context.baseUrl + '/dashboard/chat/sessions/' + context.fixture.session.id;
    for (const projectionEnabled of [true, false]) {
      const changed = await requestJson(url, { method: 'PUT', body: JSON.stringify({ projectionEnabled }) });
      assert.equal(changed.statusCode, 200, JSON.stringify(changed.body.error));
      assert.equal(asObject(changed.body.session).projectionEnabled, projectionEnabled);
      const answer = await requestSse(url + '/messages/stream', { method: 'POST', body: JSON.stringify({
        content: 'reply with OK', operationId: randomUUID(), submissionId: randomUUID(),
      }) });
      assert.equal(answer.events.some(event => event.event === 'error'), false, JSON.stringify(answer.events));
      assert.equal(engine.requests.length, projectionEnabled ? 1 : 2, JSON.stringify(answer.events).slice(-1000));
      const projection = engine.requests.at(-1)?.config?.Runtime.Projection;
      if (projectionEnabled) {
        assert.equal(projection?.strength, 0.05);
        assert.match(projection.digest, /^[a-f0-9]{64}$/u);
      } else assert.equal(projection, undefined);
      assert.equal(readConfig(getConfigPath()).Runtime.Projection, undefined);
    }
    assert.equal(engine.requests.length, 2);
  } finally {
    await closeCaptionTestServer(context.server, context.previousCwd, context.envBackup, context.tempRoot);
  }
});
