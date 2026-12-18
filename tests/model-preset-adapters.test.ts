import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ModelPresetSettingsSchema,
  ModelPresetFieldSchema,
  ModelRuntimePresetSchema,
  type ModelRuntimePreset,
  type ModelPresetField,
} from '@siftkit/contracts';
import { getDefaultConfigObject } from '../src/config/defaults.ts';
import { Exl3LaunchEnvironmentSchema, Exl3PresetAdapter } from '../src/inference-presets/exl3-preset-adapter.ts';
import {
  buildPresetRequestDefaults,
  getExl3CacheModes,
  getPresetFieldAvailability,
  type PresetFieldAvailability,
} from '../src/inference-presets/preset-compatibility.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

function createModelPreset(overrides: Partial<ModelRuntimePreset> = {}): ModelRuntimePreset {
  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('Default model preset is missing');
  // Manual RAM sizes unless a test opts into CacheAuto, which reads the model directory.
  return ModelRuntimePresetSchema.parse({ ...preset, Backend: 'exl3', CacheAuto: false, ...overrides });
}

test('model preset contracts reject the removed MaxTokens field', () => {
  const defaultPreset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  assert.ok(defaultPreset);
  assert.equal(Object.hasOwn(defaultPreset, 'MaxTokens'), false);
  assert.equal(ModelPresetFieldSchema.safeParse('MaxTokens').success, false);
  const { id: _id, label: _label, Backend: _backend, Model: _model, ...settings } = defaultPreset;
  assert.equal(ModelPresetSettingsSchema.safeParse(settings).success, true);
  assert.equal(
    ModelPresetSettingsSchema.safeParse({ ...settings, MaxTokens: 512 })
      .success,
    false,
  );
});

test('EXL3 adapter translates shared batching and MTP settings for managed Tabby', () => {
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
    NumCtx: 30_000,
    CompactionReserveTokens: 15_000,
    ParallelSlots: 4,
    UBatchSize: 1_024,
    KvCacheQuantization: 'q8_0/q4_0',
    SpeculativeEnabled: true,
    SpeculativeDraftMax: 5,
  });
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');

  const translated = adapter.buildLoadRequest(preset);

  assert.deepEqual(translated, {
    model_name: '3.6_27B',
    max_seq_len: 30_000,
    cache_size: 30_208,
    cache_mode: '8,4',
    chunk_size: 1_024,
  });
  assert.deepEqual(adapter.buildLaunchEnvironment(preset, 'S'), {
TABBY_MODEL_MODEL_DIR: 'D:\\personal\\models\\exl3',
    TABBY_MODEL_MODEL_NAME: '3.6_27B',
    TABBY_MODEL_MAX_SEQ_LEN: '30000',
    TABBY_MODEL_CACHE_SIZE: '30208',
    TABBY_MODEL_CACHE_MODE: '8,4',
    TABBY_MODEL_MAX_BATCH_SIZE: '4',
    TABBY_MODEL_CHUNK_SIZE: '1024',
    TABBY_MEMORY_SYSMEM_KV_CACHE: String(preset.CacheRam),
    TABBY_MEMORY_SYSMEM_RECURRENT_CACHE: String(preset.CacheRecurrentRam),
    TABBY_DRAFT_MODEL_DRAFT_MODE: 'mtp',
    TABBY_DRAFT_MODEL_DRAFT_NUM_TOKENS: '5',
    TABBY_DRAFT_MODEL_DRAFT_CACHE_MODE: 'Q8',
    TABBY_DRAFT_MODEL_DYNAMIC_DRAFT: 'true',
    TABBY_DRAFT_MODEL_HYBRID_DRAFT_TOKENS: '5',
    TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS: '0',
    TABBY_DRAFT_MODEL_SPARSE_DRAFT_HEAD: '0',
    TABBY_MODEL_VISION: 'false',
    TABBY_MODEL_VISION_OFFLOAD: 'false',
    TABBY_MODEL_CPU_MOE_SPLIT_EXPERTS: '0',
    EXL3_SPARSE_KV_SYSMEM_LAYERS: '0',
    TABBY_MODEL_NGRAM_RAM: 'false',
    TABBY_MODEL_TOOL_FORMAT: 'auto',
    PYTORCH_ALLOC_CONF: 'backend:native,expandable_segments:True',
    PYTORCH_CUDA_ALLOC_CONF: 'backend:native,expandable_segments:True',
    TABBY_MEMORY_CUDA_MALLOC_ASYNC: 'false',
    PYTHONUTF8: '1',
    TABBY_LOG_CONSOLE_WIDTH: '4096',
  });
  assert.equal('gpu_layers' in translated, false);
  assert.equal('batch_size' in translated, false);
});

