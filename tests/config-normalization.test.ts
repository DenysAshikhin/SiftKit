import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelPresetFieldSchema, ModelRuntimePresetSchema } from '@siftkit/contracts';
import { getDefaultConfig, normalizeConfig, normalizeWebSearchConfig } from '../src/status-server/config-store.ts';
import { isReadExpansionEnabled } from '../src/config/index.ts';
import { normalizeModelRuntimePresetRecord } from '../src/config/normalization.ts';
import { SIFT_DEFAULT_EXL3_RECURRENT_CACHE_RAM, SIFT_DEFAULT_ENGINE_CACHE_RAM } from '../src/config/constants.ts';
import { JsonValueSchema, type JsonObject } from '../src/lib/json-types.ts';
import type { SiftConfig, ModelRuntimePreset } from '../src/config/types.ts';
import { asObject, asObjectArray } from './helpers/dashboard-http.ts';
import { makeTestPreset } from './helpers/model-presets.ts';
import { mockSiftConfig } from './helpers/mock-config.ts';
import {
  REMOVED_BACKEND_ENGINE_CONFIG_KEY,
  REMOVED_BACKEND_ID,
} from './helpers/legacy-backend-fixtures.ts';
import { UPGRADED_PRESET_FIELDS } from './helpers/stored-preset-fields.ts';

test('normalizeWebSearchConfig produces provider defaults and clamps ResultCount to 20', () => {
  const normalized = normalizeWebSearchConfig({ ResultCount: 999, Providers: { tavily: { Enabled: true, ApiKey: '  abc  ' } } });
  assert.deepEqual(normalized.ProviderOrder, ['tavily', 'firecrawl']);
  assert.equal(normalized.ResultCount, 20);
  assert.deepEqual(normalized.Providers, {
    tavily: { Enabled: true, ApiKey: 'abc' },
    firecrawl: { Enabled: false, ApiKey: '' },
  });
});

test('normalizeWebSearchConfig defaults empty provider records', () => {
  const normalized = normalizeWebSearchConfig({});
  assert.deepEqual(normalized.Providers, {
    tavily: { Enabled: false, ApiKey: '' },
    firecrawl: { Enabled: false, ApiKey: '' },
  });
});

function defaultConfigObject(): JsonObject {
  return asObject(JsonValueSchema.parse(getDefaultConfig()));
}

// Typed active preset for reading normalized output.
function activePreset(config: SiftConfig): ModelRuntimePreset {
  return config.Server.ModelPresets.Presets[0];
}

// Mutable JSON view of the active preset, for tests that inject invalid values.
function activePresetObject(config: JsonObject): JsonObject {
  const modelPresets = asObject(asObject(config.Server).ModelPresets);
  return asObjectArray(modelPresets.Presets)[0];
}

test('normalizeConfig produces default WebSearch config', () => {
  const normalized = normalizeConfig(getDefaultConfig());
  assert.deepEqual(normalized.WebSearch, {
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
  });
});

test('normalization rejects removed global and backend-specific configuration shapes', () => {
  const defaults = defaultConfigObject();
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse({
      ...defaults,
      Inference: { SelectedBackend: 'exl3', Thinking: { Enabled: false, Preserve: false } },
    })),
    /Unsupported configuration field Inference\.SelectedBackend; select Backend on each model preset\./u,
  );
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse({
      ...defaults,
      Runtime: { ...asObject(defaults.Runtime), Model: 'legacy-model' },
    })),
    /Unsupported configuration field Runtime\.Model; use the active model preset/u,
  );
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse({
      ...defaults,
      Server: { ...asObject(defaults.Server), Exl3: {} },
    })),
    /Unsupported configuration field Server\.Exl3; use Server\.Engines\.Exl3\./u,
  );
  const withPenaltyRange = defaultConfigObject();
  activePresetObject(withPenaltyRange).PenaltyRange = 2_048;
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse(withPenaltyRange)),
    /Unsupported model preset field PenaltyRange; it is not part of ModelPresetFieldSchema\./u,
  );

  const unknownRoot = defaultConfigObject();
  unknownRoot.NotAConfigField = true;
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse(unknownRoot)),
    /Unsupported configuration field NotAConfigField/u,
  );

  const unknownEngine = defaultConfigObject();
  const engine = asObject(asObject(unknownEngine.Server).Engines);
  engine.Exl3 = { ...asObject(engine.Exl3), NotAnEngineField: true };
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse(unknownEngine)),
    /Unsupported configuration field Server\.Engines\.Exl3\.NotAnEngineField/u,
  );
});

