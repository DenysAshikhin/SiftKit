import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { EXL3_SOURCE } from '../config/constants.ts';
import { getRuntimeRoot } from './paths.ts';

import type { Exl3EngineConfig, ModelRuntimePreset } from '../config/types.ts';
import { toError } from '../lib/errors.ts';
import {
  formatProviderDiagnostic,
  readProviderDiagnostic,
} from '../llm-protocol/provider-diagnostic.ts';
import {
  Exl3PresetAdapter,
  type Exl3LaunchEnvironment,
} from '../inference-presets/exl3-preset-adapter.ts';
import { Exl3ModelCapabilities } from '../inference-presets/exl3-model-capabilities.ts';
import { ManagedInferenceRuntime } from './managed-inference-runtime.ts';
import type { InferenceRunFlushQueue } from './inference-run-flush-queue.ts';
import type { EngineProcess, ManagedEngineHost } from './engine-process.ts';
import { RamDiskCache } from './ram-disk-cache.ts';
import { serverLogger } from './server-logger.ts';
import { assertResidentMatches, TabbyModelClient, TabbyRequestError, type TabbyModelCard } from './tabby-model-client.ts';
import { TabbyRunRecorder } from './tabby-run-recorder.ts';

const STARTUP_LOG_POLL_INTERVAL_MS = 25;
const MIB = 1_048_576;
/** Allowance for other GPU clients drifting while an engine ran; a resident model is far larger. */
const VRAM_RELEASE_TOLERANCE_BYTES = 1_024 * MIB;
const VRAM_RELEASE_POLL_MS = 250;
/** How long an exit waits for engine stderr to end, so the traceback's last line is read. */
const EXIT_STDERR_DRAIN_MS = 1_000;

const DIAGNOSTIC_CODES = {
  processSpawn: 'tabby_process_spawn',
  startupTimeout: 'tabby_startup_timeout',
  modelLoad: 'tabby_model_load',
} as const;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getBaseUrl(preset: ModelRuntimePreset): string {
  return new URL(preset.BaseUrl ?? 'http://127.0.0.1:8098').origin;
}

function withoutCpuThreadOverrides(environment: Readonly<NodeJS.ProcessEnv>) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) => (
    key.toUpperCase() !== 'EXL3_MOE_CPU_THREADS' && key.toUpperCase() !== 'TABBY_MODEL_CPU_MOE_THREADS'
  )));
}

function runtimeFailure(error: Error, code: string, instanceId?: string): Error {
  if (error instanceof TabbyRequestError) return error;
  const diagnostic = readProviderDiagnostic({ message: error.message, exception: error.name === 'Error' ? null : error.name });
  return new TabbyRequestError(formatProviderDiagnostic(diagnostic, { code, instanceId }), { cause: error });
}

export class ManagedTabbyRuntime extends ManagedInferenceRuntime {
  private child: EngineProcess | null = null;
  private stopping = false;
  private startupError: Error | null = null;
  private recorder: TabbyRunRecorder | null = null;
  private currentPreset: ModelRuntimePreset | null = null;
  private processBaseUrl: string | null = null;
  private processManaged: boolean | null = null;
  private processSignature: string | null = null;
  private residentResidencyKey: string | null = null;
  private startPromise: Promise<void> | null = null;
  private loadPromise: Promise<void> | null = null;
  private exitSettle: Promise<void> | null = null;
  private vramBaselineUsedBytes: number | null = null;
  private adapter: Exl3PresetAdapter;
  private readonly capabilities: Exl3ModelCapabilities;

  private engine: Exl3EngineConfig;
  private readonly flushQueue: InferenceRunFlushQueue;
  private readonly host: ManagedEngineHost;
  private client: TabbyModelClient;
  private readonly ramDisk: RamDiskCache;
  private modelPresets: readonly ModelRuntimePreset[] = [];

  constructor(
    engine: Exl3EngineConfig,
    flushQueue: InferenceRunFlushQueue,
    host: ManagedEngineHost,
  ) {
    super('exl3');
    this.client = new TabbyModelClient(engine.AdminApiKey);
    this.engine = structuredClone(engine);
    this.flushQueue = flushQueue;
    this.host = host;
    this.ramDisk = new RamDiskCache(host.ramDisk);
    this.adapter = new Exl3PresetAdapter(engine.ModelRoot);
    this.capabilities = new Exl3ModelCapabilities(host.packageLocator);
  }