test('EXL3 adapter emits disabled speculative decoding without a token count', () => {
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
    KvCacheQuantization: 'f16',
    SpeculativeEnabled: false,
  });

  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  assert.deepEqual(adapter.buildLoadRequest(preset), {
    model_name: '3.6_27B',
    max_seq_len: preset.NumCtx,
    cache_size: preset.NumCtx,
    cache_mode: 'FP16',
    chunk_size: preset.UBatchSize,
  });
  assert.deepEqual(adapter.buildLaunchEnvironment(preset, 'S'), {
TABBY_MODEL_MODEL_DIR: 'D:\\personal\\models\\exl3',
    TABBY_MODEL_MODEL_NAME: '3.6_27B',
    TABBY_MODEL_MAX_SEQ_LEN: String(preset.NumCtx),
    TABBY_MODEL_CACHE_SIZE: String(preset.NumCtx),
    TABBY_MODEL_CACHE_MODE: 'FP16',
    TABBY_MODEL_MAX_BATCH_SIZE: String(preset.ParallelSlots),
    TABBY_MODEL_CHUNK_SIZE: String(preset.UBatchSize),
    TABBY_MEMORY_SYSMEM_KV_CACHE: String(preset.CacheRam),
    TABBY_MEMORY_SYSMEM_RECURRENT_CACHE: String(preset.CacheRecurrentRam),
    TABBY_DRAFT_MODEL_DRAFT_MODE: 'disabled',
    TABBY_DRAFT_MODEL_DRAFT_NUM_TOKENS: String(preset.SpeculativeDraftMax),
    TABBY_DRAFT_MODEL_DYNAMIC_DRAFT: 'false',
    TABBY_DRAFT_MODEL_HYBRID_DRAFT_TOKENS: '5',
    TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS: '0',
    TABBY_MODEL_VISION: 'false',
    TABBY_MODEL_VISION_OFFLOAD: 'false',
    TABBY_MODEL_CPU_MOE_SPLIT_EXPERTS: '0',
    EXL3_SPARSE_KV_SYSMEM_LAYERS: '0',
    TABBY_MODEL_NGRAM_RAM: 'false',
    TABBY_MODEL_TOOL_FORMAT: 'auto',
    PYTORCH_ALLOC_CONF: 'backend:native,expandable_segments:True',
    PYTORCH_CUDA_ALLOC_CONF: 'backend:native,expandable_segments:True',
    TABBY_MEMORY_CUDA_MALLOC_ASYNC: 'false',
    PYTHONUTF8: '1',
    TABBY_LOG_CONSOLE_WIDTH: '4096',
  });
  assert.equal('TABBY_DRAFT_MODEL_DRAFT_CACHE_MODE' in adapter.buildLaunchEnvironment(preset, 'S'), false);
});

test('EXL3 adapter disables dynamic drafting when the preset opts out', () => {
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
    KvCacheQuantization: 'f16',
    SpeculativeEnabled: true,
    SpeculativeDynamic: false,
  });
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  assert.equal(adapter.buildLaunchEnvironment(preset, 'S').TABBY_DRAFT_MODEL_DYNAMIC_DRAFT, 'false');
});

