import React from 'react';
import assert from 'node:assert/strict';
import { afterEach, test } from 'vitest';
import { ProjectionRequestSchema } from '@siftkit/contracts';
import { render, screen, fireEvent, waitFor } from './react-test-environment.ts';
import { ModelPresetsSection } from '../src/tabs/settings/ModelPresetsSection.tsx';
import { MANAGED_PRESET, MODEL_PRESET_ACTIONS } from './fixtures.ts';
import { modelPresetsSectionProps } from './model-presets-section-props.ts';
import { ChatTab } from '../src/tabs/ChatTab.tsx';
import { buildProps, SESSION_A } from './chat-tab-fixture.ts';

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const preset = { ...MANAGED_PRESET, ModelPath: 'D:/models/test-27b' };
const ready = { state: 'ready', digest: 'a'.repeat(64), layers: 22, rank: 3, bytes: 1355480 };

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

test('a different model at the same preset id must be checked before enabling projection', async () => {
  globalThis.fetch = async () => Response.json(ready);
  const model = { ...preset, id: SESSION_A.defaultModelPreset.id };
  const props = buildProps({ modelPresets: [model] });
  const view = render(<ChatTab {...props} />);
  const toggle = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Projection' });
  await waitFor(() => assert.equal(toggle().disabled, false));
  globalThis.fetch = async () => Response.json({ state: 'missing' });
  view.rerender(<ChatTab {...props} modelPresets={[{ ...model, ModelPath: 'D:/models/other' }]} />);
  assert.equal(toggle().disabled, true);
  await waitFor(() => assert.match(toggle().title, /Generate a map/u));
});

test('chat offers the on-demand switch only for a ready map and can turn off after deletion', async () => {
  let available = true;
  globalThis.fetch = async () => Response.json(available ? ready : { state: 'missing' });
  const changes: boolean[] = [];
  const props = buildProps({
    modelPresets: [{ ...preset, id: SESSION_A.defaultModelPreset.id }],
    onToggleProjection: async enabled => { changes.push(enabled); },
  });
  const view = render(<ChatTab {...props} />);
  await waitFor(() => assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Projection' }).disabled, false));
  fireEvent.click(screen.getByRole('button', { name: 'Projection' }));
  assert.deepEqual(changes, [true]);
  available = false;
  view.rerender(<ChatTab {...props} selectedSession={{...SESSION_A, projectionEnabled:true}} />);
  const toggle = screen.getByRole('button', { name: 'Projection' });
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  fireEvent.click(toggle);
  assert.deepEqual(changes, [true, false]);
});
