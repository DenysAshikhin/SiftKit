import { z } from '../lib/zod.ts';
import { normalizeWindowsPath as normalizeWindowsPathShared } from '../lib/paths.ts';
import { JsonValueSchema, type JsonValue, type OptionalJsonValue } from '../lib/json-types.ts';
import { parseJsonValueText } from '../lib/json.ts';
import {
  getDefaultOperationModeAllowedTools,
  normalizeOperationModeAllowedTools,
} from '../presets.ts';
import { PresetCatalog } from '../preset-catalog.ts';
import { toError } from '../lib/errors.ts';
import { PersistedConfigInvalidError } from '../config/errors.ts';
import { getDefaultConfigObject } from '../config/defaults.ts';
import { getActiveModelPreset, managesManagedEngineLifecycle } from '../config/getters.ts';
import {
  getFinitePositiveInteger,
  getManagedStartupTimeoutMs,
  getNullableTrimmedString,
  getRuntimeEngine,
  mergeConfig,
  normalizeAssistantConfig,
  normalizeConfigObject,
  normalizeGmailConfig,
  normalizeModelRuntimePresetArray,
  normalizeWebSearchConfig,
} from '../config/normalization.ts';
import type {
  ModelRuntimePreset,
  SiftConfig,
} from '../config/types.ts';
import { getRuntimeDatabase, type RuntimeDatabase } from '../state/runtime-db.ts';
import { LOCAL_OWNER_ID } from '../assistant/storage/schema.ts';
import { readRuntimeLaunchSnapshot, type RuntimeLaunchSnapshot } from './runtime-launch-snapshot.ts';

export function getDefaultConfig(): SiftConfig {
  return getDefaultConfigObject();
}

export function normalizeWindowsPath(value: OptionalJsonValue): string {
  return normalizeWindowsPathShared(String(value || ''));
}

export function normalizeConfig(input: JsonValue): SiftConfig {
  return normalizeConfigObject(input);
}

const AppConfigRowSchema = z.object({
  version: z.string(),
  policy_mode: z.string(),
  raw_log_retention: z.number(),
  expand_reads: z.number(),
  prompt_prefix: z.string().nullable(),
  runtime_model: z.string().nullable(),
  thresholds_min_characters_for_summary: z.number(),
  thresholds_min_lines_for_summary: z.number(),
  interactive_enabled: z.number(),
  interactive_wrapped_commands_json: z.string(),
  interactive_idle_timeout_ms: z.number(),
  interactive_max_transcript_characters: z.number(),
  interactive_transcript_retention: z.number(),
  server_model_presets_json: z.string(),
  server_model_active_preset_id: z.string().nullable(),
  server_external_server_enabled: z.number(),
  inference_json: z.string(),
  server_exl3_json: z.string(),
  operation_mode_allowed_tools_json: z.string(),
  presets_json: z.string(),
  web_search_json: z.string(),
  assistant_json: z.string(),
  gmail_json: z.string(),
});

type AppConfigRow = z.infer<typeof AppConfigRowSchema>;

function parseJsonArray(text: OptionalJsonValue): string[] {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }
  try {
    const parsed = parseJsonValueText(text);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim());
  } catch {
    return [];
  }
}

function parseOperationModeAllowedTools(text: OptionalJsonValue): ReturnType<typeof normalizeOperationModeAllowedTools> {
  if (typeof text !== 'string' || !text.trim()) {
    return getDefaultOperationModeAllowedTools();
  }
  try {
    return normalizeOperationModeAllowedTools(parseJsonValueText(text));
  } catch {
    return getDefaultOperationModeAllowedTools();
  }
}

/**
 * Never swallows: a stored preset list that is malformed or carries a removed field must surface as
 * PersistedConfigInvalidError, not quietly reset every preset to defaults.
 */
function parseModelRuntimePresetArray(text: OptionalJsonValue): ModelRuntimePreset[] {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }
  const parsed = parseJsonValueText(text);
  if (Array.isArray(parsed) && parsed.length === 0) {
    return getDefaultConfigObject().Server.ModelPresets.Presets;
  }
  return normalizeModelRuntimePresetArray(parsed, {});
}