test('EXL3 adapter emits the disk cache only for a preset that sets a directory', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const exl3Preset = createModelPreset({ Backend: 'exl3', ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B' });
  const off = adapter.buildLaunchEnvironment({ ...exl3Preset, DiskCacheDir: null }, 'S');
  assert.equal(off.TABBY_MEMORY_DISK_CACHE_DIR, undefined);
  assert.equal(off.TABBY_MEMORY_DISK_CACHE_SIZE, undefined);
  assert.equal(off.TABBY_MEMORY_DISK_CACHE_CHECKPOINT_INTERVAL, undefined);
  const on = adapter.buildLaunchEnvironment({ ...exl3Preset, CacheRam: 4096, DiskCacheDir: 'D:\\AI\\exl3-disk-cache',
    DiskCacheSizeMiB: 51200, DiskCacheCheckpointInterval: 2048 }, 'S');
  assert.equal(on.TABBY_MEMORY_DISK_CACHE_DIR, 'D:\\AI\\exl3-disk-cache');
  assert.equal(on.TABBY_MEMORY_DISK_CACHE_SIZE, '51200');
  assert.equal(on.TABBY_MEMORY_DISK_CACHE_CHECKPOINT_INTERVAL, '2048');
});

test('the EXL3 launch environment rejects a partial disk-cache variable set', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const exl3Preset = createModelPreset({ Backend: 'exl3', ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B' });
  const on = adapter.buildLaunchEnvironment({ ...exl3Preset, CacheRam: 4096, DiskCacheDir: 'D:\\AI\\exl3-disk-cache' }, 'S');
  const { TABBY_MEMORY_DISK_CACHE_SIZE, ...withoutSize } = on;
  assert.equal(Exl3LaunchEnvironmentSchema.safeParse(withoutSize).success, false, 'a directory without a size');
  const off = adapter.buildLaunchEnvironment({ ...exl3Preset, DiskCacheDir: null }, 'S');
  const dirOnly = { ...off, TABBY_MEMORY_DISK_CACHE_DIR: 'D:\\AI\\exl3-disk-cache' };
  assert.equal(Exl3LaunchEnvironmentSchema.safeParse(dirOnly).success, false, 'a directory alone');
});

test('EXL3 adapter emits TABBY_MODEL_VISION true when vision is enabled', () => {
  const baseDir = createManagedTempDir('exl3-vision-');
  try {
    const modelDir = join(baseDir, '3.6_27B');
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, 'config.json'), JSON.stringify({ architectures: ['Qwen3_5ForConditionalGeneration'], vision_config: {} }), { encoding: 'utf8' });
    const preset = createModelPreset({
      Backend: 'exl3',
      ModelPath: modelDir,
      KvCacheQuantization: 'q8_0/q4_0',
      VisionEnabled: true,
    });
    const adapter = new Exl3PresetAdapter(baseDir);

    const env = adapter.buildLaunchEnvironment(preset, 'S');
    assert.equal(env.TABBY_MODEL_VISION, 'true');
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('EXL3 adapter emits TABBY_MODEL_VISION_OFFLOAD true when the preset offloads the vision tower', () => {
  const baseDir = createManagedTempDir('exl3-vision-offload-');
  try {
    const modelDir = join(baseDir, '3.6_27B');
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, 'config.json'), JSON.stringify({ architectures: ['Qwen3_5ForConditionalGeneration'], vision_config: {} }), { encoding: 'utf8' });
    const preset = createModelPreset({
      Backend: 'exl3',
      ModelPath: modelDir,
      KvCacheQuantization: 'q8_0/q4_0',
      VisionEnabled: true,
      VisionOffload: true,
    });
    const adapter = new Exl3PresetAdapter(baseDir);

    const env = adapter.buildLaunchEnvironment(preset, 'S');
    assert.equal(env.TABBY_MODEL_VISION, 'true');
    assert.equal(env.TABBY_MODEL_VISION_OFFLOAD, 'true');
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('EXL3 adapter rejects vision offload when vision is disabled', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
    VisionEnabled: false,
    VisionOffload: true,
  });

  assert.throws(
    () => adapter.validatePreset(preset),
    /VisionOffload=true requires VisionEnabled=true/u,
  );
});

test('EXL3 adapter maps NgramRam onto TABBY_MODEL_NGRAM_RAM', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const base = { Backend: 'exl3' as const, ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B' };

  const streamed = adapter.buildLaunchEnvironment(createModelPreset({ ...base, NgramRam: false }), 'S');
  assert.equal(streamed.TABBY_MODEL_NGRAM_RAM, 'false');

  const resident = adapter.buildLaunchEnvironment(createModelPreset({ ...base, NgramRam: true }), 'S');
  assert.equal(resident.TABBY_MODEL_NGRAM_RAM, 'true');
});

test('EXL3 adapter passes ToolFormat to Tabby unchanged, auto by default', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const base = { Backend: 'exl3' as const, ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B' };

  assert.equal(adapter.buildLaunchEnvironment(createModelPreset(base), 'S').TABBY_MODEL_TOOL_FORMAT, 'auto');
  assert.equal(adapter.buildLaunchEnvironment(createModelPreset({ ...base, ToolFormat: 'qwen3_coder' }), 'S').TABBY_MODEL_TOOL_FORMAT, 'qwen3_coder');
});

test('EXL3 adapter adds one engine lane for a reviewer slot beyond the parallel slots', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const base = { Backend: 'exl3' as const, ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B', ParallelSlots: 1 };

  assert.equal(adapter.buildLaunchEnvironment(createModelPreset({ ...base, ReviewerSlot: false }), 'S').TABBY_MODEL_MAX_BATCH_SIZE, '1');
  assert.equal(adapter.buildLaunchEnvironment(createModelPreset({ ...base, ReviewerSlot: true }), 'S').TABBY_MODEL_MAX_BATCH_SIZE, '2');
});

test('EXL3 adapter ships HybridDraftTokens with speculation on or off', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const base = { Backend: 'exl3' as const, ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B', KvCacheQuantization: 'f16' as const };

  const alone = adapter.buildLaunchEnvironment(createModelPreset({ ...base, SpeculativeEnabled: false, HybridDraftTokens: 5 }), 'S');
  assert.equal(alone.TABBY_DRAFT_MODEL_DRAFT_MODE, 'disabled');
  assert.equal(alone.TABBY_DRAFT_MODEL_HYBRID_DRAFT_TOKENS, '5');

  const withMtp = adapter.buildLaunchEnvironment(createModelPreset({ ...base, SpeculativeEnabled: true, HybridDraftTokens: 8 }), 'S');
  assert.equal(withMtp.TABBY_DRAFT_MODEL_HYBRID_DRAFT_TOKENS, '8');

  const off = adapter.buildLaunchEnvironment(createModelPreset({ ...base, HybridDraftTokens: 0 }), 'S');
  assert.equal(off.TABBY_DRAFT_MODEL_HYBRID_DRAFT_TOKENS, '0');
});

test('EXL3 adapter ships DraftMaxRows with speculation on or off', () => {
  const adapter = new Exl3PresetAdapter('D:\\\\personal\\\\models\\\\exl3');
  const base = { Backend: 'exl3' as const, ModelPath: 'D:\\\\personal\\\\models\\\\exl3\\\\3.6_27B', KvCacheQuantization: 'f16' as const };

  for (const SpeculativeEnabled of [true, false]) {
    assert.equal(adapter.buildLaunchEnvironment(createModelPreset({ ...base, SpeculativeEnabled }), 'S').TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS, '0');
    assert.equal(adapter.buildLaunchEnvironment(createModelPreset({ ...base, SpeculativeEnabled, DraftMaxRows: 12 }), 'S').TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS, '12');
  }
});

test('the model preset schema rejects a negative HybridDraftTokens', () => {
  assert.throws(
    () => createModelPreset({ Backend: 'exl3', ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B', HybridDraftTokens: -1 }),
    /HybridDraftTokens/u,
  );
});

test('EXL3 adapter ships SparseDraftHead only while MTP speculation is on', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const base = { Backend: 'exl3' as const, ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B', KvCacheQuantization: 'f16' as const };

  assert.equal(adapter.buildLaunchEnvironment(createModelPreset({ ...base, SpeculativeEnabled: true, SparseDraftHead: 8192 }), 'S').TABBY_DRAFT_MODEL_SPARSE_DRAFT_HEAD, '8192');
  assert.equal(adapter.buildLaunchEnvironment(createModelPreset({ ...base, SpeculativeEnabled: true, SparseDraftHead: 0 }), 'S').TABBY_DRAFT_MODEL_SPARSE_DRAFT_HEAD, '0');
  // Tabby ignores the sparse head without a drafter; shipping it would only force relaunches for a no-op.
  assert.equal('TABBY_DRAFT_MODEL_SPARSE_DRAFT_HEAD' in adapter.buildLaunchEnvironment(createModelPreset({ ...base, SpeculativeEnabled: false, SparseDraftHead: 8192 }), 'S'), false);
});

test('the model preset schema accepts SparseDraftHead 0 and 8192 and rejects -1 as too small', () => {
  const base = { Backend: 'exl3' as const, ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B' };
  assert.equal(createModelPreset({ ...base, SparseDraftHead: 0 }).SparseDraftHead, 0);
  assert.equal(createModelPreset({ ...base, SparseDraftHead: 8192 }).SparseDraftHead, 8192);

  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  assert.ok(preset);
  const result = ModelRuntimePresetSchema.safeParse({ ...preset, ...base, SparseDraftHead: -1 });
  assert.equal(result.success, false);
  assert.deepEqual(result.error?.issues.map((issue) => [issue.code, issue.path]), [['too_small', ['SparseDraftHead']]]);
});

test('the model preset schema accepts DraftMaxRows 0 and 12 and rejects -1 as too small', () => {
  assert.equal(createModelPreset({ DraftMaxRows: 0 }).DraftMaxRows, 0);
  assert.equal(createModelPreset({ DraftMaxRows: 12 }).DraftMaxRows, 12);

  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  assert.ok(preset);
  const result = ModelRuntimePresetSchema.safeParse({ ...preset, DraftMaxRows: -1 });
  assert.equal(result.success, false);
  assert.deepEqual(result.error?.issues.map((issue) => [issue.code, issue.path]), [['too_small', ['DraftMaxRows']]]);
});

test('EXL3 adapter refuses a launch value TabbyAPI cannot read as a non-negative integer', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const preset = createModelPreset({ ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B', CacheRam: 2048.5 });

  assert.throws(() => adapter.buildLaunchEnvironment(preset, 'S'), /TABBY_MEMORY_SYSMEM_KV_CACHE/u);
});

test('EXL3 launches with the selected KV offload count and rejects more than the target can offload', () => {
  const root = createManagedTempDir('kv-offload-');
  const directory = join(root, 'model');
  mkdirSync(directory);
  writeFileSync(join(directory, 'config.json'), JSON.stringify({
    architectures: ['Qwen4ExpForConditionalGeneration'], text_config: { num_hidden_layers: 48, mtp_num_hidden_layers: 1 },
  }));
  const adapter = new Exl3PresetAdapter(root);
  const preset = createModelPreset({ ModelPath: directory, ExternalServerEnabled: false });
  for (const count of [0, 10, 12]) {
    const launch = adapter.buildLaunchEnvironment({ ...preset, KvOffloadLayers: count }, 'S');
    assert.equal(launch.EXL3_SPARSE_KV_SYSMEM_LAYERS, String(count));
  }
  assert.throws(() => adapter.buildLaunchEnvironment({ ...preset, KvOffloadLayers: 13 }, 'S'), /KvOffloadLayers.*12/u);
  for (const count of [-1, 0.5, '1']) assert.equal(ModelRuntimePresetSchema.safeParse({ ...preset, KvOffloadLayers: count }).success, false);
});

test('managed KV placement needs only config.json and never blocks an external load request', () => {
  const { modelRoot, modelPath } = writeModelDirectory('sparse', {
    architectures: ['Qwen4ForCausalLM'], num_hidden_layers: 8,
  });
  writeFileSync(join(modelPath, 'generation_config.json'), '{malformed');
  const adapter = new Exl3PresetAdapter(modelRoot);
  const preset = createModelPreset({ ModelPath: modelPath, KvOffloadLayers: 2, ExternalServerEnabled: false });
  assert.equal(adapter.buildLaunchEnvironment(preset, 'S').EXL3_SPARSE_KV_SYSMEM_LAYERS, '2');
  const external = { ...preset, ExternalServerEnabled: true, ModelPath: join(modelRoot, 'remote') };
  assert.equal(adapter.buildLoadRequest(external).model_name, 'remote');
});

test('EXL3 adapter maps NcpuMoe onto TABBY_MODEL_CPU_MOE_SPLIT_EXPERTS', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
    NcpuMoe: 12,
  });

  assert.equal(adapter.buildLaunchEnvironment(preset, 'S').TABBY_MODEL_CPU_MOE_SPLIT_EXPERTS, '12');
});

test('EXL3 preset validation rejects a negative NcpuMoe', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
  });
  preset.NcpuMoe = -1;

  assert.throws(
    () => adapter.validatePreset(preset),
    /NcpuMoe=-1 must not be negative/u,
  );
});

