import type { RuntimeDatabase } from '../database-handle.ts';
import { addMissingModelPresetFields } from './stored-model-presets.ts';

/** Schema 103 -> 104: model presets gain `ToolFormat`; presets stored without one let Tabby detect the format (auto). */
export function upgradeModelPresetToolFormat(database: RuntimeDatabase): void {
  addMissingModelPresetFields(database, { ToolFormat: 'auto' });
}
