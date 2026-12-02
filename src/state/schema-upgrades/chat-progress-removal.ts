import { z } from '../../lib/zod.ts';
import { buildChatJournalEventId } from '../chat-journal-schema.ts';
import type { RuntimeDatabase } from '../database-handle.ts';

const RunIdRowsSchema = z.array(z.object({ operation_id: z.string() }));
const RunRowSchema = z.object({ latest_sequence: z.number().int(), projected_sequence: z.number().int() });
const EventRowsSchema = z.array(z.object({ sequence: z.number().int(), event_id: z.string(), raw: z.number().int() }));
/** A raw-progress journal row, in either shape it was ever written in. */
const IS_RAW_PROGRESS = "kind = 'display' AND json_extract(body_json, '$.event.kind') = 'progress'";

/**
 * 102 -> 103. Raw model output (tool-call markup included) was journalled as `progress` display events
 * and shown as `assistant_progress` rows; both are removed. Journals must stay gap-free, so each affected
 * run is renumbered; sequence-derived event ids follow their row. A journal that already has a gap aborts.
 */
export function upgradeRemoveChatProgress(database: RuntimeDatabase): void {
  // Runs that lose a display row re-project from their journal on next load.
  database.prepare(`UPDATE chat_runs SET projected_digest = NULL
    WHERE operation_id IN (SELECT source_run_id FROM chat_messages WHERE kind = 'assistant_progress')`).run();
  database.prepare("DELETE FROM chat_messages WHERE kind = 'assistant_progress'").run();
  const runs = RunIdRowsSchema.parse(database.prepare(`
    SELECT operation_id FROM chat_runs r
    WHERE EXISTS (SELECT 1 FROM chat_run_events WHERE operation_id = r.operation_id AND ${IS_RAW_PROGRESS})
  `).all());
  const readRun = database.prepare('SELECT latest_sequence, projected_sequence FROM chat_runs WHERE operation_id = ?');
  const readEvents = database.prepare(`SELECT sequence, event_id, (${IS_RAW_PROGRESS}) AS raw FROM chat_run_events WHERE operation_id = ? ORDER BY sequence`);
  const deleteEvent = database.prepare('DELETE FROM chat_run_events WHERE operation_id = ? AND sequence = ?');
  const moveEvent = database.prepare('UPDATE chat_run_events SET sequence = ?, event_id = ? WHERE operation_id = ? AND sequence = ?');
  const updateRun = database.prepare('UPDATE chat_runs SET latest_sequence = ?, projected_sequence = ? WHERE operation_id = ?');
  for (const { operation_id: operationId } of runs) {
    const run = RunRowSchema.parse(readRun.get(operationId));
    const events = EventRowsSchema.parse(readEvents.all(operationId));
    if (events.some((row, index) => row.sequence !== index + 1) || events.length !== run.latest_sequence) {
      throw new Error(`Chat journal for run ${operationId} has a sequence gap; raw progress cannot be removed.`);
    }
    let next = 0;
    let projected = 0;
    // Ascending order keeps every renumbered (sequence, event_id) pair free when it is written.
    for (const row of events) {
      if (row.raw === 1) { deleteEvent.run(operationId, row.sequence); continue; }
      next += 1;
      if (row.sequence <= run.projected_sequence) projected = next;
      if (next === row.sequence) continue;
      const eventId = row.event_id === buildChatJournalEventId(operationId, row.sequence) ? buildChatJournalEventId(operationId, next) : row.event_id;
      moveEvent.run(next, eventId, operationId, row.sequence);
    }
    updateRun.run(next, projected, operationId);
  }
}
