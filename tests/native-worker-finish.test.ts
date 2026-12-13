import test from 'node:test';
import assert from 'node:assert/strict';

import { emptyInferenceThroughput } from '../src/lib/inference-throughput.ts';
import { AgentLoopActionParser } from '../src/agent-loop/action-parser.ts';
import { CLEAN_STREAM_STOP, type NormalizedInferenceChatResponse } from '../src/llm-protocol/types.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { buildAgentSystemPrompt } from '../src/repo-search/prompts.ts';
import { resolveRunSystemPrompt } from '../src/repo-search/run-system-prompt.ts';
import type { PresetSystemContext } from '../src/preset-system-context.ts';
import { usableWebSearchConfig } from './helpers/mock-config.ts';

const CONTEXT = {
  content: '',
  warnings: [],
  hasAgentsMd: false,
  hasRepoFileListing: true,
  loadedFiles: [],
} satisfies PresetSystemContext;

function response(text: string, toolCalls: NormalizedInferenceChatResponse['toolCalls'] = []): NormalizedInferenceChatResponse {
  return {
    text,
    rawText: text,
    narrationText: text,
    reasoningText: '',
    toolCalls,
    usage: { promptTokens: null, completionTokens: null, totalTokens: null, outputTokens: null,
      thinkingTokens: null, promptCacheTokens: null, promptEvalTokens: null, throughput: emptyInferenceThroughput() },
    raw: {},
    stop: CLEAN_STREAM_STOP,
  };
}

function call(id: string, name: string, args: object): NormalizedInferenceChatResponse['toolCalls'][number] {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function workerDefinitions() {
  return resolveRepoSearchPlannerToolDefinitions(['read'], false, undefined, true);
}

test('worker-only native finish normalizes the handoff report and preserves raw action', () => {
  const args = {
    status: 'incomplete',
    deviations: [{ what: 'The integration check remains unresolved.', why: 'The provider was unavailable.' }],
    blocker: 'The provider is unavailable.',
    tried: 'Ran the focused test twice.',
    remaining: 'Retry the integration check when the provider is back.',
  };
  const [action] = new AgentLoopActionParser().parseRepoSearchActions(
    response('', [call('finish-1', 'finish', args)]),
    workerDefinitions(),
  );

  assert.equal(action?.kind, 'finish');
  if (action?.kind !== 'finish') throw new Error('expected worker finish');
  assert.equal(action.text, JSON.stringify(args));
  assert.deepEqual(action.rawAction, args);
});

test('worker native finish is the only finish path and cannot mix calls', () => {
  const parser = new AgentLoopActionParser();
  assert.throws(
    () => parser.parseRepoSearchActions(response('done'), workerDefinitions()),
    /content without a valid tool call/u,
  );
  assert.throws(
    () => parser.parseRepoSearchActions(
      response('', [call('finish-1', 'finish', { status: 'completed', deviations: [] }), call('read-1', 'read', { path: 'src/app.ts' })]),
      workerDefinitions(),
    ),
    /finish.*only.*call/u,
  );
});

test('worker finish is exposed only when the run requests the worker surface', () => {
  const normal = resolveRepoSearchPlannerToolDefinitions(['read']);
  const worker = workerDefinitions();
  assert.deepEqual(normal.map((definition) => definition.function.name), ['read']);
  assert.deepEqual(worker.map((definition) => definition.function.name), ['read', 'finish']);

  const base = {
    promptKind: 'repo-agent' as const,
    allowedTools: ['read'],
    promptPrefix: '',
    systemContext: CONTEXT,
    webSearch: usableWebSearchConfig(),
    webToolsEnabled: false,
    visionEnabled: false,
    webChatTools: false,
    backgroundJobs: false,
    orchestratorTools: false,
  };
  const normalRun = resolveRunSystemPrompt(base);
  const workerRun = resolveRunSystemPrompt({ ...base, workerFinish: true });
  assert.equal(normalRun.toolDefinitions.some((definition) => definition.function.name === 'finish'), false);
  assert.equal(workerRun.toolDefinitions.at(-1)?.function.name, 'finish');
});

test('worker prompt requires native finish without content-only final-answer guidance', () => {
  const workerPrompt = buildAgentSystemPrompt(CONTEXT, workerDefinitions());
  const normalPrompt = buildAgentSystemPrompt(CONTEXT, resolveRepoSearchPlannerToolDefinitions(['read']));

  assert.match(workerPrompt, /native `finish` tool/u);
  assert.doesNotMatch(workerPrompt, /final answer as content without tool calls/u);
  assert.doesNotMatch(workerPrompt, /Finish with a short summary.*plain prose/u);
  assert.match(normalPrompt, /final answer as content without tool calls/u);
});
