import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { ProjectionRequestSchema, ProjectionStatusSchema } from '@siftkit/contracts';
import { getDefaultConfigObject } from '../src/config/defaults.ts';
import { getActiveModelPreset } from '../src/config/getters.ts';
import { calibrationCommand } from '../src/status-server/projection-maps.ts';
import { ProjectionStore } from '../src/status-server/projection-store.ts';

test('only destructive map actions carry the exact displayed digest', () => {
  const target = { presetId: 'local', modelPath: 'model' };
  const expectedMap = 'a'.repeat(64);
  for (const action of ['status', 'generate', 'regenerate', 'delete']) {
    const destructive = action === 'regenerate' || action === 'delete';
    assert.equal(ProjectionRequestSchema.safeParse({ ...target, action }).success, !destructive);
    assert.equal(ProjectionRequestSchema.safeParse({ ...target, action, expectedMap }).success, destructive);
  }
});

test('the dashboard rejects malformed ready and invalid map digests', () => {
  for (const status of [{ state: 'ready', bytes: 4, rank: 3, layers: 22 }, { state: 'invalid', reason: 'map' }]) {
    assert.equal(ProjectionStatusSchema.safeParse({ ...status, digest: 'truncated' }).success, false);
  }
});

test('the native inspector and SiftKit resolve relative map roots from the same directory', () => {
  const store = new ProjectionStore('maps', 'python');
  assert.equal(store.root, resolve('maps'));
});

test('calibration respects the selected split and disables expert promotions only in the worker', () => {
  const config = getDefaultConfigObject();
  const engine = config.Server.Engines.Exl3;
  const preset = getActiveModelPreset(config);
  engine.Environment = { EXL3_MOE_PINNED_ARENA: '1', EXL3_MOE_CPU_PROMOTE_BUDGET: '3', EXL3_QSA_HOT_TOKENS: '0' };
  for (const split of [0, 388]) {
    preset.NcpuMoe = split;
    const result = calibrationCommand(engine, preset, 'model', 'data', 'output');
    assert.deepEqual(result.args.slice(2), ['model', 'data', '--out', 'output', '--cpu-experts', String(split)]);
    assert.equal(result.env.EXL3_MOE_PINNED_ARENA, '1');
    assert.equal(result.env.EXL3_QSA_HOT_TOKENS, '0');
    assert.equal(result.env.EXL3_MOE_CPU_PROMOTE_BUDGET, '0');
    assert.equal(engine.Environment.EXL3_MOE_CPU_PROMOTE_BUDGET, '3');
    assert.equal(result.python, engine.PythonPath);
  }
});
