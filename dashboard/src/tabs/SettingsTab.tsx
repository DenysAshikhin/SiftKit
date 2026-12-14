import React from 'react';
import type { ReactNode } from 'react';

import { formatDate, formatNumber, parseIntegerInput } from '../lib/format.ts';
import type { DirtyContinuation, ModelProfileStatus, SettingsPathPickerBusyTarget } from '../settings-flow.ts';
import {
  POLICY_MODE_OPTIONS,
  SETTINGS_SECTION_ORDER,
  SETTINGS_SECTIONS,
  type SettingsSectionId,
} from '../settings-sections.ts';
import { SettingsSectionField } from '../settings/SettingsFields.tsx';
import { ExtensionsGmailCard } from '../settings/ExtensionsGmailCard.tsx';
import { useInferenceRuntimeStatus } from '../hooks/useInferenceRuntimeStatus.ts';
import type {
  DashboardConfig,
  DashboardModelRuntimePreset,
  DashboardPreset,
  WebSearchUsage,
} from '../types.ts';
import type {
  GeneralSettingsActions,
  AssistantSettingsActions,
  InteractiveSettingsActions,
  ModelPresetSettingsActions,
  PresetSettingsActions,
  ToolPolicySettingsActions,
  WebSearchSettingsActions,
} from '../settings-action-groups.ts';
import { PresetsSection } from './settings/PresetsSection.tsx';
import { ModelPresetsSection } from './settings/ModelPresetsSection.tsx';
import { ModelRuntimeResidencyPanel } from './settings/ModelRuntimeResidencyPanel.tsx';
import { ToolPolicyMatrix } from './settings/ToolPolicyMatrix.tsx';
import { AssistantSettings } from './settings/AssistantSettings.tsx';

export type SettingsTabProps = {
  activeSettingsSection: SettingsSectionId;
  dashboardConfig: DashboardConfig | null;
  selectedSettingsPreset: DashboardPreset | null;
  selectedModelPreset: DashboardModelRuntimePreset | null;
  selectedSettingsPresetId: string | null;
  webSearchUsage: WebSearchUsage | null;
  settingsLoading: boolean;
  settingsError: string | null;
  settingsDirty: boolean;
  settingsSavedAtUtc: string | null;
  settingsActionBusy: boolean;
  settingsRestartSupported: boolean;
  settingsSaving: boolean;
  settingsRestarting: boolean;
  settingsPathPickerBusyTarget: SettingsPathPickerBusyTarget | null;
  modelProfileStatus: ModelProfileStatus;
  requestSettingsAction(continuation: DirtyContinuation): void;
  generalActions: GeneralSettingsActions;
  toolPolicyActions: ToolPolicySettingsActions;
  presetActions: PresetSettingsActions;
  interactiveActions: InteractiveSettingsActions;
  webSearchActions: WebSearchSettingsActions;
  modelPresetActions: ModelPresetSettingsActions;
  assistantActions: AssistantSettingsActions;
  onReloadDashboardSettings(): Promise<void>;
  restartDashboardBackendCore(): Promise<boolean>;
  onSaveDashboardSettings(): Promise<void>;
};

