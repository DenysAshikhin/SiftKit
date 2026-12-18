import React from 'react';
import type { ReactNode } from 'react';

import { parseFloatInput, parseIntegerInput } from '../../lib/format.ts';
import { summarizeModelPresetGroup, type ModelPresetGroupId } from './model-preset-groups.ts';
import { SettingsSectionField } from '../../settings/SettingsFields.tsx';
import { ProjectionMapControls } from './ProjectionMapControls.tsx';
import { VisionPresetControls, ModelPresetControl } from './VisionPresetControls.tsx';
import { CACHE_AUTO_LABEL, CACHE_CONTEXTS_LABEL, DRAFT_MAX_ROWS_LABEL, HYBRID_DRAFT_TOKENS_LABEL, KV_OFFLOAD_LABEL, NGRAM_RAM_LABEL, RAM_DISK_CACHE_LABEL, RAM_DISK_SHARING_NOTE, RAM_DISK_SIZE_LABEL, SPARSE_DRAFT_HEAD_LABEL, TOOL_FORMAT_LABEL } from '../../settings-sections.ts';
import { getModelPresetAssignments } from '../../model-runtime-presets.ts';
import { ModelIdleActionSchema, ModelKvCacheQuantizationSchema, ReasoningEffortSchema, TOOL_FORMAT_AUTO, type ModelProfile } from '@siftkit/contracts';
import {
  getMlaKvCacheEquivalent,
  getReasoningEffortOptions,
} from '../../../../src/inference-presets/preset-compatibility.ts';
import { GIB, resolveCacheTierSizes, resolveDiskCacheContextBytes, resolveRamDiskStagingSizes, type CacheTierSizes } from '../../../../src/inference-presets/cache-sizing.ts';
import { ModelProfileBanner } from './ModelProfileBanner.tsx';
import type {
  DashboardConfig,
  DashboardModelRuntimePreset,
} from '../../types.ts';
import type { InferenceRuntimeDashboardStatus } from '@siftkit/contracts';
import type { ModelPresetSettingsActions } from '../../settings-action-groups.ts';
import type { ModelIntegerField } from '../../settings-draft-editor.ts';
import {
  currentModelProfile,
  isModelPresetPickerBusy,
  type ModelProfileStatus,
  type SettingsPathPickerBusyTarget,
} from '../../settings-flow.ts';

export type ModelPresetsSectionProps = {
  dashboardConfig: DashboardConfig | null;
  selectedModelPreset: DashboardModelRuntimePreset | null;
  settingsActionBusy: boolean;
  settingsPathPickerBusyTarget: SettingsPathPickerBusyTarget | null;
  modelPresetActions: ModelPresetSettingsActions;
  runtimeStatus: InferenceRuntimeDashboardStatus | null;
  modelProfileStatus: ModelProfileStatus;
};

const GROUP_TITLES: Record<ModelPresetGroupId, string> = {
  'identity-launch': 'Identity & launch',
  'memory-compute': 'Memory & compute',
  sampling: 'Sampling',
  reasoning: 'Reasoning',
  speculative: 'Speculative decoding',
  lifecycle: 'Lifecycle & health',
};

function ModelPresetGroup({ id, open, summary, onToggle, children }: {
  id: ModelPresetGroupId;
  open: boolean;
  summary: string;
  onToggle(id: ModelPresetGroupId, next: boolean): void;
  children: ReactNode;
}) {
  return (
    <details className="mpg" open={open} onToggle={(event) => onToggle(id, event.currentTarget.open)}>
      <summary>
        <span className="chev">▶</span>
        <span className="gt">{GROUP_TITLES[id]}</span>
        <span className="gsum">{summary}</span>
      </summary>
      <div className="gbody"><div className="fgrid flat">{children}</div></div>
    </details>
  );
}

