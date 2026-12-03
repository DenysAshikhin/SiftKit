import assert from 'node:assert/strict';
import test from 'node:test';

import { getActiveModelPreset } from '../src/config/getters.ts';
import type { ModelRuntimePreset, SiftConfig } from '../src/config/types.ts';
import { buildChatModelRequestIntent } from '../src/status-server/chat-model-selection.ts';
import {
  resolveModelRequestContext,
} from '../src/status-server/model-request-context.ts';
import {
  createPresetRoutingConfig,
  PRESET_ROUTING_MODEL_A,
  PRESET_ROUTING_MODEL_B,
  PRESET_ROUTING_MODEL_C,
} from './helpers/preset-routing-config.ts';

function findModelPreset(config: SiftConfig, id: string): ModelRuntimePreset {
  const preset = config.Server.ModelPresets.Presets.find((entry) => entry.id === id);
  if (!preset) {
    throw new Error(`Fixture model preset '${id}' is missing.`);
  }
  return preset;
}

function withModelValue(config: SiftConfig, presetId: string, model: string): SiftConfig {
  return {
    ...config,
    Server: {
      ...config.Server,
      ModelPresets: {
        ...config.Server.ModelPresets,
        Presets: config.Server.ModelPresets.Presets.map((preset) =>
          preset.id === presetId ? { ...preset, Model: model } : preset),
      },
    },
  };
}

function withOperationModelReference(config: SiftConfig, operationId: string, modelPresetId: string): SiftConfig {
  return {
    ...config,
    Presets: config.Presets.map((preset) =>
      preset.id === operationId ? { ...preset, modelPresetId } : preset),
  };
}

function withoutModelPreset(config: SiftConfig, presetId: string): SiftConfig {
  return {
    ...config,
    Server: {
      ...config.Server,
      ModelPresets: {
        ...config.Server.ModelPresets,
        Presets: config.Server.ModelPresets.Presets.filter((preset) => preset.id !== presetId),
      },
    },
  };
}

test('operation without a model reference inherits the applied model', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  const resolved = resolveModelRequestContext(config, applied, { presetId: 'chat', model: null });
  assert.equal(resolved.modelPreset.id, PRESET_ROUTING_MODEL_A);
  assert.equal(resolved.operationPreset?.id, 'chat');
  assert.equal(getActiveModelPreset(resolved.config).id, PRESET_ROUTING_MODEL_A);
});

test('operation with a model reference resolves the referenced profile', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  const resolved = resolveModelRequestContext(config, applied, { presetId: 'repo-search', model: null });
  assert.equal(resolved.modelPreset.id, PRESET_ROUTING_MODEL_B);
  assert.equal(resolved.operationPreset?.id, 'repo-search');
  assert.equal(getActiveModelPreset(resolved.config).id, PRESET_ROUTING_MODEL_B);
  assert.equal(config.Server.ModelPresets.ActivePresetId, PRESET_ROUTING_MODEL_A);
});

test('an explicit model preset overrides the operation reference by ID', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  const intent = { presetId: 'repo-search', model: null, modelPresetId: PRESET_ROUTING_MODEL_C };
  const resolved = resolveModelRequestContext(config, applied, intent);
  assert.equal(resolved.modelPreset.id, PRESET_ROUTING_MODEL_C);
  assert.equal(getActiveModelPreset(resolved.config).id, PRESET_ROUTING_MODEL_C);
  assert.equal(config.Server.ModelPresets.ActivePresetId, PRESET_ROUTING_MODEL_A);
});

test('a missing explicit model preset fails instead of using the operation default', () => {
  const config = createPresetRoutingConfig();
  const intent = { presetId: 'repo-search', model: null, modelPresetId: 'deleted-model' };
  assert.throws(() => resolveModelRequestContext(config, getActiveModelPreset(config), intent),
    /Model preset 'deleted-model' does not exist/u);
});

test('current-model resolution uses the applied selection at admission', () => {
  const config = createPresetRoutingConfig();
  const applied = config.Server.ModelPresets.Presets.find(preset => preset.id === 'model-c');
  assert.ok(applied);
  const resolved = resolveModelRequestContext(config, applied, { presetId: 'chat', model: null });
  assert.equal(resolved.modelPreset.id, 'model-c');
  assert.equal(getActiveModelPreset(resolved.config).id, 'model-c');
  assert.equal(config.Server.ModelPresets.ActivePresetId, 'model-a');
});

test('null operation preset id resolves without an operation preset', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_B);
  const resolved = resolveModelRequestContext(config, applied, { presetId: null, model: null });
  assert.equal(resolved.operationPreset, null);
  assert.equal(resolved.modelPreset.id, PRESET_ROUTING_MODEL_B);
  assert.equal(getActiveModelPreset(resolved.config).id, PRESET_ROUTING_MODEL_B);
});

test('CLI model equal to the chosen profile retains that profile', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  const inherited = resolveModelRequestContext(config, applied, { presetId: 'chat', model: PRESET_ROUTING_MODEL_A });
  assert.equal(inherited.modelPreset.id, PRESET_ROUTING_MODEL_A);
  const referenced = resolveModelRequestContext(config, applied, { presetId: 'repo-search', model: PRESET_ROUTING_MODEL_B });
  assert.equal(referenced.modelPreset.id, PRESET_ROUTING_MODEL_B);
});

