import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { parseJsonObjectText } from '../src/lib/json.ts';
import { type JsonObject } from '../src/lib/json-types.ts';
import { digestStableJson } from '../src/lib/json-digest.ts';
import { z } from '../src/lib/zod.ts';
import { ChatJournalStore } from '../src/state/chat-journal.ts';
import { CHAT_JOURNAL_EVENT_VERSION } from '../src/state/chat-journal-schema.ts';
import { CURRENT_SCHEMA_VERSION, closeAllRuntimeDatabases, getRuntimeDatabase, getSchemaVersion } from '../src/state/runtime-db.ts';
import type { ModelRuntimePreset } from '../src/config/types.ts';
import { readConfig, writeConfig } from '../src/status-server/config-store.ts';
import { getDefaultServerConfig } from './helpers/mock-config.ts';
import { withRuntimeDatabaseConnection } from './helpers/runtime-database-probe.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

const AT = '2026-12-02T10:00:00.000Z';
const SESSION_ID = 's1';
const OPERATION_ID = '3c9e1f7a-5b2d-4e80-9a61-d04f2b8c7e15';
const SnapshotRowSchema = z.object({ model_preset_json: z.string() });

/** One model preset as a version-103 file stored it: without ToolFormat. */
function storedPreset(preset: ModelRuntimePreset, overrides: JsonObject = {}): JsonObject {
  const stored = parseJsonObjectText(JSON.stringify(preset));
  delete stored.ToolFormat;
  return { ...stored, ...overrides };
}

/** A version-103 file whose config presets, one session snapshot and one model_admitted event all lack ToolFormat. */
function seedSchema103(overrides: JsonObject = {}): string {
  const presets = getDefaultServerConfig().Server.ModelPresets.Presets;
  const first = presets[0];
  if (!first) throw new Error('Default config has no model preset.');
  const dbPath = path.join(createManagedTempDir('siftkit-tool-format-'), 'runtime.sqlite');
  writeConfig(dbPath, getDefaultServerConfig());
  const database = getRuntimeDatabase(dbPath);
  database.prepare('UPDATE app_config SET server_model_presets_json = ? WHERE id = 1').run(
    JSON.stringify(presets.map((preset) => storedPreset(preset, overrides))),
  );
  database.prepare(
    'INSERT INTO chat_sessions (id, title, model_preset_id, model_preset_json, thinking_enabled, web_search_enabled, preset_id, mode, plan_repo_root, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?)',
  ).run(SESSION_ID, 'Session', first.id, JSON.stringify(storedPreset(first, overrides)), 'chat', 'chat', 'C:/repo', AT, AT);
  database.prepare(
    'INSERT INTO chat_runs (operation_id, session_id, record_kind, operation_kind, run_order, owner_epoch, created_at_utc, updated_at_utc, terminal_cause, latest_sequence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(OPERATION_ID, SESSION_ID, 'execution', 'repo-agent', 1, 'owner:1', AT, AT, 'completed', 1);
  const body = { kind: 'model_admitted', modelPreset: storedPreset(first, overrides), contextWindowTokens: 165_000 } satisfies JsonObject;
  database.prepare(
    'INSERT INTO chat_run_events (operation_id, sequence, event_id, version, recorded_at_utc, kind, body_json, payload_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(OPERATION_ID, 1, `${OPERATION_ID}:1`, CHAT_JOURNAL_EVENT_VERSION, AT, 'model_admitted', JSON.stringify(body), digestStableJson(body));
  database.exec('UPDATE runtime_schema SET version = 103 WHERE id = 1');
  closeAllRuntimeDatabases();
  return dbPath;
}

function storedSnapshot(dbPath: string): JsonObject {
  const row = SnapshotRowSchema.parse(withRuntimeDatabaseConnection(dbPath, (database) =>
    database.prepare('SELECT model_preset_json FROM chat_sessions WHERE id = ?').get(SESSION_ID)));
  return parseJsonObjectText(row.model_preset_json);
}

test('the 103 to 104 upgrade lets Tabby detect the tool-call format of every stored model preset', (t) => {
  t.after(closeAllRuntimeDatabases);
  const dbPath = seedSchema103();

  const database = getRuntimeDatabase(dbPath);
  assert.equal(getSchemaVersion(database), CURRENT_SCHEMA_VERSION);
  assert.equal(CURRENT_SCHEMA_VERSION, 104);

  const presets = readConfig(dbPath).Server.ModelPresets.Presets;
  assert.ok(presets.length > 0);
  assert.deepEqual(presets.map((preset) => preset.ToolFormat), presets.map(() => 'auto'));
  assert.equal(storedSnapshot(dbPath).ToolFormat, 'auto');

  // Reading validates the event against the current schema and its digest.
  const admitted = new ChatJournalStore(database).readAfter(OPERATION_ID, 0, 10).find(({ event }) => event.kind === 'model_admitted');
  assert.ok(admitted && admitted.event.kind === 'model_admitted');
  assert.equal(admitted.event.modelPreset.ToolFormat, 'auto');
});

test('the 103 to 104 upgrade keeps a tool-call format already stored on a preset', (t) => {
  t.after(closeAllRuntimeDatabases);
  const dbPath = seedSchema103({ ToolFormat: 'qwen3_coder' });

  const database = getRuntimeDatabase(dbPath);
  assert.equal(getSchemaVersion(database), CURRENT_SCHEMA_VERSION);

  const presets = readConfig(dbPath).Server.ModelPresets.Presets;
  assert.deepEqual(presets.map((preset) => preset.ToolFormat), presets.map(() => 'qwen3_coder'));
  assert.equal(storedSnapshot(dbPath).ToolFormat, 'qwen3_coder');

  const admitted = new ChatJournalStore(database).readAfter(OPERATION_ID, 0, 10).find(({ event }) => event.kind === 'model_admitted');
  assert.ok(admitted && admitted.event.kind === 'model_admitted');
  assert.equal(admitted.event.modelPreset.ToolFormat, 'qwen3_coder');
});