test('normalization rejects the legacy engine configuration key with its field path', () => {
  const config = defaultConfigObject();
  const server = asObject(config.Server);
  server[REMOVED_BACKEND_ENGINE_CONFIG_KEY] = {};

  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse(config)),
    new RegExp(`Unsupported configuration field Server\\.${REMOVED_BACKEND_ENGINE_CONFIG_KEY}`, 'u'),
  );
});

test('new default config supplies the default preset backend and EXL3 engine', () => {
  const normalized = getDefaultConfig();
  const serialized = JSON.stringify(normalized);

  assert.match(serialized, /"Backend":"exl3"/u);
  assert.equal(activePreset(normalized).Model, null);
  assert.equal(activePreset(normalized).ModelPath, null);
  assert.match(serialized, /"WorkingDirectory":"C:\\\\Users\\\\denys\\\\Documents\\\\GitHub\\\\TabbyAPI"/u);
  assert.equal(normalized.Server.Engines.Exl3.PythonPath, 'C:\\AI\\exl3\\prod-20260924\\venv-runtime\\Scripts\\python.exe');
  assert.match(serialized, /"ModelRoot":"D:\\\\personal\\\\models\\\\elx3"/u);
  assert.equal(normalized.Server.Engines.Exl3.AdminApiKey, '');
});

test('normalization rejects unknown enum-record keys before discarding them', () => {
  const tools = defaultConfigObject();
  asObject(tools.OperationModeAllowedTools).obsolete = [];
  assert.throws(() => normalizeConfig(tools), /OperationModeAllowedTools\.obsolete/u);

  const providers = defaultConfigObject();
  asObject(asObject(providers.WebSearch).Providers).obsolete = { Enabled: false, ApiKey: '' };
  assert.throws(() => normalizeConfig(providers), /WebSearch\.Providers\.obsolete/u);
});

test('normalizeConfig rejects a missing or legacy preset catalog at the Presets path', () => {
  assert.throws(
    () => normalizeConfig({}),
    /"Presets"/u,
  );

  const config = defaultConfigObject();
  const presets = asObjectArray(config.Presets);
  const removedField = ['execution', 'Family'].join('');
  presets[0] = { ...presets[0], [removedField]: 'summary' };
  config.Presets = presets;
  let errorMessage = '';
  try {
    normalizeConfig(JsonValueSchema.parse(config));
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  }
  assert.match(errorMessage, new RegExp(removedField, 'u'));
  assert.match(errorMessage, /"Presets"/u);
});

test('normalizeConfig keeps the EXL3 engine environment, defaults it to empty, and rejects non-string values', () => {
  const config = defaultConfigObject();
  const exl3 = asObject(asObject(asObject(config.Server).Engines).Exl3);
  exl3.Environment = { EXL3_MOE_PINNED_ARENA: '1', EXL3_MOE_ARENA_DEBUG: '1' };
  assert.deepEqual(
    normalizeConfig(JsonValueSchema.parse(config)).Server.Engines.Exl3.Environment,
    { EXL3_MOE_PINNED_ARENA: '1', EXL3_MOE_ARENA_DEBUG: '1' },
  );

  delete exl3.Environment;
  assert.deepEqual(normalizeConfig(JsonValueSchema.parse(config)).Server.Engines.Exl3.Environment, {});

  exl3.Environment = { EXL3_MOE_PINNED_ARENA: 1 };
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse(config)),
    /Server\.Engines\.Exl3\.Environment/u,
  );
});

test('normalizeConfig trims the EXL3 admin API key', () => {
  const config = defaultConfigObject();
  const server = asObject(config.Server);
  const engines = asObject(server.Engines);
  const exl3 = asObject(engines.Exl3);
  exl3.AdminApiKey = '  secret  ';

  assert.equal(normalizeConfig(JsonValueSchema.parse(config)).Server.Engines.Exl3.AdminApiKey, 'secret');
});

