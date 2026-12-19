import React from 'react';
import assert from 'node:assert/strict';
import { afterEach, test } from 'vitest';
import { ProjectionRequestSchema } from '@siftkit/contracts';
import { render, screen, fireEvent, waitFor } from './react-test-environment.ts';
import { ModelPresetsSection } from '../src/tabs/settings/ModelPresetsSection.tsx';
import { MANAGED_PRESET, MODEL_PRESET_ACTIONS } from './fixtures.ts';
import { modelPresetsSectionProps } from './model-presets-section-props.ts';
import { ChatTab } from '../src/tabs/ChatTab.tsx';
import { buildProps, msg, REPO_AGENT_PRESET, SESSION_A } from './chat-tab-fixture.ts';

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const preset = { ...MANAGED_PRESET, ModelPath: 'D:/models/test-27b' };
const ready = { state: 'ready', digest: 'a'.repeat(64), layers: 22, rank: 3, bytes: 1355480 };

for (const chatMode of ['repo-agent', 'repo-search', 'plan', 'orchestrator'] as const) test(`${chatMode} exposes projection for the effective EXL3 model`, async () => {
  const changes: boolean[] = [];
  globalThis.fetch = async () => Response.json(ready);
  render(<ChatTab {...buildProps({
    chatMode, isDirectChatMode: false, isRepoToolMode: true,
    selectedChatPreset: { ...REPO_AGENT_PRESET, id: chatMode, presetKind: chatMode },
    webPresets: [{ ...REPO_AGENT_PRESET, id: chatMode, presetKind: chatMode }],
    selectedSession: { ...SESSION_A, presetId: chatMode },
    modelPresets: [{ ...preset, id: SESSION_A.defaultModelPreset.id }],
    onToggleProjection: async enabled => { changes.push(enabled); },
  })} />);
  const toggle = screen.getByRole<HTMLButtonElement>('button', { name: 'Projection' });
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  fireEvent.click(toggle);
  assert.deepEqual(changes, [true]);
});

test('opening a chat does no map lookup and activation stays off until the server accepts it', async () => {
  let attempts = 0;
  const changes: boolean[] = [];
  globalThis.fetch = async () => { attempts++; return Response.json(ready); };
  render(<ChatTab {...buildProps({
    modelPresets: [{ ...preset, id: SESSION_A.defaultModelPreset.id }],
    onToggleProjection: async enabled => { changes.push(enabled); },
  })} />);
  const toggle = screen.getByRole<HTMLButtonElement>('button', { name: 'Projection' });
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(attempts, 0);
  fireEvent.click(toggle);
  assert.deepEqual(changes, [true]);
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(attempts, 0);
});

test('chat projection steps from the preset, respects bounds and resets only the selected chat', () => {
  const changes: (number | null)[] = [];
  const props = buildProps({
    modelPresets: [{ ...preset, id: SESSION_A.defaultModelPreset.id, ProjectionStrength: 0.1 }],
    onChangeProjectionStrength: async value => { changes.push(value); },
  });
  const view = render(<ChatTab {...props} />);
  assert.equal(screen.queryByLabelText('Projection strength'), null);
  const session = { ...SESSION_A, projectionEnabled: true };
  view.rerender(<ChatTab {...props} selectedSession={session} />);
  const increase = screen.getByRole<HTMLButtonElement>('button', { name: 'Increase projection strength' });
  const decrease = screen.getByRole<HTMLButtonElement>('button', { name: 'Decrease projection strength' });
  assert.equal(screen.getByLabelText('Projection strength').textContent, '0.10');
  fireEvent.click(increase);
  view.rerender(<ChatTab {...props} selectedSession={{ ...session, projectionStrengthOverride: 0.15 }} />);
  fireEvent.click(decrease);
  fireEvent.click(screen.getByRole('button', { name: 'Use preset strength' }));
  assert.deepEqual(changes, [0.15, 0.1, null]);
  view.rerender(<ChatTab {...props} selectedSession={{ ...session, projectionStrengthOverride: 1 }} />);
  assert.equal(increase.disabled, true);
  view.rerender(<ChatTab {...props} selectedSession={{ ...session, projectionStrengthOverride: 0.01 }} />);
  assert.equal(decrease.disabled, true);
  fireEvent.click(increase);
  assert.equal(changes.at(-1), 0.05);
  view.rerender(<ChatTab {...props} selectedSession={{ ...session, projectionStrengthOverride: 0.075 }} />);
  assert.equal(screen.getByLabelText('Projection strength').textContent, '0.075');
  fireEvent.click(decrease);
  fireEvent.click(increase);
  assert.deepEqual(changes.slice(-2), [0.05, 0.1]);
  view.rerender(<ChatTab {...props} selectedSession={session} sessionPreferencesSaving />);
  assert.equal(increase.disabled, true);
  assert.equal(decrease.disabled, true);
});