test('EXL3 preset validation rejects MTP with a draft cache quantization Tabby cannot express', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
    KvCacheQuantization: 'q5_0',
    SpeculativeEnabled: true,
  });
  assert.throws(() => adapter.validatePreset(preset), /KvCacheQuantization=q5_0 has no EXL3 draft cache mode/u);
  assert.throws(() => adapter.buildLoadRequest(preset), /KvCacheQuantization=q5_0 has no EXL3 draft cache mode/u);
  assert.throws(() => adapter.buildLaunchEnvironment(preset, 'S'), /KvCacheQuantization=q5_0 has no EXL3 draft cache mode/u);
  assert.deepEqual(
    adapter.buildLoadRequest({ ...preset, SpeculativeEnabled: false }).cache_mode,
    '5,5',
  );
});

test('EXL3 adapter rejects a missing model path and paths outside the model root', () => {
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  assert.throws(
    () => adapter.validatePreset(createModelPreset({ Backend: 'exl3', ModelPath: null })),
    /ModelPath is required/u,
  );
  assert.throws(
    () => adapter.validatePreset(createModelPreset({ Backend: 'exl3', ModelPath: 'D:\\personal\\models\\other\\model' })),
    /must be inside ModelRoot/u,
  );
  assert.throws(
    () => adapter.validatePreset(createModelPreset({ Backend: 'exl3', ModelPath: '   ' })),
    /ModelPath is required/u,
  );
  for (const modelPath of [
    'D:\\personal\\models\\exl3',
    'D:\\personal\\models',
    'E:\\models\\3.6_27B',
  ]) {
    assert.throws(
      () => adapter.validatePreset(createModelPreset({ Backend: 'exl3', ModelPath: modelPath })),
      /must be inside ModelRoot/u,
    );
  }
});