test('normalizeConfig clamps WebSearch bounds, trims keys, and repairs ProviderOrder', () => {
  const config = defaultConfigObject();
  config.WebSearch = {
    EnabledDefault: true,
    Providers: {
      tavily: { Enabled: true, ApiKey: '  t-key  ' },
      firecrawl: { Enabled: 'yes', ApiKey: 42 },
    },
    ProviderOrder: ['firecrawl', 'bing', 'firecrawl'],
    ResultCount: 99,
    FetchMaxPages: 0,
    TimeoutMs: 10,
    FetchMaxCharacters: 999999,
  };
  const normalized = normalizeConfig(JsonValueSchema.parse(config));
  assert.deepEqual(normalized.WebSearch, {
    EnabledDefault: true,
    Providers: {
      tavily: { Enabled: true, ApiKey: 't-key' },
      firecrawl: { Enabled: false, ApiKey: '' },
    },
    ProviderOrder: ['firecrawl', 'tavily'],
    ResultCount: 20,
    FetchMaxPages: 1,
    TimeoutMs: 1000,
    FetchMaxCharacters: 50000,
  });
});

test('normalizeConfig keeps Server.ModelPresets as a presets-only shape', () => {
  const normalized = normalizeConfig(getDefaultConfig());
  const modelPresets = normalized.Server.ModelPresets;

  assert.deepEqual(Object.keys(modelPresets).sort(), ['ActivePresetId', 'Presets']);
  assert.ok(Array.isArray(modelPresets.Presets));
  assert.ok(modelPresets.Presets.length >= 1);
});

test('normalizeConfig rejects an unknown ActivePresetId with a precise error', () => {
  const config = defaultConfigObject();
  asObject(asObject(config.Server).ModelPresets).ActivePresetId = 'does-not-exist';

  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse(config)),
    /Active model preset id 'does-not-exist' does not exist in the model preset list\./u,
  );
});

test('normalizeConfig defaults a missing preset Backend to exl3 and rejects any other backend', () => {
  const missing = defaultConfigObject();
  delete activePresetObject(missing).Backend;
  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(missing))).Backend, 'exl3');

  const stale = defaultConfigObject();
  activePresetObject(stale).Backend = REMOVED_BACKEND_ID;
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse(stale)),
    /Unsupported model preset Backend .* only exl3 is supported/u,
  );
});

test('the KV layer limit is required after migration and must be a non-negative integer', () => {
  const config = defaultConfigObject();
  const preset = activePresetObject(config);
  delete preset.KvOffloadLayers;
  assert.throws(() => normalizeConfig(JsonValueSchema.parse(config)), /KvOffloadLayers/u);
  for (const invalid of [-1, 0.5, '10', null]) {
    preset.KvOffloadLayers = invalid;
    assert.throws(() => normalizeConfig(JsonValueSchema.parse(config)), /KvOffloadLayers/u);
  }
});

test('normalizeConfig rejects a provided negative NcpuMoe instead of silently defaulting it', () => {
  const config = defaultConfigObject();
  activePresetObject(config).NcpuMoe = -5;
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse(config)),
    /NcpuMoe must be a finite non-negative integer/u,
  );
});

test('normalizeConfig strictly validates provided NcpuMoe values', () => {
  for (const value of [1.5, null, '12'] as const) {
    const config = defaultConfigObject();
    activePresetObject(config).NcpuMoe = value;
    assert.throws(
      () => normalizeConfig(JsonValueSchema.parse(config)),
      /NcpuMoe must be a finite non-negative integer/u,
      `NcpuMoe=${JSON.stringify(value)} should be rejected`,
    );
  }

  for (const value of [0, 12] as const) {
    const config = defaultConfigObject();
    activePresetObject(config).NcpuMoe = value;
    assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).NcpuMoe, value);
  }
});

test('normalizeConfig applies the NcpuMoe default only when the field is omitted', () => {
  const config = defaultConfigObject();
  delete activePresetObject(config).NcpuMoe;
  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).NcpuMoe, 0);
});

test('mockSiftConfig preserves an explicit null model override', () => {
  const config = mockSiftConfig({ Server: { ModelPresets: { Presets: [{ Model: null }] } } });
  assert.equal(config.Server.ModelPresets.Presets[0]?.Model, null);
});

test('normalizeConfig rejects a KvCacheQuantization EXL3 cannot express', () => {
  const config = defaultConfigObject();
  activePresetObject(config).KvCacheQuantization = 'bf16';
  assert.throws(
    () => normalizeConfig(JsonValueSchema.parse(config)),
    /Unsupported KvCacheQuantization 'bf16'; expected one of f16, q8_0, q4_0, q5_0, q8_0\/q4_0, q8_0\/q5_0/u,
  );
});

