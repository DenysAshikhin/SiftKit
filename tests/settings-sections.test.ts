import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CACHE_AUTO_LABEL,
  CACHE_CONTEXTS_LABEL,
  DRAFT_MAX_ROWS_LABEL,
  HYBRID_DRAFT_TOKENS_LABEL,
  NGRAM_RAM_LABEL,
  POLICY_MODE_OPTIONS,
  RAM_DISK_CACHE_LABEL,
  RAM_DISK_SIZE_LABEL,
  SPARSE_DRAFT_HEAD_LABEL,
  SETTINGS_SECTION_ORDER,
  SETTINGS_SECTIONS,
  SETTINGS_TOOLTIP_LABELS,
  TOOL_FORMAT_LABEL,
  VISION_OFFLOAD_LABEL,
} from '../dashboard/src/settings-sections.ts';

test('settings section order matches the integrated layout', () => {
  assert.deepEqual(
    SETTINGS_SECTION_ORDER,
    ['general', 'tool-policy', 'presets', 'interactive', 'web-search', 'model-presets', 'assistant', 'extensions'],
  );
});

test('settings tooltip labels include the documented fields', () => {
  assert.deepEqual(
    SETTINGS_TOOLTIP_LABELS,
    [
      'Version',
      'Tabby/EXL3 CPU threads',
      'Policy Mode',
      'Raw log retention',
      'Expand reads',
      'Prompt prefix',
      'Operation mode tool policy',
      'Preset library',
      'Assistant memory',
      'MinCharsForSummary',
      'MinLinesForSummary',
      'Interactive IdleTimeoutMs',
      'MaxTranscriptChars',
      'Wrapped commands',
      'Interactive enabled',
      'Interactive transcript retention',
      'Web search enabled by default',
      'Usage',
      'Model preset',
      'Preset name',
      'External inference server',
      'Base URL',
      TOOL_FORMAT_LABEL,
      'Model directory (EXL3)',
      'NumCtx',
      'Compaction reserve',
      'NcpuMoe',
      'KV layers in RAM',
      'ParallelSlots',
      'ReviewerSlot',
      'UBatchSize',
      'CacheRam',
      'CacheRecurrentRam',
      RAM_DISK_CACHE_LABEL,
      RAM_DISK_SIZE_LABEL,
      CACHE_AUTO_LABEL,
      CACHE_CONTEXTS_LABEL,
      'Disk cache directory',
      'Disk cache size (MiB)',
      'Disk checkpoint spacing',
      NGRAM_RAM_LABEL,
      'KV cache quant',
      'Temperature',
      'TopP',
      'TopK',
      'MinP',
      'PresencePenalty',
      'RepetitionPenalty',
      'Reasoning',
      'Reasoning effort',
      'Reasoning content',
      'Preserve thinking',
      'Maintain per step thinking',
      'Enable speculative decoding',
      'SpeculativeDraftMax',
      'SpeculativeDynamic',
      HYBRID_DRAFT_TOKENS_LABEL,
      DRAFT_MAX_ROWS_LABEL,
      SPARSE_DRAFT_HEAD_LABEL,
      'ReasoningBudget',
      'ReasoningBudgetMessage',
      'StartupTimeoutMs',
      'HealthcheckTimeoutMs',
      'HealthcheckIntervalMs',
      'IdleAction',
      'SleepIdleSeconds',
      'Vision enabled',
      VISION_OFFLOAD_LABEL,
      'Max image size (MP)',
      'Vision image retention',
      'Export memory',
      'Backup',
      'Restore',
      'Factory reset',
      'Gmail setup steps',
      'OAuth client',
      'Mailboxes',
      'Token expiry',
      'Credential sealing',
    ],
  );
});

test('every integrated settings field includes help text', () => {
  for (const sectionId of SETTINGS_SECTION_ORDER) {
    for (const field of SETTINGS_SECTIONS[sectionId].fields) {
      assert.ok(typeof field.helpText === 'string', `${sectionId}:${field.label} is missing help text`);
      assert.ok(field.helpText.trim().length > 0, `${sectionId}:${field.label} help text is empty`);
    }
  }
});

test('disk checkpoint spacing help text stays model-agnostic', () => {
  const helpText = SETTINGS_SECTIONS['model-presets'].fields.find((entry) => entry.label === 'Disk checkpoint spacing')?.helpText;
  assert.ok(typeof helpText === 'string', 'model-presets:Disk checkpoint spacing help text is missing');
  assert.doesNotMatch(helpText, /Flash Next/u);
  assert.match(helpText, /recurrent state/u);
});

test('policy mode options match the supported UI choices', () => {
  assert.deepEqual(POLICY_MODE_OPTIONS, ['conservative', 'aggressive']);
});

test('the extensions section carries the Gmail card and says the client JSON is the paste', () => {
  const section = SETTINGS_SECTIONS.extensions;
  assert.equal(section.title, 'Extensions');
  assert.match(section.summary, /Gmail/u);
  assert.deepEqual(
    section.fields.map((field) => field.label),
    ['Gmail setup steps', 'OAuth client', 'Mailboxes', 'Token expiry', 'Credential sealing'],
  );
  const help = (label: string): string => {
    const field = section.fields.find((entry) => entry.label === label);
    assert.ok(field?.helpText, `extensions:${label} help text is missing`);
    return field.helpText;
  };
  assert.match(help('Gmail setup steps'), /console\.cloud\.google\.com/u);
  assert.match(help('OAuth client'), /API key/iu);
  assert.match(help('OAuth client'), /client_secret/u);
  assert.match(help('Mailboxes'), /gmail\.readonly/u);
  assert.match(help('Token expiry'), /7 days/u);
  assert.match(help('Credential sealing'), /unsealed/u);
});

test('web search settings expose only the default and aggregate usage controls', () => {
  const section = SETTINGS_SECTIONS['web-search'];
  assert.deepEqual(section.fields.map((field) => field.label), [
    'Web search enabled by default',
    'Usage',
  ]);
  assert.match(section.summary, /gateway/iu);
});
