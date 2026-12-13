import { parseJsonObjectText } from '../../lib/json.ts';
import { JsonValueSchema } from '../../lib/json-types.ts';
import { z } from '../../lib/zod.ts';
import type { RuntimeDatabase } from '../database-handle.ts';

const AttemptRowsSchema = z.array(z.object({ child_run_id: z.string(), attempt_json: z.string() }));
const Stored107AttemptSchema = z.object({
  work: z.object({ instruction: z.string().min(1) }).catchall(JsonValueSchema),
}).catchall(JsonValueSchema);

/** Schema 107 -> 108: dispatch assignments come from the plan; archive old freeform detail outside work. */
export function upgradeOrchestratorDispatch(database: RuntimeDatabase): void {
  const update = database.prepare('UPDATE orchestrator_attempts SET attempt_json = ? WHERE child_run_id = ?');
  for (const row of AttemptRowsSchema.parse(database.prepare('SELECT child_run_id, attempt_json FROM orchestrator_attempts').all())) {
    const parsed = Stored107AttemptSchema.safeParse(parseJsonObjectText(row.attempt_json));
    if (!parsed.success) throw new Error(`Orchestrator attempt ${row.child_run_id} has an unreadable dispatch assignment: ${parsed.error.message}`);
    const { instruction, ...work } = parsed.data.work;
    update.run(JSON.stringify({ ...parsed.data, archivedInstruction: instruction, work }), row.child_run_id);
  }
}
