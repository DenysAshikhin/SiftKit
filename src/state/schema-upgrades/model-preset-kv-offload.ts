import { isKvOffloadEnvironmentKey } from '@siftkit/contracts';
import { z } from '../../lib/zod.ts';
import { parseJsonObjectText, parseJsonText } from '../../lib/json.ts';
import { readModelCapabilities } from '../../inference-presets/model-profile-inspector.ts';
import type { RuntimeDatabase } from '../database-handle.ts';
import { addMissingModelPresetFields } from './stored-model-presets.ts';

const ConfigRow = z.object({ server_model_presets_json: z.string(), server_exl3_json: z.string() });
const StoredPresets = z.array(z.looseObject({
  ModelPath: z.string().nullish(), ExternalServerEnabled: z.boolean().optional(), KvOffloadLayers: z.number().int().nonnegative().optional(),
}));
const LegacyLimit = z.string().regex(/^(?:-1|\d+)$/u).transform(Number).pipe(z.number().int());

function migrateEngineLimit(database: RuntimeDatabase, row: z.infer<typeof ConfigRow>): void {
  const engine = parseJsonObjectText(row.server_exl3_json);
  const env = z.record(z.string(), z.string()).parse(engine.Environment ?? {});
  const legacy = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (!isKvOffloadEnvironmentKey(key)) continue;
    const name = key.toUpperCase();
    if (legacy.has(name)) throw new Error(`Duplicate EXL3 environment key ${name}`);
    legacy.set(name, value.trim());
    delete env[key];
  }
  if (!legacy.size) return;
  const layers = legacy.get('EXL3_SPARSE_KV_SYSMEM_LAYERS');
  const all = z.enum(['0', '1']).optional().parse(legacy.get('EXL3_SPARSE_KV_SYSMEM'));
  const limit = layers ? LegacyLimit.parse(layers) : all === '1' ? -1 : 0;
  const presets = parseJsonText(row.server_model_presets_json, StoredPresets);
  for (const preset of presets) {
    if (!limit || preset.ExternalServerEnabled || !preset.ModelPath || preset.KvOffloadLayers !== undefined) continue;
    // A missing configured directory must roll back the upgrade before the global cap is removed.
    const { offloadableKvLayers } = readModelCapabilities(preset.ModelPath);
    preset.KvOffloadLayers = limit === -1 ? offloadableKvLayers : Math.min(limit, offloadableKvLayers);
  }
  database.prepare('UPDATE app_config SET server_model_presets_json = ?, server_exl3_json = ? WHERE id = 1')
    .run(JSON.stringify(presets), JSON.stringify({ ...engine, Environment: env }));
}

/** Schema 106 -> 107. Move the engine-wide limit onto each managed model that can use it. */
export function upgradeModelPresetKvOffload(database: RuntimeDatabase): void {
  const row = ConfigRow.optional().parse(database.prepare('SELECT server_model_presets_json, server_exl3_json FROM app_config WHERE id = 1').get());
  if (row) migrateEngineLimit(database, row);
  addMissingModelPresetFields(database, { KvOffloadLayers: 0 });
}