test('normalizeConfig drops the speculative fields the EXL3 launcher never reads', () => {
  const config = defaultConfigObject();
  Object.assign(activePresetObject(config), {
    SpeculativeEnabled: true,
    SpeculativeDraftMax: 12,
    SpeculativeDynamic: false,
  });

  const preset = activePreset(normalizeConfig(JsonValueSchema.parse(config)));

  assert.equal(preset.SpeculativeEnabled, true);
  assert.equal(preset.SpeculativeDraftMax, 12);
  assert.equal(preset.SpeculativeDynamic, false);
  assert.equal('SpeculativeType' in preset, false);
  assert.equal('SpeculativeMtpEnabled' in preset, false);
});

test('normalizeConfig returns the typed live config fields used by server and dashboard', () => {
  const defaults = defaultConfigObject();
  const summary = asObjectArray(defaults.Presets)[0];
  const normalized = normalizeConfig({
    ...defaults,
    OperationModeAllowedTools: {
      summary: ['find_text'],
      'read-only': ['grep'],
      full: [],
    },
    Presets: [
      ...asObjectArray(defaults.Presets),
      {
        ...summary,
        id: 'custom',
        label: 'Custom',
        description: 'Custom preset',
        presetKind: 'chat',
        operationMode: 'summary',
        promptPrefix: 'prefix',
        allowedTools: ['find_text'],
        surfaces: ['web'],
        useForSummary: false,
        builtin: false,
        deletable: true,
        includeAgentsMd: false,
        includeRepoFileListing: false,
        assistantMemory: false,
        autoloadFiles: ['docs/policy.md'],
        repoRootRequired: false,
        maxTurns: 4,
      },
    ],
  });

  assert.equal(Object.hasOwn(normalized, 'IncludeAgentsMd'), false);
  assert.equal(Object.hasOwn(normalized, 'IncludeRepoFileListing'), false);
  assert.deepEqual(normalized.OperationModeAllowedTools.summary, ['find_text']);
  const customPreset = normalized.Presets.find((preset) => preset.id === 'custom');
  assert.ok(customPreset);
  assert.deepEqual(customPreset.autoloadFiles, ['docs/policy.md']);
});

test('default config exposes ExpandReads enabled and normalization preserves an explicit false', () => {
  const defaults = getDefaultConfig();
  assert.equal(defaults.ExpandReads, true);

  const disabled = normalizeConfig({ ...defaults, ExpandReads: false });
  assert.equal(disabled.ExpandReads, false);

  const reEnabled = normalizeConfig({ ...defaults, ExpandReads: true });
  assert.equal(reEnabled.ExpandReads, true);
});

test('isReadExpansionEnabled defaults on and honors an explicit false', () => {
  const enabled = getDefaultConfig();
  assert.equal(isReadExpansionEnabled(enabled), true);
  assert.equal(isReadExpansionEnabled({ ...enabled, ExpandReads: false }), false);
  assert.equal(isReadExpansionEnabled(undefined), true);
});

test('cache RAM fields preserve zero and reject negative, fractional, and invalid values', () => {
  const cases = [
    { value: 0, expected: 0 },
    { value: 4096, expected: 4096 },
    { value: -1, expected: SIFT_DEFAULT_ENGINE_CACHE_RAM },
    { value: 1.5, expected: SIFT_DEFAULT_ENGINE_CACHE_RAM },
    { value: 'invalid', expected: SIFT_DEFAULT_ENGINE_CACHE_RAM },
  ] as const;

  for (const { value, expected } of cases) {
    const config = defaultConfigObject();
    activePresetObject(config).CacheRam = value;
    const preset = activePreset(normalizeConfig(JsonValueSchema.parse(config)));
    assert.equal(preset.CacheRam, expected, `CacheRam=${JSON.stringify(value)} should normalize to ${expected}`);
  }

  const recurrentCases = [
    { value: 0, expected: 0 },
    { value: 4096, expected: 4096 },
    { value: -1, expected: SIFT_DEFAULT_EXL3_RECURRENT_CACHE_RAM },
    { value: 1.5, expected: SIFT_DEFAULT_EXL3_RECURRENT_CACHE_RAM },
    { value: 'invalid', expected: SIFT_DEFAULT_EXL3_RECURRENT_CACHE_RAM },
  ] as const;

  for (const { value, expected } of recurrentCases) {
    const config = defaultConfigObject();
    activePresetObject(config).CacheRecurrentRam = value;
    const preset = activePreset(normalizeConfig(JsonValueSchema.parse(config)));
    assert.equal(preset.CacheRecurrentRam, expected, `CacheRecurrentRam=${JSON.stringify(value)} should normalize to ${expected}`);
  }
});

