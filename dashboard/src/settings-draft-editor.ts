import {
  addModelPreset,
  deleteModelPreset,
  getModelPresetAssignments,
} from './model-runtime-presets.ts';
import {
  applyOperationModeDefaults,
  applyPresetKindDefaults,
  getDefaultToolsForOperationMode,
  PRESET_TOOL_OPTIONS,
} from './preset-editor.ts';
import type { ModelPresetField, ModelProfile } from '@siftkit/contracts';
import { cloneDashboardConfig } from './lib/format.ts';
import {
  getMlaKvCacheEquivalent,
  getProfileIgnoredFields,
  getReasoningEffortOptions,
} from '../../src/inference-presets/preset-compatibility.ts';
import {
  deriveRuntimeModelId,
  syncDerivedSettingsFields,
} from './settings-runtime.ts';
import type {
  AssistantConfig,
  DashboardConfig,
  DashboardModelRuntimePreset,
  DashboardPreset,
  DashboardPresetKind,
  DashboardPresetOperationMode,
  DashboardPresetSurface,
  DashboardPresetToolName,
  ModelKvCacheQuantization,
  ModelIdleAction,
  ModelPresetSettings,
  ReasoningEffort,
  WebSearchProviderId,
} from './types.ts';

export type GeneralStringField = 'Version' | 'PolicyMode' | 'PromptPrefix';
export type GeneralBooleanField = 'RawLogRetention' | 'ExpandReads';
export type ThresholdIntegerField = 'MinCharactersForSummary' | 'MinLinesForSummary';
export type InteractiveBooleanField = 'Enabled' | 'TranscriptRetention';
export type InteractiveIntegerField = 'IdleTimeoutMs' | 'MaxTranscriptCharacters';
export type WebSearchIntegerField = 'ResultCount' | 'TimeoutMs' | 'FetchMaxPages' | 'FetchMaxCharacters';
export type PresetStringField = 'label' | 'description' | 'promptPrefix';
export type PresetBooleanField =
  | 'includeAgentsMd' | 'includeRepoFileListing' | 'repoRootRequired' | 'assistantMemory';
export type ModelStringField = 'label' | 'ToolFormat';
export type ModelNullableStringField = 'Model' | 'BaseUrl' | 'ModelPath' | 'ReasoningBudgetMessage' | 'DiskCacheDir';
export type ModelIntegerField =
  | 'NumCtx'
  | 'CompactionReserveTokens'
  | 'NcpuMoe'
  | 'KvOffloadLayers'
  | 'ParallelSlots'
  | 'UBatchSize'
  | 'CacheRam'
  | 'CacheRecurrentRam'
  | 'DiskCacheSizeMiB'
  | 'DiskCacheCheckpointInterval'
  | 'RamDiskCacheGiB'
  | 'TopK'
  | 'SpeculativeDraftMax'
  | 'HybridDraftTokens'
  | 'DraftMaxRows'
  | 'SparseDraftHead'
  | 'ReasoningBudget'
  | 'StartupTimeoutMs'
  | 'HealthcheckTimeoutMs'
  | 'HealthcheckIntervalMs'
  | 'SleepIdleSeconds'
  | 'VisionImageRetention'
  | 'VisionMaxImagePixels';
export type ModelFloatField =
  | 'CacheContexts'
  | 'Temperature'
  | 'TopP'
  | 'MinP'
  | 'PresencePenalty'
  | 'RepetitionPenalty';
/**
 * Every boolean the preset contract declares is settable through `set-model-boolean`, so a field
 * added to the contract cannot be silently left un-editable. `ReasoningContent` is the one
 * exception: it owns `set-model-reasoning-content`, which also clears dependent thinking fields.
 */
export type ModelBooleanField = Exclude<
  { [K in keyof ModelPresetSettings]: ModelPresetSettings[K] extends boolean ? K : never }[keyof ModelPresetSettings],
  'ReasoningContent'
>;

