import { z } from 'zod';
import { KeyCustodySchema } from './assistant-desktop.ts';
import { GmailConfigSchema } from './gmail.ts';

/** KV cache quantizations the EXL3 engine can express as TabbyAPI cache modes. */
export const ModelKvCacheQuantizationSchema = z.enum([
  'f16', 'q8_0', 'q4_0', 'q5_0', 'q8_0/q4_0', 'q8_0/q5_0',
]);
export type ModelKvCacheQuantization = z.infer<typeof ModelKvCacheQuantizationSchema>;

const ReasoningSchema = z.enum(['on', 'off']);

/** Reasoning depth passed to the chat template as `reasoning_effort`; the union across known templates. */
export const ReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
/** Matches the Qwen3.8 template's own default, so an unset preset renders what it always did. */
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'xhigh';
/** The `ToolFormat` that lets Tabby detect the tool-call parser from the model. */
export const TOOL_FORMAT_AUTO = 'auto';

export const InferenceBackendIdSchema = z.enum(['exl3']);
export type InferenceBackendId = z.infer<typeof InferenceBackendIdSchema>;

export const InferenceProcessStateSchema = z.enum([
  'stopped', 'starting', 'ready', 'stopping', 'failed',
]);
export type InferenceProcessState = z.infer<typeof InferenceProcessStateSchema>;

export const InferenceModelStateSchema = z.enum([
  'unloaded', 'loading', 'ready', 'unloading', 'failed',
]);
export type InferenceModelState = z.infer<typeof InferenceModelStateSchema>;

export const ModelLifecycleActionSchema = z.enum(['load', 'unload']);
export type ModelLifecycleAction = z.infer<typeof ModelLifecycleActionSchema>;

export const ModelIdleActionSchema = z.enum(['none', 'unload']);
export type ModelIdleAction = z.infer<typeof ModelIdleActionSchema>;

export const InferenceThinkingConfigSchema = z.object({
  Enabled: z.boolean(),
  Preserve: z.boolean(),
}).strict();
export type InferenceThinkingConfig = z.infer<typeof InferenceThinkingConfigSchema>;

export const InferenceConfigSchema = z.object({
  Thinking: InferenceThinkingConfigSchema,
}).strict();
export type InferenceConfig = z.infer<typeof InferenceConfigSchema>;

export const RuntimeEngineConfigSchema = z.object({
  BaseUrl: z.string().nullable().optional(), NumCtx: z.number().nullable().optional(),
  ModelPath: z.string().nullable().optional(), Temperature: z.number().nullable().optional(),
  TopP: z.number().nullable().optional(), TopK: z.number().nullable().optional(), MinP: z.number().nullable().optional(),
  PresencePenalty: z.number().nullable().optional(), RepetitionPenalty: z.number().nullable().optional(),
  ParallelSlots: z.number().nullable().optional(),
  Reasoning: ReasoningSchema.nullable().optional(),
}).strict();
export type RuntimeEngineConfig = z.infer<typeof RuntimeEngineConfigSchema>;

/** Preset ids are lowercase words joined by dashes; a model preset's id also names its RAM-disk cache folder. */
export const PRESET_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

