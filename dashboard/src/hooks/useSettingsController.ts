import { useEffect, useState } from 'react';
import {
  getDashboardConfig,
  getDashboardHealth,
  getModelProfile,
  pickManagedFile,
  restartBackend,
  testInferenceBaseUrl as testInferenceBaseUrlRequest,
  updateDashboardConfig,
} from '../api.ts';
import { createPresetIdFromLabel } from '../dashboard-presets.ts';
import {
  getFallbackPresetId,
  getNextPresetIdAfterDelete,
} from '../preset-editor.ts';
import {
  DashboardSettingsDraftEditor,
  type DashboardSettingsDraftAction,
} from '../settings-draft-editor.ts';
import type {
  AssistantSettingsActions,
  GeneralSettingsActions,
  InteractiveSettingsActions,
  ModelPresetSettingsActions,
  PresetSettingsActions,
  ToolPolicySettingsActions,
  WebSearchSettingsActions,
} from '../settings-action-groups.ts';
import {
  currentModelProfile,
  getDirtyActionRequirement,
  isBackendRestartSupported,
  type DirtyContinuation,
  type ModelProfileStatus,
  type SettingsPathPickerBusyTarget,
} from '../settings-flow.ts';
import { type SettingsSectionId } from '../settings-sections.ts';
import { cloneDashboardConfig, getDashboardConfigSignature } from '../lib/format.ts';
import type { ManagedFilePickerTarget } from '@siftkit/contracts';
import type {
  DashboardConfig,
  DashboardModelRuntimePreset,
  ProviderQuota,
  WebSearchUsage,
} from '../types.ts';
import type { SettingsTabProps } from '../tabs/SettingsTab.tsx';
import type { ToastLevel } from './useToasts.ts';
import type { TabKey } from '../tab-keys.ts';

export function createUniquePresetId(existingPresets: ReadonlyArray<{ id: string }>, label: string): string {
  const baseId = createPresetIdFromLabel(label);
  if (!existingPresets.some((preset) => preset.id === baseId)) {
    return baseId;
  }
  let counter = 2;
  while (existingPresets.some((preset) => preset.id === `${baseId}-${counter}`)) {
    counter += 1;
  }
  return `${baseId}-${counter}`;
}

export type SettingsController = {
  tabProps: SettingsTabProps;
  dashboardConfig: DashboardConfig | null;
  selectedModelPreset: DashboardModelRuntimePreset | null;
  maintainPerStepThinkingForCurrentPreset: boolean;
  settingsDirty: boolean;
  confirm: {
    show: boolean;
    saving: boolean;
    actionBusy: boolean;
    onSave(): Promise<void>;
    onDiscard(): void;
    onCancel(): void;
  };
  onRequestTabChange(nextTab: TabKey): void;
  restartDashboardBackendCore(): Promise<boolean>;
};