  private async startProcess(
    preset: ModelRuntimePreset,
    launchEnvironment: Exl3LaunchEnvironment | null,
    processSignature: string | null,
  ): Promise<void> {
    if (this.getProcessState() === 'ready') return;
    this.transitionProcessTo('starting');
    if (!this.shouldManage(preset)) {
      await this.waitForProcess(preset, processSignature);
      return;
    }
    if (launchEnvironment === null) {
      throw new Error('Managed TabbyAPI requires a launch environment.');
    }
    try {
      await this.prepareRamDisk(preset);
      if (!this.child || this.child.exitCode !== null) {
        this.adapter.validateTemplateThinking(preset);
        this.vramBaselineUsedBytes = (await this.host.gpuMemory.read())?.usedBytes ?? null;
        this.spawnProcess(launchEnvironment);
      }
      await this.waitForProcess(preset, processSignature);
      // Ready means the model is loaded, so its CPU worker processes exist and are swept with the rest
      const priorityProblem = this.child ? await this.host.launcher.raisePriority(this.child) : null;
      if (priorityProblem !== null) {
        serverLogger.warning({ scope: 'exl3', id: preset.id, event: 'engine_priority_partial', fields: '', alert: priorityProblem });
      }
    } catch (error) {
      const failure = runtimeFailure(toError(error), 'tabby_startup_failed', this.recorder?.runId);
      try {
        await this.stopProcess();
      } catch (stopError) {
        // The startup failure is what callers need; a failed cleanup stop must never replace it.
        serverLogger.warning({ scope: 'exl3', id: preset.id, event: 'startup_stop_failed', fields: '', alert: toError(stopError).message });
      } finally {
        this.transitionProcessTo('failed');
      }
      throw failure;
    }
  }

  replaceEngineConfig(engine: Exl3EngineConfig): Exl3EngineConfig {
    if (this.getProcessState() !== 'stopped') throw new Error('Engine configuration can only change while stopped.');
    const previous = this.engine;
    this.engine = structuredClone(engine);
    this.adapter = new Exl3PresetAdapter(engine.ModelRoot);
    this.client = new TabbyModelClient(engine.AdminApiKey);
    return structuredClone(previous);
  }

  replaceModelPresets(presets: readonly ModelRuntimePreset[]): void {
    this.modelPresets = structuredClone(presets);
  }

  /** Before a managed launch: ready the RAM disk for a preset that caches on it, otherwise remove it. */
  private async prepareRamDisk(preset: ModelRuntimePreset): Promise<void> {
    if (!preset.RamDiskCache) return this.ramDisk.release();
    if (!this.modelPresets.some((entry) => entry.id === preset.id)) {
      throw new Error(`Model preset '${preset.id}' is not in the runtime's preset list; replaceModelPresets must run before ensurePresetReady.`);
    }
    return this.ramDisk.prepare(this.engine.RamDisk, this.modelPresets, preset);
  }

  async ensurePresetReady(preset: ModelRuntimePreset): Promise<void> {
    if (preset.Backend !== 'exl3') {
      throw new Error(`Preset '${preset.id}' cannot be loaded by the EXL3 runtime.`);
    }
    const managed = this.shouldManage(preset);
    if (!managed && preset.SpeculativeEnabled) {
      throw new Error(
        `Preset '${preset.id}' requires speculative drafting, but TabbyAPI's /v1/model/load cannot enable MTP drafting `
        + 'on a server SiftKit did not launch. Use a managed launch or disable SpeculativeEnabled.',
      );
    }
    const diskCacheField = preset.RamDiskCache ? 'RamDiskCache' : preset.DiskCacheDir !== null ? 'DiskCacheDir' : null;
    if (!managed && diskCacheField !== null) {
      throw new Error(
        `Preset '${preset.id}' sets ${diskCacheField}, but the disk cache is a launch setting that only a SiftKit-managed `
        + `TabbyAPI can apply. Use a managed launch or turn off ${diskCacheField}.`,
      );
    }
    // One start at a time: a joined start that fails fails every caller, so its RAM disk asks for admin rights once.
    while (this.startPromise) await this.startPromise;
    const launchEnvironment = managed ? this.buildLaunchEnvironment(preset) : null;
    const processSignature = launchEnvironment
      ? JSON.stringify(this.getEngineIdentity(launchEnvironment))
      : null;
    if (
      this.getProcessState() === 'ready'
      && (
        this.processBaseUrl !== getBaseUrl(preset)
        || this.processManaged !== managed
        || this.processSignature !== processSignature
      )
    ) await this.stopProcess();
    this.currentPreset = preset;
    if (this.getProcessState() !== 'ready') {
      this.startPromise = this.startProcess(preset, launchEnvironment, processSignature);
      try {
        await this.startPromise;
      } finally {
        this.startPromise = null;
      }
    }
    if (this.residentResidencyKey === this.getPresetResidencyKey(preset) && this.getModelState() === 'ready') return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = this.loadPreset(preset);
    try {
      await this.loadPromise;
    } finally {
      this.loadPromise = null;
    }
  }