function isModelBooleanField(preset: DashboardModelRuntimePreset, field: ModelPresetField): field is ModelBooleanField {
  return field !== 'ReasoningContent' && typeof preset[field] === 'boolean';
}

export type DashboardSettingsDraftAction =
  | { type: 'set-assistant'; value: AssistantConfig }
  | { type: 'set-general-string'; field: GeneralStringField; value: string }
  | { type: 'set-general-boolean'; field: GeneralBooleanField; value: boolean }
  | { type: 'set-exl3-cpu-threads'; value: string }
  | { type: 'set-threshold-integer'; field: ThresholdIntegerField; value: number }
  | {
      type: 'set-operation-tool-enabled';
      operationMode: DashboardPresetOperationMode;
      tool: DashboardPresetToolName;
      enabled: boolean;
    }
  | { type: 'set-interactive-boolean'; field: InteractiveBooleanField; value: boolean }
  | { type: 'set-interactive-integer'; field: InteractiveIntegerField; value: number }
  | { type: 'set-interactive-wrapped-commands'; value: string[] }
  | { type: 'set-web-search-primary-provider'; provider: WebSearchProviderId }
  | { type: 'set-web-search-enabled-default'; value: boolean }
  | { type: 'set-web-search-provider-enabled'; provider: WebSearchProviderId; value: boolean }
  | { type: 'set-web-search-provider-api-key'; provider: WebSearchProviderId; value: string }
  | { type: 'set-web-search-integer'; field: WebSearchIntegerField; value: number }
  | { type: 'set-preset-string'; presetId: string; field: PresetStringField; value: string }
  | { type: 'set-preset-kind'; presetId: string; value: DashboardPresetKind }
  | { type: 'set-preset-operation-mode'; presetId: string; value: DashboardPresetOperationMode }
  | { type: 'set-preset-tool-enabled'; presetId: string; tool: DashboardPresetToolName; enabled: boolean }
  | { type: 'set-preset-surface-enabled'; presetId: string; surface: DashboardPresetSurface; enabled: boolean }
  | { type: 'set-preset-boolean'; presetId: string; field: PresetBooleanField; value: boolean }
  | { type: 'set-preset-max-turns'; presetId: string; value: number | null }
  | { type: 'set-preset-model'; presetId: string; value: string | null }
  | { type: 'set-preset-autoload-file'; presetId: string; index: number; value: string }
  | { type: 'add-preset-autoload-file'; presetId: string }
  | { type: 'remove-preset-autoload-file'; presetId: string; index: number }
  | { type: 'set-summary-default-preset'; presetId: string }
  | { type: 'add-preset'; presetId: string; label: string }
  | { type: 'delete-preset'; presetId: string }
  | { type: 'set-active-model-preset'; presetId: string }
  | { type: 'set-model-string'; presetId: string; field: ModelStringField; value: string }
  | { type: 'set-model-nullable-string'; presetId: string; field: ModelNullableStringField; value: string | null }
  | { type: 'set-model-path'; presetId: string; value: string | null }
  | { type: 'set-model-integer'; presetId: string; field: ModelIntegerField; value: number }
  | { type: 'set-model-float'; presetId: string; field: ModelFloatField; value: number }
  | { type: 'set-model-boolean'; presetId: string; field: ModelBooleanField; value: boolean }
  | { type: 'set-model-idle-action'; presetId: string; value: ModelIdleAction }
  | { type: 'set-model-kv-cache-quantization'; presetId: string; value: ModelKvCacheQuantization }
  | { type: 'set-model-reasoning'; presetId: string; value: 'on' | 'off' }
  | { type: 'set-model-reasoning-effort'; presetId: string; value: ReasoningEffort }
  | { type: 'set-model-reasoning-content'; presetId: string; value: boolean }
  | { type: 'apply-model-profile'; presetId: string; profile: ModelProfile }
  | { type: 'apply-model-sampling'; presetId: string; profile: ModelProfile }
  | { type: 'add-model-preset' }
  | { type: 'delete-model-preset'; presetId: string };