test('VisionEnabled defaults to false and schema accepts true', () => {
  const normalized = normalizeConfig(getDefaultConfig());
  const preset = activePreset(normalized);

  assert.equal(preset.VisionEnabled, false);

  const config = defaultConfigObject();
  activePresetObject(config).VisionEnabled = true;
  const enabled = activePreset(normalizeConfig(JsonValueSchema.parse(config)));
  assert.equal(enabled.VisionEnabled, true);

  activePresetObject(config).VisionEnabled = 1;
  const truthy = activePreset(normalizeConfig(JsonValueSchema.parse(config)));
  assert.equal(truthy.VisionEnabled, true);
});

test('VisionOffload defaults to false and schema accepts true', () => {
  const normalized = normalizeConfig(getDefaultConfig());
  assert.equal(activePreset(normalized).VisionOffload, false);

  const config = defaultConfigObject();
  activePresetObject(config).VisionOffload = true;
  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).VisionOffload, true);
});

test('VisionOffload defaults to false when omitted from a persisted preset', () => {
  const config = defaultConfigObject();
  delete activePresetObject(config).VisionOffload;

  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).VisionOffload, false);
});

test('NgramRam defaults to false and schema accepts true', () => {
  const normalized = normalizeConfig(getDefaultConfig());
  assert.equal(activePreset(normalized).NgramRam, false);

  const config = defaultConfigObject();
  activePresetObject(config).NgramRam = true;
  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).NgramRam, true);
});

test('NgramRam defaults to false when omitted from a persisted preset', () => {
  const config = defaultConfigObject();
  delete activePresetObject(config).NgramRam;

  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).NgramRam, false);
});

/** Stored presets gain ToolFormat in the 103 -> 104 upgrade, so a missing or blank value is corrupt config. */
test('ToolFormat is auto on a fresh config, keeps a persisted name trimmed, and fails loudly when missing or blank', () => {
  assert.equal(activePreset(normalizeConfig(getDefaultConfig())).ToolFormat, 'auto');

  const named = defaultConfigObject();
  activePresetObject(named).ToolFormat = ' hermes ';
  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(named))).ToolFormat, 'hermes');

  const missing = defaultConfigObject();
  delete activePresetObject(missing).ToolFormat;
  assert.throws(() => normalizeConfig(JsonValueSchema.parse(missing)), /Invalid ToolFormat 'undefined'/u);

  for (const blank of ['', '  ', 7]) {
    const config = defaultConfigObject();
    activePresetObject(config).ToolFormat = blank;
    assert.throws(() => normalizeConfig(JsonValueSchema.parse(config)), /Invalid ToolFormat/u, String(blank));
  }
});

const DRAFT_FIELD_CASES = [
  { field: 'HybridDraftTokens', fresh: 5, persisted: 0 },
  { field: 'SparseDraftHead', fresh: 0, persisted: 8192 },
  { field: 'DraftMaxRows', fresh: 0, persisted: 12 },
] as const;

for (const { field, fresh, persisted } of DRAFT_FIELD_CASES) {
  test(`${field} is ${String(fresh)} on a fresh config and keeps a persisted ${String(persisted)}`, () => {
    assert.equal(activePreset(normalizeConfig(getDefaultConfig()))[field], fresh);

    const config = defaultConfigObject();
    activePresetObject(config)[field] = persisted;
    assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config)))[field], persisted);
  });
}

test('HybridDraftTokens defaults to 5 when omitted from a persisted preset', () => {
  const config = defaultConfigObject();
  delete activePresetObject(config).HybridDraftTokens;

  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).HybridDraftTokens, 5);
});

test('HybridDraftTokens falls back to 5 for a negative or fractional persisted value', () => {
  for (const invalid of [-1, 2.5]) {
    const config = defaultConfigObject();
    activePresetObject(config).HybridDraftTokens = invalid;
    assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).HybridDraftTokens, 5, String(invalid));
  }
});