  async unloadPreset(): Promise<void> {
    if (this.loadPromise) await this.loadPromise;
    if (this.getModelState() === 'unloaded') return;
    const preset = this.currentPreset;
    if (!preset) throw new Error('Cannot unload EXL3 without a validated current preset.');
    if (this.shouldManage(preset)) {
      await this.stopProcess();
      return;
    }
    this.transitionModelTo('unloading');
    try {
      await this.client.unload(getBaseUrl(preset), this.engine.ShutdownTimeoutMs);
      this.residentResidencyKey = null;
      this.transitionModelTo('unloaded');
    } catch (error) {
      this.transitionModelTo('failed');
      throw error;
    }
  }

  async stopProcess(): Promise<void> {
    const child = this.child;
    if (child && child.exitCode === null) {
      this.stopping = true;
      this.transitionProcessTo('stopping');
      await this.flushDiskCache();
    }
    // One budget covers both the exit and the VRAM release; it starts once the flush is done.
    const deadline = Date.now() + this.engine.ShutdownTimeoutMs;
    if (child && child.exitCode === null) {
      await this.host.launcher.terminate(child);
      while (child.exitCode === null && Date.now() < deadline) await delay(25);
      if (child.exitCode === null) {
        this.transitionProcessTo('failed');
        throw new Error('Timed out stopping TabbyAPI.');
      }
      // The exit handler owns the recorder finalization; a stop is not done until it has run.
      if (this.exitSettle !== null) await this.exitSettle;
    }
    this.child = null;
    this.recorder = null;
    this.processBaseUrl = null;
    this.processManaged = null;
    this.processSignature = null;
    this.currentPreset = null;
    this.residentResidencyKey = null;
    this.transitionModelTo('unloaded');
    await this.waitForVramRelease(deadline);
    this.transitionProcessTo('stopped');
  }

  /** Drains a disk-cache preset's pending writes through Tabby's unload (generator.close); a failure never blocks the stop. */
  private async flushDiskCache(): Promise<void> {
    const preset = this.currentPreset;
    const baseUrl = this.processBaseUrl;
    if (preset === null || (preset.DiskCacheDir === null && !preset.RamDiskCache) || baseUrl === null || this.getModelState() !== 'ready') return;
    try {
      await this.client.unload(baseUrl, this.engine.ShutdownTimeoutMs);
    } catch (error) {
      serverLogger.warning({ scope: 'exl3', id: preset.id, event: 'disk_cache_flush_failed', fields: '',
        alert: toError(error).message });
    }
  }

  /**
   * Resolves once GPU use is back to its pre-launch level; Windows frees an exited engine's VRAM with a lag.
   * No baseline means the GPU was unmeasurable at launch (the probe's documented "skip"); losing it later is an error.
   */
  private async waitForVramRelease(deadline: number): Promise<void> {
    const baseline = this.vramBaselineUsedBytes;
    if (baseline === null) return;
    for (;;) {
      const memory = await this.host.gpuMemory.read();
      if (memory === null) {
        this.transitionProcessTo('failed');
        throw new Error(`GPU memory could not be read after stopping TabbyAPI (${Math.round(baseline / MIB)} MiB before launch).`);
      }
      if (memory.usedBytes <= baseline + VRAM_RELEASE_TOLERANCE_BYTES) {
        this.vramBaselineUsedBytes = null;
        return;
      }
      if (Date.now() >= deadline) {
        this.transitionProcessTo('failed');
        throw new Error(`TabbyAPI stopped, but GPU memory was not released within ${this.engine.ShutdownTimeoutMs} ms `
          + `(${Math.round(memory.usedBytes / MIB)} MiB used; ${Math.round(baseline / MIB)} MiB before launch).`);
      }
      await delay(VRAM_RELEASE_POLL_MS);
    }
  }

  stopForProcessExitSync(): void {
    const child = this.child;
    this.stopping = true;
    if (child && child.exitCode === null) this.host.launcher.terminateSync(child);
    this.child = null;
    this.recorder = null;
    this.processBaseUrl = null;
    this.processManaged = null;
    this.processSignature = null;
    this.currentPreset = null;
    this.residentResidencyKey = null;
    this.transitionModelTo('unloaded');
    this.transitionProcessTo('stopped');
  }

