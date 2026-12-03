import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import { digestStableJson } from '../src/lib/json-digest.ts';
import { JsonObjectSchema } from '../src/lib/json-types.ts';
import { ChatJournalStore } from '../src/state/chat-journal.ts';
import { getChatSessionPath, readChatSessionFromPath, saveChatSessionMetadata } from '../src/state/chat-sessions.ts';
import { closeAllRuntimeDatabases, CURRENT_SCHEMA_VERSION, getRuntimeDatabase, getSchemaVersion } from '../src/state/runtime-db.ts';
import { beginRepoAgentTestRun } from './helpers/chat-run-recorder.ts';

/** A schema-104 database: no session column, and a recorded run whose settings never named an effort. */
function seedSchema104() {
  const { root, database, recorder } = beginRepoAgentTestRun('chat-reasoning-effort-schema-');
  const row = z.object({ body_json: z.string() }).parse(database.prepare('SELECT body_json FROM chat_run_events WHERE operation_id = ? AND sequence = 1').get(recorder.operationId));
  const body = JsonObjectSchema.parse(JSON.parse(row.body_json));
  const settings = JsonObjectSchema.parse(body.settings);
  delete settings.reasoningEffortOverride;
  body.settings = settings;
  database.prepare('UPDATE chat_runs SET effective_settings_json = ? WHERE operation_id = ?').run(JSON.stringify(settings), recorder.operationId);
  database.prepare('UPDATE chat_run_events SET body_json = ?, payload_digest = ? WHERE operation_id = ? AND sequence = 1')
    .run(JSON.stringify(body), digestStableJson(body), recorder.operationId);
  database.exec('ALTER TABLE chat_sessions DROP COLUMN reasoning_effort_override; UPDATE runtime_schema SET version = 104 WHERE id = 1');
  closeAllRuntimeDatabases();
  return { root, path: join(root, 'runtime.sqlite'), operationId: recorder.operationId };
}

test('schema 104 gives sessions and recorded runs an inherited reasoning effort, keeping journal identity and a later explicit choice', (t) => {
  t.after(closeAllRuntimeDatabases);
  const seeded = seedSchema104();

  const database = getRuntimeDatabase(seeded.path);
  assert.equal(CURRENT_SCHEMA_VERSION, 105);
  assert.equal(getSchemaVersion(database), CURRENT_SCHEMA_VERSION);
  const store = new ChatJournalStore(database);
  assert.equal(store.readRun(seeded.operationId)?.settings?.reasoningEffortOverride, null);
  const [event] = Array.from(store.readAll(seeded.operationId));
  assert.ok(event && event.event.kind === 'run_started');
  assert.equal(event.event.settings.reasoningEffortOverride, null);
  assert.equal(event.sequence, 1);

  const loaded = readChatSessionFromPath(getChatSessionPath(seeded.root, 'session'));
  assert.ok(loaded);
  assert.equal(loaded.reasoningEffortOverride, null);
  saveChatSessionMetadata(seeded.root, { ...loaded, reasoningEffortOverride: 'xhigh' });
  closeAllRuntimeDatabases();
  assert.equal(readChatSessionFromPath(getChatSessionPath(seeded.root, 'session'))?.reasoningEffortOverride, 'xhigh');
});
