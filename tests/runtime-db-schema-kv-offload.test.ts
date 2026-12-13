import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { closeAllRuntimeDatabases, CURRENT_SCHEMA_VERSION, getRuntimeDatabase, getSchemaVersion } from '../src/state/runtime-db.ts';
import { readConfig, writeConfig } from '../src/status-server/config-store.ts';
import { getDefaultServerConfig } from './helpers/mock-config.ts';
import { withRuntimeDatabaseConnection } from './helpers/runtime-database-probe.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

test('schema 107 keeps the old limit intact if a configured model is unavailable and retries after repair', (t) => {
  t.after(closeAllRuntimeDatabases);
  const directory = createManagedTempDir('kv-offline-');
  const dbPath = join(directory, 'runtime.sqlite');
  const config = getDefaultServerConfig();
  const first = config.Server.ModelPresets.Presets[0];
  assert.ok(first);
  first.ModelPath = directory;
  first.ExternalServerEnabled = false;
  writeConfig(dbPath, config);
  const db = getRuntimeDatabase(dbPath);
  db.exec(`UPDATE app_config SET server_exl3_json = json_set(server_exl3_json, '$.Environment.EXL3_SPARSE_KV_SYSMEM_LAYERS', '10'),
    server_model_presets_json = json_remove(server_model_presets_json, '$[0].KvOffloadLayers');
    UPDATE runtime_schema SET version = 106`);
  closeAllRuntimeDatabases();
  assert.throws(() => getRuntimeDatabase(dbPath), /config\.json/u);
  assert.equal(withRuntimeDatabaseConnection(dbPath, getSchemaVersion), 106);
  writeFileSync(join(directory, 'config.json'), JSON.stringify({ architectures: ['Qwen4ForCausalLM'], num_hidden_layers: 48 }));
  assert.equal(readConfig(dbPath).Server.ModelPresets.Presets[0]?.KvOffloadLayers, 10);
});

test('schema 107 honors the legacy all-layers flag, ignores external models and preserves explicit values', (t) => {
  t.after(closeAllRuntimeDatabases);
  const directory = createManagedTempDir('kv-all-');
  const dbPath = join(directory, 'runtime.sqlite');
  const config = getDefaultServerConfig();
  const first = config.Server.ModelPresets.Presets[0];
  assert.ok(first);
  writeFileSync(join(directory, 'config.json'), JSON.stringify({ architectures: ['Qwen4ForCausalLM'], num_hidden_layers: 12 }));
  writeConfig(dbPath, config);
  const db = getRuntimeDatabase(dbPath);
  const { KvOffloadLayers: _layers, ...stored } = first;
  const local = { ...stored, ModelPath: directory, ExternalServerEnabled: false };
  db.prepare(`UPDATE app_config SET server_exl3_json = json_set(server_exl3_json, '$.Environment.exl3_sparse_kv_sysmem', '1'),
    server_model_presets_json = ?`).run(JSON.stringify([
    local, { ...local, id: 'remote', ModelPath: 'D:/offline', ExternalServerEnabled: true },
    { ...local, id: 'explicit', KvOffloadLayers: 1 },
  ]));
  db.exec('UPDATE runtime_schema SET version = 106');
  closeAllRuntimeDatabases();
  const saved = readConfig(dbPath).Server;
  assert.deepEqual(saved.ModelPresets.Presets.map(preset => preset.KvOffloadLayers), [3, 0, 1]);
  assert.equal(saved.Engines.Exl3.Environment.exl3_sparse_kv_sysmem, undefined);
});

test('schema 107 moves the global KV cap to eligible presets and removes the engine override', (t) => {
  t.after(closeAllRuntimeDatabases);
  const directory = createManagedTempDir('kv-migration-');
  const dbPath = join(directory, 'runtime.sqlite');
  const config = getDefaultServerConfig();
  const first = config.Server.ModelPresets.Presets[0];
  assert.ok(first);
  const presets = ['Qwen4ExpForConditionalGeneration', 'Qwen3_5ForConditionalGeneration', 'Qwen4ForCausalLM'].map((arch, index) => {
    const ModelPath = createManagedTempDir('kv-model-');
    writeFileSync(join(ModelPath, 'config.json'), JSON.stringify({ architectures: [arch], num_hidden_layers: index === 2 ? 16 : 48 }));
    return { ...first, id: 'model-' + String(index), ModelPath, ExternalServerEnabled: false };
  });
  config.Server.ModelPresets = { ActivePresetId: 'model-0', Presets: presets };
  writeConfig(dbPath, config);
  const db = getRuntimeDatabase(dbPath);
  db.prepare(`UPDATE app_config SET server_exl3_json = json_set(server_exl3_json,
    '$.Environment.EXL3_SPARSE_KV_SYSMEM_LAYERS', '10', '$.Environment.OTHER', '1'), server_model_presets_json = ?`)
    .run(JSON.stringify(presets.map(({ KvOffloadLayers: _layers, ...stored }) => stored)));
  db.exec('UPDATE runtime_schema SET version = 106');
  closeAllRuntimeDatabases();
  const saved = readConfig(dbPath).Server;
  assert.equal(getSchemaVersion(getRuntimeDatabase(dbPath)), CURRENT_SCHEMA_VERSION);
  assert.deepEqual(saved.ModelPresets.Presets.map(preset => preset.KvOffloadLayers), [10, 0, 4]);
  assert.equal(saved.Engines.Exl3.Environment.EXL3_SPARSE_KV_SYSMEM_LAYERS, undefined);
  assert.equal(saved.Engines.Exl3.Environment.OTHER, '1');
});
