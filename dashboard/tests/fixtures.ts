import type { DashboardConfig, DashboardModelRuntimePreset, DashboardPreset } from '../src/types.ts';
import type { ChatSessionResponse, ContextUsage } from '../src/types.ts';
import { DEFAULT_ASSISTANT_CONFIG, DEFAULT_GMAIL_CONFIG } from '../../src/config/defaults.ts';
import type { ModelProfile } from '@siftkit/contracts';
import type {
  AssistantSettingsActions,
  GeneralSettingsActions,
  InteractiveSettingsActions,
  ModelPresetSettingsActions,
  PresetSettingsActions,
  ToolPolicySettingsActions,
  WebSearchSettingsActions,
} from '../src/settings-action-groups.ts';

export const ASSISTANT_ACTIONS: AssistantSettingsActions = {
  replace() {},
};

export const GENERAL_ACTIONS: GeneralSettingsActions = {
  setString() {},
  setBoolean() {},
  setExl3CpuThreads() {},
};

export const TOOL_POLICY_ACTIONS: ToolPolicySettingsActions = {
  setToolEnabled() {},
};

export const PRESET_ACTIONS: PresetSettingsActions = {
  selectPreset() {},
  setString() {},
  setKind() {},
  setOperationMode() {},
  setToolEnabled() {},
  setSurfaceEnabled() {},
  setAgentsMdEnabled() {},
  setRepoFileListingEnabled() {},
  setAssistantMemoryEnabled() {},
  setAutoloadFile() {},
  async pickAutoloadFile() {},
  addAutoloadFile() {},
  removeAutoloadFile() {},
  setSummaryDefault() {},
  setModelPreset() {},
  addPreset() {},
  deletePreset() {},
};

export const INTERACTIVE_ACTIONS: InteractiveSettingsActions = {
  setThreshold() {},
  setInteger() {},
  setBoolean() {},
  setWrappedCommands() {},
};

export const WEB_SEARCH_ACTIONS: WebSearchSettingsActions = {
  setPrimaryProvider() {},
  setEnabledDefault() {},
  setProviderEnabled() {},
  setProviderApiKey() {},
  setInteger() {},
};

export const MODEL_PRESET_ACTIONS: ModelPresetSettingsActions = {
  selectPreset() {},
  setString() {},
  setNullableString() {},
  setModelPath() {},
  setInteger() {},
  setFloat() {},
  setBoolean() {},
  setIdleAction() {},
  setKvCacheQuantization() {},
  setReasoning() {},
  setReasoningEffort() {},
  setReasoningContent() {},
  applyRecommendedSampling() {},
  addPreset() {},
  deletePreset() {},
  async pickModelPath() {},
  async testBaseUrl() {},
};

/** Qwen3.8 Flash-Next's cache geometry: 12 attention layers, 2 KV heads × 256, one MTP layer, 36 gated-delta-net layers. */
export const FLASH_NEXT_GEOMETRY = { attentionLayers: 12, kvTokenDim: 512, mtpLayers: 1, recurrentSnapshotBytes: 59_572_224 };
/** Qwen3.8-27B-exl3-SCP_5.00bpw, as the inspector reads its config.json. */
export const QWEN_27B_GEOMETRY = { attentionLayers: 16, kvTokenDim: 1024, mtpLayers: 1, recurrentSnapshotBytes: 79_429_632 };

/** GLM-5.3-Flash-3.00bpw-hq as the inspector profiles the shipped model directory. */
export const GLM_PROFILE: ModelProfile = {
  name: 'GLM-5.3-Flash-3.00bpw-hq', architecture: 'Glm5NextForConditionalGeneration',
  offloadableKvLayers: 0, offloadableDraftKvLayers: 0,
  moe: true, recurrent: true, mtp: true, vision: true, ngram: false, mla: true,
  reasoningEfforts: ['low', 'high', 'max'], thinkingToggle: false, preserveThinking: false,
  sampling: { temperature: 1.0, topP: 0.95, topK: null },
  cacheGeometry: 'MLA attention (kv_lora_rank) is not modelled',
};

export const PRESET = {
  id: 'summary-default', label: 'Summary', description: 'Default summary preset',
  presetKind: 'summary', operationMode: 'summary',
  promptPrefix: '', allowedTools: ['read_lines'], surfaces: ['cli', 'web'],
  useForSummary: true, builtin: true, deletable: false, includeAgentsMd: false,
  includeRepoFileListing: false, assistantMemory: false,
  autoloadFiles: [], repoRootRequired: false, maxTurns: null, modelPresetId: null,
} satisfies DashboardPreset;

export const CUSTOM_PRESET = {
  id: 'deep-dive', label: 'Deep Dive', description: 'Custom repo-search preset',
  presetKind: 'repo-search', operationMode: 'read-only',
  promptPrefix: '', allowedTools: ['read_lines', 'grep'], surfaces: ['cli', 'web'],
  useForSummary: false, builtin: false, deletable: true, includeAgentsMd: false,
  includeRepoFileListing: false, assistantMemory: false,
  autoloadFiles: [], repoRootRequired: false, maxTurns: null, modelPresetId: null,
} satisfies DashboardPreset;

export const ORCHESTRATOR_PRESET = {
  id: 'orchestrator', label: 'Orchestrator', description: 'Plans and supervises bounded workers',
  presetKind: 'orchestrator', operationMode: 'read-only',
  promptPrefix: '', allowedTools: ['read', 'grep'], surfaces: ['cli', 'web'],
  useForSummary: false, builtin: true, deletable: false, includeAgentsMd: true,
  includeRepoFileListing: true, assistantMemory: false,
  autoloadFiles: [], repoRootRequired: false, maxTurns: 45, modelPresetId: null,
} satisfies DashboardPreset;