export class DashboardSettingsDraftEditor {
  private readonly config: DashboardConfig;

  constructor(config: DashboardConfig) {
    this.config = cloneDashboardConfig(config);
  }

  apply(action: DashboardSettingsDraftAction): void {
    switch (action.type) {
      case 'set-assistant':
        this.config.Assistant = structuredClone(action.value);
        return;
      case 'set-general-string':
        this.config[action.field] = action.value;
        return;
      case 'set-general-boolean':
        this.config[action.field] = action.value;
        return;
      case 'set-exl3-cpu-threads': {
        const environment = this.config.Server.Engines.Exl3.Environment;
        if (action.value === '') delete environment.EXL3_MOE_CPU_THREADS;
        else environment.EXL3_MOE_CPU_THREADS = action.value;
        return;
      }
      case 'set-threshold-integer':
        this.config.Thresholds[action.field] = action.value;
        return;
      case 'set-operation-tool-enabled':
        this.config.OperationModeAllowedTools[action.operationMode] = this.setToolEnabled(
          this.config.OperationModeAllowedTools[action.operationMode],
          action.tool,
          action.enabled,
        );
        return;
      case 'set-interactive-boolean':
        this.config.Interactive[action.field] = action.value;
        return;
      case 'set-interactive-integer':
        this.config.Interactive[action.field] = action.value;
        return;
      case 'set-interactive-wrapped-commands':
        this.config.Interactive.WrappedCommands = [...action.value];
        return;
      case 'set-web-search-primary-provider':
        this.config.WebSearch.ProviderOrder = action.provider === 'tavily'
          ? ['tavily', 'firecrawl']
          : ['firecrawl', 'tavily'];
        return;
      case 'set-web-search-enabled-default':
        this.config.WebSearch.EnabledDefault = action.value;
        return;
      case 'set-web-search-provider-enabled':
        this.config.WebSearch.Providers[action.provider].Enabled = action.value;
        return;
      case 'set-web-search-provider-api-key':
        this.config.WebSearch.Providers[action.provider].ApiKey = action.value;
        return;
      case 'set-web-search-integer':
        this.config.WebSearch[action.field] = action.value;
        return;
      case 'set-preset-string':
        this.requirePreset(action.presetId)[action.field] = action.value;
        return;
      case 'set-preset-kind':
        applyPresetKindDefaults(this.requirePreset(action.presetId), action.value);
        return;
      case 'set-preset-operation-mode':
        applyOperationModeDefaults(this.requirePreset(action.presetId), action.value);
        return;
      case 'set-preset-tool-enabled': {
        const preset = this.requirePreset(action.presetId);
        preset.allowedTools = this.setToolEnabled(preset.allowedTools, action.tool, action.enabled);
        return;
      }
      case 'set-preset-surface-enabled':
        this.setPresetSurfaceEnabled(action.presetId, action.surface, action.enabled);
        return;
      case 'set-preset-boolean':
        this.requirePreset(action.presetId)[action.field] = action.value;
        return;
      case 'set-preset-max-turns':
        this.requirePreset(action.presetId).maxTurns = action.value;
        return;
      case 'set-preset-model':
        this.requirePreset(action.presetId).modelPresetId = action.value === null ? null : this.requireModelPreset(action.value).id;
        return;
      case 'set-preset-autoload-file': {
        const preset = this.requirePreset(action.presetId);
        this.requireAutoloadIndex(preset, action.index);
        preset.autoloadFiles[action.index] = action.value;
        return;
      }
      case 'add-preset-autoload-file':
        this.requirePreset(action.presetId).autoloadFiles.push('');
        return;
      case 'remove-preset-autoload-file': {
        const preset = this.requirePreset(action.presetId);
        this.requireAutoloadIndex(preset, action.index);
        preset.autoloadFiles.splice(action.index, 1);
        return;
      }
      case 'set-summary-default-preset':
        this.setSummaryDefaultPreset(action.presetId);
        return;
      case 'add-preset':
        this.addPreset(action.presetId, action.label);
        return;
      case 'delete-preset':
        this.deletePreset(action.presetId);
        return;
      case 'set-active-model-preset':
        this.config.Server.ModelPresets.ActivePresetId = this.requireModelPreset(action.presetId).id;
        return;
      case 'set-model-string':
        this.requireModelPreset(action.presetId)[action.field] = action.value;
        return;
      case 'set-model-nullable-string':
        this.requireModelPreset(action.presetId)[action.field] = action.value;
        return;
      case 'set-model-path': {
        const preset = this.requireModelPreset(action.presetId);
        preset.ModelPath = action.value;
        preset.Model = deriveRuntimeModelId(action.value) || preset.Model;
        return;
      }
      case 'set-model-integer':
        this.requireModelPreset(action.presetId)[action.field] = action.value;
        return;
      case 'set-model-float':
        this.requireModelPreset(action.presetId)[action.field] = action.value;
        return;
      case 'set-model-boolean': {
        const preset = this.requireModelPreset(action.presetId);
        preset[action.field] = action.value;
        if (action.field === 'VisionEnabled' && !action.value) {
          preset.VisionOffload = false;
        }
        return;
      }
      case 'set-model-idle-action':
        this.requireModelPreset(action.presetId).IdleAction = action.value;
        return;
      case 'set-model-kv-cache-quantization':
        this.requireModelPreset(action.presetId).KvCacheQuantization = action.value;
        return;
      case 'set-model-reasoning':
        this.setModelReasoning(action.presetId, action.value);
        return;
      case 'set-model-reasoning-effort':
        this.requireModelPreset(action.presetId).ReasoningEffort = action.value;
        return;
      case 'set-model-reasoning-content':
        this.setModelReasoningContent(action.presetId, action.value);
        return;
      case 'apply-model-profile':
        this.applyModelProfile(action.presetId, action.profile);
        return;
      case 'apply-model-sampling': {
        const preset = this.requireModelPreset(action.presetId);
        const { temperature, topP, topK } = action.profile.sampling;
        if (temperature !== null) preset.Temperature = temperature;
        if (topP !== null) preset.TopP = topP;
        if (topK !== null) preset.TopK = topK;
        return;
      }
      case 'add-model-preset':
        addModelPreset(this.config);
        return;
      case 'delete-model-preset':
        this.deleteModelPreset(action.presetId);
    }
  }