const ModelPresetSettingsShape = {
  ExternalServerEnabled: z.boolean(), BaseUrl: z.string().nullable(), ModelPath: z.string().nullable(),
  NumCtx: z.number(), CompactionReserveTokens: z.number().int().positive(), NcpuMoe: z.number().int().nonnegative(),
  KvOffloadLayers: z.number().int().nonnegative(), ParallelSlots: z.number(),
  /** One extra engine lane for auto-approval verdicts; the scheduler still admits ParallelSlots requests. */
  ReviewerSlot: z.boolean(),
  UBatchSize: z.number(), CacheRam: z.number(),
  CacheRecurrentRam: z.number(),
  /** Size CacheRam and CacheRecurrentRam from the model for CacheContexts full contexts; the manual values are kept but unused. */
  CacheAuto: z.boolean(),
  /** Full NumCtx contexts the RAM tiers hold while CacheAuto is on. */
  CacheContexts: z.number().positive(),
  DiskCacheDir: z.string().min(1).nullable(), DiskCacheSizeMiB: z.number().int().positive(),
  DiskCacheCheckpointInterval: z.number().int().positive(),
  /** Keep the prompt cache on SiftKit's RAM disk; replaces CacheRam, CacheRecurrentRam, CacheAuto, and DiskCacheDir. */
  RamDiskCache: z.boolean(),
  /** This preset's folder budget on the RAM disk, in GiB. */
  RamDiskCacheGiB: z.number().int().positive(),
  NgramRam: z.boolean(),
  /** Tabby's tool-call parser name, or `auto` to let Tabby detect it from the model. */
  ToolFormat: z.string().trim().min(1),
  KvCacheQuantization: ModelKvCacheQuantizationSchema,
  Temperature: z.number(), TopP: z.number(), TopK: z.number(), MinP: z.number(),
  PresencePenalty: z.number(), RepetitionPenalty: z.number(),
  Reasoning: ReasoningSchema, ReasoningEffort: ReasoningEffortSchema, ReasoningContent: z.boolean(),
  PreserveThinking: z.boolean(), MaintainPerStepThinking: z.boolean(),
  SpeculativeEnabled: z.boolean(), SpeculativeDraftMax: z.number(), SpeculativeDynamic: z.boolean(),
  /** Prompt-lookup draft length; independent of SpeculativeEnabled. 0 turns it off. */
  HybridDraftTokens: z.number().int().nonnegative(),
  /** MTP drafts through a sparse LM head of this many most-frequent vocabulary columns; exllamav3 clamps it to the vocabulary. 0 keeps the full head. */
  SparseDraftHead: z.number().int().nonnegative(),
  /** Ceiling on the decoding rows of a speculative round (requests in the batch x (1 + draft tokens)); 0 means no ceiling. */
  DraftMaxRows: z.number().int().nonnegative(),
  ReasoningBudget: z.number(),
  ReasoningBudgetMessage: z.string().nullable(), StartupTimeoutMs: z.number(), HealthcheckTimeoutMs: z.number(),
  HealthcheckIntervalMs: z.number(), SleepIdleSeconds: z.number(), IdleAction: ModelIdleActionSchema,
  VisionEnabled: z.boolean(), VisionOffload: z.boolean(),
  VisionImageRetention: z.number().int().min(-1), VisionMaxImagePixels: z.number().int().min(0),
  /** Ignores the model directory's profile, so every field and option stays editable. */
  UnlockAllSettings: z.boolean(),
};

export const ModelPresetFieldSchema = z.enum([
  'Model', 'ExternalServerEnabled', 'BaseUrl', 'ModelPath', 'NumCtx', 'CompactionReserveTokens', 'NcpuMoe', 'KvOffloadLayers', 'ParallelSlots', 'ReviewerSlot', 'UBatchSize', 'CacheRam',
  'CacheRecurrentRam', 'CacheAuto', 'CacheContexts', 'DiskCacheDir', 'DiskCacheSizeMiB', 'DiskCacheCheckpointInterval', 'RamDiskCache', 'RamDiskCacheGiB', 'NgramRam', 'ToolFormat', 'KvCacheQuantization', 'Temperature', 'TopP', 'TopK', 'MinP', 'PresencePenalty',
  'RepetitionPenalty', 'Reasoning', 'ReasoningEffort', 'ReasoningContent', 'PreserveThinking',
  'MaintainPerStepThinking',
  'SpeculativeEnabled', 'SpeculativeDraftMax', 'SpeculativeDynamic', 'HybridDraftTokens', 'SparseDraftHead', 'DraftMaxRows', 'ReasoningBudget',
  'ReasoningBudgetMessage', 'StartupTimeoutMs', 'HealthcheckTimeoutMs', 'HealthcheckIntervalMs',
  'SleepIdleSeconds', 'IdleAction', 'VisionEnabled', 'VisionOffload', 'VisionImageRetention',
  'VisionMaxImagePixels', 'UnlockAllSettings',
]);
export type ModelPresetField = z.infer<typeof ModelPresetFieldSchema>;

export const ModelPresetSettingsSchema = z.object(ModelPresetSettingsShape).strict();
export type ModelPresetSettings = z.infer<typeof ModelPresetSettingsSchema>;