export function useSettingsController(deps: {
  enqueueToast: (level: ToastLevel, text: string) => void;
  requestDashboardDataRefresh: () => void;
  tab: string;
  webSearchUsage: WebSearchUsage | null;
  webSearchQuota: ProviderQuota[] | null;
  onSwitchTab: (tab: TabKey) => void;
}): SettingsController {
  const [dashboardConfig, setDashboardConfig] = useState<DashboardConfig | null>(null);
  const [savedDashboardConfig, setSavedDashboardConfig] = useState<DashboardConfig | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(false);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsRestarting, setSettingsRestarting] = useState(false);
  const [settingsPathPickerBusyTarget, setSettingsPathPickerBusyTarget] = useState<SettingsPathPickerBusyTarget | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsSavedAtUtc, setSettingsSavedAtUtc] = useState<string | null>(null);
  const [activeSettingsSection, setActiveSettingsSection] = useState<SettingsSectionId>('general');
  const [selectedSettingsPresetId, setSelectedSettingsPresetId] = useState<string | null>(null);
  const [pendingSettingsContinuation, setPendingSettingsContinuation] = useState<DirtyContinuation | null>(null);
  const [showSettingsConfirm, setShowSettingsConfirm] = useState(false);
  const [modelProfileStatus, setModelProfileStatus] = useState<ModelProfileStatus>({ state: 'no-path' });

  const settingsDirty = dashboardConfig !== null
    && savedDashboardConfig !== null
    && getDashboardConfigSignature(dashboardConfig) !== getDashboardConfigSignature(savedDashboardConfig);
  const settingsActionBusy = settingsLoading || settingsSaving || settingsRestarting || settingsPathPickerBusyTarget !== null;
  const selectedSettingsPreset = dashboardConfig
    ? dashboardConfig.Presets.find((preset) => preset.id === selectedSettingsPresetId) ?? dashboardConfig.Presets[0] ?? null
    : null;
  const selectedModelPreset = dashboardConfig
    ? dashboardConfig.Server.ModelPresets.Presets.find((preset) => preset.id === dashboardConfig.Server.ModelPresets.ActivePresetId)
      ?? dashboardConfig.Server.ModelPresets.Presets[0]
      ?? null
    : null;
  const settingsRestartSupported = isBackendRestartSupported(selectedModelPreset);
  const maintainPerStepThinkingForCurrentPreset = selectedModelPreset?.Reasoning === 'on'
    ? selectedModelPreset.MaintainPerStepThinking !== false
    : false;

  useEffect(() => {
    if (deps.tab !== 'settings' && dashboardConfig !== null) {
      return;
    }
    let cancelled = false;
    async function refreshConfig() {
      setSettingsLoading(true);
      setSettingsError(null);
      try {
        const response = await getDashboardConfig();
        if (!cancelled) {
          const synced = cloneDashboardConfig(response);
          setDashboardConfig(synced);
          setSavedDashboardConfig(cloneDashboardConfig(synced));
        }
      } catch (error) {
        if (!cancelled) {
          setSettingsError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!cancelled) {
          setSettingsLoading(false);
        }
      }
    }
    void refreshConfig();
    return () => { cancelled = true; };
  }, [deps.tab]);

  useEffect(() => {
    setSelectedSettingsPresetId((previous) => getFallbackPresetId(dashboardConfig?.Presets ?? [], previous));
  }, [dashboardConfig]);

  const selectedModelPresetId = selectedModelPreset?.id ?? null;
  const selectedModelPath = selectedModelPreset?.ModelPath ?? null;
  const selectedModelUnlocked = selectedModelPreset?.UnlockAllSettings ?? false;
  useEffect(() => {
    if (selectedModelPresetId === null || selectedModelPath === null) {
      setModelProfileStatus({ state: 'no-path' });
      return;
    }
    let cancelled = false;
    async function identifyModel(presetId: string, modelPath: string) {
      setModelProfileStatus({ state: 'identifying' });
      try {
        const { profile } = await getModelProfile(modelPath);
        if (!cancelled) setModelProfileStatus({ state: 'identified', presetId, modelPath, profile });
      } catch (error) {
        if (!cancelled) setModelProfileStatus({ state: 'unidentified', error: error instanceof Error ? error.message : String(error) });
      }
    }
    void identifyModel(selectedModelPresetId, selectedModelPath);
    return () => { cancelled = true; };
  }, [selectedModelPresetId, selectedModelPath]);

  // Applies on identification and again whenever the preset is re-locked.
  useEffect(() => {
    const status = currentModelProfile(modelProfileStatus, selectedModelPresetId, selectedModelPath);
    if (status.state !== 'identified' || selectedModelUnlocked) return;
    applySettingsAction({ type: 'apply-model-profile', presetId: status.presetId, profile: status.profile });
  }, [modelProfileStatus, selectedModelUnlocked, selectedModelPresetId, selectedModelPath]);

  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (deps.tab !== 'settings' || !settingsDirty) {
        return;
      }
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [settingsDirty, deps.tab]);

  function applySettingsAction(action: DashboardSettingsDraftAction): void {
    setDashboardConfig((previous) => {
      if (!previous) {
        return previous;
      }
      const editor = new DashboardSettingsDraftEditor(previous);
      editor.apply(action);
      return editor.getConfig();
    });
    setSettingsSavedAtUtc(null);
  }

  function getSelectedModelPresetId(): string | null {
    return selectedModelPreset?.id ?? null;
  }

  const generalActions: GeneralSettingsActions = {
    setString(field, value) {
      applySettingsAction({ type: 'set-general-string', field, value });
    },
    setBoolean(field, value) {
      applySettingsAction({ type: 'set-general-boolean', field, value });
    },
    setExl3CpuThreads(value) {
      applySettingsAction({ type: 'set-exl3-cpu-threads', value });
    },
  };

  const toolPolicyActions: ToolPolicySettingsActions = {
    setToolEnabled(operationMode, tool, enabled) {
      applySettingsAction({ type: 'set-operation-tool-enabled', operationMode, tool, enabled });
    },
  };

  const presetActions: PresetSettingsActions = {
    selectPreset(presetId) {
      setSelectedSettingsPresetId(presetId);
    },
    setString(presetId, field, value) {
      applySettingsAction({ type: 'set-preset-string', presetId, field, value });
    },
    setKind(presetId, value) {
      applySettingsAction({ type: 'set-preset-kind', presetId, value });
    },
    setOperationMode(presetId, value) {
      applySettingsAction({ type: 'set-preset-operation-mode', presetId, value });
    },
    setToolEnabled(presetId, tool, enabled) {
      applySettingsAction({ type: 'set-preset-tool-enabled', presetId, tool, enabled });
    },
    setSurfaceEnabled(presetId, surface, enabled) {
      applySettingsAction({ type: 'set-preset-surface-enabled', presetId, surface, enabled });
    },
    setAgentsMdEnabled(presetId, enabled) {
      applySettingsAction({ type: 'set-preset-boolean', presetId, field: 'includeAgentsMd', value: enabled });
    },
    setRepoFileListingEnabled(presetId, enabled) {
      applySettingsAction({ type: 'set-preset-boolean', presetId, field: 'includeRepoFileListing', value: enabled });
    },
    setAssistantMemoryEnabled(presetId, enabled) {
      applySettingsAction({ type: 'set-preset-boolean', presetId, field: 'assistantMemory', value: enabled });
    },
    setAutoloadFile(presetId, index, value) {
      applySettingsAction({ type: 'set-preset-autoload-file', presetId, index, value });
    },
    pickAutoloadFile(presetId, index) {
      return onPickPresetAutoloadFile(presetId, index);
    },
    addAutoloadFile(presetId) {
      applySettingsAction({ type: 'add-preset-autoload-file', presetId });
    },
    removeAutoloadFile(presetId, index) {
      applySettingsAction({ type: 'remove-preset-autoload-file', presetId, index });
    },
    setSummaryDefault(presetId) {
      applySettingsAction({ type: 'set-summary-default-preset', presetId });
    },
    setModelPreset(presetId, value) {
      applySettingsAction({ type: 'set-preset-model', presetId, value });
    },
    addPreset() {
      if (!dashboardConfig) {
        return;
      }
      const presetId = createUniquePresetId(
        dashboardConfig.Presets,
        `custom-preset-${dashboardConfig.Presets.length + 1}`,
      );
      const label = `Custom Preset ${Math.max(
        1,
        dashboardConfig.Presets.filter((preset) => preset.deletable).length + 1,
      )}`;
      applySettingsAction({ type: 'add-preset', presetId, label });
      setSelectedSettingsPresetId(presetId);
    },
    deletePreset(presetId) {
      if (!dashboardConfig) {
        return;
      }
      const nextPresetId = getNextPresetIdAfterDelete(dashboardConfig.Presets, presetId);
      applySettingsAction({ type: 'delete-preset', presetId });
      setSelectedSettingsPresetId(nextPresetId);
    },
  };

  const interactiveActions: InteractiveSettingsActions = {
    setThreshold(field, value) {
      applySettingsAction({ type: 'set-threshold-integer', field, value });
    },
    setInteger(field, value) {
      applySettingsAction({ type: 'set-interactive-integer', field, value });
    },
    setBoolean(field, value) {
      applySettingsAction({ type: 'set-interactive-boolean', field, value });
    },
    setWrappedCommands(value) {
      applySettingsAction({ type: 'set-interactive-wrapped-commands', value });
    },
  };

  const webSearchActions: WebSearchSettingsActions = {
    setPrimaryProvider(provider) {
      applySettingsAction({ type: 'set-web-search-primary-provider', provider });
    },
    setEnabledDefault(value) {
      applySettingsAction({ type: 'set-web-search-enabled-default', value });
    },
    setProviderEnabled(provider, value) {
      applySettingsAction({ type: 'set-web-search-provider-enabled', provider, value });
    },
    setProviderApiKey(provider, value) {
      applySettingsAction({ type: 'set-web-search-provider-api-key', provider, value });
    },
    setInteger(field, value) {
      applySettingsAction({ type: 'set-web-search-integer', field, value });
    },
  };

  const modelPresetActions: ModelPresetSettingsActions = {
    selectPreset(presetId) {
      applySettingsAction({ type: 'set-active-model-preset', presetId });
    },
    setString(field, value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-string', presetId, field, value });
    },
    setNullableString(field, value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-nullable-string', presetId, field, value });
    },
    setModelPath(value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-path', presetId, value });
    },
    setInteger(field, value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-integer', presetId, field, value });
    },
    setFloat(field, value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-float', presetId, field, value });
    },
    setBoolean(field, value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-boolean', presetId, field, value });
    },
    setIdleAction(value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-idle-action', presetId, value });
    },
    setKvCacheQuantization(value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-kv-cache-quantization', presetId, value });
    },
    setReasoning(value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-reasoning', presetId, value });
    },
    setReasoningEffort(value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-reasoning-effort', presetId, value });
    },
    setReasoningContent(value) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'set-model-reasoning-content', presetId, value });
    },
    applyRecommendedSampling(profile) {
      const presetId = getSelectedModelPresetId();
      if (presetId) applySettingsAction({ type: 'apply-model-sampling', presetId, profile });
    },
    addPreset() {
      applySettingsAction({ type: 'add-model-preset' });
    },
    deletePreset(presetId) {
      applySettingsAction({ type: 'delete-model-preset', presetId });
    },
    pickModelPath() {
      return onPickModelPath();
    },
    testBaseUrl(baseUrl, timeoutMs) {
      return onTestInferenceBaseUrl(baseUrl, timeoutMs);
    },
  };

  const assistantActions: AssistantSettingsActions = {
    replace(value) {
      applySettingsAction({ type: 'set-assistant', value });
    },
  };

  async function saveDashboardSettingsCore(): Promise<boolean> {
    if (!dashboardConfig) {
      return false;
    }
    setSettingsSaving(true);
    setSettingsError(null);
    try {
      const updated = await updateDashboardConfig(dashboardConfig);
      const synced = cloneDashboardConfig(updated);
      setDashboardConfig(synced);
      setSavedDashboardConfig(cloneDashboardConfig(synced));
      setSettingsSavedAtUtc(new Date().toISOString());
      return true;
    } catch (error) {
      setSettingsError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setSettingsSaving(false);
    }
  }

  async function onSaveDashboardSettings(): Promise<void> {
    await saveDashboardSettingsCore();
  }

  async function reloadDashboardSettingsCore(): Promise<boolean> {
    setSettingsLoading(true);
    setSettingsError(null);
    try {
      const response = await getDashboardConfig();
      const synced = cloneDashboardConfig(response);
      setDashboardConfig(synced);
      setSavedDashboardConfig(cloneDashboardConfig(synced));
      setSettingsSavedAtUtc(null);
      return true;
    } catch (error) {
      setSettingsError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setSettingsLoading(false);
    }
  }

  async function onReloadDashboardSettings(): Promise<void> {
    await reloadDashboardSettingsCore();
  }

  async function pickFilePath(
    busyTarget: SettingsPathPickerBusyTarget,
    pickerTarget: ManagedFilePickerTarget,
    initialPath: string | null,
  ): Promise<string | null> {
    setSettingsPathPickerBusyTarget(busyTarget);
    setSettingsError(null);
    try {
      const response = await pickManagedFile(pickerTarget, initialPath);
      return response.cancelled ? null : response.path;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSettingsError(message);
      deps.enqueueToast('error', `Path picker failed: ${message}`);
      return null;
    } finally {
      setSettingsPathPickerBusyTarget(null);
    }
  }

  async function onPickModelPath(): Promise<void> {
    if (!dashboardConfig || !selectedModelPreset) {
      return;
    }
    const picked = await pickFilePath(
      { kind: 'model-preset' },
      'model-preset-path',
      selectedModelPreset.ModelPath,
    );
    if (picked === null) {
      return;
    }
    modelPresetActions.setModelPath(picked);
  }

  async function onPickPresetAutoloadFile(presetId: string, index: number): Promise<void> {
    const preset = dashboardConfig?.Presets.find((entry) => entry.id === presetId);
    if (!preset) {
      return;
    }
    const picked = await pickFilePath(
      { kind: 'preset-autoload', presetId, index },
      'preset-autoload-file',
      preset.autoloadFiles[index] ?? null,
    );
    if (picked === null) {
      return;
    }
    presetActions.setAutoloadFile(presetId, index, picked);
  }

  async function onTestInferenceBaseUrl(baseUrl: string, timeoutMs: number): Promise<void> {
    setSettingsError(null);
    try {
      const response = await testInferenceBaseUrlRequest(baseUrl, timeoutMs);
      if (!response.ok) {
        throw new Error(response.error || `Inference engine test failed with status ${response.statusCode}`);
      }
      setSettingsSavedAtUtc(new Date().toISOString());
      deps.enqueueToast('info', `Inference engine reachable at ${response.baseUrl || baseUrl}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSettingsError(message);
      deps.enqueueToast('error', `Inference engine test failed: ${message}`);
    }
  }

  function discardDashboardSettingsChanges(): void {
    if (!savedDashboardConfig) {
      return;
    }
    setDashboardConfig(cloneDashboardConfig(savedDashboardConfig));
    setSettingsError(null);
  }

  async function restartDashboardBackendCore(): Promise<boolean> {
    setSettingsRestarting(true);
    setSettingsError(null);
    try {
      const response = await restartBackend();
      if (!response.ok || !response.restarted) {
        const message = response.error || 'Backend restart failed.';
        setSettingsError(message);
        deps.enqueueToast('error', `Backend restart failed: ${message}`);
        return false;
      }
      await getDashboardHealth();
      const reloaded = await reloadDashboardSettingsCore();
      if (reloaded) {
        deps.enqueueToast('info', 'Backend restarted.');
      }
      return reloaded;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSettingsError(message);
      deps.enqueueToast('error', `Backend restart failed: ${message}`);
      return false;
    } finally {
      setSettingsRestarting(false);
    }
  }

  async function continueSettingsAction(continuation: DirtyContinuation): Promise<void> {
    if (continuation.kind === 'switch-section') {
      setActiveSettingsSection(continuation.nextSection);
      return;
    }
    if (continuation.kind === 'switch-tab') {
      deps.onSwitchTab(continuation.nextTab);
      return;
    }
    if (continuation.kind === 'reload-settings') {
      await reloadDashboardSettingsCore();
      return;
    }
    await restartDashboardBackendCore();
  }

  function closeSettingsConfirm(): void {
    setShowSettingsConfirm(false);
    setPendingSettingsContinuation(null);
  }

  function requestSettingsAction(continuation: DirtyContinuation): void {
    if (getDirtyActionRequirement(settingsDirty, continuation.kind) === 'confirm') {
      setPendingSettingsContinuation(continuation);
      setShowSettingsConfirm(true);
      return;
    }
    void continueSettingsAction(continuation);
  }

  async function onConfirmSaveSettingsAction(): Promise<void> {
    if (!pendingSettingsContinuation) {
      return;
    }
    const continuation = pendingSettingsContinuation;
    const saved = await saveDashboardSettingsCore();
    if (!saved) {
      return;
    }
    closeSettingsConfirm();
    await continueSettingsAction(continuation);
  }

  function onConfirmDiscardSettingsAction(): void {
    if (!pendingSettingsContinuation) {
      return;
    }
    const continuation = pendingSettingsContinuation;
    discardDashboardSettingsChanges();
    closeSettingsConfirm();
    void continueSettingsAction(continuation);
  }

  function onRequestTabChange(nextTab: TabKey): void {
    if (deps.tab === 'settings' && nextTab !== 'settings') {
      requestSettingsAction({ kind: 'switch-tab', nextTab });
      return;
    }
    deps.onSwitchTab(nextTab);
  }

  const tabProps: SettingsTabProps = {
    activeSettingsSection,
    dashboardConfig,
    selectedSettingsPreset,
    selectedModelPreset,
    selectedSettingsPresetId,
    webSearchUsage: deps.webSearchUsage,
    webSearchQuota: deps.webSearchQuota,
    settingsLoading,
    settingsError,
    settingsDirty,
    settingsSavedAtUtc,
    settingsActionBusy,
    settingsRestartSupported,
    settingsSaving,
    settingsRestarting,
    settingsPathPickerBusyTarget,
    modelProfileStatus,
    requestSettingsAction,
    generalActions,
    toolPolicyActions,
    presetActions,
    interactiveActions,
    webSearchActions,
    modelPresetActions,
    assistantActions,
    onReloadDashboardSettings,
    restartDashboardBackendCore,
    onSaveDashboardSettings,
  };

  return {
    tabProps,
    dashboardConfig,
    selectedModelPreset,
    maintainPerStepThinkingForCurrentPreset,
    settingsDirty,
    confirm: {
      show: showSettingsConfirm,
      saving: settingsSaving,
      actionBusy: settingsActionBusy,
      onSave: onConfirmSaveSettingsAction,
      onDiscard: onConfirmDiscardSettingsAction,
      onCancel: closeSettingsConfirm,
    },
    onRequestTabChange,
    restartDashboardBackendCore,
  };
}
