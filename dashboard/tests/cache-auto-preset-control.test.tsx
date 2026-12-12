import { test } from 'vitest';
import assert from 'node:assert/strict';
import React from 'react';

import { fireEvent, render, screen } from './react-test-environment.ts';
import { ModelPresetsSection } from '../src/tabs/settings/ModelPresetsSection.tsx';
import { CACHE_AUTO_LABEL, CACHE_CONTEXTS_LABEL } from '../src/settings-sections.ts';
import type { ModelProfileStatus } from '../src/settings-flow.ts';
import { FLASH_NEXT_GEOMETRY, GLM_PROFILE, MANAGED_PRESET, MODEL_PRESET_ACTIONS } from './fixtures.ts';
import { modelPresetsSectionProps } from './model-presets-section-props.ts';

const FLASH_NEXT_PROFILE = { ...GLM_PROFILE, recurrent: true, mla: false, cacheGeometry: FLASH_NEXT_GEOMETRY };
const AUTO_PRESET = { ...MANAGED_PRESET, ModelPath: 'D:/models/flash', CacheAuto: true, CacheContexts: 1.5, NumCtx: 200_000, SpeculativeEnabled: true };
const identified: ModelProfileStatus = { state: 'identified', presetId: MANAGED_PRESET.id, modelPath: AUTO_PRESET.ModelPath, profile: FLASH_NEXT_PROFILE };

function input(label: string): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>(label);
}

test('Memory & compute shows the selected model’s KV limit, bounds edits and distinguishes draft layers', () => {
  const changes: Array<[string, number]> = [];
  const preset = { ...AUTO_PRESET, KvOffloadLayers: 10 };
  const actions = { ...MODEL_PRESET_ACTIONS, setInteger: (field: string, count: number) => changes.push([field, count]) };
  const profile = { ...FLASH_NEXT_PROFILE, offloadableKvLayers: 12, offloadableDraftKvLayers: 1 };
  const view = render(<ModelPresetsSection {...modelPresetsSectionProps(preset, actions, null, { ...identified, profile })} />);
  const control = input('KV layers in RAM');
  assert.match(control.closest('details')?.querySelector('summary')?.textContent ?? '', /Memory & compute/u);
  assert.deepEqual([control.min, control.max, control.value], ['0', '12', '10']);
  assert.ok(screen.getByText(/12 layers available for offload/u));
  assert.ok(screen.getByText(/1 draft layer in RAM/u));
  fireEvent.change(control, { target: { value: '13' } });
  fireEvent.change(control, { target: { value: '-1' } });
  assert.deepEqual(changes, [['KvOffloadLayers', 12], ['KvOffloadLayers', 0]]);
  view.rerender(<ModelPresetsSection {...modelPresetsSectionProps(AUTO_PRESET, actions, null, { ...identified, profile: GLM_PROFILE })} />);
  assert.ok(input('KV layers in RAM').matches(':disabled'));
  assert.ok(screen.getByText('0 layers available for offload'));
  assert.equal(screen.queryByText(/draft layer in RAM/u), null);
  view.rerender(<ModelPresetsSection {...modelPresetsSectionProps(MANAGED_PRESET)} />);
  assert.ok(screen.getByText(/Select a model to see available layers/u));
});

test('a different directory in the same preset cannot supply the KV limit, banner or sampling controls', () => {
  const preset = { ...AUTO_PRESET, ModelPath: 'D:/models/current' };
  const profile = { ...FLASH_NEXT_PROFILE, name: 'previous', offloadableKvLayers: 12 };
  const stale = { ...identified, profile, modelPath: 'D:/models/previous' };
  render(<ModelPresetsSection {...modelPresetsSectionProps(preset, MODEL_PRESET_ACTIONS, null, stale)} />);
  assert.ok(!screen.queryByText('previous'));
  assert.ok(!screen.queryByText(/12 layers available/u));
  assert.equal(input('KV layers in RAM').max, '');
});

test('KV edits use the numeric value, reject fractions, and never advertise offloading for an external server', () => {
  const changes: number[] = [];
  const actions = { ...MODEL_PRESET_ACTIONS, setInteger: (_field: string, value: number) => changes.push(value) };
  const profile = { ...FLASH_NEXT_PROFILE, offloadableKvLayers: 12, offloadableDraftKvLayers: 1 };
  const preset = { ...AUTO_PRESET, KvOffloadLayers: 2 };
  const view = render(<ModelPresetsSection {...modelPresetsSectionProps(preset, actions, null, { ...identified, profile })} />);
  fireEvent.change(input('KV layers in RAM'), { target: { value: '1e1' } });
  fireEvent.change(input('KV layers in RAM'), { target: { value: '1.5' } });
  assert.deepEqual(changes, [10]);
  view.rerender(<ModelPresetsSection {...modelPresetsSectionProps({ ...preset, ExternalServerEnabled: true }, actions, null, { ...identified, profile })} />);
  assert.ok(input('KV layers in RAM').matches(':disabled'));
  assert.equal(screen.queryByText(/draft layer in RAM/u), null);
});

test('with Auto on, the RAM inputs are disabled and show the computed sizes', () => {
  render(<ModelPresetsSection {...modelPresetsSectionProps(AUTO_PRESET, MODEL_PRESET_ACTIONS, null, identified)} />);
  assert.deepEqual([input('CacheRam').disabled, input('CacheRam').value], [true, '7618']);
  assert.deepEqual([input('CacheRecurrentRam').disabled, input('CacheRecurrentRam').value], [true, '8352']);
  assert.ok(screen.getByText('≈ 7.4 GiB'));
  assert.ok(screen.getByText('≈ 8.2 GiB'));
});

test('with Auto on and no geometry, the form shows why it cannot size', () => {
  const noGeometry: ModelProfileStatus = { ...identified, profile: { ...FLASH_NEXT_PROFILE, cacheGeometry: 'config.json has no head_dim' } };
  render(<ModelPresetsSection {...modelPresetsSectionProps(AUTO_PRESET, MODEL_PRESET_ACTIONS, null, noGeometry)} />);
  assert.equal(screen.getAllByText('Cannot auto-size: config.json has no head_dim').length, 2);
  assert.deepEqual([input('CacheRam').disabled, input('CacheRam').value], [true, ''], 'the unused manual value is not shown');
});

test('with Auto off, the RAM inputs edit the manual values and the contexts input is hidden', () => {
  render(<ModelPresetsSection {...modelPresetsSectionProps({ ...AUTO_PRESET, CacheAuto: false })} />);
  assert.deepEqual([input('CacheRam').disabled, input('CacheRam').value], [false, '2048']);
  assert.equal(screen.queryByLabelText(CACHE_CONTEXTS_LABEL), null);
});

test('the Auto checkbox and contexts input write the preset fields', () => {
  const booleans: Array<[string, boolean]> = [];
  const floats: Array<[string, number]> = [];
  render(<ModelPresetsSection {...modelPresetsSectionProps(AUTO_PRESET, { ...MODEL_PRESET_ACTIONS,
    setBoolean: (field, value) => booleans.push([field, value]), setFloat: (field, value) => floats.push([field, value]) })} />);
  fireEvent.click(input(CACHE_AUTO_LABEL));
  fireEvent.change(input(CACHE_CONTEXTS_LABEL), { target: { value: '2.2' } });
  assert.deepEqual(booleans, [['CacheAuto', false]]);
  assert.deepEqual(floats, [['CacheContexts', 2.2]]);
});