  private spawnProcess(launchEnvironment: Exl3LaunchEnvironment): void {
    if (!existsSync(this.engine.PythonPath)) {
      throw new Error(`Configured EXL3 Python interpreter does not exist.`);
    }
    const compatibility = this.capabilities.inspectDeviceResidentPastIds(this.engine.PythonPath);
    if (compatibility === 'interpreter-unavailable') {
      throw new Error(`Configured EXL3 Python interpreter cannot run the package probe.`);
    }
    if (compatibility === 'package-missing') {
      throw new Error(`Configured EXL3 Python interpreter has no importable exllamav3 package.`);
    }
    if (compatibility === 'incompatible') {
      throw new Error(
        `The configured Python interpreter has no exllamav3 with turboderp-org/exllamav3@8e08af9 `
        + '(no pinned_ids_valid watermark in generator/job.py). SiftKit no longer ships OMP_NUM_THREADS=1, '
        + 'KMP_BLOCKTIME=1 or penalty_range, so this build would burn ~11.5 CPU cores per decode step with an '
        + 'unbounded penalty window. Install exllamav3 at or after 8e08af9 — see '
        + 'docs/exl3-penalty-range-upstream-fix-2026-07-30.md §5.1.',
      );
    }
    this.stopping = false;
    this.startupError = null;
    const recorder = new TabbyRunRecorder({
      backend: 'exl3',
      purpose: 'startup',
      entrypointPath: this.engine.Entrypoint,
      baseUrl: null,
      flushQueue: this.flushQueue,
    });
    recorder.enableFlushQueue();
    this.recorder = recorder;
    const launch = this.getEngineIdentity(launchEnvironment);
    const child = this.host.launcher.launch({
      command: launch.pythonPath,
      args: [launch.entrypoint],
      workingDirectory: launch.workingDirectory,
      environment: { ...withoutCpuThreadOverrides(process.env), ...launch.environment },
    });
    this.child = child;
    recorder.attachEngineStdout(child.stdout);
    recorder.attachEngineStderr(child.stderr);
    child.once('error', (error) => {
      this.startupError = runtimeFailure(error, DIAGNOSTIC_CODES.processSpawn, recorder.runId);
      recorder.finalize({ status: 'failed', errorMessage: this.startupError.message });
      this.transitionProcessTo('failed');
    });
    child.once('exit', (code, signal) => {
      this.exitSettle = this.settleExit(child, recorder, this.stopping, code, signal);
    });
  }