export const ModelRuntimePresetSchema = z.object({
  id: z.string().regex(PRESET_ID_PATTERN), label: z.string(), Backend: InferenceBackendIdSchema, Model: z.string().nullable(),
  ...ModelPresetSettingsShape,
}).strict();
export type ModelRuntimePreset = z.infer<typeof ModelRuntimePresetSchema>;
export const ModelPresetReferenceSchema = ModelRuntimePresetSchema.shape.id.trim().min(1).nullable();

const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]/u;
const DOT_SEGMENT = /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u;

/** One key per disk-cache root: separators unified, trailing separators dropped, case-insensitive. */
export function diskCacheRootKey(directory: string): string {
  return directory.replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase();
}

export const ServerModelPresetsConfigSchema = z.object({
  Presets: z.array(ModelRuntimePresetSchema).min(1), ActivePresetId: z.string(),
}).strict().superRefine((value, context) => {
  const seenIds = new Set<string>();
  for (const [index, preset] of value.Presets.entries()) {
    if (seenIds.has(preset.id)) {
      context.addIssue({
        code: 'custom',
        path: ['Presets', index, 'id'],
        message: `Duplicate model preset id '${preset.id}'.`,
      });
    } else {
      seenIds.add(preset.id);
    }
  }
  if (!seenIds.has(value.ActivePresetId)) {
    context.addIssue({
      code: 'custom',
      path: ['ActivePresetId'],
      message: `Active model preset id '${value.ActivePresetId}' is not in the model preset list.`,
    });
  }
  // exllamav3 applies one size budget to a whole disk-cache root, so presets sharing one must agree on it.
  const budgets = new Map<string, number>();
  for (const [index, preset] of value.Presets.entries()) {
    if (preset.RamDiskCache && preset.DiskCacheDir !== null) {
      context.addIssue({ code: 'custom', path: ['Presets', index, 'RamDiskCache'],
        message: `Model preset '${preset.id}': RamDiskCache and DiskCacheDir are two disk caches; turn one off.` });
    }
    if (preset.DiskCacheDir === null) continue;
    const at = (field: string) => ['Presets', index, field];
    if (!WINDOWS_ABSOLUTE_PATH.test(preset.DiskCacheDir) || DOT_SEGMENT.test(preset.DiskCacheDir)) {
      context.addIssue({ code: 'custom', path: at('DiskCacheDir'),
        message: `Model preset '${preset.id}': DiskCacheDir must be a normalized absolute path such as C:\\exl3-cache (no . or .. segments).` });
    }
    if (!preset.CacheAuto && preset.CacheRam <= 0) {
      context.addIssue({ code: 'custom', path: at('CacheRam'),
        message: `Model preset '${preset.id}': the disk cache writes through the RAM tier, so CacheRam must be above 0.` });
    }
    const key = diskCacheRootKey(preset.DiskCacheDir);
    const budget = budgets.get(key);
    if (budget === undefined) {
      budgets.set(key, preset.DiskCacheSizeMiB);
    } else if (budget !== preset.DiskCacheSizeMiB) {
      context.addIssue({ code: 'custom', path: at('DiskCacheSizeMiB'),
        message: `Model presets sharing DiskCacheDir '${preset.DiskCacheDir}' must share DiskCacheSizeMiB (one budget covers the directory).` });
    }
  }
});
export type ServerModelPresetsConfig = z.infer<typeof ServerModelPresetsConfigSchema>;

export const Exl3RamDiskConfigSchema = z.object({
  DriveLetter: z.string().regex(/^[A-Z]$/u),
}).strict();
export type Exl3RamDiskConfig = z.infer<typeof Exl3RamDiskConfigSchema>;

export function isKvOffloadEnvironmentKey(name: string): boolean {
  return /^EXL3_SPARSE_KV_SYSMEM(?:_LAYERS)?$/iu.test(name);
}