function normalizeConfigToRow(config: SiftConfig): AppConfigRow {
  const normalized = normalizeConfig(JsonValueSchema.parse(config));
  const thresholds = normalized.Thresholds;
  const interactive = normalized.Interactive;
  const modelPresets = normalized.Server.ModelPresets;
  const activePreset = getActiveModelPreset(normalized);

  return {
    version: String(normalized.Version || '0.1.0'),
    policy_mode: String(normalized.PolicyMode || 'conservative'),
    raw_log_retention: normalized.RawLogRetention === false ? 0 : 1,
    expand_reads: normalized.ExpandReads === false ? 0 : 1,
    prompt_prefix: typeof normalized.PromptPrefix === 'string' ? normalized.PromptPrefix : null,
    runtime_model: activePreset.Model,
    thresholds_min_characters_for_summary: getFinitePositiveInteger(thresholds.MinCharactersForSummary, 500),
    thresholds_min_lines_for_summary: getFinitePositiveInteger(thresholds.MinLinesForSummary, 16),
    interactive_enabled: interactive.Enabled === false ? 0 : 1,
    interactive_wrapped_commands_json: JSON.stringify(
      Array.isArray(interactive.WrappedCommands) ? interactive.WrappedCommands : ['git', 'less', 'vim', 'sqlite3']
    ),
    interactive_idle_timeout_ms: getFinitePositiveInteger(interactive.IdleTimeoutMs, 900000),
    interactive_max_transcript_characters: getFinitePositiveInteger(interactive.MaxTranscriptCharacters, 60000),
    interactive_transcript_retention: interactive.TranscriptRetention === false ? 0 : 1,
    server_external_server_enabled: activePreset.ExternalServerEnabled === true ? 1 : 0,
    server_model_presets_json: JSON.stringify(
      modelPresets.Presets,
    ),
    server_model_active_preset_id: getNullableTrimmedString(modelPresets.ActivePresetId),
    inference_json: JSON.stringify(normalized.Inference),
    server_exl3_json: JSON.stringify(normalized.Server.Engines.Exl3),
    operation_mode_allowed_tools_json: JSON.stringify(
      normalizeOperationModeAllowedTools(normalized.OperationModeAllowedTools)
    ),
    presets_json: JSON.stringify(PresetCatalog.fromPresets(normalized.Presets).list()),
    web_search_json: JSON.stringify(normalizeWebSearchConfig(normalized.WebSearch)),
    assistant_json: JSON.stringify(normalizeAssistantConfig(normalized.Assistant)),
    gmail_json: JSON.stringify(normalizeGmailConfig(normalized.Gmail)),
  };
}

function rowToConfig(row: AppConfigRow): SiftConfig {
  return normalizeConfig({
    Version: row.version,
    PolicyMode: row.policy_mode,
    RawLogRetention: row.raw_log_retention === 1,
    ExpandReads: row.expand_reads !== 0,
    PromptPrefix: row.prompt_prefix,
    Runtime: {
      Engine: {},
    },
    Thresholds: {
      MinCharactersForSummary: row.thresholds_min_characters_for_summary,
      MinLinesForSummary: row.thresholds_min_lines_for_summary,
    },
    Interactive: {
      Enabled: row.interactive_enabled === 1,
      WrappedCommands: parseJsonArray(row.interactive_wrapped_commands_json),
      IdleTimeoutMs: row.interactive_idle_timeout_ms,
      MaxTranscriptCharacters: row.interactive_max_transcript_characters,
      TranscriptRetention: row.interactive_transcript_retention === 1,
    },
    Server: {
      ModelPresets: {
        Presets: parseModelRuntimePresetArray(row.server_model_presets_json),
        ActivePresetId: row.server_model_active_preset_id,
      },
      Engines: { Exl3: parseJsonValueText(row.server_exl3_json) },
    },
    Inference: parseJsonValueText(row.inference_json),
    OperationModeAllowedTools: parseOperationModeAllowedTools(row.operation_mode_allowed_tools_json),
    Presets: PresetCatalog.parse(parseJsonValueText(row.presets_json)).list(),
    WebSearch: parseStoredWebSearchConfig(row.web_search_json),
    Assistant: parseStoredConfigSection(row.assistant_json, normalizeAssistantConfig),
    Gmail: parseStoredConfigSection(row.gmail_json, normalizeGmailConfig),
  });
}

