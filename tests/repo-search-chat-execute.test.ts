import { ResearchLoop } from '../src/web-search/research-loop.ts';
import { IsolatedRuntime } from './helpers/isolated-runtime.ts';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { executeRepoSearchRequest } from '../src/repo-search/execute.ts';
import type { RepoSearchExecutionResult, RepoSearchProgressEvent } from '../src/repo-search/types.ts';
import { PresetCatalog } from '../src/preset-catalog.ts';
import { mockSiftConfig, usableWebSearchConfig } from './helpers/mock-config.ts';
import { CollectingProgressWriter } from './helpers/collecting-progress-writer.ts';
import { DEAD_BASE_URL, DeadEndpointEnv } from './helpers/dead-endpoints.ts';
import { parseJsonValueText } from '../src/lib/json.ts';
import { JsonObjectSchema } from '../src/lib/json-types.ts';
import { z } from '../src/lib/zod.ts';
import { TurnModelResponseEventSchema } from '../src/repo-search/live-snapshot/schemas.ts';
import { parseRuntimeArtifactUri, readRuntimeArtifact } from '../src/state/runtime-artifacts.ts';
import { withTestEnvAndServer } from './_test-helpers.ts';
import { buildRepoToolRequestedCommand } from '../src/repo-search/engine/repo-tools.ts';
import { UPGRADED_PRESET_FIELDS } from './helpers/stored-preset-fields.ts';

// Execution posts run status; these tests assert on scorecard and progress events only.
const isolatedRuntime = new IsolatedRuntime();
const deadEndpoints = new DeadEndpointEnv();
before(() => { isolatedRuntime.start(); deadEndpoints.apply(); });
after(async () => { await isolatedRuntime.close(); deadEndpoints.restore(); });

const CONTEXT_FREE_PRESETS = PresetCatalog.createDefault().list().map((preset) => ({
  ...preset,
  includeAgentsMd: false,
  includeRepoFileListing: false,
}));

const MOCK_CONFIG = mockSiftConfig({
  Server: { ModelPresets: { Presets: [{ BaseUrl: DEAD_BASE_URL, NumCtx: 32000 }] } },
  Presets: CONTEXT_FREE_PRESETS,
});

const WEB_MOCK_CONFIG = mockSiftConfig({
  Server: { ModelPresets: { Presets: [{ BaseUrl: DEAD_BASE_URL, NumCtx: 32000 }] } },
  Presets: CONTEXT_FREE_PRESETS,
  WebSearch: usableWebSearchConfig(),
});

function readTranscriptEvents(result: RepoSearchExecutionResult) {
  const transcriptId = parseRuntimeArtifactUri(result.transcriptPath);
  assert.ok(transcriptId);
  const transcript = readRuntimeArtifact(transcriptId);
  return String(transcript?.contentText || '')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JsonObjectSchema.parse(parseJsonValueText(line)));
}

class DisabledCollectingProgressWriter extends CollectingProgressWriter<RepoSearchProgressEvent> {
  override get enabled(): boolean {
    return false;
  }
}

test('executeRepoSearchRequest chat kind returns finalOutput in scorecard, no tools', async () => {
  const events: RepoSearchProgressEvent[] = [];
  const result = await executeRepoSearchRequest({
    presetId: 'chat',
    prompt: 'What did I just say?',
    repoRoot: os.tmpdir(),
    config: MOCK_CONFIG,
    taskKind: 'chat',
    systemPrompt: 'general, coder friendly assistant',
    history: [{ role: 'user', content: 'I like green.' }, { role: 'assistant', content: 'Noted.' }],
    allowedTools: [],
    availableModels: ['mock'],
    mockResponses: [{ content: "You like green." }],
    progressWriter: new CollectingProgressWriter(events),
  });
  const tasks = result.scorecard.tasks;
  assert.equal(tasks[0].finalOutput, 'You like green.');
  assert.equal(tasks[0].groundingStatus, undefined);
  assert.ok(events.some((event) => event.kind === 'answer' && event.answerText === 'You like green.'));
});