test('EXL3 cache compatibility resolves model and draft modes together', () => {
  assert.deepEqual([
    getExl3CacheModes('f16'),
    getExl3CacheModes('q8_0'),
    getExl3CacheModes('q4_0'),
    getExl3CacheModes('q5_0'),
    getExl3CacheModes('q8_0/q4_0'),
    getExl3CacheModes('q8_0/q5_0'),
  ], [
    { cache: { mode: 'FP16', bits: null }, draft: { mode: 'FP16', bits: null } },
    { cache: { mode: '8,8', bits: [8, 8] }, draft: { mode: 'Q8', bits: [8, 8] } },
    { cache: { mode: '4,4', bits: [4, 4] }, draft: { mode: 'Q4', bits: [4, 4] } },
    { cache: { mode: '5,5', bits: [5, 5] }, draft: null },
    { cache: { mode: '8,4', bits: [8, 4] }, draft: { mode: 'Q8', bits: [8, 8] } },
    { cache: { mode: '8,5', bits: [8, 5] }, draft: { mode: 'Q8', bits: [8, 8] } },
  ]);
});

/**
 * One expectation per preset field per engine state, so adding a field forces a deliberate
 * availability decision here before `getPresetFieldAvailability` can compile against it.
 */
interface PresetFieldExpectation {
  managed: PresetFieldAvailability;
  external: PresetFieldAvailability;
}