function parseStoredWebSearchConfig(text: OptionalJsonValue): ReturnType<typeof normalizeWebSearchConfig> {
  if (typeof text !== 'string' || !text.trim()) {
    return normalizeWebSearchConfig({});
  }
  return normalizeWebSearchConfig(parseJsonValueText(text));
}

/** Reads one stored config section: absent or unparseable text falls back to the section defaults. */
function parseStoredConfigSection<Value>(text: OptionalJsonValue, normalize: (value: JsonValue) => Value): Value {
  if (typeof text !== 'string' || !text.trim()) {
    return normalize({});
  }
  try {
    return normalize(parseJsonValueText(text));
  } catch {
    return normalize({});
  }
}

function readConfigRowFrom(database: RuntimeDatabase): AppConfigRow | null {
  const row = database.prepare(`
    SELECT
      version,
      policy_mode,
      raw_log_retention,
      expand_reads,
      prompt_prefix,
      runtime_model,
      thresholds_min_characters_for_summary,
      thresholds_min_lines_for_summary,
      interactive_enabled,
      interactive_wrapped_commands_json,
      interactive_idle_timeout_ms,
      interactive_max_transcript_characters,
      interactive_transcript_retention,
      server_model_presets_json,
      server_model_active_preset_id,
      server_external_server_enabled,
      inference_json,
      server_exl3_json,
      operation_mode_allowed_tools_json,
      presets_json,
      web_search_json
      , assistant_json
      , gmail_json
    FROM app_config
    WHERE id = 1
  `).get();
  return row == null ? null : AppConfigRowSchema.parse(row);
}

function readConfigRow(databasePath: string): AppConfigRow | null {
  return readConfigRowFrom(getRuntimeDatabase(databasePath));
}

function writeConfigRow(databasePath: string, row: AppConfigRow): void {
  const database = getRuntimeDatabase(databasePath);
  const columns = [
    'id',
    'version',
    'policy_mode',
    'raw_log_retention',
    'expand_reads',
    'prompt_prefix',
    'runtime_model',
    'thresholds_min_characters_for_summary',
    'thresholds_min_lines_for_summary',
    'interactive_enabled',
    'interactive_wrapped_commands_json',
    'interactive_idle_timeout_ms',
    'interactive_max_transcript_characters',
    'interactive_transcript_retention',
    'server_model_presets_json',
    'server_model_active_preset_id',
    'server_external_server_enabled',
    'inference_json',
    'server_exl3_json',
    'operation_mode_allowed_tools_json',
    'presets_json',
    'web_search_json',
    'assistant_json',
    'gmail_json',
    'updated_at_utc',
  ];
  const values = columns.map((column) => (column === 'id' ? '1' : `@${column}`));
  const assignments = columns
    .filter((column) => column !== 'id')
    .map((column) => `${column} = excluded.${column}`);
  const write = database.transaction(() => {
    database.prepare(`
    INSERT INTO app_config (
      ${columns.join(',\n      ')}
    ) VALUES (
      ${values.join(',\n      ')}
    )
    ON CONFLICT(id) DO UPDATE SET
      ${assignments.join(',\n      ')}
    `).run({
      ...row,
      updated_at_utc: new Date().toISOString(),
    });
    const assistant = parseStoredConfigSection(row.assistant_json, normalizeAssistantConfig);
    database.prepare(`
      UPDATE assistant_owners
      SET display_name = ?, updated_at_utc = ?
      WHERE id = ?
    `).run(assistant.Owner.DisplayName, new Date().toISOString(), LOCAL_OWNER_ID);
  });
  write();
}

function readPersistedConfig(configPath: string): SiftConfig | null {
  try {
    const row = readConfigRow(configPath);
    return row === null ? null : rowToConfig(row);
  } catch (error) {
    throw new PersistedConfigInvalidError(configPath, toError(error));
  }
}

function createAndPersistDefaultConfig(configPath: string): SiftConfig {
  const fallback = normalizeConfig(JsonValueSchema.parse(getDefaultConfigObject()));
  writeConfigRow(configPath, normalizeConfigToRow(fallback));
  return fallback;
}