test('CLI model equal to the chosen profile wins over other profiles sharing the model', () => {
  const config = withModelValue(createPresetRoutingConfig(), PRESET_ROUTING_MODEL_C, PRESET_ROUTING_MODEL_B);
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  const resolved = resolveModelRequestContext(config, applied, { presetId: 'repo-search', model: PRESET_ROUTING_MODEL_B });
  assert.equal(resolved.modelPreset.id, PRESET_ROUTING_MODEL_B);
});

test('CLI model override selects the unique matching profile', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  const resolved = resolveModelRequestContext(config, applied, { presetId: 'chat', model: PRESET_ROUTING_MODEL_C });
  assert.equal(resolved.modelPreset.id, PRESET_ROUTING_MODEL_C);
  assert.equal(getActiveModelPreset(resolved.config).id, PRESET_ROUTING_MODEL_C);
});

test('CLI overrides match model names rather than model preset IDs', () => {
  const config = withModelValue(createPresetRoutingConfig(), PRESET_ROUTING_MODEL_C, 'vendor/coding-weights');
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  const resolved = resolveModelRequestContext(config, applied, { presetId: 'chat', model: 'vendor/coding-weights' });
  assert.equal(resolved.modelPreset.id, PRESET_ROUTING_MODEL_C);
  assert.throws(
    () => resolveModelRequestContext(config, applied, { presetId: 'chat', model: PRESET_ROUTING_MODEL_C }),
    /CLI model 'model-c' does not match any configured model preset\./u,
  );
});

test('an inherited applied snapshot supplies execution settings independently of the saved profile', () => {
  const config = createPresetRoutingConfig();
  const saved = findModelPreset(config, PRESET_ROUTING_MODEL_C);
  const applied = { ...structuredClone(saved), Temperature: 0.125, NumCtx: saved.NumCtx + 1024 };
  const before = structuredClone(config);
  const resolved = resolveModelRequestContext(config, applied, { presetId: 'chat', model: null });
  assert.deepEqual(resolved.modelPreset, applied);
  assert.deepEqual(getActiveModelPreset(resolved.config), applied);
  assert.deepEqual(config, before);
  applied.Temperature = 0.25;
  assert.equal(resolved.modelPreset.Temperature, 0.125);
  assert.equal(getActiveModelPreset(resolved.config).Temperature, 0.125);
});

test('CLI model matching several profiles is rejected as ambiguous', () => {
  const config = withModelValue(createPresetRoutingConfig(), PRESET_ROUTING_MODEL_C, PRESET_ROUTING_MODEL_B);
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  assert.throws(
    () => resolveModelRequestContext(config, applied, { presetId: 'chat', model: PRESET_ROUTING_MODEL_B }),
    /ambiguous: model-b, model-c/u,
  );
});

test('CLI model matching no profile is rejected', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  assert.throws(
    () => resolveModelRequestContext(config, applied, { presetId: 'chat', model: 'model-x' }),
    /CLI model 'model-x' does not match any configured model preset\./u,
  );
});

test('unknown operation preset id is rejected', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  assert.throws(
    () => resolveModelRequestContext(config, applied, { presetId: 'deleted-op', model: null }),
    /Preset 'deleted-op' was not found\./u,
  );
});

test('operation referencing a deleted model preset is rejected', () => {
  const base = createPresetRoutingConfig();
  const config = withOperationModelReference(base, 'repo-search', 'model-deleted');
  const applied = findModelPreset(base, PRESET_ROUTING_MODEL_A);
  assert.throws(
    () => resolveModelRequestContext(config, applied, { presetId: 'repo-search', model: null }),
    /Operation preset 'repo-search' references missing model preset 'model-deleted'\./u,
  );
});

test('applied model preset missing from the config is rejected', () => {
  const base = createPresetRoutingConfig();
  const config = withoutModelPreset(base, PRESET_ROUTING_MODEL_C);
  const applied = findModelPreset(base, PRESET_ROUTING_MODEL_C);
  assert.throws(
    () => resolveModelRequestContext(config, applied, { presetId: 'chat', model: null }),
    /Model preset 'model-c' does not exist\./u,
  );
});