export const Exl3EngineConfigSchema = z.object({
  Managed: z.boolean(),
  WorkingDirectory: z.string(),
  PythonPath: z.string(),
  Entrypoint: z.string(),
  ModelRoot: z.string(),
  AdminApiKey: z.string(),
  ShutdownTimeoutMs: z.number().positive(),
  /** Extra variables for the engine process (e.g. EXL3_MOE_PINNED_ARENA); preset-derived keys win. */
  Environment: z.record(z.string(), z.string()).superRefine((environment, context) => {
    for (const key of Object.keys(environment)) {
      if (isKvOffloadEnvironmentKey(key)) {
        context.addIssue({ code: 'custom', path: [key], message: 'Set KvOffloadLayers on the model preset instead.' });
      }
    }
    const threads = environment.EXL3_MOE_CPU_THREADS;
    if (threads !== undefined && (!/^[1-9]\d*$/u.test(threads) || !Number.isSafeInteger(Number(threads)))) {
      context.addIssue({
        code: 'custom', path: ['EXL3_MOE_CPU_THREADS'],
        message: 'Tabby/EXL3 CPU threads must be a positive integer; remove the value for automatic selection.',
      });
    }
  }),
  RamDisk: Exl3RamDiskConfigSchema,
}).strict();
export type Exl3EngineConfig = z.infer<typeof Exl3EngineConfigSchema>;

export const WebSearchProviderIdSchema = z.enum(['tavily', 'firecrawl']);
export type WebSearchProviderId = z.infer<typeof WebSearchProviderIdSchema>;
export const WebSearchProviderSettingsSchema = z.object({ Enabled: z.boolean(), ApiKey: z.string() }).strict();
export type WebSearchProviderSettings = z.infer<typeof WebSearchProviderSettingsSchema>;
export const WebSearchConfigSchema = z.object({
  EnabledDefault: z.boolean(),
  Providers: z.record(WebSearchProviderIdSchema, WebSearchProviderSettingsSchema),
  ProviderOrder: z.array(WebSearchProviderIdSchema), ResultCount: z.number(), FetchMaxPages: z.number(),
  TimeoutMs: z.number(), FetchMaxCharacters: z.number(),
}).strict();
export type WebSearchConfig = z.infer<typeof WebSearchConfigSchema>;

export const AssistantJobPrioritiesSchema = z.object({
  ChatWrite: z.number().int(),
  CaptureWrite: z.number().int(),
  Review: z.number().int(),
  Maintenance: z.number().int(),
}).strict();

export const CaptureScopeSchema = z.enum(['foreground_window', 'all_monitors']);
export type CaptureScope = z.infer<typeof CaptureScopeSchema>;

export const AssistantConfigSchema = z.object({
  Enabled: z.boolean(),
  Owner: z.object({ Id: z.string().min(1), DisplayName: z.string() }).strict(),
  Retrieval: z.object({
    MaxContextTokens: z.number().int().positive(),
    MaxNotes: z.number().int().positive(),
  }).strict(),
  Observation: z.object({
    ActivityMetadataEnabled: z.boolean(),
    ScreenshotsEnabled: z.boolean(),
    FixedCadenceSeconds: z.number().int().positive(),
    WindowChangeCapture: z.boolean(),
    MinimumForegroundDwellSeconds: z.number().int().min(0),
    DuplicateSimilarityPercent: z.number().int().min(0).max(100),
    CaptureScope: CaptureScopeSchema,
    CaptureOnlyWhileActive: z.boolean(),
    SkipFullscreen: z.boolean(),
    SkipWhileLocked: z.boolean(),
    RawRetentionHours: z.number().int().positive(),
    RawStorageLimitGb: z.number().positive(),
    AccessibilityExtractionEnabled: z.boolean(),
    OcrFallbackEnabled: z.boolean(),
    /** Executable names the capture preflight suppresses (§4 rule 5). */
    ProcessDenyList: z.array(z.string()),
    /** Window-title regex patterns the capture preflight suppresses (§4 rule 6). */
    TitleDenyPatterns: z.array(z.string()),
    /** The shell reconciles its HKCU Run registration to this on every poll (§6). */
    StartOnSignIn: z.boolean(),
  }).strict(),
  Background: z.object({
    IdleSecondsBeforeProcessing: z.number().int().min(0),
    MaxJobsPerIdleSession: z.number().int().min(-1),
    MaxGpuMinutesPerDay: z.number().int().min(-1),
    MinimumBatteryPercent: z.number().int().min(0).max(100),
    AllowOnBattery: z.boolean(),
    JobPriorities: AssistantJobPrioritiesSchema,
  }).strict(),
  PrivateMode: z.object({ Active: z.boolean(), ExpiresAtUtc: z.string().nullable() }).strict(),
  Vault: z.object({
    /** 0 keeps capture images until the storage cap evicts them. */
    CaptureImageMaxAgeDays: z.number().int().min(0),
  }).strict(),
  KeyCustody: KeyCustodySchema,
}).strict();
export type AssistantConfig = z.infer<typeof AssistantConfigSchema>;