  /** Records an engine exit; 'exit' can precede the last stderr chunk, so the traceback is read once stderr ends. */
  private async settleExit(child: EngineProcess, recorder: TabbyRunRecorder, stopping: boolean,
    code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    await recorder.waitForEngineStderrEnd(EXIT_STDERR_DRAIN_MS);
    const exitStatus = `TabbyAPI exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
    const diagnosticMessage = recorder.exitDiagnostic(exitStatus);
    recorder.finalize({
      status: stopping ? 'stopped' : 'failed',
      exitCode: Number.isFinite(code) ? Number(code) : null,
      errorMessage: stopping ? null : diagnosticMessage,
    });
    if (stopping || this.child !== child) return;
    if (this.startupError === null) this.startupError = new TabbyRequestError(diagnosticMessage);
    this.processBaseUrl = null;
    this.processManaged = null;
    this.processSignature = null;
    this.transitionModelTo('unloaded');
    this.transitionProcessTo('failed');
  }

  private async waitForProcess(preset: ModelRuntimePreset, processSignature: string | null): Promise<void> {
    const deadline = Date.now() + preset.StartupTimeoutMs;
    const baseUrl = getBaseUrl(preset);
    const expectedModel = this.shouldManage(preset)
      ? this.adapter.buildLoadRequest(preset).model_name
      : null;
    while (Date.now() < deadline) {
      if (this.startupError) throw this.startupError;
      const processReady = await this.client.isProcessReady(baseUrl, preset.HealthcheckTimeoutMs, this.recorder?.runId);
      if (processReady) {
        const card = expectedModel === null ? null : await this.probeResidentModel(preset);
        const modelReady = expectedModel === null || (card !== 'busy' && card?.id === expectedModel);
        if (modelReady) {
          this.processBaseUrl = baseUrl;
          this.processManaged = this.shouldManage(preset);
          this.processSignature = processSignature;
          this.recorder?.finish({ status: 'ready', baseUrl });
          this.transitionProcessTo('ready');
          return;
        }
      }
      await delay(preset.HealthcheckIntervalMs);
    }
    this.transitionProcessTo('failed');
    const waitedFor = expectedModel === null
      ? `Preset '${preset.id}' points at an external server whose process probe never answered.`
      : `Preset '${preset.id}' never reported its expected resident model '${expectedModel}'.`;
    throw runtimeFailure(new Error(`Timed out waiting for the TabbyAPI process. ${waitedFor}`),
      DIAGNOSTIC_CODES.startupTimeout, this.recorder?.runId);
  }

  private async loadPreset(preset: ModelRuntimePreset): Promise<void> {
    this.transitionModelTo('loading');
    try {
      const request = this.adapter.buildLoadRequest(preset);
      if (this.shouldManage(preset)) {
        // A one-shot check gets the load budget: a busy engine answers late, and an abandoned probe only adds load.
        assertResidentMatches(await this.client.getResidentModel(getBaseUrl(preset), preset.StartupTimeoutMs, this.recorder?.runId), request);
        if (preset.SpeculativeEnabled) await this.assertDraftingActive(preset);
      } else {
        await this.client.load(getBaseUrl(preset), request, preset.StartupTimeoutMs);
      }
      this.residentResidencyKey = this.getPresetResidencyKey(preset);
      this.transitionModelTo('ready');
    } catch (error) {
      this.transitionModelTo('failed');
      throw runtimeFailure(toError(error), DIAGNOSTIC_CODES.modelLoad, this.recorder?.runId);
    }
  }

  /** Polls the resident card, or 'busy' when the probe times out: a cold first generation blocks the engine's HTTP loop for seconds. */
  private async probeResidentModel(preset: ModelRuntimePreset): Promise<TabbyModelCard | null | 'busy'> {
    try {
      return await this.client.getResidentModel(getBaseUrl(preset), preset.HealthcheckTimeoutMs, this.recorder?.runId);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') return 'busy';
      throw error;
    }
  }

  /**
   * TabbyAPI's /v1/model card reports `draft: null` even while MTP drafting is active, so the
   * startup log line from the exllamav3 backend is the only signal that drafting engaged. It can
   * land on either stream: TabbyAPI logs through loguru, which writes to stderr by default.
   */
  private async assertDraftingActive(preset: ModelRuntimePreset): Promise<void> {
    const deadline = Date.now() + preset.HealthcheckTimeoutMs;
    while (Date.now() <= deadline) {
      if (this.recorder?.hasMtpDraftingMarker()) {
        return;
      }
      await delay(Math.min(STARTUP_LOG_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
    }
    throw new Error(
      `Preset '${preset.id}' requires MTP drafting, but the TabbyAPI startup log never reported the MTP draft `
      + 'component loading. Decode speed would be silently halved.',
    );
  }

  private shouldManage(preset: ModelRuntimePreset): boolean {
    return this.engine.Managed && !preset.ExternalServerEnabled;
  }

  // Use the same effective launch environment for identity and process creation.
  private buildLaunchEnvironment(preset: ModelRuntimePreset): Exl3LaunchEnvironment {
    return this.adapter.buildLaunchEnvironment(preset, this.engine.RamDisk.DriveLetter);
  }

  private getEngineIdentity(launchEnvironment: Exl3LaunchEnvironment) {
    const cpuThreads = this.engine.Environment.EXL3_MOE_CPU_THREADS;
    const environment = {
      ...withoutCpuThreadOverrides(this.engine.Environment),
      ...launchEnvironment,
      TABBY_MODEL_PROJECTION_DIRECTORY: join(getRuntimeRoot(), 'projection-maps'),
      PYTHONPATH: [EXL3_SOURCE, this.engine.Environment.PYTHONPATH ?? process.env.PYTHONPATH].filter(Boolean).join(delimiter),
      ...(cpuThreads === undefined ? {} : { EXL3_MOE_CPU_THREADS: cpuThreads, TABBY_MODEL_CPU_MOE_THREADS: cpuThreads }),
    };
    return {
      pythonPath: this.engine.PythonPath,
      entrypoint: this.engine.Entrypoint,
      workingDirectory: this.engine.WorkingDirectory,
      environment: Object.fromEntries(
        Object.entries(environment)
          .sort(([left], [right]) => left.localeCompare(right)),
      ),
    };
  }

  // External servers retain load identity and admission capacity without managed launch fields.
  getPresetResidencyKey(preset: ModelRuntimePreset): string {
    const managed = this.shouldManage(preset);
    return JSON.stringify({
      backend: preset.Backend,
      baseUrl: getBaseUrl(preset),
      managed,
      model: preset.Model,
      load: this.adapter.buildLoadRequest(preset),
      launch: managed ? this.getEngineIdentity(this.buildLaunchEnvironment(preset)) : null,
      parallelSlots: preset.ParallelSlots,
    });
  }
}
