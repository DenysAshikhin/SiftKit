import assert from 'node:assert/strict';
import test from 'node:test';

import { startStubStatusServer } from './_runtime-helpers.ts';
import { DashboardTestServer } from './helpers/dashboard-server-fixture.ts';
import { asObject, asObjectArray, requestJson, type Dict } from './helpers/dashboard-http.ts';

async function startServerWithRuntime(namePrefix: string): Promise<{
  server: DashboardTestServer;
  close(): Promise<void>;
}> {
  const stub = await startStubStatusServer({});
  const server = await DashboardTestServer.start(
    namePrefix,
    { baseUrl: `http://127.0.0.1:${stub.port}`, model: 'stub-model' },
    { managedEngineStartup: true },
  );
  return {
    server,
    async close(): Promise<void> {
      await server.close();
      await stub.close();
    },
  };
}

async function readConfigBody(baseUrl: string): Promise<Dict> {
  const response = await requestJson(`${baseUrl}/config?skip_ready=1`);
  assert.equal(response.statusCode, 200);
  return response.body;
}

async function readRuntimeStatus(baseUrl: string): Promise<Dict> {
  const response = await requestJson(`${baseUrl}/runtime/inference`);
  assert.equal(response.statusCode, 200);
  return response.body;
}

test('saving preset autoload files persists them without touching the inference runtime', async () => {
  const { server, close } = await startServerWithRuntime('siftkit-config-autoload-');
  try {
    const before = await readRuntimeStatus(server.baseUrl);
    const config = await readConfigBody(server.baseUrl);
    const presets = asObjectArray(config.Presets);
    const firstPreset = presets[0];
    assert.ok(firstPreset, 'expected at least one summary preset');
    firstPreset.autoloadFiles = ['C:\\repo\\AGENTS.md'];
    config.Presets = presets;

    const saved = await requestJson(`${server.baseUrl}/config`, {
      method: 'PUT',
      body: JSON.stringify(config),
    });
    assert.equal(saved.statusCode, 200);

    const persisted = asObjectArray((await readConfigBody(server.baseUrl)).Presets);
    assert.deepEqual(persisted[0]?.autoloadFiles, ['C:\\repo\\AGENTS.md']);

    const after = await readRuntimeStatus(server.baseUrl);
    assert.deepEqual(after, before);
  } finally {
    await close();
  }
});

test('saving a different active model preset persists it without switching the running runtime', async () => {
  const { server, close } = await startServerWithRuntime('siftkit-config-preset-');
  try {
    const before = await readRuntimeStatus(server.baseUrl);
    const config = await readConfigBody(server.baseUrl);
    const modelPresets = asObject(asObject(config.Server).ModelPresets);
    const presets = asObjectArray(modelPresets.Presets);
    const activePreset = presets[0];
    assert.ok(activePreset, 'expected at least one model preset');
    modelPresets.Presets = [...presets, { ...activePreset, id: 'second-preset', label: 'Second preset' }];
    modelPresets.ActivePresetId = 'second-preset';

    const saved = await requestJson(`${server.baseUrl}/config`, {
      method: 'PUT',
      body: JSON.stringify(config),
    });
    assert.equal(saved.statusCode, 200);

    const persisted = asObject(asObject((await readConfigBody(server.baseUrl)).Server).ModelPresets);
    assert.equal(persisted.ActivePresetId, 'second-preset');

    const after = await readRuntimeStatus(server.baseUrl);
    assert.equal(after.activePresetId, before.activePresetId);
    assert.equal(after.processState, before.processState);
    assert.equal(after.modelState, before.modelState);
  } finally {
    await close();
  }
});

test('PUT /config preserves zero CacheRam and CacheRecurrentRam', async () => {
  const { server, close } = await startServerWithRuntime('siftkit-config-cache-ram-');
  try {
    const config = await readConfigBody(server.baseUrl);
    const modelPresets = asObject(asObject(config.Server).ModelPresets);
    const presets = asObjectArray(modelPresets.Presets);
    const activePreset = presets[0];
    assert.ok(activePreset, 'expected at least one model preset');
    activePreset.CacheRam = 0;
    activePreset.CacheRecurrentRam = 0;

    const saved = await requestJson(`${server.baseUrl}/config`, {
      method: 'PUT',
      body: JSON.stringify(config),
    });
    assert.equal(saved.statusCode, 200);

    const persisted = asObjectArray(asObject(asObject((await readConfigBody(server.baseUrl)).Server).ModelPresets).Presets);
    assert.equal(persisted[0]?.CacheRam, 0, 'CacheRam must persist as zero');
    assert.equal(persisted[0]?.CacheRecurrentRam, 0, 'CacheRecurrentRam must persist as zero');
  } finally {
    await close();
  }
});

test('PUT /config round-trips an enabled NgramRam', async () => {
  const { server, close } = await startServerWithRuntime('siftkit-config-ngram-ram-');
  try {
    const config = await readConfigBody(server.baseUrl);
    const modelPresets = asObject(asObject(config.Server).ModelPresets);
    const presets = asObjectArray(modelPresets.Presets);
    const activePreset = presets[0];
    assert.ok(activePreset, 'expected at least one model preset');
    assert.equal(activePreset.NgramRam, false, 'NgramRam must default to false');
    activePreset.NgramRam = true;

    const saved = await requestJson(`${server.baseUrl}/config`, {
      method: 'PUT',
      body: JSON.stringify(config),
    });
    assert.equal(saved.statusCode, 200);

    const persisted = asObjectArray(asObject(asObject((await readConfigBody(server.baseUrl)).Server).ModelPresets).Presets);
    assert.equal(persisted[0]?.NgramRam, true, 'NgramRam must persist as true');
  } finally {
    await close();
  }
});