export const PresetKindSchema = z.enum(['summary', 'chat', 'plan', 'repo-search', 'repo-agent', 'orchestrator']);
export type PresetKind = z.infer<typeof PresetKindSchema>;
export const PresetOperationModeSchema = z.enum(['summary', 'read-only', 'full']);
export type PresetOperationMode = z.infer<typeof PresetOperationModeSchema>;
export const PresetSurfaceSchema = z.enum(['cli', 'web']);
export type PresetSurface = z.infer<typeof PresetSurfaceSchema>;
export const PresetToolNameSchema = z.enum([
  'find_text', 'read_lines', 'json_filter', 'json_get',
  'read', 'grep', 'find', 'ls', 'git',
  'web_search', 'web_fetch',
  'write', 'edit', 'run',
  'gmail_search', 'gmail_read', 'gmail_labels',
]);
export type PresetToolName = z.infer<typeof PresetToolNameSchema>;

// Canonical tool groupings per operation-mode capability tier. Single source of truth for
// both the backend preset defaults (src/presets.ts) and the dashboard preset editor.
export const SUMMARY_PRESET_TOOLS = ['find_text', 'read_lines', 'json_filter', 'json_get'] as const;
export const READ_ONLY_PRESET_TOOLS = ['read', 'grep', 'find', 'ls', 'git'] as const;
export const WEB_RESEARCH_PRESET_TOOLS = ['web_search', 'web_fetch'] as const;
export const FULL_PRESET_TOOLS = [...READ_ONLY_PRESET_TOOLS, ...WEB_RESEARCH_PRESET_TOOLS, 'write', 'edit', 'run'] as const;
/**
 * The mail tools the Gmail extension offers. They join no capability tier — reading someone's mailbox is
 * not a stronger version of reading a repository — so no preset default grants them and no operation mode
 * allows them out of the box: each preset names them explicitly, and Settings grants the mode its allowlist.
 */
export const GMAIL_PRESET_TOOLS = ['gmail_search', 'gmail_read', 'gmail_labels'] as const;
export const REPO_AGENT_DEFAULT_MAX_TURNS = 100;
export const RepoAgentTurnsInputSchema = z.string().trim()
  .regex(/^\d+$/u)
  .transform(Number)
  .pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER));
SUMMARY_PRESET_TOOLS satisfies readonly PresetToolName[];
READ_ONLY_PRESET_TOOLS satisfies readonly PresetToolName[];
WEB_RESEARCH_PRESET_TOOLS satisfies readonly PresetToolName[];
FULL_PRESET_TOOLS satisfies readonly PresetToolName[];
GMAIL_PRESET_TOOLS satisfies readonly PresetToolName[];

export const SiftPresetSchema = z.object({
  id: z.string().trim().min(1).regex(PRESET_ID_PATTERN),
  label: z.string(), description: z.string(), presetKind: PresetKindSchema,
  operationMode: PresetOperationModeSchema, promptPrefix: z.string(),
  allowedTools: z.array(PresetToolNameSchema), surfaces: z.array(PresetSurfaceSchema), useForSummary: z.boolean(),
  builtin: z.boolean(), deletable: z.boolean(), includeAgentsMd: z.boolean(), includeRepoFileListing: z.boolean(),
  assistantMemory: z.boolean(), autoloadFiles: z.array(z.string()), repoRootRequired: z.boolean(),
  maxTurns: z.number().int().positive().nullable(),
  /** Model this operation uses; null keeps the active model. Must reference a model preset id. */
  modelPresetId: z.string().trim().min(1).nullable(),
}).strict();
export type SiftPreset = z.infer<typeof SiftPresetSchema>;

