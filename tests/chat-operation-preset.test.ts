import test from 'node:test';
import assert from 'node:assert/strict';

import { PresetCatalog } from '../src/preset-catalog.ts';
import { ChatOperationPresetSelector } from '../src/status-server/chat-operation-preset.ts';
import type { ChatSession, ChatSessionMode } from '../src/state/chat-sessions.ts';
import { mockModelPreset } from './helpers/mock-config.ts';

function createSession(presetId: string, mode: ChatSessionMode = 'chat'): ChatSession {
  return {
    id: 'session-1',
    title: 'Test session', createdAtUtc: '2026-01-01T00:00:00.000Z', updatedAtUtc: '2026-01-01T00:00:00.000Z',
    messages: [],
    modelPresetOverrideId: null, reasoningEffortOverride: null, modelPresetId: 'default',
    modelPreset: mockModelPreset({ id: 'default' }),
    planRepoRoot: 'C:/repo',
    orchestratorRunId: null,
    presetId,
    mode,
  };
}

test('selector keeps a compatible custom plan preset and derives its session mode', () => {
  const catalog = PresetCatalog.createDefault();
  const planPreset = catalog.requireById('plan');
  const presets = [...catalog.list(), {
    ...planPreset,
    id: 'custom-plan',
    label: 'Custom Plan',
    builtin: false,
    deletable: true,
  }];
  const session = createSession('custom-plan', 'chat');

  const selected = new ChatOperationPresetSelector(presets).select(session, 'plan');

  assert.equal(selected.preset.id, 'custom-plan');
  assert.equal(selected.session.presetId, 'custom-plan');
  assert.equal(selected.session.mode, 'plan');
});

test('selector keeps compatible custom summary and repo-search presets', () => {
  const catalog = PresetCatalog.createDefault();
  const summaryPreset = catalog.requireById('summary');
  const repoSearchPreset = catalog.requireById('repo-search');
  const presets = [
    ...catalog.list(),
    {
      ...summaryPreset,
      id: 'custom-summary',
      label: 'Custom Summary',
      useForSummary: false,
      builtin: false,
      deletable: true,
    },
    {
      ...repoSearchPreset,
      id: 'custom-repo-search',
      label: 'Custom Repo Search',
      builtin: false,
      deletable: true,
    },
  ];
  const selector = new ChatOperationPresetSelector(presets);

  assert.equal(
    selector.select(createSession('custom-summary'), 'chat').preset.id,
    'custom-summary',
  );
  assert.equal(
    selector.select(createSession('custom-repo-search', 'repo-search'), 'repo-search').preset.id,
    'custom-repo-search',
  );
});

test('selector explicitly switches an incompatible chat preset to built-in plan', () => {
  const session = createSession('chat', 'chat');

  const selected = new ChatOperationPresetSelector(PresetCatalog.createDefault().list()).select(session, 'plan');

  assert.equal(selected.preset.id, 'plan');
  assert.equal(selected.session.presetId, 'plan');
  assert.equal(selected.session.mode, 'plan');
});

test('selector fails loud for an unknown persisted preset id', () => {
  const selector = new ChatOperationPresetSelector(PresetCatalog.createDefault().list());

  assert.throws(
    () => selector.select(createSession('missing'), 'plan'),
    /Preset 'missing' was not found\./u,
  );
});

test('selector keeps a custom repo-agent preset and switches other kinds to built-in repo-agent', () => {
  const catalog = PresetCatalog.createDefault();
  const presets = [...catalog.list(), { ...catalog.requireById('repo-agent'), id: 'custom-agent', label: 'Custom Agent', builtin: false, deletable: true, maxTurns: 7 }];
  const selector = new ChatOperationPresetSelector(presets);

  const kept = selector.select(createSession('custom-agent', 'chat'), 'repo-agent');
  assert.equal(kept.preset.id, 'custom-agent');
  assert.equal(kept.preset.maxTurns, 7);

  const switched = selector.select(createSession('plan', 'plan'), 'repo-agent');
  assert.equal(switched.preset.id, 'repo-agent');
  assert.equal(switched.session.presetId, 'repo-agent');
});