/** A labelled non-negative integer preset field. */
function PresetIntegerControl({ preset, profile, field, label, modelPresetActions, max, children }: {
  preset: DashboardModelRuntimePreset;
  profile: ModelProfile | null;
  field: ModelIntegerField;
  label: string;
  max?: number | undefined;
  children?: ReactNode;
  modelPresetActions: ModelPresetSettingsActions;
}) {
  return (
    <ModelPresetControl preset={preset} profile={profile} field={field} label={label}>
      <input
        type="number"
        min={0}
        max={max}
        aria-label={label}
        value={preset[field]}
        onChange={(event) => {
          const value = event.currentTarget.valueAsNumber;
          if (!Number.isSafeInteger(value)) return;
          modelPresetActions.setInteger(field, Math.max(0, max === undefined ? value : Math.min(value, max)));
        }}
      />
      {children}
    </ModelPresetControl>
  );
}

/** A RAM tier in MiB: the manual value, or with Auto on the computed size (or why there is none). */
function CacheRamControl({ preset, profile, field, sizes, modelPresetActions }: {
  preset: DashboardModelRuntimePreset;
  profile: ModelProfile | null;
  field: 'CacheRam' | 'CacheRecurrentRam';
  sizes: CacheTierSizes | string | null;
  modelPresetActions: ModelPresetSettingsActions;
}) {
  const computed = sizes === null || typeof sizes === 'string' ? null : (field === 'CacheRam' ? sizes.cacheRamMiB : sizes.recurrentRamMiB);
  return (
    <ModelPresetControl preset={preset} profile={profile} field={field} label={field}>
      <input type="number" min={0} aria-label={field} disabled={sizes !== null} value={sizes === null ? preset[field] : computed ?? ''}
        onChange={(event) => modelPresetActions.setInteger(field, parseIntegerInput(event.target.value, preset[field]))} />
      {typeof sizes === 'string' ? <span className="hint">Cannot auto-size: {sizes}</span> : null}
      {computed === null ? null : <span className="hint">≈ {(computed / 1024).toFixed(1)} GiB</span>}
    </ModelPresetControl>
  );
}

/** The size of one full context in the disk tier, from the profiled geometry. */
function describeRamDiskContext(preset: DashboardModelRuntimePreset, profile: ModelProfile | null): string {
  if (profile === null) return 'Profile the model to see its size per full context.';
  const bytes = resolveDiskCacheContextBytes(preset, profile.cacheGeometry);
  if (typeof bytes === 'string') return `Cannot size: ${bytes}`;
  const staging = resolveRamDiskStagingSizes(preset, profile.cacheGeometry);
  if (typeof staging === 'string') return `Cannot size: ${staging}`;
  const checkpoint = staging.recurrentRamMiB === 0 ? '' : ` and ${String(staging.recurrentRamMiB)} MiB for one recurrent checkpoint`;
  const gib = (value: number) => (value / GIB).toFixed(1);
  const snapshots = bytes.snapshotBytes === 0 ? '' : ` + ${gib(bytes.snapshotBytes)} GiB of snapshots every ${String(preset.DiskCacheCheckpointInterval)} tokens`;
  return `≈ ${gib(bytes.kvBytes + bytes.snapshotBytes)} GiB per full ${(preset.NumCtx / 1000).toFixed(0)}k context: `
    + `${gib(bytes.kvBytes)} GiB KV${snapshots}. ${RAM_DISK_SHARING_NOTE} `
    + `Additional system memory for staging is ${String(staging.cacheRamMiB)} MiB for KV pages${checkpoint}.`;
}