  getConfig(): DashboardConfig {
    return syncDerivedSettingsFields(this.config);
  }

  private setToolEnabled(
    tools: DashboardPresetToolName[],
    tool: DashboardPresetToolName,
    enabled: boolean,
  ): DashboardPresetToolName[] {
    return PRESET_TOOL_OPTIONS.filter((option) => (
      option === tool ? enabled : tools.includes(option)
    ));
  }

  private setPresetSurfaceEnabled(
    presetId: string,
    surface: DashboardPresetSurface,
    enabled: boolean,
  ): void {
    const preset = this.requirePreset(presetId);
    preset.surfaces = enabled
      ? preset.surfaces.includes(surface)
        ? preset.surfaces
        : [...preset.surfaces, surface]
      : preset.surfaces.filter((entry) => entry !== surface);
  }

  private setSummaryDefaultPreset(presetId: string): void {
    this.requirePreset(presetId);
    for (const preset of this.config.Presets) {
      preset.useForSummary = preset.id === presetId;
    }
  }

  private addPreset(presetId: string, label: string): void {
    if (this.config.Presets.some((preset) => preset.id === presetId)) {
      throw new Error(`Preset already exists: ${presetId}`);
    }
    this.config.Presets.push({
      id: presetId,
      label,
      description: '',
      presetKind: 'summary',
      operationMode: 'summary',
      promptPrefix: '',
      allowedTools: getDefaultToolsForOperationMode('summary'),
      surfaces: ['cli'],
      useForSummary: false,
      builtin: false,
      deletable: true,
      includeAgentsMd: true,
      includeRepoFileListing: true,
      assistantMemory: false,
      autoloadFiles: [],
      repoRootRequired: false,
      maxTurns: null,
      modelPresetId: null,
    });
  }