export const SiftPresetCollectionSchema = z.array(SiftPresetSchema).superRefine((presets, context) => {
  const firstIndexById = new Map<string, number>();
  for (const [index, preset] of presets.entries()) {
    if (firstIndexById.has(preset.id)) {
      context.addIssue({
        code: 'custom',
        path: [index, 'id'],
        message: `Duplicate preset id '${preset.id}'.`,
      });
    } else {
      firstIndexById.set(preset.id, index);
    }
  }

  const summaryDefaults = presets
    .map((preset, index) => ({ preset, index }))
    .filter(({ preset }) => preset.useForSummary);
  if (summaryDefaults.length !== 1) {
    const conflictingIds = summaryDefaults.map(({ preset }) => preset.id);
    context.addIssue({
      code: 'custom',
      path: [],
      message: `Expected exactly one summary default; found ${summaryDefaults.length}: ${
        conflictingIds.length > 0 ? conflictingIds.join(', ') : '<none>'
      }.`,
    });
    return;
  }

  const summaryDefault = summaryDefaults[0];
  if (summaryDefault && summaryDefault.preset.presetKind !== 'summary') {
    context.addIssue({
      code: 'custom',
      path: [summaryDefault.index, 'presetKind'],
      message: `Summary default '${summaryDefault.preset.id}' must have summary kind.`,
    });
  }
});
export type SiftPresetCollection = z.infer<typeof SiftPresetCollectionSchema>;

export const OperationModeAllowedToolsSchema = z.record(PresetOperationModeSchema, z.array(PresetToolNameSchema));
export type OperationModeAllowedTools = z.infer<typeof OperationModeAllowedToolsSchema>;

export const SiftConfigSchema = z.object({
  Version: z.string(), PolicyMode: z.string(), RawLogRetention: z.boolean(),
  ExpandReads: z.boolean(),
  PromptPrefix: z.string().nullable().optional(),
  Inference: InferenceConfigSchema,
  Runtime: z.object({ Engine: RuntimeEngineConfigSchema }).strict(),
  Thresholds: z.object({ MinCharactersForSummary: z.number(), MinLinesForSummary: z.number() }).strict(),
  Interactive: z.object({
    Enabled: z.boolean(), WrappedCommands: z.array(z.string()), IdleTimeoutMs: z.number(),
    MaxTranscriptCharacters: z.number(), TranscriptRetention: z.boolean(),
  }).strict(),
  Server: z.object({
    ModelPresets: ServerModelPresetsConfigSchema,
    Engines: z.object({ Exl3: Exl3EngineConfigSchema }).strict(),
  }).strict(),
  OperationModeAllowedTools: OperationModeAllowedToolsSchema,
  Presets: SiftPresetCollectionSchema,
  WebSearch: WebSearchConfigSchema,
  Assistant: AssistantConfigSchema,
  Gmail: GmailConfigSchema,
  Paths: z.object({
    RuntimeRoot: z.string(), Logs: z.string(), EvalFixtures: z.string(), EvalResults: z.string(),
  }).strict().optional(),
  Effective: z.object({
    ConfigAuthoritative: z.boolean(), RuntimeConfigReady: z.boolean(), MissingRuntimeFields: z.array(z.string()),
    BudgetSource: z.string(), NumCtx: z.number().nullable(), InputCharactersPerContextToken: z.number(),
    ObservedTelemetrySeen: z.boolean(), ObservedTelemetryUpdatedAtUtc: z.string().nullable(),
    MaxInputCharacters: z.number().nullable(), ChunkThresholdCharacters: z.number().nullable(),
  }).strict().optional(),
}).strict().superRefine((config, context) => {
  const modelPresetIds = new Set(config.Server.ModelPresets.Presets.map((preset) => preset.id));
  for (const [index, preset] of config.Presets.entries()) {
    if (preset.modelPresetId !== null && !modelPresetIds.has(preset.modelPresetId)) {
      context.addIssue({
        code: 'custom',
        path: ['Presets', index, 'modelPresetId'],
        message: `Operation preset '${preset.id}' references missing model preset '${preset.modelPresetId}'.`,
      });
    }
  }
});
export type SiftConfig = z.infer<typeof SiftConfigSchema>;
export type DashboardConfig = SiftConfig;

export const RestartBackendResponseSchema = z.object({
  ok: z.boolean(), restarted: z.boolean(), error: z.string().optional(),
  config: SiftConfigSchema.optional(),
});
export type RestartBackendResponse = z.infer<typeof RestartBackendResponseSchema>;
