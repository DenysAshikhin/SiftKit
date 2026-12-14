import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { SiftConfigSchema } from '@siftkit/contracts';

import { JsonObjectSchema } from '../src/lib/json-types.ts';
import { parseJsonValueText } from '../src/lib/json.ts';
import { z } from '../src/lib/zod.ts';
import { getDefaultConfig, writeConfig } from '../src/status-server/config-store.ts';
import {
  closeAllRuntimeDatabases,
  CURRENT_SCHEMA_VERSION,
  getRuntimeDatabase,
  getSchemaVersion,
} from '../src/state/runtime-db.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';
import { rewriteStoredRuntimeDatabase } from './helpers/stored-runtime-database.ts';

const WebSearchRowSchema = z.object({ web_search_json: z.string() });
const PresetRowSchema = z.object({ presets_json: z.string() });
const OperationModeRowSchema = z.object({ operation_mode_allowed_tools_json: z.string() });
const ScreenMessagesRowSchema = z.object({ screen_messages: z.number() });

function tempDatabasePath(): string {
  return path.join(createManagedTempDir('siftkit-web-research-schema-'), 'runtime.sqlite');
}

test('schema 109 keeps only gateway web config and adds disabled message screening', () => {
  const databasePath = tempDatabasePath();
  const legacyPreset = {
    id: 'summary',
    label: 'Summary',
    description: '',
    presetKind: 'summary',
    operationMode: 'summary',
    promptPrefix: '',
    allowedTools: ['find_text', 'web_fetch'],
    surfaces: ['cli'],
    useForSummary: true,
    builtin: true,
    deletable: false,
    includeAgentsMd: false,
    includeRepoFileListing: false,
    assistantMemory: false,
    autoloadFiles: [],
    repoRootRequired: false,
    maxTurns: null,
    modelPresetId: null,
  };

  try {
    getRuntimeDatabase(databasePath);
    writeConfig(databasePath, getDefaultConfig());
    getRuntimeDatabase(databasePath).prepare('UPDATE app_config SET web_search_json = ?, presets_json = ?, operation_mode_allowed_tools_json = ? WHERE id = 1').run(
      JSON.stringify({
        EnabledDefault: false,
        Providers: {
          tavily: { Enabled: true, ApiKey: 'remove-me' },
          firecrawl: { Enabled: false, ApiKey: 'remove-me-too' },
        },
        ProviderOrder: ['tavily', 'firecrawl'],
        ResultCount: 5,
        FetchMaxPages: 3,
        TimeoutMs: 15000,
        FetchMaxCharacters: 12000,
      }),
      JSON.stringify([legacyPreset]),
      JSON.stringify({ summary: ['find_text', 'web_fetch'], 'read-only': ['read'], full: ['web_search', 'web_fetch'] }),
    );
    closeAllRuntimeDatabases();
    rewriteStoredRuntimeDatabase(databasePath, (database) => {
      database.exec('ALTER TABLE chat_sessions DROP COLUMN screen_messages');
      database.exec('UPDATE runtime_schema SET version = 108 WHERE id = 1');
    });

    const upgraded = getRuntimeDatabase(databasePath);
    assert.equal(CURRENT_SCHEMA_VERSION, 109);
    assert.equal(getSchemaVersion(upgraded), 109);
    const webSearchRow = WebSearchRowSchema.parse(upgraded.prepare('SELECT web_search_json FROM app_config WHERE id = 1').get());
    assert.deepEqual(JsonObjectSchema.parse(parseJsonValueText(webSearchRow.web_search_json)), { EnabledDefault: false });
    const presetRow = PresetRowSchema.parse(upgraded.prepare('SELECT presets_json FROM app_config WHERE id = 1').get());
    const [preset] = z.array(JsonObjectSchema).parse(parseJsonValueText(presetRow.presets_json));
    assert.ok(preset);
    assert.deepEqual(z.array(z.string()).parse(preset.allowedTools), ['find_text']);
    const operationModeRow = OperationModeRowSchema.parse(upgraded.prepare('SELECT operation_mode_allowed_tools_json FROM app_config WHERE id = 1').get());
    assert.deepEqual(JsonObjectSchema.parse(parseJsonValueText(operationModeRow.operation_mode_allowed_tools_json)), {
      summary: ['find_text'],
      'read-only': ['read'],
      full: ['web_search'],
    });
    upgraded.prepare(`
      INSERT INTO chat_sessions (
        id, title, model_preset_id, thinking_enabled, web_search_enabled, mode,
        plan_repo_root, created_at_utc, updated_at_utc
      ) VALUES ('session', 'Session', 'default', 0, 0, 'chat', '.', '2026-12-14', '2026-12-14')
    `).run();
    const sessionRow = ScreenMessagesRowSchema.parse(upgraded.prepare('SELECT screen_messages FROM chat_sessions WHERE id = ?').get('session'));
    assert.equal(sessionRow.screen_messages, 0);
    assert.deepEqual(SiftConfigSchema.shape.WebSearch.parse({ EnabledDefault: false }), { EnabledDefault: false });
  } finally {
    closeAllRuntimeDatabases();
  }
});

test('schema 109 aborts without changing an invalid persisted web section', () => {
  const databasePath = tempDatabasePath();
  try {
    getRuntimeDatabase(databasePath);
    writeConfig(databasePath, getDefaultConfig());
    getRuntimeDatabase(databasePath).prepare('UPDATE app_config SET web_search_json = ? WHERE id = 1').run('{"EnabledDefault":true,"Providers":[]');
    closeAllRuntimeDatabases();
    rewriteStoredRuntimeDatabase(databasePath, (database) => {
      database.exec('ALTER TABLE chat_sessions DROP COLUMN screen_messages');
      database.exec('UPDATE runtime_schema SET version = 108 WHERE id = 1');
    });

    assert.throws(() => getRuntimeDatabase(databasePath));
    closeAllRuntimeDatabases();
    rewriteStoredRuntimeDatabase(databasePath, (database) => {
      const marker = z.object({ version: z.literal(108) }).parse(database.prepare('SELECT version FROM runtime_schema WHERE id = 1').get());
      assert.equal(marker.version, 108);
      const row = WebSearchRowSchema.parse(database.prepare('SELECT web_search_json FROM app_config WHERE id = 1').get());
      assert.equal(row.web_search_json, '{"EnabledDefault":true,"Providers":[]');
    });
  } finally {
    closeAllRuntimeDatabases();
  }
});