const AVAILABLE = { visible: true, enabled: true, reason: null } as const;
const NEEDS_MANAGED_TABBY = {
  visible: true,
  enabled: false,
  reason: 'Requires SiftKit-managed TabbyAPI',
} as const;

/** Any TabbyAPI endpoint accepts it. */
const ALWAYS = { managed: AVAILABLE, external: AVAILABLE } as const;
/** A launch setting; only an engine SiftKit launches can apply it. */
const MANAGED_ONLY = { managed: AVAILABLE, external: NEEDS_MANAGED_TABBY } as const;

const PRESET_FIELD_EXPECTATIONS = {
  Model: ALWAYS,
  ExternalServerEnabled: ALWAYS,
  BaseUrl: ALWAYS,
  ModelPath: ALWAYS,
  NumCtx: ALWAYS,
  CompactionReserveTokens: ALWAYS,
  NcpuMoe: MANAGED_ONLY,
  KvOffloadLayers: MANAGED_ONLY,
  ParallelSlots: MANAGED_ONLY,
  ReviewerSlot: MANAGED_ONLY,
  UBatchSize: ALWAYS,
  CacheRam: MANAGED_ONLY,
  CacheRecurrentRam: MANAGED_ONLY,
  CacheAuto: MANAGED_ONLY,
  CacheContexts: MANAGED_ONLY,
  DiskCacheDir: MANAGED_ONLY,
  DiskCacheSizeMiB: MANAGED_ONLY,
  DiskCacheCheckpointInterval: MANAGED_ONLY,
  RamDiskCache: MANAGED_ONLY,
  RamDiskCacheGiB: MANAGED_ONLY,
  NgramRam: MANAGED_ONLY,
  ToolFormat: MANAGED_ONLY,
  KvCacheQuantization: ALWAYS,

  Temperature: ALWAYS,
  TopP: ALWAYS,
  TopK: ALWAYS,
  MinP: ALWAYS,
  PresencePenalty: ALWAYS,
  RepetitionPenalty: ALWAYS,
  ProjectionStrength: MANAGED_ONLY,
  Reasoning: ALWAYS,
  ReasoningEffort: ALWAYS,
  ReasoningContent: ALWAYS,
  PreserveThinking: ALWAYS,
  MaintainPerStepThinking: ALWAYS,
  SpeculativeEnabled: MANAGED_ONLY,
  SpeculativeDraftMax: MANAGED_ONLY,
  SpeculativeDynamic: MANAGED_ONLY,
  HybridDraftTokens: MANAGED_ONLY,
  SparseDraftHead: MANAGED_ONLY,
  DraftMaxRows: MANAGED_ONLY,
  ReasoningBudget: ALWAYS,
  ReasoningBudgetMessage: ALWAYS,
  StartupTimeoutMs: ALWAYS,
  HealthcheckTimeoutMs: ALWAYS,
  HealthcheckIntervalMs: ALWAYS,
  SleepIdleSeconds: ALWAYS,
  IdleAction: ALWAYS,
  VisionEnabled: MANAGED_ONLY,
  VisionOffload: MANAGED_ONLY,
  VisionImageRetention: MANAGED_ONLY,
  VisionMaxImagePixels: MANAGED_ONLY,
  UnlockAllSettings: ALWAYS,
} satisfies Record<ModelPresetField, PresetFieldExpectation>;