export function SettingsTab(props: SettingsTabProps) {
  const {
    activeSettingsSection,
    dashboardConfig,
    selectedSettingsPreset,
    selectedModelPreset,
    selectedSettingsPresetId,
    webSearchUsage,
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
  } = props;

  const runtimeStatus = useInferenceRuntimeStatus();

  const renderField = (
    sectionId: SettingsSectionId,
    label: string,
    children: ReactNode,
    className?: string,
  ): ReactNode => (
    <SettingsSectionField key={label} sectionId={sectionId} label={label} className={className}>
      {children}
    </SettingsSectionField>
  );

  const renderGeneralSection = (): ReactNode => {
    if (!dashboardConfig) {
      return null;
    }
    return (
      <div className="fgrid">
        {renderField('general', 'Version', (
          <input
            value={dashboardConfig.Version}
            onChange={(event) => generalActions.setString('Version', event.target.value)}
          />
        ))}
        {renderField('general', 'Tabby/EXL3 CPU threads', (
          <input
            aria-label="Tabby/EXL3 CPU threads"
            type="number"
            min="1"
            step="1"
            placeholder="Automatic"
            value={dashboardConfig.Server.Engines.Exl3.Environment.EXL3_MOE_CPU_THREADS ?? ''}
            onChange={(event) => generalActions.setExl3CpuThreads(event.target.value)}
          />
        ))}
        {renderField('general', 'Policy Mode', (
          <select
            value={dashboardConfig.PolicyMode}
            onChange={(event) => generalActions.setString('PolicyMode', event.target.value)}
          >
            {POLICY_MODE_OPTIONS.map((option) => (
              <option key={option} value={option}>{option}</option>
            ))}
          </select>
        ))}
        {renderField('general', 'Raw log retention', (
          <label className="settings-live-toggle-control">
            <input
              type="checkbox"
              checked={dashboardConfig.RawLogRetention}
              onChange={(event) => generalActions.setBoolean('RawLogRetention', event.target.checked)}
            />
            <span>{dashboardConfig.RawLogRetention ? 'Enabled' : 'Disabled'}</span>
          </label>
        ))}
        {renderField('general', 'Expand reads', (
          <label className="settings-live-toggle-control">
            <input
              type="checkbox"
              checked={dashboardConfig.ExpandReads}
              onChange={(event) => generalActions.setBoolean('ExpandReads', event.target.checked)}
            />
            <span>{dashboardConfig.ExpandReads ? 'Enabled' : 'Disabled'}</span>
          </label>
        ))}
        {renderField('general', 'Prompt prefix', (
          <textarea
            rows={5}
            value={dashboardConfig.PromptPrefix || ''}
            onChange={(event) => generalActions.setString('PromptPrefix', event.target.value)}
          />
        ))}
      </div>
    );
  };

  const renderToolPolicySection = (): ReactNode => {
    if (!dashboardConfig) {
      return null;
    }
    return (
      <ToolPolicyMatrix allowed={dashboardConfig.OperationModeAllowedTools} toolPolicyActions={toolPolicyActions} />
    );
  };

  const renderInteractiveSection = (): ReactNode => {
    if (!dashboardConfig) {
      return null;
    }
    return (
      <div className="fgrid">
        {renderField('interactive', 'MinCharsForSummary', (
          <input
            type="number"
            value={dashboardConfig.Thresholds.MinCharactersForSummary}
            onChange={(event) => interactiveActions.setThreshold(
              'MinCharactersForSummary',
              parseIntegerInput(event.target.value, dashboardConfig.Thresholds.MinCharactersForSummary),
            )}
          />
        ))}
        {renderField('interactive', 'MinLinesForSummary', (
          <input
            type="number"
            value={dashboardConfig.Thresholds.MinLinesForSummary}
            onChange={(event) => interactiveActions.setThreshold(
              'MinLinesForSummary',
              parseIntegerInput(event.target.value, dashboardConfig.Thresholds.MinLinesForSummary),
            )}
          />
        ))}
        {renderField('interactive', 'Interactive IdleTimeoutMs', (
          <input
            type="number"
            value={dashboardConfig.Interactive.IdleTimeoutMs}
            onChange={(event) => interactiveActions.setInteger(
              'IdleTimeoutMs',
              parseIntegerInput(event.target.value, dashboardConfig.Interactive.IdleTimeoutMs),
            )}
          />
        ))}
        {renderField('interactive', 'MaxTranscriptChars', (
          <input
            type="number"
            value={dashboardConfig.Interactive.MaxTranscriptCharacters}
            onChange={(event) => interactiveActions.setInteger(
              'MaxTranscriptCharacters',
              parseIntegerInput(event.target.value, dashboardConfig.Interactive.MaxTranscriptCharacters),
            )}
          />
        ))}
        {renderField('interactive', 'Wrapped commands', (
          <textarea
            rows={4}
            value={dashboardConfig.Interactive.WrappedCommands.join(', ')}
            onChange={(event) => interactiveActions.setWrappedCommands(
              event.target.value
                .split(',')
                .map((entry) => entry.trim())
                .filter(Boolean),
            )}
          />
        ))}
        {renderField('interactive', 'Interactive enabled', (
          <label className="settings-live-toggle-control">
            <input
              type="checkbox"
              checked={dashboardConfig.Interactive.Enabled}
              onChange={(event) => interactiveActions.setBoolean('Enabled', event.target.checked)}
            />
            <span>{dashboardConfig.Interactive.Enabled ? 'Enabled' : 'Disabled'}</span>
          </label>
        ))}
        {renderField('interactive', 'Interactive transcript retention', (
          <label className="settings-live-toggle-control">
            <input
              type="checkbox"
              checked={dashboardConfig.Interactive.TranscriptRetention}
              onChange={(event) => interactiveActions.setBoolean('TranscriptRetention', event.target.checked)}
            />
            <span>{dashboardConfig.Interactive.TranscriptRetention ? 'Enabled' : 'Disabled'}</span>
          </label>
        ))}
      </div>
    );
  };

  const renderWebSearchSection = (): ReactNode => {
    if (!dashboardConfig) {
      return null;
    }
    const web = dashboardConfig.WebSearch;
    return (
      <div className="fgrid">
        {renderField('web-search', 'Web search enabled by default', (
          <label className="settings-live-toggle-control">
            <input
              type="checkbox"
              checked={web.EnabledDefault}
              onChange={(event) => webSearchActions.setEnabledDefault(event.target.checked)}
            />
            <span>{web.EnabledDefault ? 'Enabled' : 'Disabled'}</span>
          </label>
        ))}
        {renderField('web-search', 'Usage', (
          <span>
            {webSearchUsage
              ? `${formatNumber(webSearchUsage.currentMonthCount)} this month (${webSearchUsage.currentMonth}) / ${formatNumber(webSearchUsage.allTimeCount)} all-time`
              : 'No research requests recorded yet.'}
          </span>
        ))}
      </div>
    );
  };

  const renderSettingsSection = (): ReactNode => {
    // The extensions card answers for itself: it reads /dashboard/gmail and polls its own consent, so
    // it needs no part of the settings draft controller.
    if (activeSettingsSection === 'extensions') return <ExtensionsGmailCard />;
    if (!dashboardConfig) return null;
    if (activeSettingsSection === 'general') return renderGeneralSection();
    if (activeSettingsSection === 'tool-policy') return renderToolPolicySection();
    if (activeSettingsSection === 'presets') {
      return (
        <PresetsSection
          dashboardConfig={dashboardConfig}
          selectedSettingsPreset={selectedSettingsPreset}
          selectedSettingsPresetId={selectedSettingsPresetId}
          settingsActionBusy={settingsActionBusy}
          settingsPathPickerBusyTarget={settingsPathPickerBusyTarget}
          presetActions={presetActions}
        />
      );
    }
    if (activeSettingsSection === 'interactive') return renderInteractiveSection();
    if (activeSettingsSection === 'web-search') return renderWebSearchSection();
    if (activeSettingsSection === 'assistant') {
      return (
        <AssistantSettings
          assistant={dashboardConfig.Assistant}
          onChange={assistantActions.replace}
        />
      );
    }
    return (
      <>
        <ModelRuntimeResidencyPanel runtime={runtimeStatus} />
        <ModelPresetsSection
          dashboardConfig={dashboardConfig}
          selectedModelPreset={selectedModelPreset}
          settingsActionBusy={settingsActionBusy}
          settingsPathPickerBusyTarget={settingsPathPickerBusyTarget}
          modelPresetActions={modelPresetActions}
          runtimeStatus={runtimeStatus.status}
          modelProfileStatus={modelProfileStatus}
        />
      </>
    );
  };

  const activeSection = SETTINGS_SECTIONS[activeSettingsSection];

  return (
    <>
      <div className="set-nav">
        {SETTINGS_SECTION_ORDER.map((sectionId) => {
          const section = SETTINGS_SECTIONS[sectionId];
          return (
            <a
              key={section.id}
              role="button"
              tabIndex={0}
              className={activeSettingsSection === section.id ? 'on' : ''}
              onClick={() => {
                if (activeSettingsSection !== section.id) {
                  requestSettingsAction({ kind: 'switch-section', nextSection: section.id });
                }
              }}
            >
              {section.title}
            </a>
          );
        })}
      </div>
      <div className="set-main">
        {settingsLoading && <p className="hint">Loading config…</p>}
        {settingsError && <p className="error">{settingsError}</p>}
        {dashboardConfig && (
          <>
            <div className="set-head">
              <h2>{activeSection.title}</h2>
              {settingsDirty ? <span className="dirty-pill">Unsaved changes</span> : null}
              {settingsSavedAtUtc ? <span className="hint">Saved {formatDate(settingsSavedAtUtc)}</span> : null}
              <span style={{ flex: 1 }} />
              <button
                type="button"
                className="ghost-btn"
                onClick={() => {
                  if (settingsDirty) {
                    requestSettingsAction({ kind: 'reload-settings' });
                    return;
                  }
                  void onReloadDashboardSettings();
                }}
                disabled={settingsActionBusy}
              >
                Reload
              </button>
              <button
                type="button"
                className="ghost-btn"
                onClick={() => {
                  if (settingsDirty) {
                    requestSettingsAction({ kind: 'restart-backend' });
                    return;
                  }
                  void restartDashboardBackendCore();
                }}
                disabled={settingsActionBusy || !settingsRestartSupported}
              >
                {settingsRestarting ? 'Restarting…' : 'Restart backend'}
              </button>
              <button type="button" className="save" onClick={() => { void onSaveDashboardSettings(); }} disabled={settingsActionBusy}>
                {settingsSaving ? 'Saving…' : 'Save settings'}
              </button>
            </div>
            <p className="sec-hint">{activeSection.summary}</p>
            <div className="set-sec on">{renderSettingsSection()}</div>
          </>
        )}
      </div>
    </>
  );
}