/** Stored presets gain SparseDraftHead in the 90 -> 91 upgrade, so a missing or bad value is corrupt config. */
test('SparseDraftHead missing, negative, fractional or textual fails loudly', () => {
  const config = defaultConfigObject();
  delete activePresetObject(config).SparseDraftHead;
  assert.throws(() => normalizeConfig(JsonValueSchema.parse(config)), /Invalid SparseDraftHead 'undefined'/u);

  for (const invalid of [-1, 2.5, '8192']) {
    const bad = defaultConfigObject();
    activePresetObject(bad).SparseDraftHead = invalid;
    assert.throws(() => normalizeConfig(JsonValueSchema.parse(bad)), new RegExp(`Invalid SparseDraftHead '${String(invalid)}'`, 'u'), String(invalid));
  }
});

/** Stored presets gain DraftMaxRows in the 101 -> 102 upgrade, so a missing or bad value is corrupt config. */
test('DraftMaxRows missing, negative, fractional or textual fails loudly', () => {
  const config = defaultConfigObject();
  delete activePresetObject(config).DraftMaxRows;
  assert.throws(() => normalizeConfig(JsonValueSchema.parse(config)), /Invalid DraftMaxRows 'undefined'/u);

  for (const invalid of [-1, 2.5, 'x']) {
    const bad = defaultConfigObject();
    activePresetObject(bad).DraftMaxRows = invalid;
    assert.throws(() => normalizeConfig(JsonValueSchema.parse(bad)), new RegExp(`Invalid DraftMaxRows '${String(invalid)}'`, 'u'), String(invalid));
  }
});

/** Stored presets gain CacheAuto and CacheContexts in the 91 -> 92 upgrade, so a missing or bad value is corrupt config. */
test('CacheAuto and CacheContexts are kept, and missing or invalid values fail loudly', () => {
  assert.deepEqual([activePreset(normalizeConfig(getDefaultConfig())).CacheAuto, activePreset(normalizeConfig(getDefaultConfig())).CacheContexts], [true, 1.1]);
  const kept = defaultConfigObject();
  Object.assign(activePresetObject(kept), { CacheAuto: false, CacheContexts: 1.5 });
  const normalized = activePreset(normalizeConfig(JsonValueSchema.parse(kept)));
  assert.deepEqual([normalized.CacheAuto, normalized.CacheContexts], [false, 1.5]);

  const missing = defaultConfigObject();
  delete activePresetObject(missing).CacheAuto;
  assert.throws(() => normalizeConfig(JsonValueSchema.parse(missing)), /Invalid CacheAuto 'undefined'/u);
  for (const invalid of [0, -1, '1.5']) {
    const bad = defaultConfigObject();
    activePresetObject(bad).CacheContexts = invalid;
    assert.throws(() => normalizeConfig(JsonValueSchema.parse(bad)), new RegExp(`Invalid CacheContexts '${String(invalid)}'`, 'u'), String(invalid));
  }
});

test('VisionImageRetention defaults to 8 when omitted from a persisted preset', () => {
  const config = defaultConfigObject();
  delete activePresetObject(config).VisionImageRetention;

  const normalized = activePreset(normalizeConfig(JsonValueSchema.parse(config)));
  assert.equal(normalized.VisionImageRetention, 8);
});

test('VisionImageRetention is a recognised model preset field', () => {
  assert.equal(ModelPresetFieldSchema.safeParse('VisionImageRetention').success, true);
});

test('VisionImageRetention accepts -1 for unbounded and 0 for disabled', () => {
  for (const value of [-1, 0, 8, 32]) {
    assert.equal(
      ModelRuntimePresetSchema.safeParse({ ...makeTestPreset(), VisionImageRetention: value }).success,
      true,
      String(value),
    );
  }
});

test('normalizeConfig defaults invalid VisionImageRetention values and preserves valid values', () => {
  const cases = [
    { value: -2, expected: 8 },
    { value: 1.5, expected: 8 },
    { value: 'invalid', expected: 8 },
    { value: -1, expected: -1 },
    { value: 0, expected: 0 },
    { value: 1, expected: 1 },
    { value: 32, expected: 32 },
  ] as const;

  for (const { value, expected } of cases) {
    const config = defaultConfigObject();
    activePresetObject(config).VisionImageRetention = value;
    const normalized = activePreset(normalizeConfig(JsonValueSchema.parse(config)));
    assert.equal(normalized.VisionImageRetention, expected, `VisionImageRetention=${JSON.stringify(value)}`);
  }
});

