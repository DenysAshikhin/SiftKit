import type { RuntimeDatabase } from '../database-handle.ts';
import { z } from '../../lib/zod.ts';
import { addMissingModelPresetFields } from './stored-model-presets.ts';

export function upgradeModelPresetProjection(database: RuntimeDatabase): void {
  addMissingModelPresetFields(database, { ProjectionStrength: 0.05 });
}

export function upgradeChatProjection(database: RuntimeDatabase): void {
  const columns = z.array(z.object({ name: z.string() })).parse(
    database.prepare("SELECT name FROM pragma_table_info('chat_sessions')").all(),
  );
  if (!columns.some(column => column.name === 'projection_enabled')) {
    database.exec('ALTER TABLE chat_sessions ADD COLUMN projection_enabled INTEGER NOT NULL DEFAULT 0 CHECK (projection_enabled IN (0, 1))');
  }
}
