import {
  SiftPresetCollectionSchema,
  SiftPresetSchema,
} from '@siftkit/contracts';
import { z } from '../../lib/zod.ts';
import { parseJsonValueText } from '../../lib/json.ts';
import type { RuntimeDatabase } from '../database-handle.ts';

const HistoricToolNameSchema = z.enum([
  'find_text', 'read_lines', 'json_filter', 'json_get',
  'read', 'grep', 'find', 'ls', 'git', 'web_search', 'web_fetch',
  'write', 'edit', 'run', 'gmail_search', 'gmail_read', 'gmail_labels',
]);
const HistoricWebSearchConfigSchema = z.strictObject({
  EnabledDefault: z.boolean(),
  Providers: z.strictObject({
    tavily: z.strictObject({ Enabled: z.boolean(), ApiKey: z.string() }),
    firecrawl: z.strictObject({ Enabled: z.boolean(), ApiKey: z.string() }),
  }),
  ProviderOrder: z.array(z.enum(['tavily', 'firecrawl'])),
  ResultCount: z.number(),
  FetchMaxPages: z.number(),
  TimeoutMs: z.number(),
  FetchMaxCharacters: z.number(),
});
const StoredWebSearchConfigSchema = z.union([HistoricWebSearchConfigSchema, z.strictObject({ EnabledDefault: z.boolean() })]);
const HistoricOperationModeAllowedToolsSchema = z.strictObject({
  summary: z.array(HistoricToolNameSchema),
  'read-only': z.array(HistoricToolNameSchema),
  full: z.array(HistoricToolNameSchema),
});
const HistoricPresetSchema = z.object({
  ...SiftPresetSchema.shape,
  allowedTools: z.array(HistoricToolNameSchema),
}).strict();
const HistoricPresetCollectionSchema = z.array(HistoricPresetSchema);
const AppConfigRowsSchema = z.array(z.object({
  id: z.number().int(),
  web_search_json: z.string(),
  presets_json: z.string(),
  operation_mode_allowed_tools_json: z.string(),
}));
const ColumnNameRowsSchema = z.array(z.object({ name: z.string() }));

function removeWebFetch(tools: readonly string[]): string[] {
  return tools.filter((tool) => tool !== 'web_fetch');
}

/** Schema 108 -> 109 removes provider secrets and the direct URL tool. */
export function upgradeWebResearchSchema(database: RuntimeDatabase): void {
  const rows = AppConfigRowsSchema.parse(database.prepare(`
    SELECT id, web_search_json, presets_json, operation_mode_allowed_tools_json
    FROM app_config
  `).all());
  for (const row of rows) {
    const webSearchValue = parseJsonValueText(row.web_search_json);
    const legacyWebSearch = HistoricWebSearchConfigSchema.safeParse(webSearchValue);
    const webSearch = StoredWebSearchConfigSchema.parse(webSearchValue);
    const presets = HistoricPresetCollectionSchema.parse(parseJsonValueText(row.presets_json));
    const operationModeAllowedTools = HistoricOperationModeAllowedToolsSchema.parse(
      parseJsonValueText(row.operation_mode_allowed_tools_json),
    );
    const presetsContainWebFetch = presets.some((preset) => preset.allowedTools.includes('web_fetch'));
    const operationModeContainsWebFetch = Object.values(operationModeAllowedTools)
      .some((tools) => tools.includes('web_fetch'));
    const migratedPresets = SiftPresetCollectionSchema.parse(presets.map((preset) => ({
      ...preset,
      allowedTools: removeWebFetch(preset.allowedTools),
    })));
    const migratedOperationModeAllowedTools = {
      summary: removeWebFetch(operationModeAllowedTools.summary),
      'read-only': removeWebFetch(operationModeAllowedTools['read-only']),
      full: removeWebFetch(operationModeAllowedTools.full),
    };
    database.prepare(`
      UPDATE app_config
      SET web_search_json = ?, presets_json = ?, operation_mode_allowed_tools_json = ?
      WHERE id = ?
    `).run(
      legacyWebSearch.success ? JSON.stringify({ EnabledDefault: webSearch.EnabledDefault }) : row.web_search_json,
      presetsContainWebFetch ? JSON.stringify(migratedPresets) : row.presets_json,
      operationModeContainsWebFetch ? JSON.stringify(migratedOperationModeAllowedTools) : row.operation_mode_allowed_tools_json,
      row.id,
    );
  }
  const chatSessionColumns = ColumnNameRowsSchema.parse(
    database.prepare('SELECT name FROM pragma_table_info(?)').all('chat_sessions'),
  ).map((row) => row.name);
  if (!chatSessionColumns.includes('screen_messages')) {
    database.exec(`
      ALTER TABLE chat_sessions
      ADD COLUMN screen_messages INTEGER NOT NULL DEFAULT 0 CHECK (screen_messages IN (0, 1))
    `);
  }
}