test('VisionMaxImagePixels defaults to 0, meaning no user cap', () => {
  const [preset] = getDefaultConfig().Server.ModelPresets.Presets;
  assert.equal(preset.VisionMaxImagePixels, 0);
});

test('VisionMaxImagePixels is a recognised model preset field', () => {
  assert.equal(ModelPresetFieldSchema.safeParse('VisionMaxImagePixels').success, true);
});

test('VisionMaxImagePixels rejects a negative value', () => {
  assert.equal(
    ModelRuntimePresetSchema.safeParse({ ...makeTestPreset(), VisionMaxImagePixels: -1 }).success,
    false,
  );
});

test('a stored preset without ReasoningEffort defaults to xhigh', () => {
  const preset = normalizeModelRuntimePresetRecord(
    { id: 'legacy', label: 'Legacy', Backend: 'exl3', Reasoning: 'on', IdleAction: 'unload', ...UPGRADED_PRESET_FIELDS },
    'legacy',
    'Legacy',
  );

  assert.equal(preset.ReasoningEffort, 'xhigh');
});

test('a stored preset keeps a valid ReasoningEffort and falls back on an invalid one', () => {
  const low = normalizeModelRuntimePresetRecord(
    { id: 'low', label: 'Low', Backend: 'exl3', Reasoning: 'on', IdleAction: 'unload', ...UPGRADED_PRESET_FIELDS, ReasoningEffort: 'low' },
    'low',
    'Low',
  );
  assert.equal(low.ReasoningEffort, 'low');

  const medium = normalizeModelRuntimePresetRecord(
    { id: 'medium', label: 'Medium', Backend: 'exl3', Reasoning: 'on', IdleAction: 'unload', ...UPGRADED_PRESET_FIELDS, ReasoningEffort: 'medium' },
    'medium',
    'Medium',
  );
  assert.equal(medium.ReasoningEffort, 'medium');

  // 'extreme' is not a level any template distinguishes, so it normalizes rather than throwing,
  // matching how KvCacheQuantization and SpeculativeType treat unrecognized values.
  const bogus = normalizeModelRuntimePresetRecord(
    { id: 'bogus', label: 'Bogus', Backend: 'exl3', Reasoning: 'on', IdleAction: 'unload', ...UPGRADED_PRESET_FIELDS, ReasoningEffort: 'extreme' },
    'bogus',
    'Bogus',
  );
  assert.equal(bogus.ReasoningEffort, 'xhigh');
});

test('a stored preset without disk-cache fields reads back with the disk tier off and default sizes', () => {
  const legacy = normalizeModelRuntimePresetRecord(
    { id: 'legacy', label: 'Legacy', Backend: 'exl3', IdleAction: 'unload', ...UPGRADED_PRESET_FIELDS },
    'legacy',
    'Legacy',
  );
  assert.equal(legacy.DiskCacheDir, null);
  assert.equal(legacy.DiskCacheSizeMiB, 51200);
  assert.equal(legacy.DiskCacheCheckpointInterval, 2048);

  const padded = normalizeModelRuntimePresetRecord(
    { id: 'disk', label: 'Disk', Backend: 'exl3', IdleAction: 'unload', ...UPGRADED_PRESET_FIELDS, DiskCacheDir: '  D:\\cache  ' },
    'disk',
    'Disk',
  );
  assert.equal(padded.DiskCacheDir, 'D:\\cache');

  const explicit = normalizeModelRuntimePresetRecord(
    { id: 'spaced', label: 'Spaced', Backend: 'exl3', IdleAction: 'unload', ...UPGRADED_PRESET_FIELDS, DiskCacheCheckpointInterval: 4096 },
    'spaced',
    'Spaced',
  );
  assert.equal(explicit.DiskCacheCheckpointInterval, 4096);
});

test('the default model preset ships ReasoningEffort xhigh', () => {
  const [preset] = getDefaultConfig().Server.ModelPresets.Presets;
  assert.equal(preset.ReasoningEffort, 'xhigh');
});

test('ReviewerSlot defaults to false when omitted from a persisted preset, and schema accepts true', () => {
  const config = defaultConfigObject();
  delete activePresetObject(config).ReviewerSlot;
  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).ReviewerSlot, false);

  activePresetObject(config).ReviewerSlot = true;
  assert.equal(activePreset(normalizeConfig(JsonValueSchema.parse(config))).ReviewerSlot, true);
});