export function ModelPresetsSection({
  dashboardConfig,
  selectedModelPreset,
  settingsActionBusy,
  settingsPathPickerBusyTarget,
  modelPresetActions,
  runtimeStatus,
  modelProfileStatus,
}: ModelPresetsSectionProps) {
  const [openGroups, setOpenGroups] = React.useState<Record<ModelPresetGroupId, boolean>>({
    'identity-launch': true,
    'memory-compute': false,
    sampling: false,
    reasoning: false,
    speculative: false,
    lifecycle: false,
  });
  if (!dashboardConfig || !selectedModelPreset) {
    return null;
  }
  const preset = selectedModelPreset;
  const status = currentModelProfile(modelProfileStatus, preset.id, preset.ModelPath);
  const profile = status.state === 'identified' ? status.profile : null;
  const kvLimit = profile?.offloadableKvLayers;
  const draftOffload = !preset.ExternalServerEnabled && preset.SpeculativeEnabled
    ? Math.min(preset.KvOffloadLayers, profile?.offloadableDraftKvLayers ?? 0) : 0;
  const autoCacheSizes = preset.CacheAuto ? resolveCacheTierSizes(preset, profile?.cacheGeometry ?? 'the model has not been profiled') : null;
  const assignments = getModelPresetAssignments(dashboardConfig, preset.id);
  const runtimeStatusMatchesPreset = runtimeStatus !== null
    && dashboardConfig.Server.ModelPresets.ActivePresetId === preset.id
    && runtimeStatus.activePresetId === preset.id
    && runtimeStatus.model === preset.Model;
  const reasoningEnabled = preset.Reasoning === 'on';
  const reasoningContentEnabled = reasoningEnabled && preset.ReasoningContent;
  const baseUrl = preset.BaseUrl || '';

  function toggleGroup(id: ModelPresetGroupId, next: boolean): void {
    setOpenGroups((previous) => ({ ...previous, [id]: next }));
  }

  const group = (id: ModelPresetGroupId, children: ReactNode): ReactNode => (
    <ModelPresetGroup id={id} open={openGroups[id]} summary={summarizeModelPresetGroup(id, preset)} onToggle={toggleGroup}>
      {children}
    </ModelPresetGroup>
  );

  return (
    <div id="mp-body" className="exl3">
      <div className="mp-toolbar">
        <div className="mp-select">
          Preset
          <select
            aria-label="Model preset"
            value={dashboardConfig.Server.ModelPresets.ActivePresetId}
            onChange={(event) => modelPresetActions.selectPreset(event.target.value)}
            disabled={dashboardConfig.Server.ModelPresets.Presets.length === 0}
          >
            {dashboardConfig.Server.ModelPresets.Presets.map((entry) => (
              <option key={entry.id} value={entry.id}>{entry.label}</option>
            ))}
          </select>
          <span className="active-pill">active</span>
        </div>
        <button type="button" className="ghost-btn" onClick={modelPresetActions.addPreset}>Add</button>
        <button
          type="button"
          className="ghost-btn"
          onClick={() => modelPresetActions.deletePreset(preset.id)}
          disabled={dashboardConfig.Server.ModelPresets.Presets.length <= 1 || assignments.length > 0}
        >
          Delete
        </button>
        {assignments.length > 0 ? (
          <span className="fhint">Assigned to {assignments.map((entry) => entry.label).join(', ')}; reassign before deleting.</span>
        ) : null}
      </div>
      <ModelProfileBanner status={status} preset={preset} modelPresetActions={modelPresetActions} />

      {group('identity-launch', (
        <>
          <SettingsSectionField sectionId="model-presets" label="Preset name">
            <input value={preset.label} onChange={(event) => modelPresetActions.setString('label', event.target.value)} />
          </SettingsSectionField>
          {!preset.ExternalServerEnabled ? (
            <SettingsSectionField sectionId="model-presets" label="Model directory (EXL3)">
              <div className="settings-live-nav-control">
                <input
                  value={preset.ModelPath || ''}
                  onChange={(event) => modelPresetActions.setModelPath(event.target.value.trim() || null)}
                />
                <button type="button" onClick={() => { void modelPresetActions.pickModelPath(); }} disabled={settingsActionBusy}>
                  {isModelPresetPickerBusy(settingsPathPickerBusyTarget) ? 'Opening…' : 'Browse…'}
                </button>
              </div>
            </SettingsSectionField>
          ) : null}
          {!preset.ExternalServerEnabled && preset.ModelPath && (
            <ProjectionMapControls key={JSON.stringify([preset.id, preset.ModelPath])} presetId={preset.id}
              modelPath={preset.ModelPath} strength={preset.ProjectionStrength} actions={modelPresetActions} disabled={settingsActionBusy} />
          )}
          <SettingsSectionField sectionId="model-presets" label="External inference server">
            <label className="settings-live-toggle-control">
              <input type="checkbox" checked={preset.ExternalServerEnabled} onChange={(event) => modelPresetActions.setBoolean('ExternalServerEnabled', event.target.checked)} />
              <span>{preset.ExternalServerEnabled ? 'Enabled' : 'Disabled'}</span>
            </label>
          </SettingsSectionField>
          <SettingsSectionField sectionId="model-presets" label="Base URL">
            <div className="settings-live-nav-control">
              <input value={baseUrl} onChange={(event) => modelPresetActions.setNullableString('BaseUrl', event.target.value || null)} />
              <button type="button" disabled={settingsActionBusy} onClick={() => { void modelPresetActions.testBaseUrl(baseUrl, preset.HealthcheckTimeoutMs); }}>Test</button>
            </div>
          </SettingsSectionField>
          <ModelPresetControl preset={preset} profile={profile} field="ToolFormat" label={TOOL_FORMAT_LABEL}>
            {/* `auto` shows as the placeholder, so clearing the box never leaves literal text to delete. */}
            <input aria-label={TOOL_FORMAT_LABEL} value={preset.ToolFormat === TOOL_FORMAT_AUTO ? '' : preset.ToolFormat} placeholder={TOOL_FORMAT_AUTO}
              onChange={(event) => modelPresetActions.setString('ToolFormat', event.target.value.trim() || TOOL_FORMAT_AUTO)} />
          </ModelPresetControl>
        </>
      ))}

      {group('memory-compute', (
        <>
          <SettingsSectionField sectionId="model-presets" label="NumCtx">
            <input type="number" value={preset.NumCtx} onChange={(event) => modelPresetActions.setInteger('NumCtx', parseIntegerInput(event.target.value, preset.NumCtx))} />
          </SettingsSectionField>
          <SettingsSectionField sectionId="model-presets" label="Compaction reserve">
            <input type="number" min={1} value={preset.CompactionReserveTokens} onChange={(event) => modelPresetActions.setInteger('CompactionReserveTokens', parseIntegerInput(event.target.value, preset.CompactionReserveTokens))} />
          </SettingsSectionField>
          <ModelPresetControl preset={preset} profile={profile} field="NcpuMoe" label="NcpuMoe">
            <input type="number" min={0} value={preset.NcpuMoe} onChange={(event) => modelPresetActions.setInteger('NcpuMoe', parseIntegerInput(event.target.value, preset.NcpuMoe))} />
          </ModelPresetControl>
          <PresetIntegerControl preset={preset} profile={profile} field="KvOffloadLayers" label={KV_OFFLOAD_LABEL}
            max={kvLimit} modelPresetActions={modelPresetActions}>
            {kvLimit === undefined && <span className="hint">{status.state === 'no-path'
              ? 'Select a model to see available layers.' : 'Layer count unavailable.'}</span>}
            {kvLimit !== undefined && (kvLimit > 0 || preset.UnlockAllSettings) &&
              <span className="hint">{kvLimit} {kvLimit === 1 ? 'layer' : 'layers'} available for offload</span>}
            {draftOffload > 0 ? <span className="hint">+ {draftOffload} draft {draftOffload === 1 ? 'layer' : 'layers'} in RAM</span> : null}
          </PresetIntegerControl>
          <ModelPresetControl preset={preset} profile={profile} field="ParallelSlots" label="ParallelSlots">
            <input type="number" value={preset.ParallelSlots} onChange={(event) => modelPresetActions.setInteger('ParallelSlots', parseIntegerInput(event.target.value, preset.ParallelSlots))} />
          </ModelPresetControl>
          <ModelPresetControl preset={preset} profile={profile} field="ReviewerSlot" label="ReviewerSlot">
            <label className="settings-live-toggle-control">
              <input
                type="checkbox"
                aria-label="ReviewerSlot"
                checked={preset.ReviewerSlot}
                onChange={(event) => modelPresetActions.setBoolean('ReviewerSlot', event.target.checked)}
              />
              <span>{preset.ReviewerSlot ? 'Own lane' : 'Shared lane'}</span>
            </label>
          </ModelPresetControl>
          <ModelPresetControl preset={preset} profile={profile} field="UBatchSize" label="UBatchSize">
            <input type="number" value={preset.UBatchSize} onChange={(event) => modelPresetActions.setInteger('UBatchSize', parseIntegerInput(event.target.value, preset.UBatchSize))} />
          </ModelPresetControl>
          <ModelPresetControl preset={preset} profile={profile} field="RamDiskCache" label={RAM_DISK_CACHE_LABEL}>
            <label className="settings-live-toggle-control">
              <input type="checkbox" aria-label={RAM_DISK_CACHE_LABEL} checked={preset.RamDiskCache}
                onChange={(event) => {
                  modelPresetActions.setBoolean('RamDiskCache', event.target.checked);
                  // The RAM disk replaces the preset's own disk cache; the contract rejects both at once.
                  if (event.target.checked && preset.DiskCacheDir !== null) modelPresetActions.setNullableString('DiskCacheDir', null);
                }} />
              <span>{preset.RamDiskCache ? 'On' : 'Off'}</span>
            </label>
          </ModelPresetControl>
          {preset.RamDiskCache ? (
            <ModelPresetControl preset={preset} profile={profile} field="RamDiskCacheGiB" label={RAM_DISK_SIZE_LABEL}>
              <input type="number" min={1} aria-label={RAM_DISK_SIZE_LABEL} value={preset.RamDiskCacheGiB}
                onChange={(event) => modelPresetActions.setInteger('RamDiskCacheGiB', parseIntegerInput(event.target.value, preset.RamDiskCacheGiB))} />
              <span className="hint">{describeRamDiskContext(preset, profile)}</span>
            </ModelPresetControl>
          ) : (
            <>
              <ModelPresetControl preset={preset} profile={profile} field="CacheAuto" label={CACHE_AUTO_LABEL}>
                <label className="settings-live-toggle-control">
                  <input type="checkbox" aria-label={CACHE_AUTO_LABEL} checked={preset.CacheAuto}
                    onChange={(event) => modelPresetActions.setBoolean('CacheAuto', event.target.checked)} />
                  <span>{preset.CacheAuto ? 'Auto' : 'Manual'}</span>
                </label>
              </ModelPresetControl>
              {preset.CacheAuto ? (
                <ModelPresetControl preset={preset} profile={profile} field="CacheContexts" label={CACHE_CONTEXTS_LABEL}>
                  <input type="number" min={0.1} step={0.1} aria-label={CACHE_CONTEXTS_LABEL} value={preset.CacheContexts}
                    onChange={(event) => modelPresetActions.setFloat('CacheContexts', parseFloatInput(event.target.value, preset.CacheContexts))} />
                </ModelPresetControl>
              ) : null}
              <CacheRamControl preset={preset} profile={profile} field="CacheRam" sizes={autoCacheSizes} modelPresetActions={modelPresetActions} />
              <CacheRamControl preset={preset} profile={profile} field="CacheRecurrentRam" sizes={autoCacheSizes} modelPresetActions={modelPresetActions} />
              <ModelPresetControl preset={preset} profile={profile} field="DiskCacheDir" label="Disk cache directory">
                <input value={preset.DiskCacheDir || ''} placeholder="Off" onChange={(event) => modelPresetActions.setNullableString('DiskCacheDir', event.target.value.trim() === '' ? null : event.target.value)} />
              </ModelPresetControl>
              <ModelPresetControl preset={preset} profile={profile} field="DiskCacheSizeMiB" label="Disk cache size (MiB)">
                <input type="number" min={1} value={preset.DiskCacheSizeMiB} onChange={(event) => modelPresetActions.setInteger('DiskCacheSizeMiB', parseIntegerInput(event.target.value, preset.DiskCacheSizeMiB))} />
              </ModelPresetControl>
            </>
          )}
          <ModelPresetControl preset={preset} profile={profile} field="DiskCacheCheckpointInterval" label="Disk checkpoint spacing">
            <input type="number" min={1} value={preset.DiskCacheCheckpointInterval} onChange={(event) => modelPresetActions.setInteger('DiskCacheCheckpointInterval', parseIntegerInput(event.target.value, preset.DiskCacheCheckpointInterval))} />
          </ModelPresetControl>
          <ModelPresetControl preset={preset} profile={profile} field="NgramRam" label={NGRAM_RAM_LABEL}>
            <label className="settings-live-toggle-control">
              <input
                type="checkbox"
                aria-label={NGRAM_RAM_LABEL}
                checked={preset.NgramRam}
                onChange={(event) => modelPresetActions.setBoolean('NgramRam', event.target.checked)}
              />
              <span>{preset.NgramRam ? 'System RAM' : 'Stream from disk'}</span>
            </label>
          </ModelPresetControl>
          <ModelPresetControl preset={preset} profile={profile} field="KvCacheQuantization" label="KV cache quant">
            <select value={preset.KvCacheQuantization} onChange={(event) => {
              const value = ModelKvCacheQuantizationSchema.safeParse(event.target.value);
              if (value.success) modelPresetActions.setKvCacheQuantization(value.data);
            }}>
              {ModelKvCacheQuantizationSchema.options.map((option) => {
                const equivalent = getMlaKvCacheEquivalent(preset, profile, option);
                return (
                  <option key={option} value={option} disabled={equivalent !== null}
                    title={equivalent === null ? undefined : `MLA caches one latent, so V bits are unused; same as ${equivalent}`}>
                    {equivalent === null ? option : `${option} (same as ${equivalent})`}
                  </option>
                );
              })}
            </select>
          </ModelPresetControl>
        </>
      ))}

      {group('sampling', (
        <>
          <SettingsSectionField sectionId="model-presets" label="Temperature">
            <input type="number" step="0.01" value={preset.Temperature} onChange={(event) => modelPresetActions.setFloat('Temperature', parseFloatInput(event.target.value, preset.Temperature))} />
          </SettingsSectionField>
          <SettingsSectionField sectionId="model-presets" label="TopP">
            <input type="number" step="0.01" value={preset.TopP} onChange={(event) => modelPresetActions.setFloat('TopP', parseFloatInput(event.target.value, preset.TopP))} />
          </SettingsSectionField>
          <SettingsSectionField sectionId="model-presets" label="TopK">
            <input type="number" value={preset.TopK} onChange={(event) => modelPresetActions.setInteger('TopK', parseIntegerInput(event.target.value, preset.TopK))} />
          </SettingsSectionField>
          <SettingsSectionField sectionId="model-presets" label="MinP">
            <input type="number" step="0.01" value={preset.MinP} onChange={(event) => modelPresetActions.setFloat('MinP', parseFloatInput(event.target.value, preset.MinP))} />
          </SettingsSectionField>
          <SettingsSectionField sectionId="model-presets" label="PresencePenalty">
            <input type="number" step="0.01" value={preset.PresencePenalty} onChange={(event) => modelPresetActions.setFloat('PresencePenalty', parseFloatInput(event.target.value, preset.PresencePenalty))} />
          </SettingsSectionField>
          <SettingsSectionField sectionId="model-presets" label="RepetitionPenalty">
            <input type="number" step="0.01" value={preset.RepetitionPenalty} onChange={(event) => modelPresetActions.setFloat('RepetitionPenalty', parseFloatInput(event.target.value, preset.RepetitionPenalty))} />
          </SettingsSectionField>
        </>
      ))}

      {group('reasoning', (
        <>
          <ModelPresetControl preset={preset} profile={profile} field="Reasoning" label="Reasoning">
            <select
              value={preset.Reasoning}
              onChange={(event) => modelPresetActions.setReasoning(event.target.value === 'on' ? 'on' : 'off')}
            >
              <option value="off">off</option>
              <option value="on">on</option>
            </select>
          </ModelPresetControl>
          {reasoningEnabled ? (
            <ModelPresetControl preset={preset} profile={profile} field="ReasoningEffort" label="Reasoning effort">
              <select
                value={preset.ReasoningEffort}
                onChange={(event) => {
                  const value = ReasoningEffortSchema.safeParse(event.target.value);
                  if (value.success) modelPresetActions.setReasoningEffort(value.data);
                }}
              >
                {getReasoningEffortOptions(preset, profile).map((option) => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
            </ModelPresetControl>
          ) : null}
          {reasoningEnabled ? (
            <ModelPresetControl preset={preset} profile={profile} field="ReasoningContent" label="Reasoning content">
              <label className="settings-live-toggle-control">
                <input
                  type="checkbox"
                  checked={preset.ReasoningContent}
                  onChange={(event) => modelPresetActions.setReasoningContent(event.target.checked)}
                />
                <span>{preset.ReasoningContent ? 'Enabled' : 'Disabled'}</span>
              </label>
            </ModelPresetControl>
          ) : null}
          {reasoningContentEnabled ? (
            <ModelPresetControl preset={preset} profile={profile} field="PreserveThinking" label="Preserve thinking">
              <label className="settings-live-toggle-control">
                <input type="checkbox" checked={preset.PreserveThinking} onChange={(event) => modelPresetActions.setBoolean('PreserveThinking', event.target.checked)} />
                <span>{preset.PreserveThinking ? 'Enabled' : 'Disabled'}</span>
              </label>
            </ModelPresetControl>
          ) : null}
          {reasoningEnabled ? (
            <ModelPresetControl preset={preset} profile={profile} field="MaintainPerStepThinking" label="Maintain per step thinking">
              <label className="settings-live-toggle-control">
                <input type="checkbox" checked={preset.MaintainPerStepThinking} onChange={(event) => modelPresetActions.setBoolean('MaintainPerStepThinking', event.target.checked)} />
                <span>{preset.MaintainPerStepThinking ? 'Enabled' : 'Disabled'}</span>
              </label>
            </ModelPresetControl>
          ) : null}
          <ModelPresetControl preset={preset} profile={profile} field="ReasoningBudget" label="ReasoningBudget">
            <input type="number" value={preset.ReasoningBudget} onChange={(event) => modelPresetActions.setInteger('ReasoningBudget', parseIntegerInput(event.target.value, preset.ReasoningBudget))} />
          </ModelPresetControl>
          <ModelPresetControl preset={preset} profile={profile} field="ReasoningBudgetMessage" label="ReasoningBudgetMessage" className="w4">
            <textarea rows={3} value={preset.ReasoningBudgetMessage || ''} onChange={(event) => modelPresetActions.setNullableString('ReasoningBudgetMessage', event.target.value || null)} />
          </ModelPresetControl>
        </>
      ))}

      {group('speculative', (
        <>
          <ModelPresetControl preset={preset} profile={profile} field="SpeculativeEnabled" label="Enable speculative decoding">
            <label className="settings-live-toggle-control">
              <input type="checkbox" checked={preset.SpeculativeEnabled} onChange={(event) => modelPresetActions.setBoolean('SpeculativeEnabled', event.target.checked)} />
              <span>{preset.SpeculativeEnabled ? 'Enabled' : 'Disabled'}</span>
            </label>
          </ModelPresetControl>
          {preset.SpeculativeEnabled ? (
            <>
              <ModelPresetControl preset={preset} profile={profile} field="SpeculativeDraftMax" label="SpeculativeDraftMax">
                <input type="number" value={preset.SpeculativeDraftMax} onChange={(event) => modelPresetActions.setInteger('SpeculativeDraftMax', parseIntegerInput(event.target.value, preset.SpeculativeDraftMax))} />
              </ModelPresetControl>
              <ModelPresetControl preset={preset} profile={profile} field="SpeculativeDynamic" label="SpeculativeDynamic">
                <label className="settings-live-toggle-control">
                  <input type="checkbox" checked={preset.SpeculativeDynamic} onChange={(event) => modelPresetActions.setBoolean('SpeculativeDynamic', event.target.checked)} />
                  <span>{preset.SpeculativeDynamic ? 'Enabled' : 'Disabled'}</span>
                </label>
              </ModelPresetControl>
              <PresetIntegerControl preset={preset} profile={profile} field="SparseDraftHead" label={SPARSE_DRAFT_HEAD_LABEL} modelPresetActions={modelPresetActions} />
            </>
          ) : null}
          <PresetIntegerControl preset={preset} profile={profile} field="HybridDraftTokens" label={HYBRID_DRAFT_TOKENS_LABEL} modelPresetActions={modelPresetActions} />
          <PresetIntegerControl preset={preset} profile={profile} field="DraftMaxRows" label={DRAFT_MAX_ROWS_LABEL} modelPresetActions={modelPresetActions} />
        </>
      ))}

      {group('lifecycle', (
        <>
          <SettingsSectionField sectionId="model-presets" label="StartupTimeoutMs">
            <input type="number" value={preset.StartupTimeoutMs} onChange={(event) => modelPresetActions.setInteger('StartupTimeoutMs', parseIntegerInput(event.target.value, preset.StartupTimeoutMs))} />
          </SettingsSectionField>
          <SettingsSectionField sectionId="model-presets" label="HealthcheckTimeoutMs">
            <input type="number" value={preset.HealthcheckTimeoutMs} onChange={(event) => modelPresetActions.setInteger('HealthcheckTimeoutMs', parseIntegerInput(event.target.value, preset.HealthcheckTimeoutMs))} />
          </SettingsSectionField>
          <SettingsSectionField sectionId="model-presets" label="HealthcheckIntervalMs">
            <input type="number" value={preset.HealthcheckIntervalMs} onChange={(event) => modelPresetActions.setInteger('HealthcheckIntervalMs', parseIntegerInput(event.target.value, preset.HealthcheckIntervalMs))} />
          </SettingsSectionField>
          <ModelPresetControl preset={preset} profile={profile} field="IdleAction" label="IdleAction">
            <select value={preset.IdleAction} onChange={(event) => {
              const value = ModelIdleActionSchema.safeParse(event.target.value);
              if (value.success) modelPresetActions.setIdleAction(value.data);
            }}>
              <option value="none">Stay resident</option>
              <option value="unload">Full unload</option>
            </select>
          </ModelPresetControl>
          <SettingsSectionField sectionId="model-presets" label="SleepIdleSeconds">
            <input
              type="number"
              value={preset.SleepIdleSeconds}
              disabled={preset.IdleAction === 'none'}
              onChange={(event) => modelPresetActions.setInteger('SleepIdleSeconds', parseIntegerInput(event.target.value, preset.SleepIdleSeconds))}
            />
          </SettingsSectionField>
          <VisionPresetControls
            preset={preset}
            profile={profile}
            modelPresetActions={modelPresetActions}
            imageTokenBudget={runtimeStatusMatchesPreset ? runtimeStatus.imageTokenBudget : null}
            gpuFreeBytes={runtimeStatusMatchesPreset ? runtimeStatus.gpuFreeBytes : null}
          />
        </>
      ))}
      <div className="cond-note">Runtime changes take effect on Save settings → backend restart.</div>
    </div>
  );
}
