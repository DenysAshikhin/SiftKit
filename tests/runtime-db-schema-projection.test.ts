import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { closeAllRuntimeDatabases, getRuntimeDatabase, getSchemaVersion } from '../src/state/runtime-db.ts';
import { readConfig, writeConfig } from '../src/status-server/config-store.ts';
import { getDefaultServerConfig } from './helpers/mock-config.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

test('schema 110 adds projection strength without replacing an explicit value or enabling projection', t => {
  t.after(closeAllRuntimeDatabases);
  const path = join(createManagedTempDir('projection-schema-'), 'runtime.sqlite');
  const config = getDefaultServerConfig();
  const base = config.Server.ModelPresets.Presets[0];
  assert.ok(base);
  config.Server.ModelPresets.Presets = [base, { ...base, id: 'second', ProjectionStrength: 0.1 }];
  writeConfig(path, config);
  getRuntimeDatabase(path).exec(`UPDATE app_config SET server_model_presets_json = json_remove(server_model_presets_json, '$[0].ProjectionStrength');
    ALTER TABLE chat_sessions DROP COLUMN projection_enabled;
    UPDATE runtime_schema SET version = 109`);
  closeAllRuntimeDatabases();
  const db = getRuntimeDatabase(path);
  assert.equal(getSchemaVersion(db), 112);
  assert.deepEqual(db.prepare("SELECT dflt_value FROM pragma_table_info('chat_sessions') WHERE name='projection_enabled'").get(), { dflt_value: '0' });
  const presets = readConfig(path).Server.ModelPresets.Presets;
  assert.deepEqual(presets.map(p => p.ProjectionStrength), [0.05, 0.1]);
  assert.deepEqual(db.prepare("SELECT json_extract(server_model_presets_json, '$[0].ProjectionStrength') AS strength FROM app_config").get(), { strength: 0.05 });
});

test('schema 112 preserves enabled chats and defaults their projection strength to the preset', t => {
  t.after(closeAllRuntimeDatabases);
  const path = join(createManagedTempDir('projection-override-'), 'runtime.sqlite');
  const db = getRuntimeDatabase(path);
  db.exec(`ALTER TABLE chat_sessions DROP COLUMN projection_strength_override;
    INSERT INTO chat_sessions (id, title, model_preset_id, thinking_enabled, projection_enabled, mode, plan_repo_root, created_at_utc, updated_at_utc)
    VALUES ('old', 'Old', 'test', 1, 1, 'chat', '.', 'now', 'now');
    UPDATE runtime_schema SET version = 111`);
  closeAllRuntimeDatabases();
  const upgraded = getRuntimeDatabase(path);
  assert.equal(getSchemaVersion(upgraded), 112);
  assert.deepEqual(upgraded.prepare('SELECT projection_enabled, projection_strength_override FROM chat_sessions').get(),
    { projection_enabled: 1, projection_strength_override: null });
  for (const invalid of [0, -1, 1.01]) {
    assert.throws(() => upgraded.prepare('UPDATE chat_sessions SET projection_strength_override = ?').run(invalid), /CHECK/u);
  }
});
