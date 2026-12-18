import type {
  InferenceBackendId,
  InferenceRuntimeErrorPhase,
  InferenceRuntimeStatus,
  ModelLifecycleActionResult,
} from '@siftkit/contracts';
import type { Exl3EngineConfig, ModelRuntimePreset, SiftConfig } from '../config/types.ts';
import { getModelPresetsInUse } from '../config/getters.ts';
import type { ManagedInferenceRuntime } from './managed-inference-runtime.ts';
import type { ModelRequestLock } from './server-types.ts';
import type { AppliedModelPresetState } from './applied-model-preset-state.ts';
import { persistAppliedModelSelection, readConfig, restorePreviousModelSelection } from './config-store.ts';

const MODEL_RESIDENCY_TRANSITION_BUSY_ERROR = 'A model residency transition is in progress; retry once it completes.';

/** Raised when a restart is asked of a preset whose server SiftKit did not launch. */
export class ExternalServerRestartError extends Error {}

/** Raised when a request that may not wake the model finds it manually unloaded. */
export class ModelManuallyUnloadedError extends Error {
  constructor() {
    super('The model was unloaded manually; load it or send an interactive request.');
  }
}

/**
 * How a model request readies its preset: `saved` persists the selection, `no-wake` also leaves a
 * manual unload alone, `transient` (benchmark) loads without saving anything.
 */
export type RequestPresetMode = 'saved' | 'no-wake' | 'transient';

/** Administrative switches apply a saved selection; requested ones persist theirs; transient ones never persist; restarts force a new process. */
type SwitchKind = 'administrative' | 'requested' | 'transient' | 'restart';

export class PresetRuntimeCoordinator {
  private pendingSwitch: { target: ModelRuntimePreset; kind: SwitchKind } | null = null;
  private switchPromise: Promise<void> | null = null;
  private errorPhase: InferenceRuntimeErrorPhase | null = null;
  private error: string | null = null;
  private rollback: string | null = null;
  private idleDeadlineUtc: string | null = null;
  private residencyActionInProgress = false;
  private calibrationDrain: (() => void) | null = null;
  /** Set by a manual unload; only a manual load, a restart or an interactive request reloads the model. */
  private manuallyUnloaded = false;
  private admissionBlockerCount = 0;
  private admissionBlockerPromise: Promise<void> = Promise.resolve();
  private resolveAdmissionBlocker: (() => void) | null = null;

  private readonly configPath: string;
  private readonly runtime: ManagedInferenceRuntime;
  /** The server's live in-flight request map and the single owner of that fact,
   * so nothing has to notify the coordinator when it changes. */
  private readonly activeModelRequests: ReadonlyMap<string, ModelRequestLock>;
  private readonly appliedModelPresetState: AppliedModelPresetState;

  constructor(
    configPath: string,
    runtime: ManagedInferenceRuntime,
    activeModelRequests: ReadonlyMap<string, ModelRequestLock>,
    appliedModelPresetState: AppliedModelPresetState,
  ) {
    this.configPath = configPath;
    this.runtime = runtime;
    this.activeModelRequests = activeModelRequests;
    this.appliedModelPresetState = appliedModelPresetState;
    this.appliedModelPresetState.applyPreset(this.getConfiguredPreset());
  }

  /** The runtime that owns the applied preset right now. Read-only: asking never starts one. */
  getActiveRuntime(): ManagedInferenceRuntime {
    return this.runtime;
  }