export const MANAGED_PRESET = {
  id: 'managed', label: 'Managed', Backend: 'exl3', Model: 'test-model',
  ExternalServerEnabled: false, BaseUrl: 'http://127.0.0.1:8080', ModelPath: null,
  NumCtx: 4096, CompactionReserveTokens: 1024, NcpuMoe: 0, KvOffloadLayers: 0, VisionEnabled: false, VisionOffload: false, VisionImageRetention: 8, VisionMaxImagePixels: 0, ParallelSlots: 1, ReviewerSlot: false, UBatchSize: 512, CacheRam: 2048, CacheRecurrentRam: 4096,
  DiskCacheDir: null, DiskCacheSizeMiB: 51200, DiskCacheCheckpointInterval: 2048, RamDiskCache: false, RamDiskCacheGiB: 10, NgramRam: false, ToolFormat: 'auto',
  KvCacheQuantization: 'f16', Temperature: 0.7, TopP: 0.9, TopK: 40, MinP: 0.05, PresencePenalty: 0, RepetitionPenalty: 1.1,
  Reasoning: 'off', ReasoningEffort: 'xhigh', ReasoningContent: false, PreserveThinking: false, MaintainPerStepThinking: false,
  SpeculativeEnabled: false,
  SpeculativeDraftMax: 16, SpeculativeDynamic: true, HybridDraftTokens: 5, SparseDraftHead: 0, DraftMaxRows: 0, CacheAuto: false, CacheContexts: 1.1, ReasoningBudget: 128, ReasoningBudgetMessage: '',
  StartupTimeoutMs: 1000, HealthcheckTimeoutMs: 1000, HealthcheckIntervalMs: 500,
  SleepIdleSeconds: 600, IdleAction: 'unload', UnlockAllSettings: false,
} satisfies DashboardModelRuntimePreset;

export const DASHBOARD_CONFIG = {
  Version: '1', PolicyMode: 'conservative',
  RawLogRetention: true, ExpandReads: true, PromptPrefix: '',
  Inference: { Thinking: { Enabled: false, Preserve: false } },
  OperationModeAllowedTools: { summary: ['read_lines'], 'read-only': ['read_lines'], full: ['read_lines'] },
  Presets: [PRESET, CUSTOM_PRESET],
  Runtime: { Engine: {} },
  Thresholds: { MinCharactersForSummary: 10, MinLinesForSummary: 2 },
  Interactive: { Enabled: true, WrappedCommands: ['npm test'], IdleTimeoutMs: 1000, MaxTranscriptCharacters: 2000, TranscriptRetention: true },
  Server: {
    ModelPresets: { Presets: [MANAGED_PRESET], ActivePresetId: MANAGED_PRESET.id },
    Engines: { Exl3: { Managed: true, WorkingDirectory: '', PythonPath: 'python', Entrypoint: 'tabbyAPI/main.py', ModelRoot: '', AdminApiKey: '', ShutdownTimeoutMs: 10000, Environment: {}, RamDisk: { DriveLetter: 'S' } } },
  },
  WebSearch: {
    EnabledDefault: true,
    Providers: { tavily: { Enabled: true, ApiKey: 'secret-key' }, firecrawl: { Enabled: false, ApiKey: '' } },
    ProviderOrder: ['tavily', 'firecrawl'], ResultCount: 5, FetchMaxPages: 3, TimeoutMs: 15000, FetchMaxCharacters: 12000,
  },
  Assistant: DEFAULT_ASSISTANT_CONFIG,
  Gmail: DEFAULT_GMAIL_CONFIG,
} satisfies DashboardConfig;

export const SECOND_MODEL_PRESET = {
  ...MANAGED_PRESET, id: 'model-b', label: 'Model B', Model: 'model-b',
} satisfies DashboardModelRuntimePreset;

/** Two model presets, so operation presets can be routed to a model other than the active one. */
export const TWO_MODEL_DASHBOARD_CONFIG = {
  ...DASHBOARD_CONFIG,
  Server: {
    ...DASHBOARD_CONFIG.Server,
    ModelPresets: { Presets: [MANAGED_PRESET, SECOND_MODEL_PRESET], ActivePresetId: MANAGED_PRESET.id },
  },
} satisfies DashboardConfig;

/** An empty, measured session's usage; tests spread it and override what they exercise. */
export const CONTEXT_USAGE: ContextUsage = {
  contextWindowTokens: 100,
  chatUsedTokens: 0,
  thinkingUsedTokens: 0,
  toolUsedTokens: 0,
  imageUsedTokens: 0,
  totalUsedTokens: 0,
  remainingTokens: 100,
  warnThresholdTokens: 80,
  shouldCondense: false,
  usedTokensMeasured: true,
  estimatedTokenFallbackTokens: 0,
  providerOverheadTokens: 0,
};

export const CHAT_SESSION_RESPONSE: ChatSessionResponse = {
  session: {
    id: 's1',
    title: 'Session',
    modelPresetOverrideId: null, reasoningEffortOverride: null, reasoningEffort: 'xhigh', defaultModelPreset: { id: 'test-model', label: 'Test model' }, modelPresetId: 'test-model',
    model: null,
    contextWindowTokens: 100,
    planRepoRoot: 'C:/repo',
    orchestratorRunId: null,
    createdAtUtc: '2026-06-03T12:00:00.000Z',
    updatedAtUtc: '2026-06-03T12:00:00.000Z',
    sessionThroughput: { promptTokensPerSecond: null, generationTokensPerSecond: null },
    messages: [],
  },
  contextUsage: CONTEXT_USAGE,
};
