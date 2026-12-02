import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { z } from '../src/lib/zod.ts';
import { type JsonValue } from '../src/lib/json-types.ts';
import { digestStableJson } from '../src/lib/json-digest.ts';
import { ChatJournalStore } from '../src/state/chat-journal.ts';
import { CHAT_JOURNAL_EVENT_VERSION } from '../src/state/chat-journal-schema.ts';
import { closeAllRuntimeDatabases, CURRENT_SCHEMA_VERSION, getRuntimeDatabase, getSchemaVersion } from '../src/state/runtime-db.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';
import { withRuntimeDatabaseConnection } from './helpers/runtime-database-probe.ts';

const AT = '2026-12-01T21:54:59.948Z';
const WITH_PROGRESS = '48f6ad05-7adf-408a-b570-a821dfcdc83e';
const WITHOUT_PROGRESS = '9264c39d-3e56-44d3-b61b-0b66f2474ac6';

const THINKING = { kind: 'display', event: { kind: 'thinking', delta: { turn: 1, offset: 0, text: 'Looking.' } } };
/** The whole-text shape builds before schema 74 wrote; it goes the same way as the delta shape. */
const RAW_TURN_1 = { kind: 'display', event: { kind: 'progress', progress: { turn: 1, text: '<tool_call>\n<function=ls>', elapsedMs: 7 } } };
const RAW_TURN_1_MORE = { kind: 'display', event: { kind: 'progress', delta: { turn: 1, offset: 26, text: '\n</function>' } } };
const NARRATION = { kind: 'display', event: { kind: 'narration', delta: { turn: 2, offset: 0, text: 'Checking.' } } };
const STOP = { kind: 'stop_requested', requestedAtUtc: AT };
const RAW_TURN_2 = { kind: 'display', event: { kind: 'progress', delta: { turn: 2, offset: 0, text: '<tool_call>\n<function=ask_user>' } } };

type Event = { sequence: number; eventId: string; body: JsonValue };
const RunRowSchema = z.object({ latest_sequence: z.number(), projected_sequence: z.number(), projected_digest: z.string().nullable() });
const SEEDED_DIGEST = 'seeded-projection-digest';
const EventRowsSchema = z.array(z.object({ sequence: z.number(), event_id: z.string(), body_json: z.string() }));
const MessageRowsSchema = z.array(z.object({ id: z.string(), kind: z.string() }));

function seedMarker102(prefix: string, runs: { operationId: string; events: Event[]; projectedSequence: number }[]): string {
  const dbPath = path.join(createManagedTempDir(prefix), 'runtime.sqlite');
  const database = getRuntimeDatabase(dbPath);
  database.exec(`INSERT INTO chat_sessions (id, title, model_preset_id, model_preset_json, thinking_enabled, web_search_enabled, preset_id, mode, plan_repo_root, created_at_utc, updated_at_utc)
    VALUES ('s1', 'Session', 'preset-a', '{}', 1, 0, 'repo-search', 'repo-search', 'C:/repo', '${AT}', '${AT}')`);
  const insertRun = database.prepare(`INSERT INTO chat_runs (operation_id, session_id, record_kind, operation_kind, run_order, owner_epoch, created_at_utc, updated_at_utc, terminal_cause, latest_sequence, projected_sequence, projected_digest)
    VALUES (?, 's1', 'execution', 'repo-search', ?, 'owner:1', '${AT}', '${AT}', 'execution_failure', ?, ?, '${SEEDED_DIGEST}')`);
  const insertEvent = database.prepare(`INSERT INTO chat_run_events (operation_id, sequence, event_id, version, recorded_at_utc, kind, body_json, payload_digest)
    VALUES (?, ?, ?, ${String(CHAT_JOURNAL_EVENT_VERSION)}, '${AT}', ?, ?, ?)`);
  for (const [index, run] of runs.entries()) {
    insertRun.run(run.operationId, index + 1, run.events.at(-1)?.sequence ?? 0, run.projectedSequence);
    for (const event of run.events) {
      const kind = z.object({ kind: z.string() }).parse(event.body).kind;
      insertEvent.run(run.operationId, event.sequence, event.eventId, kind, JSON.stringify(event.body), digestStableJson(event.body));
    }
  }
  const insertMessage = database.prepare(`INSERT INTO chat_messages (session_id, id, role, kind, content, input_tokens_estimate, output_tokens_estimate,
    thinking_tokens, input_tokens_estimated, output_tokens_estimated, thinking_tokens_estimated, created_at_utc, source_run_id, compressed_into_summary, position)
    VALUES ('s1', ?, 'assistant', ?, ?, 0, 0, 0, 0, 0, 0, '${AT}', '${WITH_PROGRESS}', 0, ?)`);
  insertMessage.run(`stopped-${WITH_PROGRESS}-thinking-1`, 'assistant_thinking', 'Looking.', 0);
  insertMessage.run(`stopped-${WITH_PROGRESS}-progress`, 'assistant_progress', '<tool_call>\n<function=ask_user>', 1);
  database.exec('UPDATE runtime_schema SET version = 102 WHERE id = 1');
  closeAllRuntimeDatabases();
  return dbPath;
}

