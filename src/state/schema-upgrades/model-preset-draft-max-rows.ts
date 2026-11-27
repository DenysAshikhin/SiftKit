import type { RuntimeDatabase } from '../database-handle.ts';
import { addMissingModelPresetFields } from './stored-model-presets.ts';

/** Schema 101 -> 102: model presets gain `DraftMaxRows`; presets stored without one had no draft row ceiling (0). */
export function upgradeModelPresetDraftMaxRows(database: RuntimeDatabase): void {
  addMissingModelPresetFields(database, { DraftMaxRows: 0 });
}