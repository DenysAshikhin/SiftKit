import type { RuntimeDatabase } from '../database-handle.ts';
import { addMissingModelPresetFields } from './stored-model-presets.ts';

export function upgradeModelPresetProjection(database: RuntimeDatabase): void {
  addMissingModelPresetFields(database, { ProjectionStrength: 0.05 });
}

function hasColumn(database: RuntimeDatabase, name: string): boolean {
  return database.prepare("SELECT 1 FROM pragma_table_info('chat_sessions') WHERE name = ?").get(name) !== undefined;
}

export function upgradeChatProjection(database: RuntimeDatabase): void {
  if (!hasColumn(database, 'projection_enabled')) {
    database.exec('ALTER TABLE chat_sessions ADD COLUMN projection_enabled INTEGER NOT NULL DEFAULT 0 CHECK (projection_enabled IN (0, 1))');
  }
}

export function upgradeChatProjectionStrength(database: RuntimeDatabase): void {
  if (!hasColumn(database, 'projection_strength_override')) {
    database.exec(`ALTER TABLE chat_sessions ADD COLUMN projection_strength_override REAL
      CHECK (projection_strength_override > 0 AND projection_strength_override <= 1)`);
  }
}