test('PUT /config round-trips the draft settings HybridDraftTokens and SparseDraftHead', async () => {
  const { server, close } = await startServerWithRuntime('siftkit-config-draft-settings-');
  try {
    const config = await readConfigBody(server.baseUrl);
    const activePreset = asObjectArray(asObject(asObject(config.Server).ModelPresets).Presets)[0];
    assert.ok(activePreset, 'expected at least one model preset');
    assert.deepEqual([activePreset.HybridDraftTokens, activePreset.SparseDraftHead], [5, 0], 'draft settings must start at their defaults');
    activePreset.HybridDraftTokens = 8;
    activePreset.SparseDraftHead = 8192;

    const saved = await requestJson(`${server.baseUrl}/config`, { method: 'PUT', body: JSON.stringify(config) });
    assert.equal(saved.statusCode, 200);

    const persisted = asObjectArray(asObject(asObject((await readConfigBody(server.baseUrl)).Server).ModelPresets).Presets)[0];
    assert.deepEqual([persisted?.HybridDraftTokens, persisted?.SparseDraftHead], [8, 8192], 'both draft settings must persist');
  } finally {
    await close();
  }
});

test('PUT /config round-trips DraftMaxRows 0 to 12', async () => {
  const { server, close } = await startServerWithRuntime('siftkit-config-draft-max-rows-');
  try {
    const config = await readConfigBody(server.baseUrl);
    const activePreset = asObjectArray(asObject(asObject(config.Server).ModelPresets).Presets)[0];
    assert.ok(activePreset, 'expected at least one model preset');
    assert.equal(activePreset.DraftMaxRows, 0, 'DraftMaxRows must start at its default');
    activePreset.DraftMaxRows = 12;

    const saved = await requestJson(`${server.baseUrl}/config`, { method: 'PUT', body: JSON.stringify(config) });
    assert.equal(saved.statusCode, 200);

    const persisted = asObjectArray(asObject(asObject((await readConfigBody(server.baseUrl)).Server).ModelPresets).Presets)[0];
    assert.equal(persisted?.DraftMaxRows, 12, 'DraftMaxRows must persist');
  } finally {
    await close();
  }
});

test('rejects a config payload that normalization refuses', async () => {
  const server = await DashboardTestServer.start('siftkit-config-invalid-');
  try {
    const response = await requestJson(`${server.baseUrl}/config`, {
      method: 'PUT',
      body: JSON.stringify({ Server: { Exl3: {} } }),
    });

    assert.equal(response.statusCode, 400);
    assert.match(String(response.body.error), /Server.Exl3/u);
  } finally {
    await server.close();
  }
});

test('PUT /config persists CPU threads, rejects invalid counts, and supports automatic selection', async () => {
  const server = await DashboardTestServer.start('siftkit-config-cpu-threads-');
  try {
    const config = await readConfigBody(server.baseUrl);
    const engine = asObject(asObject(asObject(config.Server).Engines).Exl3);
    engine.Environment = { EXL3_MOE_CPU_THREADS: '8', OTHER_SETTING: 'keep' };
    const saved = await requestJson(`${server.baseUrl}/config`, { method: 'PUT', body: JSON.stringify(config) });
    assert.equal(saved.statusCode, 200);
    const persisted = await readConfigBody(server.baseUrl);
    assert.deepEqual(asObject(asObject(asObject(persisted.Server).Engines).Exl3).Environment, engine.Environment);

    for (const value of ['0', '-1', '1.5', 'invalid']) {
      engine.Environment = { EXL3_MOE_CPU_THREADS: value };
      const rejected = await requestJson(`${server.baseUrl}/config`, { method: 'PUT', body: JSON.stringify(config) });
      assert.equal(rejected.statusCode, 400, `must reject ${value}`);
    }
    const unchanged = await readConfigBody(server.baseUrl);
    assert.deepEqual(asObject(asObject(asObject(unchanged.Server).Engines).Exl3).Environment,
      { EXL3_MOE_CPU_THREADS: '8', OTHER_SETTING: 'keep' });

    engine.Environment = { OTHER_SETTING: 'keep' };
    const automatic = await requestJson(`${server.baseUrl}/config`, { method: 'PUT', body: JSON.stringify(config) });
    assert.equal(automatic.statusCode, 200);
    const reloaded = await readConfigBody(server.baseUrl);
    assert.deepEqual(asObject(asObject(asObject(reloaded.Server).Engines).Exl3).Environment, { OTHER_SETTING: 'keep' });
  } finally {
    await server.close();
  }
});

test('projection strength is stored per preset and rejects out-of-range values', async () => {
  const { server, close } = await startServerWithRuntime('projection-config-');
  try {
    const config = await readConfigBody(server.baseUrl);
    const preset = asObjectArray(asObject(asObject(config.Server).ModelPresets).Presets)[0];
    assert.ok(preset);
    assert.equal(preset.ProjectionStrength, 0.05);
    preset.ProjectionStrength = 0.1;
    const saved = await requestJson(`${server.baseUrl}/config`, { method: 'PUT', body: JSON.stringify(config) });
    assert.equal(saved.statusCode, 200);
    preset.ProjectionStrength = 1.01;
    const rejected = await requestJson(`${server.baseUrl}/config`, { method: 'PUT', body: JSON.stringify(config) });
    assert.equal(rejected.statusCode, 400);
    const persisted = await readConfigBody(server.baseUrl);
    assert.equal(asObjectArray(asObject(asObject(persisted.Server).ModelPresets).Presets)[0]?.ProjectionStrength, 0.1);
  } finally {
    await close();
  }
});