test('chat execution persists the provider stop tuple in its JSONL transcript', async () => {
  await withTestEnvAndServer(async ({ tempRoot, stub }) => {
    const result = await executeRepoSearchRequest({
      presetId: 'chat',
      prompt: 'Recover after an interrupted model response.',
      repoRoot: tempRoot,
      config: MOCK_CONFIG,
      taskKind: 'chat',
      systemPrompt: 'general, coder friendly assistant',
      allowedTools: [],
      availableModels: ['mock'],
      statusBackendUrl: stub.statusUrl,
      mockResponses: [
        { content: '', backendEosReason: 'loop_detected' },
        { content: 'Recovered.' },
      ],
    });

    const rawModelResponse = readTranscriptEvents(result)
      .find((event) => event.kind === 'turn_model_response' && event.turn === 1);
    const modelResponse = TurnModelResponseEventSchema.parse(rawModelResponse);
    assert.deepEqual(modelResponse.stop, {
      backendEosReason: 'loop_detected',
      finishReason: null,
    });
  });
});

test('lifecycle reporting stays active without sending live text to a disabled target', async () => {
  const events: RepoSearchProgressEvent[] = [];
  const result = await executeRepoSearchRequest({
    presetId: 'chat',
    prompt: 'Say hello.',
    repoRoot: os.tmpdir(),
    config: MOCK_CONFIG,
    taskKind: 'chat',
    systemPrompt: 'general, coder friendly assistant',
    allowedTools: [],
    availableModels: ['mock'],
    mockResponses: [{ content: "Hello." }],
    progressWriter: new DisabledCollectingProgressWriter(events),
  });

  assert.equal(result.scorecard.tasks[0].finalOutput, 'Hello.');
  assert.ok(events.some((event) => event.kind === 'llm_start'));
  assert.deepEqual(events.filter((event) => event.kind === 'thinking' || event.kind === 'answer'), []);
});

test('web research delivers one correlated page collection without an outer URL fetch', async t => {
  t.mock.method(ResearchLoop.prototype,'run',async()=>JSON.stringify({pages:[{url:'https://prices.runescape.wiki/iron-bar',text:'About 150 gp per bar.'}]}));
  const events: RepoSearchProgressEvent[] = [];
  const result = await executeRepoSearchRequest({
    presetId:'chat',prompt:'Current GE price of an iron bar?',repoRoot:os.tmpdir(),taskKind:'chat',
    systemPrompt:'general assistant',allowedTools:['web_search'],availableModels:['mock'],
    config:WEB_MOCK_CONFIG,
    mockResponses:[
      {toolCalls:[{name:'web_search',arguments:{query:'iron bar GE price'}}]},
      {content:'About 150 gp per bar.'},
    ],
    progressWriter:new CollectingProgressWriter(events),
  });
  assert.equal(result.scorecard.tasks[0].finalOutput,'About 150 gp per bar.');
  assert.equal(result.scorecard.tasks[0].groundingStatus,'fetched');
  assert.equal(events.filter(event=>event.kind==='tool_start').length,1);
  assert.equal(events.filter(event=>event.kind==='tool_result').length,1);
});

test('having web available does not force a search for a greeting',async()=>{
  const result=await executeRepoSearchRequest({
    presetId:'chat',prompt:'Hello',repoRoot:os.tmpdir(),taskKind:'chat',allowedTools:['web_search'],
    availableModels:['mock'],config:WEB_MOCK_CONFIG,
    mockResponses:[{content:'Welcome!'}],
  });
  assert.equal(result.scorecard.tasks[0].finalOutput,'Welcome!');
  assert.equal(result.scorecard.tasks[0].groundingStatus,'ungrounded');
});

test('chat executor with thinking off yields zero thinking tokens', async () => {
  const result = await executeRepoSearchRequest({
    presetId: 'chat',
    prompt: 'Hi',
    repoRoot: os.tmpdir(),
    taskKind: 'chat',
    systemPrompt: 'general, coder friendly assistant',
    thinkingEnabled: false,
    allowedTools: [],
    availableModels: ['mock'],
    config: mockSiftConfig({
      Presets: CONTEXT_FREE_PRESETS,
      Server: { ModelPresets: { ActivePresetId: 'default', Presets: [{ id: 'default', BaseUrl: DEAD_BASE_URL, NumCtx: 32000, Reasoning: 'on', IdleAction: 'unload', ...UPGRADED_PRESET_FIELDS }] } },
    }),
    mockResponses: [{ content: "Hello" }],
  });
  const tasks = result.scorecard.tasks;
  assert.equal(tasks[0].finalOutput, 'Hello');
  assert.equal(tasks[0].thinkingTokens, 0);
});

