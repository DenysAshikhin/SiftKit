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

const AT = '2026-11-26T10:00:00.000Z';
const SESSION_ID = 's1';
const OPERATION_ID = 'f2a4c8e6-91d3-4b57-a0c2-6e8f0a1b3c4d';
const SnapshotRowSchema = z.object({ model_preset_json: z.string() });

/** One model preset as a version-101 file stored it: without DraftMaxRows. */
function storedPreset(preset: ModelRuntimePreset, overrides: JsonObject = {}): JsonObject {
  const stored = parseJsonObjectText(JSON.stringify(preset));
  delete stored.DraftMaxRows;
  return { ...stored, ...overrides };
}

/** A version-101 file whose config presets, one session snapshot and one model_admitted event all lack DraftMaxRows. */
function seedSchema101(overrides: JsonObject = {}): string {
  const presets = getDefaultServerConfig().Server.ModelPresets.Presets;
  const first = presets[0];
  if (!first) throw new Error('Default config has no model preset.');
  const dbPath = path.join(createManagedTempDir('siftkit-draft-max-rows-'), 'runtime.sqlite');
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
  database.exec('UPDATE runtime_schema SET version = 101 WHERE id = 1');
  closeAllRuntimeDatabases();
  return dbPath;
}

function storedSnapshot(dbPath: string): JsonObject {
  const row = SnapshotRowSchema.parse(withRuntimeDatabaseConnection(dbPath, (database) =>
    database.prepare('SELECT model_preset_json FROM chat_sessions WHERE id = ?').get(SESSION_ID)));
  return parseJsonObjectText(row.model_preset_json);
}

test('the 101 to 102 upgrade gives every stored model preset no draft row ceiling and the file reports 102', (t) => {
  t.after(closeAllRuntimeDatabases);
  const dbPath = seedSchema101();

  const database = getRuntimeDatabase(dbPath);
  assert.equal(CURRENT_SCHEMA_VERSION, 102);
  assert.equal(getSchemaVersion(database), 102);

  const presets = readConfig(dbPath).Server.ModelPresets.Presets;
  assert.ok(presets.length > 0);
  assert.deepEqual(presets.map((preset) => preset.DraftMaxRows), presets.map(() => 0));
  assert.equal(storedSnapshot(dbPath).DraftMaxRows, 0);

  const admitted = new ChatJournalStore(database).readAfter(OPERATION_ID, 0, 10).find(({ event }) => event.kind === 'model_admitted');
  assert.ok(admitted && admitted.event.kind === 'model_admitted');
  assert.equal(admitted.event.modelPreset.DraftMaxRows, 0);
});

test('the 101 to 102 upgrade keeps a draft row ceiling already stored on a preset', (t) => {
  t.after(closeAllRuntimeDatabases);
  const dbPath = seedSchema101({ DraftMaxRows: 12 });

  const database = getRuntimeDatabase(dbPath);
  assert.equal(getSchemaVersion(database), CURRENT_SCHEMA_VERSION);

  const presets = readConfig(dbPath).Server.ModelPresets.Presets;
  assert.deepEqual(presets.map((preset) => preset.DraftMaxRows), presets.map(() => 12));
  assert.equal(storedSnapshot(dbPath).DraftMaxRows, 12);

  const admitted = new ChatJournalStore(database).readAfter(OPERATION_ID, 0, 10).find(({ event }) => event.kind === 'model_admitted');
  assert.ok(admitted && admitted.event.kind === 'model_admitted');
  assert.equal(admitted.event.modelPreset.DraftMaxRows, 12);
});