test('every preset field states its availability for managed and external engines', () => {
  const managed = createModelPreset({ ExternalServerEnabled: false });
  const external = createModelPreset({ ExternalServerEnabled: true });

  for (const field of ModelPresetFieldSchema.options) {
    const expected = PRESET_FIELD_EXPECTATIONS[field];
    assert.deepEqual(getPresetFieldAvailability(managed, field, null), expected.managed, `managed/${field}`);
    assert.deepEqual(getPresetFieldAvailability(external, field, null), expected.external, `external/${field}`);
  }
});

test('EXL3 adapter returns common request defaults', () => {
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
    Reasoning: 'on',
  });
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');

  assert.deepEqual(adapter.buildRequestDefaults(preset), {
    temperature: preset.Temperature,
    topP: preset.TopP,
    topK: preset.TopK,
    minP: preset.MinP,
    presencePenalty: preset.PresencePenalty,
    repetitionPenalty: preset.RepetitionPenalty,
    reasoning: 'on',
    reasoningEffort: preset.ReasoningEffort,
    reasoningContent: preset.ReasoningContent,
    preserveThinking: preset.PreserveThinking,
    maintainPerStepThinking: preset.MaintainPerStepThinking,
  });
});

test('exl3 buildLoadRequest rounds a 140k context up to the next 256-token cache page', () => {
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
    NumCtx: 140_000,
    KvCacheQuantization: 'q8_0/q4_0',
  });
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');
  const request = adapter.buildLoadRequest(preset);
  assert.equal(request.max_seq_len, 140_000);
  assert.equal(request.cache_size, 140_032);
});

test('buildPresetRequestDefaults carries the preset reasoning effort', () => {
  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('Default model preset is missing');

  assert.equal(buildPresetRequestDefaults(preset).reasoningEffort, 'xhigh');
  assert.equal(buildPresetRequestDefaults({ ...preset, ReasoningEffort: 'low' }).reasoningEffort, 'low');
});

test('EXL3 adapter pins the allocator before Torch is imported', () => {
  const preset = createModelPreset({
    Backend: 'exl3',
    ModelPath: 'D:\\personal\\models\\exl3\\3.6_27B',
  });
  const adapter = new Exl3PresetAdapter('D:\\personal\\models\\exl3');

  // Both allocator names are set: PyTorch and exllamav3 read them differently, and exllamav3's
  // own expandable-segments default returns early on win32, so the launch environment is the
  // only thing that enables it on this host. Tabby's async allocator would otherwise install
  // cudaMallocAsync, which cannot use expandable segments at all.
  const env = adapter.buildLaunchEnvironment(preset, 'S');
  assert.equal(env.PYTORCH_ALLOC_CONF, 'backend:native,expandable_segments:True');
  assert.equal(env.PYTORCH_CUDA_ALLOC_CONF, 'backend:native,expandable_segments:True');
  assert.equal(env.TABBY_MEMORY_CUDA_MALLOC_ASYNC, 'false');
});

test('EXL3 adapter rejects at launch thinking settings the chat template does not honor', () => {
  const modelRoot = createManagedTempDir('exl3-effort-');
  try {
    const modelDirectory = join(modelRoot, 'GLM-5.3-Flash');
    mkdirSync(modelDirectory, { recursive: true });
    writeFileSync(join(modelDirectory, 'chat_template.jinja'),
      "{%- set e = reasoning_effort if reasoning_effort in ['low', 'high'] else 'max' -%}");
    const adapter = new Exl3PresetAdapter(modelRoot);
    const preset = (ReasoningEffort: ModelRuntimePreset['ReasoningEffort'], overrides: Partial<ModelRuntimePreset> = {}) => (
      createModelPreset({ ModelPath: modelDirectory, Reasoning: 'on', ReasoningEffort, ...overrides })
    );

    assert.throws(
      () => adapter.validateTemplateThinking(preset('xhigh')),
      /ReasoningEffort=xhigh is not distinguished by .*GLM-5\.3-Flash chat template; use low, high, max or UnlockAllSettings/u,
    );
    assert.throws(
      () => adapter.validateTemplateThinking(preset('max', { Reasoning: 'off' })),
      /Reasoning=off but .*GLM-5.3-Flash chat template ignores enable_thinking, so the model always thinks; set Reasoning=on or UnlockAllSettings/u,
    );
    assert.doesNotThrow(() => adapter.validateTemplateThinking(preset('max')));
    assert.doesNotThrow(() => adapter.validateTemplateThinking(preset('xhigh', { UnlockAllSettings: true })));
    assert.doesNotThrow(() => adapter.validateTemplateThinking(preset('xhigh', { Reasoning: 'off', UnlockAllSettings: true })));
  } finally {
    rmSync(modelRoot, { recursive: true, force: true });
  }
});