test('resolution snapshots the model, settings, and operation preset; later edits do not leak in', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_B);
  const resolved = resolveModelRequestContext(config, applied, { presetId: 'repo-search', model: null });
  const snapshotTemperature = resolved.modelPreset.Temperature;
  const snapshotNumCtx = resolved.modelPreset.NumCtx;
  const snapshotPromptPrefix = resolved.operationPreset?.promptPrefix;

  config.Server.ModelPresets.ActivePresetId = PRESET_ROUTING_MODEL_C;
  const savedModel = findModelPreset(config, PRESET_ROUTING_MODEL_B);
  savedModel.Temperature = 0.1;
  savedModel.NumCtx = 12_345;
  const savedOperation = config.Presets.find((preset) => preset.id === 'repo-search');
  assert.ok(savedOperation);
  savedOperation.promptPrefix = 'edited after admission';

  assert.equal(resolved.modelPreset.id, PRESET_ROUTING_MODEL_B);
  assert.equal(resolved.modelPreset.Temperature, snapshotTemperature);
  assert.equal(resolved.modelPreset.NumCtx, snapshotNumCtx);
  assert.equal(resolved.operationPreset?.promptPrefix, snapshotPromptPrefix);
  assert.equal(getActiveModelPreset(resolved.config).id, PRESET_ROUTING_MODEL_B);
  const resolvedModel = resolved.config.Server.ModelPresets.Presets.find((preset) => preset.id === PRESET_ROUTING_MODEL_B);
  assert.ok(resolvedModel);
  assert.equal(resolvedModel.Temperature, snapshotTemperature);
  assert.equal(resolvedModel.NumCtx, snapshotNumCtx);
});

test('model preset overrides apply to a clone of the selected preset and never to saved config', () => {
  const config = createPresetRoutingConfig();
  const [selected] = config.Server.ModelPresets.Presets;
  assert.ok(selected);
  const saved = JSON.stringify(config);
  const otherKv = selected.KvCacheQuantization === 'f16' ? 'q8_0' : 'f16';

  const context = resolveModelRequestContext(config, getActiveModelPreset(config), {
    presetId: null,
    model: null,
    modelPresetId: selected.id,
    modelPresetOverrides: { NumCtx: selected.NumCtx + 4096, KvCacheQuantization: otherKv },
  });

  assert.equal(context.modelPreset.id, selected.id);
  assert.equal(context.modelPreset.NumCtx, selected.NumCtx + 4096);
  assert.equal(context.modelPreset.KvCacheQuantization, otherKv);
  assert.equal(context.modelPreset.Temperature, selected.Temperature);
  assert.deepEqual(findModelPreset(context.config, selected.id), context.modelPreset);
  assert.equal(JSON.stringify(config), saved);
});

test('model preset overrides need a named model preset and must keep the config valid', () => {
  const config = createPresetRoutingConfig();
  const [selected] = config.Server.ModelPresets.Presets;
  assert.ok(selected);
  const applied = getActiveModelPreset(config);

  assert.throws(
    () => resolveModelRequestContext(config, applied, { presetId: null, model: null, modelPresetOverrides: { NumCtx: 8192 } }),
    /require modelPresetId/u,
  );
  assert.throws(
    () => resolveModelRequestContext(config, applied, {
      presetId: null, model: null, modelPresetId: selected.id,
      modelPresetOverrides: { RamDiskCache: true, DiskCacheDir: 'C:\\exl3-cache' },
    }),
    /two disk caches/u,
  );
  const unchanged = resolveModelRequestContext(config, applied, {
    presetId: null, model: null, modelPresetId: selected.id, modelPresetOverrides: {},
  });
  assert.deepEqual(unchanged.modelPreset, selected);
});

test('a reasoning effort shapes the execution config only: the model identity that admission compares stays the saved preset', () => {
  const config = createPresetRoutingConfig();
  const applied = findModelPreset(config, PRESET_ROUTING_MODEL_A);
  const saved = JSON.stringify(config);
  const effort = applied.ReasoningEffort === 'low' ? 'max' : 'low';

  const inherited = resolveModelRequestContext(config, applied, { presetId: 'chat', model: null, reasoningEffort: effort });
  assert.deepEqual(inherited.modelPreset, applied, 'the identity is unchanged, so an applied preset still counts as applied');
  assert.equal(getActiveModelPreset(inherited.config).ReasoningEffort, effort);
  assert.deepEqual({ ...getActiveModelPreset(inherited.config), ReasoningEffort: applied.ReasoningEffort }, applied, 'nothing else differs');

  const named = resolveModelRequestContext(config, applied, { presetId: null, model: null, modelPresetId: PRESET_ROUTING_MODEL_B, reasoningEffort: effort });
  assert.equal(named.modelPreset.id, PRESET_ROUTING_MODEL_B);
  assert.equal(named.modelPreset.ReasoningEffort, findModelPreset(config, PRESET_ROUTING_MODEL_B).ReasoningEffort);
  assert.equal(getActiveModelPreset(named.config).ReasoningEffort, effort);

  assert.equal(getActiveModelPreset(resolveModelRequestContext(config, applied, { presetId: 'chat', model: null }).config).ReasoningEffort,
    applied.ReasoningEffort, 'without one the preset keeps its own');
  assert.equal(JSON.stringify(config), saved);
});

test('a chat session intent carries its reasoning effort override and omits an inherited one', () => {
  assert.deepEqual(buildChatModelRequestIntent({ presetId: 'chat', modelPresetOverrideId: null, reasoningEffortOverride: 'xhigh' }),
    { presetId: 'chat', model: null, modelPresetId: null, reasoningEffort: 'xhigh' });
  assert.deepEqual(buildChatModelRequestIntent({ presetId: 'chat', modelPresetOverrideId: 'big', reasoningEffortOverride: null }),
    { presetId: 'chat', model: null, modelPresetId: 'big' });
});
