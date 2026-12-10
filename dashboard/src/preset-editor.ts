import type {
  DashboardOperationModeAllowedTools,
  DashboardPreset,
  DashboardPresetKind,
  DashboardPresetOperationMode,
  DashboardPresetToolName,
} from './types.ts';
import {
  SUMMARY_PRESET_TOOLS,
  READ_ONLY_PRESET_TOOLS,
  FULL_PRESET_TOOLS,
  GMAIL_PRESET_TOOLS,
  REPO_AGENT_DEFAULT_MAX_TURNS,
} from '@siftkit/contracts';

// Derived from the canonical @siftkit/contracts groupings so the editor's tool surface and
// per-mode defaults cannot drift from the backend preset defaults. The mail tools join the editor —
// never a grouping above — because a preset names them only by an explicit opt-in.
export const PRESET_TOOL_OPTIONS: DashboardPresetToolName[] = [...SUMMARY_PRESET_TOOLS, ...FULL_PRESET_TOOLS, ...GMAIL_PRESET_TOOLS];

export const PRESET_TOOL_DESCRIPTIONS: Record<DashboardPresetToolName, string> = {
  find_text:
    'Search the input text for a literal string or regex and return matching lines with optional surrounding context. Best for anchoring on a known keyword, identifier, or symbol before reading larger windows.',
  read_lines:
    'Read a specific 1-based line range from the input text. Best after a find_text hit when you need surrounding context. Prefer larger contiguous windows over many tiny adjacent slices.',
  json_filter:
    'Parse JSON, filter array items by field conditions, and project only selected fields. Best for narrowing large JSON dumps to the few records that matter without paging through raw text.',
  json_get:
    'Parse JSON and return one exact nested value by dot-path. Best for object drill-down when you need a specific field or array element.',
  read:
    'Read one repository file, optionally from a line offset for a line limit. Best once grep has anchored the exact file and region you need. Lines already returned in a task are skipped automatically.',
  grep:
    'Search file contents for a regex or literal pattern, returning file:line anchors. Best for locating symbols, configs, or call sites. Ignored paths are excluded automatically.',
  find:
    'Find files by glob pattern, returning paths relative to the search directory. Best for filename discovery without shell-specific commands.',
  ls:
    'List one directory level, with a trailing slash on directories and dotfiles included. Best for orienting in an unfamiliar tree.',
  git:
    'Run git read-only commands (status, log, diff, show, blame). Best for inspecting branch state, recent history, or a specific commit without modifying the repo.',
  web_search:
    'Search public web results. Best for finding current or external information by query; returns result titles, URLs, and snippets.',
  web_fetch:
    'Fetch public URL text. Best for reading the extracted text of one public HTTP(S) page. Private, local, and internal URLs are blocked.',
  write:
    'Create a file or fully overwrite an existing one, creating parent directories as needed. Best for new files or complete rewrites; prefer edit for surgical changes.',
  edit:
    'Replace exact text in an existing file, where each match must be unique and non-overlapping. Best for surgical changes once you have read the surrounding code.',
  run:
    'Execute a shell command in the repository root and return stdout and stderr. Best for building, testing, or linting to verify changes.',
  gmail_search:
    "Search the connected Gmail mailboxes with Gmail's own query syntax, optionally inside one label or one mailbox, returning one id · date · from · subject row per hit. Best for locating the message a later gmail_read should open. Enabled only once Settings allows the tool for the operation mode.",
  gmail_read:
    'Read one Gmail message by the id a gmail_search row returned: headers, a truncated body, and the attachment names without their bytes. Best after a search has named the message; ask for the full body only when the answer needs it.',
  gmail_labels:
    'List the label ids of the connected Gmail mailboxes with their system or user kind and message counts. Best before a search that should stay inside one label that exists.',
};

export function getDefaultToolsForOperationMode(
  operationMode: DashboardPresetOperationMode,
): DashboardPresetToolName[] {
  if (operationMode === 'summary') {
    return [...SUMMARY_PRESET_TOOLS];
  }
  if (operationMode === 'read-only') {
    return [...READ_ONLY_PRESET_TOOLS];
  }
  return [...FULL_PRESET_TOOLS];
}

export function getDefaultOperationModeForPresetKind(
  presetKind: DashboardPresetKind,
): DashboardPresetOperationMode {
  if (presetKind === 'plan' || presetKind === 'repo-search' || presetKind === 'orchestrator') {
    return 'read-only';
  }
  if (presetKind === 'repo-agent') {
    return 'full';
  }
  return 'summary';
}

export function applyOperationModeDefaults(
  preset: DashboardPreset,
  operationMode: DashboardPresetOperationMode,
): void {
  preset.operationMode = operationMode;
  preset.allowedTools = getDefaultToolsForOperationMode(operationMode);
  if (preset.presetKind === 'repo-agent') {
    preset.repoRootRequired = true;
    preset.maxTurns = preset.maxTurns || REPO_AGENT_DEFAULT_MAX_TURNS;
    return;
  }
  if (preset.presetKind === 'plan' || preset.presetKind === 'repo-search' || preset.presetKind === 'orchestrator') {
    preset.repoRootRequired = true;
    preset.maxTurns = preset.maxTurns || 45;
    return;
  }
  preset.repoRootRequired = false;
  preset.maxTurns = null;
}

export function applyPresetKindDefaults(
  preset: DashboardPreset,
  presetKind: DashboardPresetKind,
): void {
  preset.presetKind = presetKind;
  applyOperationModeDefaults(preset, getDefaultOperationModeForPresetKind(presetKind));
}

export function getFallbackPresetId(
  presets: DashboardPreset[],
  selectedPresetId: string | null,
): string | null {
  if (presets.length === 0) {
    return null;
  }
  if (selectedPresetId && presets.some((preset) => preset.id === selectedPresetId)) {
    return selectedPresetId;
  }
  return presets[0]?.id ?? null;
}

export function getNextPresetIdAfterDelete(
  presets: DashboardPreset[],
  removedPresetId: string,
): string | null {
  if (presets.length === 0) {
    return null;
  }
  const removedIndex = presets.findIndex((preset) => preset.id === removedPresetId);
  if (removedIndex < 0) {
    return presets[0]?.id ?? null;
  }
  return presets[removedIndex + 1]?.id ?? presets[removedIndex - 1]?.id ?? null;
}

export function togglePresetTool(
  allowedTools: DashboardPresetToolName[],
  tool: DashboardPresetToolName,
): DashboardPresetToolName[] {
  if (allowedTools.includes(tool)) {
    return PRESET_TOOL_OPTIONS.filter((option) => option !== tool && allowedTools.includes(option));
  }
  return PRESET_TOOL_OPTIONS.filter((option) => option === tool || allowedTools.includes(option));
}

export function getPresetToolsSummary(allowedTools: DashboardPresetToolName[]): string {
  return PRESET_TOOL_OPTIONS.filter((tool) => allowedTools.includes(tool)).join(', ');
}

export function getEffectivePresetTools(
  preset: Pick<DashboardPreset, 'allowedTools' | 'operationMode'>,
  operationModeAllowedTools: DashboardOperationModeAllowedTools,
): DashboardPresetToolName[] {
  const modeAllowedTools = operationModeAllowedTools[preset.operationMode] || [];
  return PRESET_TOOL_OPTIONS.filter((tool) => (
    preset.allowedTools.includes(tool) && modeAllowedTools.includes(tool)
  ));
}
