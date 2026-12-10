import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getDefaultWebPresetId,
  getPresetById,
  getPresetFamily,
  hasSamePresetExecutionContext,
} from '../dashboard/src/dashboard-presets.ts';
import type { ChatSession, DashboardConfig, DashboardPreset } from '../dashboard/src/types.ts';
import { getTestExl3Engine, getTestInferenceConfig } from './helpers/runtime-config.ts';
import { DEFAULT_ASSISTANT_CONFIG, DEFAULT_GMAIL_CONFIG } from '../src/config/defaults.ts';

function createPreset(id: string, overrides: Partial<DashboardPreset> = {}): DashboardPreset {
  return {
    id,
    label: id,
    description: '',
    presetKind: 'chat',
    operationMode: 'summary',
    promptPrefix: '',
    allowedTools: ['find_text', 'read_lines', 'json_filter'],
    surfaces: ['web'],
    useForSummary: false,
    builtin: false,
    deletable: true,
    includeAgentsMd: true,
    includeRepoFileListing: true,
    assistantMemory: false,
    autoloadFiles: [],
    repoRootRequired: false,
    maxTurns: null,
    modelPresetId: null,
    ...overrides,
  };
}

function createConfig(presets: DashboardPreset[]): DashboardConfig {
  return {
    Version: '0.1.0',
    PolicyMode: 'conservative',
    RawLogRetention: true,
    ExpandReads: true,
    PromptPrefix: '',
    Inference: getTestInferenceConfig(),
    OperationModeAllowedTools: {
      summary: ['find_text', 'read_lines', 'json_filter'],
      'read-only': ['grep'],
      full: [],
    },
    Presets: presets,
    Runtime: { Engine: {} },
    Thresholds: {
      MinCharactersForSummary: 500,
      MinLinesForSummary: 16,
    },
    Interactive: {
      Enabled: true,
      WrappedCommands: [],
      IdleTimeoutMs: 1000,
      MaxTranscriptCharacters: 1000,
      TranscriptRetention: true,
    },
    WebSearch: {
      EnabledDefault: true,
      Providers: {
        tavily: { Enabled: false, ApiKey: '' },
        firecrawl: { Enabled: false, ApiKey: '' },
      },
      ProviderOrder: ['tavily', 'firecrawl'],
      ResultCount: 5,
      FetchMaxPages: 3,
      TimeoutMs: 15000,
      FetchMaxCharacters: 12000,
    },
    Assistant: DEFAULT_ASSISTANT_CONFIG,
    Gmail: DEFAULT_GMAIL_CONFIG,
    Server: {
      ModelPresets: {
        Presets: [],
        ActivePresetId: 'default',
      },
      Engines: { Exl3: getTestExl3Engine() },
    },
  };
}

function createSession(presetId: string, mode: ChatSession['mode'] = 'chat'): ChatSession {
  return {
    id: 'session-1',
    title: 'Session',
    modelPresetOverrideId: null, reasoningEffortOverride: null, reasoningEffort: 'xhigh', defaultModelPreset: { id: 'default', label: 'Test model' }, modelPresetId: 'default',
    model: 'mock-model',
    contextWindowTokens: 150000,
    thinkingEnabled: true,
    presetId,
    mode,
    planRepoRoot: process.cwd(),
    orchestratorRunId: null,
    createdAtUtc: new Date().toISOString(),
    updatedAtUtc: new Date().toISOString(),
    sessionThroughput: { promptTokensPerSecond: null, generationTokensPerSecond: null },
    messages: [],
  };
}

test('getPresetById resolves presets by normalized id', () => {
  const config = createConfig([createPreset('repo-search', { presetKind: 'repo-search', operationMode: 'read-only' })]);
  assert.equal(getPresetById(config, 'Repo Search')?.id, 'repo-search');
});

test('getPresetFamily routes from preset kind instead of legacy session mode', () => {
  const config = createConfig([
    createPreset('plan', { presetKind: 'plan', operationMode: 'read-only' }),
  ]);
  const session = createSession('plan', 'chat');

  assert.equal(getPresetFamily(config, session), 'plan');
});

test('getPresetFamily returns null when configuration is unavailable', () => {
  const session = createSession('repo-search', 'chat');

  assert.equal(getPresetFamily(null, session), null);
});

test('getPresetFamily returns null for an unknown session preset', () => {
  assert.equal(
    getPresetFamily(createConfig([createPreset('chat')]), createSession('missing')),
    null,
  );
});

test('getDefaultWebPresetId returns null when no web preset exists', () => {
  assert.equal(getDefaultWebPresetId(createConfig([])), null);
});

test('preset execution context ignores metadata but detects request-shaping changes', () => {
  const current = createPreset('chat-a');
  const equivalent = {
    ...current,
    id: 'chat-b',
    label: 'Renamed chat',
    description: 'Different presentation metadata.',
  };

  assert.equal(hasSamePresetExecutionContext(current, equivalent), true);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, presetKind: 'repo-agent' }), false);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, operationMode: 'full' }), false);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, promptPrefix: 'New instructions' }), false);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, allowedTools: ['grep'] }), false);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, includeAgentsMd: false }), false);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, includeRepoFileListing: false }), false);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, autoloadFiles: ['AGENTS.md'] }), false);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, assistantMemory: true }), false);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, modelPresetId: 'model-b' }), false);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, repoRootRequired: true }), true);
  assert.equal(hasSamePresetExecutionContext(current, { ...equivalent, maxTurns: 3 }), true);
});