function event(operationId: string, sequence: number, body: JsonValue, eventId = `${operationId}:${String(sequence)}`): Event {
  return { sequence, eventId, body };
}

test('the marker-102 upgrade removes raw progress rows and events, renumbers each journal without gaps, and reports 103', () => {
  const dbPath = seedMarker102('siftkit-runtime-schema-upgrade-102-progress-', [
    { operationId: WITH_PROGRESS, projectedSequence: 4, events: [
      event(WITH_PROGRESS, 1, THINKING), event(WITH_PROGRESS, 2, RAW_TURN_1), event(WITH_PROGRESS, 3, RAW_TURN_1_MORE),
      event(WITH_PROGRESS, 4, NARRATION), event(WITH_PROGRESS, 5, STOP, 'stop:requested'), event(WITH_PROGRESS, 6, RAW_TURN_2),
    ] },
    { operationId: WITHOUT_PROGRESS, projectedSequence: 2, events: [event(WITHOUT_PROGRESS, 1, THINKING), event(WITHOUT_PROGRESS, 2, STOP)] },
  ]);
  try {
    const database = getRuntimeDatabase(dbPath);
    assert.equal(CURRENT_SCHEMA_VERSION, 103);
    assert.equal(getSchemaVersion(database), 103);
    const store = new ChatJournalStore(database);
    assert.deepEqual([...store.readAll(WITH_PROGRESS)].map(envelope => [envelope.sequence, envelope.eventId, envelope.event]), [
      [1, `${WITH_PROGRESS}:1`, THINKING], [2, `${WITH_PROGRESS}:2`, NARRATION], [3, 'stop:requested', STOP],
    ]);
    // The run whose display rows lost a progress row must re-project; the untouched run keeps its checkpoint.
    const readRun = database.prepare('SELECT latest_sequence, projected_sequence, projected_digest FROM chat_runs WHERE operation_id = ?');
    assert.deepEqual(RunRowSchema.parse(readRun.get(WITH_PROGRESS)), { latest_sequence: 3, projected_sequence: 2, projected_digest: null });
    assert.deepEqual([...store.readAll(WITHOUT_PROGRESS)].map(envelope => [envelope.sequence, envelope.event]), [[1, THINKING], [2, STOP]]);
    assert.deepEqual(RunRowSchema.parse(readRun.get(WITHOUT_PROGRESS)), { latest_sequence: 2, projected_sequence: 2, projected_digest: SEEDED_DIGEST });
    assert.deepEqual(MessageRowsSchema.parse(database.prepare('SELECT id, kind FROM chat_messages ORDER BY position').all()),
      [{ id: `stopped-${WITH_PROGRESS}-thinking-1`, kind: 'assistant_thinking' }]);
  } finally {
    closeAllRuntimeDatabases();
  }
});

test('a journal with a sequence gap rolls the marker-102 upgrade back without touching any row', () => {
  const dbPath = seedMarker102('siftkit-runtime-schema-upgrade-102-gap-', [
    { operationId: WITH_PROGRESS, projectedSequence: 3, events: [event(WITH_PROGRESS, 1, THINKING), event(WITH_PROGRESS, 3, RAW_TURN_1)] },
  ]);
  try {
    assert.throws(() => getRuntimeDatabase(dbPath), /sequence gap/u);
    withRuntimeDatabaseConnection(dbPath, (raw) => {
      assert.equal(z.object({ version: z.number() }).parse(raw.prepare('SELECT version FROM runtime_schema WHERE id = 1').get()).version, 102);
      assert.deepEqual(EventRowsSchema.parse(raw.prepare('SELECT sequence, event_id, body_json FROM chat_run_events ORDER BY sequence').all()).map(row => row.sequence), [1, 3]);
      assert.equal(MessageRowsSchema.parse(raw.prepare('SELECT id, kind FROM chat_messages').all()).length, 2);
    });
  } finally {
    closeAllRuntimeDatabases();
  }
});