  // The startup load is a residency action: a request arriving mid-load waits, so no switch races it on the runtime.
  async initialize(): Promise<void> {
    const preset = this.appliedModelPresetState.getPreset();
    this.beginResidencyAction();
    try {
      await this.readyRuntime(preset);
    } catch (error) {
      this.fail('process-start', error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.endResidencyAction();
    }
  }

  async applyPreset(presetId: string): Promise<'ready' | 'queued'> {
    if (this.residencyActionInProgress) throw new Error(MODEL_RESIDENCY_TRANSITION_BUSY_ERROR);
    const target = this.getPreset(presetId);
    if (
      this.appliedModelPresetState.isApplied(target)
      && this.pendingSwitch === null
      && this.runtime.getModelState() === 'ready'
    ) {
      this.publishReadyPreset(target, false);
      return 'ready';
    }
    if (this.switchPromise) throw new Error('A preset switch is already in progress.');
    this.setPendingSwitch(target, 'administrative');
    if (this.hasActiveModelRequests() && !this.hasReadyResidency(target)) return 'queued';
    await this.startPendingSwitch();
    return 'ready';
  }

  // Keep the target frozen while joining existing lifecycle work and preserve newer config saves.
  async ensureRequestPresetReady(target: ModelRuntimePreset, mode: RequestPresetMode): Promise<void> {
    const requested = structuredClone(target);
    while (!this.canGrantModelRequest()) {
      if (this.switchPromise !== null) await this.switchPromise;
      else await this.waitForCurrentAdmissionBlocker();
    }
    if (this.manuallyUnloaded) {
      if (mode === 'no-wake') throw new ModelManuallyUnloadedError();
      this.manuallyUnloaded = false;
    }
    const currentConfig = readConfig(this.configPath);
    this.findPreset(currentConfig, requested.id);
    if (this.appliedModelPresetState.isApplied(requested)) {
      if (this.runtime.getModelState() !== 'ready') await this.restoreAppliedPreset(requested);
      // A transient request for what is already applied changes neither the flag nor saved config.
      if (mode === 'transient') {
        this.clearError();
        return;
      }
      this.publishReadyPreset(requested, false);
      persistAppliedModelSelection(this.configPath, currentConfig, requested);
      return;
    }
    if (this.hasActiveModelRequests() && !this.hasReadyResidency(requested)) {
      throw new Error(
        `${this.activeModelRequests.size} model request(s) are in progress; a requested model switch must wait for them to complete.`,
      );
    }
    this.setPendingSwitch(requested, mode === 'transient' ? 'transient' : 'requested');
    await this.startPendingSwitch();
  }

  // Stops and re-readies the preset currently persisted in config, even when it is
  // byte-identical to the running one. This is the only path that guarantees a real
  // process restart, so it never short-circuits on an already-ready runtime — and it
  // refuses outright when the server belongs to someone else, because stopping it is
  // then impossible and reporting success would be a lie.
  async restartConfiguredPreset(): Promise<void> {
    if (this.residencyActionInProgress) throw new Error(MODEL_RESIDENCY_TRANSITION_BUSY_ERROR);
    if (this.switchPromise) throw new Error('A preset switch is already in progress.');
    if (this.hasActiveModelRequests()) throw new Error('A model request is in progress; retry once it completes.');
    const configured = this.getConfiguredPreset();
    if (configured.ExternalServerEnabled) {
      throw new ExternalServerRestartError(
        `Preset '${configured.id}' uses an external inference server, so SiftKit does not own its lifecycle and cannot restart it.`,
      );
    }
    this.manuallyUnloaded = false;
    this.setPendingSwitch(configured, 'restart');
    await this.startPendingSwitch();
  }

  /** Readies the configured preset for a config read; a manual unload is left alone. */
  async ensureActivePresetReady(): Promise<void> {
    if (this.residencyActionInProgress) return;
    if (this.manuallyUnloaded) return;
    // A benchmark's transient preset is not the saved selection; a config read must not revert it.
    if (this.appliedModelPresetState.isTransient()) return;
    // Join a running switch and re-check, since config can be re-saved mid-switch. A queued switch is
    // not joined: it waits on in-flight model requests, which may be the caller (or a minutes-long run).
    for (;;) {
      while (this.switchPromise) await this.switchPromise;
      const configuredPreset = this.getConfiguredPreset();
      if (this.appliedModelPresetState.isApplied(configuredPreset)) break;
      if (await this.applyPreset(configuredPreset.id) === 'queued') break;
    }
    if (this.runtime.getModelState() === 'ready') {
      this.clearError();
      return;
    }
    await this.restoreAppliedPreset(this.appliedModelPresetState.getPreset());
  }

  // Reloads the applied preset in place; nothing else was resident, so a failure has nothing to roll back to.
  private async restoreAppliedPreset(preset: ModelRuntimePreset): Promise<void> {
    this.beginResidencyAction();
    try {
      await this.readyRuntime(preset);
      this.clearError();
    } catch (error) {
      this.fail('model-load', error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.endResidencyAction();
    }
  }

  private hasActiveModelRequests(): boolean {
    return this.activeModelRequests.size > 0;
  }

  getActiveBackend(): InferenceBackendId {
    return this.appliedModelPresetState.getPreset().Backend;
  }

  canGrantModelRequest(): boolean {
    return this.pendingSwitch === null && this.switchPromise === null && !this.residencyActionInProgress;
  }

  waitForCurrentAdmissionBlocker(): Promise<void> {
    if (this.canGrantModelRequest()) return Promise.resolve();
    return this.admissionBlockerPromise;
  }

  setIdleDeadlineUtc(deadlineUtc: string | null): void {
    this.idleDeadlineUtc = deadlineUtc;
  }

  async applyIdleResidencyAction(presetId: string, action: 'unload'): Promise<boolean> {
    if (presetId !== this.appliedModelPresetState.getPreset().id || this.hasActiveModelRequests() || this.pendingSwitch !== null) return false;
    if (this.residencyActionInProgress) return false;
    const runtime = this.runtime;
    if (runtime.getModelState() !== 'ready') return false;
    this.beginResidencyAction();
    try {
      await runtime.unloadPreset();
      return true;
    } catch (error) {
      this.fail('model-unload', error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.endResidencyAction();
    }
  }

  private refuseIfBusy(): ModelLifecycleActionResult | null {
    if (this.switchPromise !== null || this.pendingSwitch !== null) {
      return { status: 'busy', reason: 'A preset switch is in progress; retry once it completes.' };
    }
    if (this.hasActiveModelRequests()) {
      return {
        status: 'busy',
        reason: `${this.activeModelRequests.size} model request(s) are in progress; retry once they complete.`,
      };
    }
    if (this.residencyActionInProgress) {
      return { status: 'busy', reason: MODEL_RESIDENCY_TRANSITION_BUSY_ERROR };
    }
    return null;
  }

  async unloadActivePresetNow(): Promise<ModelLifecycleActionResult> {
    const busy = this.refuseIfBusy();
    if (busy) return busy;
    const runtime = this.runtime;
    this.manuallyUnloaded = true;
    if (runtime.getModelState() === 'unloaded') return { status: 'noop' };
    this.beginResidencyAction();
    try {
      await runtime.unloadPreset();
      return { status: 'done' };
    } catch (error) {
      this.fail('model-unload', error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.endResidencyAction();
    }
  }

  async loadActivePresetNow(): Promise<ModelLifecycleActionResult> {
    const busy = this.refuseIfBusy();
    if (busy) return busy;
    const preset = this.appliedModelPresetState.getPreset();
    const runtime = this.runtime;
    this.manuallyUnloaded = false;
    if (runtime.getModelState() === 'ready') return { status: 'noop' };
    this.beginResidencyAction();
    try {
      await this.readyRuntime(preset);
      this.clearError();
      return { status: 'done' };
    } catch (error) {
      this.fail('model-load', error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.endResidencyAction();
    }
  }

  async onModelRequestReleased(): Promise<void> {
    if (!this.hasActiveModelRequests()) this.calibrationDrain?.();
    if (!this.hasActiveModelRequests() && this.pendingSwitch !== null) await this.startPendingSwitch();
  }

  async acquireCalibration(): Promise<AsyncDisposable> {
    if (!this.canGrantModelRequest()) throw new Error('Model lifecycle is busy.');
    const preset = this.appliedModelPresetState.getPreset();
    if (preset.ExternalServerEnabled || !readConfig(this.configPath).Server.Engines.Exl3.Managed) {
      throw new Error('Calibration requires a managed local runtime.');
    }
    this.beginResidencyAction();
    try {
      if (this.hasActiveModelRequests()) {
        await new Promise<void>(resolve => { this.calibrationDrain = resolve; });
        this.calibrationDrain = null;
      }
      const state = this.runtime.getModelState();
      if (state !== 'ready' && state !== 'unloaded') throw new Error('Cannot calibrate while model is ' + state);
      if (state === 'ready') await this.runtime.unloadPreset();
      let released = false;
      return {
        [Symbol.asyncDispose]: async () => {
          if (released) return;
          released = true;
          try {
            if (state === 'ready') await this.readyRuntime(preset);
          } catch (error) {
            this.fail('model-load', String(error));
            throw new Error('Could not restore the resident model. ' + String(error));
          } finally {
            this.endResidencyAction();
          }
        },
      };
    } catch (error) {
      this.endResidencyAction();
      throw error;
    }
  }

  getStatus(): InferenceRuntimeStatus {
    const preset = this.appliedModelPresetState.getPreset();
    const runtime = this.runtime;
    return {
      activePresetId: preset.id,
      activePresetLabel: preset.label,
      backend: preset.Backend,
      idleAction: preset.IdleAction,
      processState: runtime.getProcessState(),
      modelState: runtime.getModelState(),
      model: preset.Model,
      idleDeadlineUtc: this.idleDeadlineUtc,
      errorPhase: this.errorPhase,
      error: this.error,
      rollback: this.rollback,
    };
  }

  async shutdown(): Promise<void> {
    if (this.switchPromise) {
      try {
        await this.switchPromise;
      } catch {
        // Continue with best-effort shutdown of the active runtime.
      }
    }
    await this.waitForCurrentAdmissionBlocker();
    const runtime = this.runtime;
    if (runtime.getModelState() !== 'unloaded') {
      try {
        await runtime.unloadPreset();
      } catch {
        // Continue with best-effort process shutdown after a failed model unload.
      }
    }
    // The RAM disk outlives this: the watcher its creation started removes it once the server process exits.
    await runtime.stopProcess();
    this.pendingSwitch = null;
  }

  /** Every load sees the presets in use as configured now, so the shared RAM disk is sized for what will run, not for every preset. */
  private async readyRuntime(preset: ModelRuntimePreset): Promise<void> {
    this.runtime.replaceModelPresets(getModelPresetsInUse(readConfig(this.configPath), preset));
    await this.runtime.ensurePresetReady(preset);
  }

  private setPendingSwitch(target: ModelRuntimePreset, kind: SwitchKind): void {
    if (this.pendingSwitch === null) this.beginAdmissionBlocker();
    this.pendingSwitch = { target: structuredClone(target), kind };
    this.errorPhase = null;
    this.error = null;
    this.rollback = null;
  }

  private async startPendingSwitch(): Promise<void> {
    if (this.switchPromise) return this.switchPromise;
    if (this.pendingSwitch === null) return;
    const { target, kind } = this.pendingSwitch;
    try {
      const expected = readConfig(this.configPath);
      this.findPreset(expected, target.id);
      this.switchPromise = this.executeSwitch(target, kind, expected);
      await this.switchPromise;
    } finally {
      this.switchPromise = null;
      this.pendingSwitch = null;
      this.endAdmissionBlocker();
    }
  }

  private beginResidencyAction(): void {
    this.residencyActionInProgress = true;
    this.beginAdmissionBlocker();
  }

  private endResidencyAction(): void {
    this.residencyActionInProgress = false;
    this.endAdmissionBlocker();
  }

  private beginAdmissionBlocker(): void {
    if (this.admissionBlockerCount === 0) {
      this.admissionBlockerPromise = new Promise<void>((resolve) => {
        this.resolveAdmissionBlocker = resolve;
      });
    }
    this.admissionBlockerCount += 1;
  }

  private endAdmissionBlocker(): void {
    if (this.admissionBlockerCount === 0) throw new Error('Admission blocker closed without an active blocker.');
    this.admissionBlockerCount -= 1;
    if (this.admissionBlockerCount > 0) return;
    const resolve = this.resolveAdmissionBlocker;
    if (!resolve) throw new Error('Admission blocker resolver is missing.');
    this.resolveAdmissionBlocker = null;
    this.admissionBlockerPromise = Promise.resolve();
    resolve();
  }

  private async executeSwitch(target: ModelRuntimePreset, kind: SwitchKind, expected: SiftConfig): Promise<void> {
    const previous = this.appliedModelPresetState.getPreset();
    const previousTransient = this.appliedModelPresetState.isTransient();
    const runtime = this.runtime;
    const forceRestart = kind === 'restart';
    const reuseResidency = !forceRestart && this.hasReadyResidency(target);
    let previousEngine: Exl3EngineConfig | null = null;
    try {
      if (!reuseResidency) await runtime.unloadPreset();
      if (forceRestart) {
        await runtime.stopProcess();
        previousEngine = runtime.replaceEngineConfig(expected.Server.Engines.Exl3);
      }
      await this.readyRuntime(target);
      this.publishReadyPreset(target, kind === 'transient');
      // Persist before admission reopens so a joined readiness check never sees the old selection; compare-and-set keeps a newer save.
      if (kind === 'requested') persistAppliedModelSelection(this.configPath, expected, target);
    } catch (error) {
      this.fail('preset-switch', error instanceof Error ? error.message : String(error));
      let cleanupError: string | null = null;
      try {
        if (runtime.getProcessState() === 'ready') {
          try {
            await runtime.unloadPreset();
          } catch (targetCleanupError) {
            cleanupError = targetCleanupError instanceof Error
              ? targetCleanupError.message
              : String(targetCleanupError);
          }
        }
        if (forceRestart && runtime.getProcessState() !== 'stopped') {
          await runtime.stopProcess();
        }
        if (previousEngine !== null) runtime.replaceEngineConfig(previousEngine);
        // Restore the previous selection only while the config is unchanged; a newer save keeps its intent.
        // A transient preset was never saved, so its rollback target is the saved selection and no body is written.
        const fallback = previousTransient
          ? this.findPreset(expected, expected.Server.ModelPresets.ActivePresetId)
          : previous;
        const restored = previousTransient || restorePreviousModelSelection(this.configPath, expected, previous);
        await this.readyRuntime(fallback);
        this.appliedModelPresetState.applyPreset(fallback);
        const warning = cleanupError ? ` Target cleanup warning: ${cleanupError}` : '';
        this.rollback = restored
          ? `Restored preset '${fallback.id}'.${warning}`
          : `Kept the newer saved selection; running preset is '${fallback.id}'.${warning}`;
      } catch (rollbackError) {
        this.rollback = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      }
      throw error;
    }
  }

  private findPreset(config: SiftConfig, presetId: string): ModelRuntimePreset {
    const preset = config.Server.ModelPresets.Presets.find((candidate) => candidate.id === presetId);
    if (!preset) throw new Error(`Model preset '${presetId}' does not exist.`);
    return preset;
  }

  private getPreset(presetId: string): ModelRuntimePreset {
    return this.findPreset(readConfig(this.configPath), presetId);
  }

  /** The persisted active preset, resolved from a single config read. */
  private getConfiguredPreset(): ModelRuntimePreset {
    const config = readConfig(this.configPath);
    return this.findPreset(config, config.Server.ModelPresets.ActivePresetId);
  }

  private hasReadyResidency(target: ModelRuntimePreset): boolean {
    return this.runtime.getModelState() === 'ready'
      && this.runtime.getPresetResidencyKey(target)
        === this.runtime.getPresetResidencyKey(this.appliedModelPresetState.getPreset());
  }

  private publishReadyPreset(target: ModelRuntimePreset, transient: boolean): void {
    if (transient) this.appliedModelPresetState.applyTransientPreset(target);
    else this.appliedModelPresetState.applyPreset(target);
    this.clearError();
  }

  private clearError(): void {
    this.errorPhase = null;
    this.error = null;
  }

  private fail(phase: InferenceRuntimeErrorPhase, error: string): void {
    this.errorPhase = phase;
    this.error = error;
  }
}