test('a remaining text prompt can move back to the empty composer for a retry', () => {
  const prompt = msg({ id: 'u1', role: 'user', kind: 'user_text', content: 'Try again' });
  const calls: string[] = [];
  const props = buildProps({
    selectedSession: { ...SESSION_A, projectionEnabled: true, messages: [prompt] },
    modelPresets: [{ ...preset, id: SESSION_A.defaultModelPreset.id }],
    onMovePromptToDraft: async id => { calls.push(id); },
  });
  const view = render(<ChatTab {...props} />);
  assert.equal(screen.queryByText('Move prompt to draft'), null);
  props.runtimeHub.apply({ kind: 'draft', sessionId: SESSION_A.id, draft: '' });
  view.rerender(<ChatTab {...props} />);
  fireEvent.click(screen.getByText('Move prompt to draft'));
  assert.deepEqual(calls, ['u1']);
  view.rerender(<ChatTab {...props} selectedSession={{ ...SESSION_A, messages: [prompt, ...SESSION_A.messages] }} />);
  assert.equal(screen.queryByText('Move prompt to draft'), null);
});

test('generate, regenerate and explicitly confirm deletion independently of strength', async () => {
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(url, '/dashboard/projection-map');
    assert.equal(typeof init?.body, 'string');
    const request = ProjectionRequestSchema.parse(JSON.parse(String(init?.body)));
    assert.equal(request.modelPath, preset.ModelPath);
    assert.equal(request.presetId, preset.id);
    calls.push(request.action);
    if (request.action === 'delete' || request.action === 'regenerate') assert.equal(request.expectedMap, ready.digest);
    return Response.json(request.action === 'status' || request.action === 'delete' ? { state: 'missing' } : ready);
  };
  const changes: number[] = [];
  const actions = { ...MODEL_PRESET_ACTIONS, setFloat(field: string, value: number) {
    assert.equal(field, 'ProjectionStrength');
    changes.push(value);
  } };
  render(<ModelPresetsSection {...modelPresetsSectionProps(preset, actions)} />);
  fireEvent.click(await screen.findByText('Generate map'));
  await screen.findByText(/22 layers.*rank 3/u);
  const input = screen.getByLabelText<HTMLInputElement>('Projection strength');
  assert.equal(input.value, '0.05');
  fireEvent.change(input, { target: { value: '0.1' } });
  assert.deepEqual(changes, [0.1]);
  fireEvent.click(screen.getByText('Regenerate'));
  await waitFor(() => assert.equal(calls.length, 3));
  fireEvent.click(screen.getByText('Delete map'));
  assert.equal(calls.length, 3);
  fireEvent.click(screen.getByText('Confirm deletion'));
  await screen.findByText('Generate map');
  assert.deepEqual(calls, ['status', 'generate', 'regenerate', 'delete']);
});

test('unsupported model cannot generate a map', async () => {
  globalThis.fetch = async () => Response.json({ state: 'unsupported', reason: 'Unsupported decoder' });
  render(<ModelPresetsSection {...modelPresetsSectionProps(preset)} />);
  await screen.findByText(/Unsupported decoder/u);
  assert.equal(screen.queryByText('Generate map'), null);
});

test('a saved model path clears the earlier save prompt and a failed regeneration keeps the previous map', async () => {
  let saved = false;
  globalThis.fetch = async (_, init) => {
    if (!saved) return Response.json({ error: 'Save the selected preset first.' }, { status: 422 });
    const request = ProjectionRequestSchema.parse(JSON.parse(String(init?.body)));
    if (request.action === 'regenerate') return Response.json({ error: 'Calibration failed.' }, { status: 422 });
    return Response.json(ready);
  };
  const props = modelPresetsSectionProps(preset);
  const view = render(<ModelPresetsSection {...props} />);
  await screen.findByText(/Save the selected preset first/u);
  view.rerender(<ModelPresetsSection {...props} settingsActionBusy />);
  saved = true;
  view.rerender(<ModelPresetsSection {...props} />);
  await screen.findByText('Regenerate');
  assert.ok(!screen.queryByText(/Save the selected preset first/u));
  fireEvent.click(screen.getByText('Regenerate'));
  await screen.findByText(/Calibration failed/u);
  await screen.findByText('Regenerate');
  assert.ok(screen.getByText(/Calibration failed/u));
});

test('replacing a model under the same id does not carry over a previous inspection', async () => {
  let lookups = 0;
  globalThis.fetch = async () => { lookups++; return Response.json(ready); };
  const model = { ...preset, id: SESSION_A.defaultModelPreset.id };
  const props = buildProps({ modelPresets: [model] });
  const view = render(<ChatTab {...props} />);
  view.rerender(<ChatTab {...props} modelPresets={[{ ...model, ModelPath: 'D:/models/other' }]} />);
  await new Promise(resolve => setTimeout(resolve, 350));
  const toggle = screen.getByRole<HTMLButtonElement>('button', { name: 'Projection' });
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(toggle.disabled, false);
  assert.equal(lookups, 0);
});

test('turning off projection needs no map lookup even if the map was removed', () => {
  let lookups = 0;
  globalThis.fetch = async () => { lookups++; return Response.json({ state: 'missing' }); };
  const changes: boolean[] = [];
  const props = buildProps({
    modelPresets: [{ ...preset, id: SESSION_A.defaultModelPreset.id }],
    onToggleProjection: async enabled => { changes.push(enabled); },
  });
  const view = render(<ChatTab {...props} />);
  assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Projection' }).disabled, false);
  fireEvent.click(screen.getByRole('button', { name: 'Projection' }));
  assert.deepEqual(changes, [true]);
  view.rerender(<ChatTab {...props} selectedSession={{...SESSION_A, projectionEnabled:true}} />);
  const toggle = screen.getByRole('button', { name: 'Projection' });
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  fireEvent.click(toggle);
  assert.deepEqual(changes, [true, false]);
  assert.equal(lookups, 0);
});