test('EXL3 adapter accepts any thinking setting when the model has no chat template', () => {
  const modelRoot = createManagedTempDir('exl3-effort-');
  try {
    const modelDirectory = join(modelRoot, 'plain');
    mkdirSync(modelDirectory, { recursive: true });
    const adapter = new Exl3PresetAdapter(modelRoot);

    assert.doesNotThrow(() => adapter.validateTemplateThinking(
      createModelPreset({ ModelPath: modelDirectory, Reasoning: 'on', ReasoningEffort: 'high' }),
    ));
    assert.doesNotThrow(() => adapter.validateTemplateThinking(
      createModelPreset({ ModelPath: modelDirectory, Reasoning: 'off' }),
    ));
  } finally {
    rmSync(modelRoot, { recursive: true, force: true });
  }
});

const FLASH_NEXT_CONFIG = {
  architectures: ['Qwen3NextForCausalLM'],
  text_config: {
    layer_types: Array.from({ length: 12 }, () => ['linear_attention', 'linear_attention', 'linear_attention', 'full_attention']).flat(),
    num_attention_heads: 16, num_key_value_heads: 2, head_dim: 256,
    linear_num_key_heads: 16, linear_num_value_heads: 48, linear_key_head_dim: 128, linear_value_head_dim: 128,
    linear_conv_kernel_dim: 4, mtp_num_hidden_layers: 1,
  },
};

function writeModelDirectory(name: string, config: object): { modelRoot: string; modelPath: string } {
  const modelRoot = createManagedTempDir('siftkit-cache-auto-');
  const modelPath = join(modelRoot, name);
  mkdirSync(modelPath);
  writeFileSync(join(modelPath, 'config.json'), JSON.stringify(config));
  return { modelRoot, modelPath };
}

test('EXL3 adapter sizes the RAM tiers from the model when CacheAuto is on', () => {
  const { modelRoot, modelPath } = writeModelDirectory('flash-next', FLASH_NEXT_CONFIG);
  const preset = createModelPreset({ ModelPath: modelPath, CacheAuto: true, CacheContexts: 1.5, NumCtx: 200_000,
    KvCacheQuantization: 'f16', SpeculativeEnabled: true, CacheRam: 1, CacheRecurrentRam: 1 });
  const environment = new Exl3PresetAdapter(modelRoot).buildLaunchEnvironment(preset, 'S');
  assert.equal(environment.TABBY_MEMORY_SYSMEM_KV_CACHE, '7618');
  assert.equal(environment.TABBY_MEMORY_SYSMEM_RECURRENT_CACHE, '8352');
});

test('a RAM-disk preset caches in its own folder on the RAM disk, with minimum staging tiers and its manual fields ignored', () => {
  const { modelRoot, modelPath } = writeModelDirectory('flash-next', FLASH_NEXT_CONFIG);
  const preset = createModelPreset({ id: 'flash-next', ModelPath: modelPath, NumCtx: 200_000, KvCacheQuantization: 'f16',
    SpeculativeEnabled: true, RamDiskCache: true, RamDiskCacheGiB: 11, DiskCacheCheckpointInterval: 2048,
    CacheRam: 1, CacheRecurrentRam: 1, CacheAuto: false });
  const environment = new Exl3PresetAdapter(modelRoot).buildLaunchEnvironment(preset, 'T');
  assert.equal(environment.TABBY_MEMORY_DISK_CACHE_DIR, 'T:\\flash-next');
  assert.equal(environment.TABBY_MEMORY_DISK_CACHE_SIZE, '11264');
  assert.equal(environment.TABBY_MEMORY_DISK_CACHE_CHECKPOINT_INTERVAL, '2048');
  assert.equal(environment.TABBY_MEMORY_SYSMEM_KV_CACHE, '13');
  assert.equal(environment.TABBY_MEMORY_SYSMEM_RECURRENT_CACHE, '57');

  const autoEnvironment = new Exl3PresetAdapter(modelRoot).buildLaunchEnvironment({ ...preset, CacheAuto: true }, 'T');
  assert.equal(autoEnvironment.TABBY_MEMORY_SYSMEM_KV_CACHE, '13');
  assert.equal(autoEnvironment.TABBY_MEMORY_SYSMEM_RECURRENT_CACHE, '57');
});

test('EXL3 adapter refuses CacheAuto for a model whose cache geometry is unknown', () => {
  const { modelRoot, modelPath } = writeModelDirectory('fake', { architectures: ['Fake'] });
  assert.throws(() => new Exl3PresetAdapter(modelRoot).buildLaunchEnvironment(createModelPreset({ ModelPath: modelPath, CacheAuto: true }), 'S'),
    /CacheAuto cannot size .*fake: config\.json has no num_hidden_layers/u);
});
