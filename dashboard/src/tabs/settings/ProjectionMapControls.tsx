import React, { useState } from 'react';
import { useProjectionStatus } from '../../hooks/useProjectionStatus.ts';
import type { ProjectionRequest } from '@siftkit/contracts';
import { requestProjectionMap } from '../../api.ts';
import type { ModelPresetSettingsActions } from '../../settings-action-groups.ts';
import { SettingsField } from '../../settings/SettingsFields.tsx';

type Props = {
  presetId: string;
  modelPath: string;
  strength: number;
  actions: ModelPresetSettingsActions;
  disabled: boolean;
};

export function ProjectionMapControls({ presetId, modelPath, strength, actions, disabled }: Props) {
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [revision, setRevision] = useState(0);
  const [operationError, setOperationError] = useState('');
  const { status, setStatus, error: inspectionError } = useProjectionStatus(presetId, modelPath, disabled, pending, revision);
  const error = inspectionError || operationError;

  async function change(action: Exclude<ProjectionRequest['action'], 'status'>) {
    if (!status || pending) return;
    setPending(true);
    setConfirm(false);
    setOperationError('');
    setStatus({ state: 'busy', phase: action === 'delete' ? 'Deleting map' : 'Preparing calibration' });
    try {
      if (action === 'generate') {
        setStatus(await requestProjectionMap({ presetId, modelPath, action }));
      } else {
        if (!('digest' in status)) throw new Error('Refresh the map before changing it.');
        setStatus(await requestProjectionMap({ presetId, modelPath, action, expectedMap: status.digest }));
      }
    } catch (cause) {
      setOperationError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  const available = status?.state === 'ready' || status?.state === 'invalid';
  return (
    <SettingsField className="projection-controls" label="Projection map" layout="full" helpText="Shared by presets using this exact model. Generation waits for active requests, temporarily unloads the managed model and restores it afterward.">
      <div className="settings-live-nav-control">
        <span role="status" aria-live="polite">
          {!status && !error && 'Checking model…'}
          {status?.state === 'busy' && status.phase + '…'}
          {status?.state === 'unsupported' && status.reason}
          {status?.state === 'invalid' && status.reason}
          {status?.state === 'missing' && 'No map'}
          {status?.state === 'ready' && 'Ready · ' + status.layers + ' layers · rank ' + status.rank + ' · ' + (status.bytes / 1048576).toFixed(2) + ' MiB'}
        </span>
        {status?.state === 'missing' && <button type="button" disabled={disabled || pending} onClick={() => void change('generate')}>Generate map</button>}
        {available && !confirm && <>
          <button type="button" disabled={disabled || pending} onClick={() => void change('regenerate')}>Regenerate</button>
          <button type="button" disabled={disabled || pending} onClick={() => setConfirm(true)}>Delete map</button>
        </>}
        {available && confirm && <>
          <span>Delete for all presets using this model?</span>
          <button type="button" disabled={disabled || pending} onClick={() => void change('delete')}>Confirm deletion</button>
          <button type="button" onClick={() => setConfirm(false)}>Cancel</button>
        </>}
      </div>
      {error && <div role="alert">{error} <button type="button" onClick={() => {
        setOperationError('');
        setRevision(revision + 1);
      }}>Refresh</button></div>}
      {status?.state === 'ready' && <label className="projection-strength">Projection strength
        <input aria-label="Projection strength" type="number" min={0} max={1} step={0.01} value={strength} disabled={disabled}
          onChange={event => {
            const value = event.target.valueAsNumber;
            if (value >= 0 && value <= 1) actions.setFloat('ProjectionStrength', value);
          }} />
      </label>}
    </SettingsField>
  );
}