  private deletePreset(presetId: string): void {
    const preset = this.requirePreset(presetId);
    if (!preset.deletable) {
      throw new Error(`Preset ${presetId} is not deletable.`);
    }
    this.config.Presets = this.config.Presets.filter((entry) => entry.id !== presetId);
  }

  private setModelReasoning(presetId: string, reasoning: 'on' | 'off'): void {
    const preset = this.requireModelPreset(presetId);
    preset.Reasoning = reasoning;
    if (reasoning === 'off') {
      // ReasoningEffort is deliberately not reset: unlike these booleans, whose identity value
      // is `false`, an enum has no "off" member, so clearing it would discard the user's choice.
      preset.ReasoningContent = false;
      preset.PreserveThinking = false;
      preset.MaintainPerStepThinking = false;
      return;
    }
    preset.MaintainPerStepThinking = true;
  }

  /** Brings a locked preset in line with its model: forced thinking on, ignored toggles off. */
  private applyModelProfile(presetId: string, profile: ModelProfile): void {
    const preset = this.requireModelPreset(presetId);
    if (preset.UnlockAllSettings) return;
    if (!preset.ExternalServerEnabled) preset.KvOffloadLayers = Math.min(preset.KvOffloadLayers, profile.offloadableKvLayers);
    for (const field of getProfileIgnoredFields(profile)) {
      if (field === 'Reasoning') {
        if (preset.Reasoning === 'off') this.setModelReasoning(presetId, 'on');
      } else if (isModelBooleanField(preset, field)) {
        preset[field] = false;
      }
    }
    const efforts = getReasoningEffortOptions(preset, profile);
    const deepestEffort = efforts[efforts.length - 1];
    if (deepestEffort !== undefined && !efforts.includes(preset.ReasoningEffort)) preset.ReasoningEffort = deepestEffort;
    preset.KvCacheQuantization = getMlaKvCacheEquivalent(preset, profile, preset.KvCacheQuantization) ?? preset.KvCacheQuantization;
  }

  private setModelReasoningContent(presetId: string, enabled: boolean): void {
    const preset = this.requireModelPreset(presetId);
    preset.ReasoningContent = enabled;
    if (!enabled) {
      preset.PreserveThinking = false;
    }
  }

  private deleteModelPreset(presetId: string): void {
    this.requireModelPreset(presetId);
    if (this.config.Server.ModelPresets.Presets.length <= 1) {
      throw new Error('Cannot delete the final model preset.');
    }
    const assignments = getModelPresetAssignments(this.config, presetId);
    if (assignments.length > 0) {
      const labels = assignments.map((preset) => preset.label).join(', ');
      throw new Error(`Model preset ${presetId} is assigned to ${labels}; reassign them before deleting it.`);
    }
    deleteModelPreset(this.config, presetId);
  }

  private requirePreset(presetId: string): DashboardPreset {
    const preset = this.config.Presets.find((entry) => entry.id === presetId);
    if (!preset) {
      throw new Error(`Unknown preset: ${presetId}`);
    }
    return preset;
  }

  private requireAutoloadIndex(preset: DashboardPreset, index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= preset.autoloadFiles.length) {
      throw new Error(`Invalid autoload file index ${index} for preset ${preset.id}`);
    }
  }

  private requireModelPreset(presetId: string): DashboardModelRuntimePreset {
    const preset = this.config.Server.ModelPresets.Presets.find((entry) => entry.id === presetId);
    if (!preset) {
      throw new Error(`Unknown model preset: ${presetId}`);
    }
    return preset;
  }
}