// The first `turn_new_messages` transcript event carries the exact message list of the first
// model request: system prompt, the history the engine was given, then the initial user turn.
const PlannerLogMessageSchema = z.object({
  role: z.string(),
  content: z.string().optional(),
});
type PlannerLogMessage = z.infer<typeof PlannerLogMessageSchema>;
const LoggedTranscriptEventSchema = z.object({
  kind: z.string(),
  messages: z.array(z.unknown()).optional(),
});

function readFirstTurnMessages(result: RepoSearchExecutionResult): PlannerLogMessage[] {
  const events = readTranscriptEvents(result).map((event) => LoggedTranscriptEventSchema.parse(event));
  const firstTurn = events.find((event) => event.kind === 'turn_new_messages');
  if (!firstTurn?.messages) {
    throw new Error('Expected the transcript to log the first turn messages.');
  }
  return firstTurn.messages.map((message) => PlannerLogMessageSchema.parse(message));
}

const REPO_SEARCH_TOOL_CALLS = [
  { toolCalls: [{ name: 'ls', arguments: { path: '.', limit: 1 } }] },
  { toolCalls: [{ name: 'ls', arguments: { path: 'src', limit: 1 } }] },
  { toolCalls: [{ name: 'find', arguments: { pattern: '*.ts' } }] },
  { toolCalls: [{ name: 'grep', arguments: { pattern: 'target' } }] },
  { toolCalls: [{ name: 'read', arguments: { path: 'src/main.ts' } }] },
];
const REPO_SEARCH_MOCK_COMMAND_RESULTS = {
  [buildRepoToolRequestedCommand('grep', { pattern: 'target' })]: { exitCode: 0, stdout: 'src/main.ts:1:target', stderr: '' },
};

test('repo-search task kind honors supplied history in the model call', async () => {
  await withTestEnvAndServer(async (context) => {
    const result = await executeRepoSearchRequest({
      presetId: 'repo-search',
      prompt: 'find the target symbol',
      repoRoot: context.tempRoot,
      config: MOCK_CONFIG,
      taskKind: 'repo-search',
      history: [
        { role: 'user', content: 'earlier question' },
        { role: 'assistant', content: 'earlier answer' },
      ],
      statusBackendUrl: context.stub.statusUrl,
      availableModels: ['mock'],
      mockResponses: [...REPO_SEARCH_TOOL_CALLS, { content: 'done' }],
      mockCommandResults: REPO_SEARCH_MOCK_COMMAND_RESULTS,
    });
    const messages = readFirstTurnMessages(result);
    assert.deepEqual(messages.map((message) => message.role), ['system', 'user', 'assistant', 'user']);
    assert.equal(messages[1].content, 'earlier question');
    assert.equal(messages[2].content, 'earlier answer');
    assert.match(String(messages[3].content), /find the target symbol/u);
  });
});

test('repo-search task kind without history leaves the model call historyless', async () => {
  await withTestEnvAndServer(async (context) => {
    const result = await executeRepoSearchRequest({
      presetId: 'repo-search',
      prompt: 'find the target symbol',
      repoRoot: context.tempRoot,
      config: MOCK_CONFIG,
      taskKind: 'repo-search',
      statusBackendUrl: context.stub.statusUrl,
      availableModels: ['mock'],
      mockResponses: [...REPO_SEARCH_TOOL_CALLS, { content: 'done' }],
      mockCommandResults: REPO_SEARCH_MOCK_COMMAND_RESULTS,
    });
    const messages = readFirstTurnMessages(result);
    assert.deepEqual(messages.map((message) => message.role), ['system', 'user']);
    assert.match(String(messages[1].content), /find the target symbol/u);
  });
});
