import { ChatRunEffectiveSettingsSchema } from '@siftkit/contracts';

import { JsonObjectSchema } from '../../lib/json-types.ts';
import { parseJsonValueText } from '../../lib/json.ts';
import { z } from '../../lib/zod.ts';
import { ChatRunStartedEventSchema } from '../chat-journal-schema.ts';
import type { RuntimeDatabase } from '../database-handle.ts';
import { readJournalEvents, replaceJournalEventBody } from './journal-event-bodies.ts';

const HistoricSettingsSchema = ChatRunEffectiveSettingsSchema.partial({ reasoningEffortOverride: true });
const HistoricStartedSchema = ChatRunStartedEventSchema.extend({ settings: HistoricSettingsSchema });
const SettingsRowsSchema = z.array(z.object({ operation_id: z.string(), effective_settings_json: z.string() }));
const ColumnNameRowsSchema = z.array(z.object({ name: z.string() }));

/** Schema 104 -> 105: sessions and recorded runs gain an explicit inherited (null) reasoning effort; journal hashes keep their integrity. */
export function upgradeChatReasoningEffort(database: RuntimeDatabase): void {
  const columns = ColumnNameRowsSchema.parse(database.prepare('SELECT name FROM pragma_table_info(?)').all('chat_sessions')).map((row) => row.name);
  if (!columns.includes('reasoning_effort_override')) database.exec('ALTER TABLE chat_sessions ADD COLUMN reasoning_effort_override TEXT');
  const runs = SettingsRowsSchema.parse(database.prepare('SELECT operation_id, effective_settings_json FROM chat_runs WHERE effective_settings_json IS NOT NULL').all());
  for (const run of runs) {
    const settings = HistoricSettingsSchema.parse(parseJsonValueText(run.effective_settings_json));
    if (settings.reasoningEffortOverride !== undefined) continue;
    database.prepare('UPDATE chat_runs SET effective_settings_json = ? WHERE operation_id = ?')
      .run(JSON.stringify({ ...settings, reasoningEffortOverride: null }), run.operation_id);
  }
  for (const stored of readJournalEvents(database, 'run_started')) {
    const event = HistoricStartedSchema.parse(stored.body);
    if (event.settings.reasoningEffortOverride !== undefined) continue;
    replaceJournalEventBody(database, stored, JsonObjectSchema.parse({ ...event, settings: { ...event.settings, reasoningEffortOverride: null } }));
  }
}