export function readConfig(configPath: string): SiftConfig {
  const config = readPersistedConfig(configPath) ?? createAndPersistDefaultConfig(configPath);
  // The launch snapshot pins the values the managed server was actually
  // started with (which can diverge from the active preset if the user edits
  // the preset afterwards). Before any launch there is no snapshot, so the
  // active preset is the best available source for the runtime config.
  const snapshot = readRuntimeLaunchSnapshot(configPath) ?? buildRuntimeLaunchSnapshot(config);
  config.Runtime.Engine = snapshot.Engine;
  return config;
}

/**
 * Builds the runtime launch snapshot (resolved `Model` + `Runtime.Engine`) from the
 * active preset. Written verbatim to `runtime_metadata` when the managed engine boots;
 * also used as the runtime fallback before any launch has happened. The engine's launch
 * values live on the preset itself, so the runtime record carries only the model id.
 */
export function buildRuntimeLaunchSnapshot(config: SiftConfig): RuntimeLaunchSnapshot {
  return { Model: getNullableTrimmedString(getActiveModelPreset(config).Model), Engine: {} };
}

export function writeConfig(configPath: string, config: SiftConfig): void {
  if (config.Assistant.Owner.Id !== LOCAL_OWNER_ID) {
    throw new Error(`Assistant.Owner.Id must remain ${LOCAL_OWNER_ID}.`);
  }
  writeConfigRow(configPath, normalizeConfigToRow(config));
}

// Preserve newer selection or profile edits when an asynchronous transition finishes.
function selectionUnchanged(row: AppConfigRow, expected: SiftConfig, presetId: string): boolean {
  if (row.server_model_active_preset_id !== getNullableTrimmedString(expected.Server.ModelPresets.ActivePresetId)) return false;
  const expectedRecord = expected.Server.ModelPresets.Presets.find((preset) => preset.id === presetId);
  if (expectedRecord === undefined) return false;
  const latestRecord = parseModelRuntimePresetArray(row.server_model_presets_json)
    .find((preset) => preset.id === presetId);
  return latestRecord !== undefined && JSON.stringify(latestRecord) === JSON.stringify(expectedRecord);
}

function updateActiveSelection(database: RuntimeDatabase, selection: ModelRuntimePreset): void {
  database.prepare(`
    UPDATE app_config
    SET server_model_active_preset_id = ?, runtime_model = ?, server_external_server_enabled = ?, updated_at_utc = ?
    WHERE id = 1
  `).run(selection.id, selection.Model, selection.ExternalServerEnabled ? 1 : 0, new Date().toISOString());
}

// Compare and update the selection in one transaction, preserving unrelated config columns.
export function persistAppliedModelSelection(configPath: string, expected: SiftConfig, applied: ModelRuntimePreset): boolean {
  const database = getRuntimeDatabase(configPath);
  return database.transaction((): boolean => {
    const row = readConfigRowFrom(database);
    if (row === null || !selectionUnchanged(row, expected, applied.id)) return false;
    updateActiveSelection(database, applied);
    return true;
  })();
}

// Restore failed configuration only while both the selected and previous profiles are unchanged.
export function restorePreviousModelSelection(configPath: string, expected: SiftConfig, previous: ModelRuntimePreset): boolean {
  const database = getRuntimeDatabase(configPath);
  return database.transaction((): boolean => {
    const row = readConfigRowFrom(database);
    if (row === null
      || !selectionUnchanged(row, expected, previous.id)
      || !selectionUnchanged(row, expected, expected.Server.ModelPresets.ActivePresetId)) return false;
    const presets = parseModelRuntimePresetArray(row.server_model_presets_json)
      .map((preset) => (preset.id === previous.id ? previous : preset));
    database.prepare(`
      UPDATE app_config
      SET server_model_active_preset_id = ?, server_model_presets_json = ?, runtime_model = ?, server_external_server_enabled = ?, updated_at_utc = ?
      WHERE id = 1
    `).run(previous.id, JSON.stringify(presets), previous.Model, previous.ExternalServerEnabled ? 1 : 0, new Date().toISOString());
    return true;
  })();
}

export {
  getActiveModelPreset,
  managesManagedEngineLifecycle,
  getFinitePositiveInteger,
  getManagedStartupTimeoutMs,
  getRuntimeEngine,
  mergeConfig,
  normalizeWebSearchConfig,
};
