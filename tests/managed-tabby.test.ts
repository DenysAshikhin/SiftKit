import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import { getDefaultConfigObject } from '../src/config/defaults.ts';
import { requiredRamDiskBytes } from '../src/inference-presets/cache-sizing.ts';
import { toError } from '../src/lib/errors.ts';
import { InferenceRunFlushQueue } from '../src/status-server/inference-run-flush-queue.ts';
import { ManagedTabbyRuntime } from '../src/status-server/managed-tabby.ts';
import { serverLogger } from '../src/status-server/server-logger.ts';
import { buildNodeTestArgs } from '../src/test-runner/test-targets.ts';

import { TEST_MANAGED_STARTUP_TIMEOUT_MS, acquireChildPortLease, withTempEnv } from './_runtime-helpers.ts';
import { listenOnEphemeralPort } from './helpers/test-endpoints.ts';
import { FakeTabbyModelState, writeFakeEngineHost } from './helpers/tabby-fake.ts';
import { launchEngineVariables, NEVER_LAUNCHING_ENGINE_HOST, type FakeTabbyOptions } from './helpers/in-process-tabby.ts';
import { DEAD_BASE_URL } from './helpers/dead-endpoints.ts';
import type { GpuMemory, GpuMemoryProbe } from '../src/status-server/gpu-memory.ts';

const FIXTURE_ENTRYPOINT = 'tabby-main.py';
// The default fake rejects /v1/model/load and announces MTP drafting on stdout at once.
const DEFAULT_FAKE_OPTIONS: Omit<FakeTabbyOptions, 'port'> = { rejectLoads: true, mtpAnnouncement: { stream: 'stdout', delayMs: 0 } };

/** The fixture's managed EXL3 preset; its startup deadline must fit the runner per-test timeout (asserted in this file). */
function fixturePresetFor(root: string, port: number) {
  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('Default model preset is missing');
  return {
    ...preset,
    Backend: 'exl3' as const,
    BaseUrl: `http://127.0.0.1:${port}`,
    Model: 'model-a',
    ModelPath: path.join(root, 'model-a'),
    NumCtx: 30_000,
    ParallelSlots: 4,
    UBatchSize: 1_024,
    KvCacheQuantization: 'q8_0/q4_0' as const,
    CacheAuto: false,
    SpeculativeEnabled: true,
    SpeculativeDraftMax: 5,
    HealthcheckIntervalMs: 10,
    // These tests do not exercise tight startup timing; a never-ready engine must fail its own
    // deadline well inside the runner's 30s per-test timeout, not the 10-minute production default.
    StartupTimeoutMs: TEST_MANAGED_STARTUP_TIMEOUT_MS,
  };
}

/** The concurrency test's stand-in preset; like the fixture's, its startup deadline must fit the per-test timeout. */
function standInPresetFor(root: string, port: number) {
  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('Default model preset is missing');
  return {
    ...preset,
    id: 'exl3-a',
    Backend: 'exl3' as const,
    BaseUrl: `http://127.0.0.1:${port}`,
    Model: 'model-a',
    ModelPath: path.join(root, 'model-a'),
    HealthcheckIntervalMs: 10,
    StartupTimeoutMs: TEST_MANAGED_STARTUP_TIMEOUT_MS,
  };
}

async function createManagedTabbyFixture(
  root: string,
  leaseName: string,
  environment: Record<string, string> = {},
  fakeOptions: Omit<FakeTabbyOptions, 'port'> = DEFAULT_FAKE_OPTIONS,
  hostOptions: { gpuMemory?: GpuMemoryProbe; shutdownTimeoutMs?: number } = {},
) {
  const portLease = await acquireChildPortLease(leaseName);
  const fakeTabby = writeFakeEngineHost(root, { port: portLease.port, ...fakeOptions }, hostOptions.gpuMemory);
  const exl3Preset = fixturePresetFor(root, portLease.port);
  const flushQueue = new InferenceRunFlushQueue({ idleDelayMs: 0 });
  const runtime = new ManagedTabbyRuntime({
    Managed: true,
    WorkingDirectory: root,
    PythonPath: fakeTabby.pythonPath,
    Entrypoint: FIXTURE_ENTRYPOINT,
    ModelRoot: root,
    AdminApiKey: '',
    ShutdownTimeoutMs: hostOptions.shutdownTimeoutMs ?? 5_000,
    Environment: environment,
    RamDisk: { DriveLetter: 'S' },
  }, flushQueue, fakeTabby.host);

  return {
    ...fakeTabby,
    exl3Preset,
    runtime,
    async [Symbol.asyncDispose]() {
      await runtime.stopProcess();
      await fakeTabby.launcher.stopAll();
      await flushQueue.close();
      await portLease[Symbol.asyncDispose]();
    },
  };
}

test('ManagedTabbyRuntime construction requires engine configuration, a flush queue, and an engine host', () => {
  assert.equal(ManagedTabbyRuntime.length, 3);
});

const MIB = 1_048_576;

/** Reports scripted used-VRAM readings in MiB (null: unreadable); the last repeats until `settle` fixes every later one. */
class ScriptedGpuMemory implements GpuMemoryProbe {
  reads = 0;
  private settled: number | null = null;
  private readonly usedMiB: readonly (number | null)[];
  constructor(usedMiB: readonly (number | null)[]) {
    this.usedMiB = usedMiB;
  }
  settle(usedMiB: number): void {
    this.settled = usedMiB;
  }
  async read(): Promise<GpuMemory | null> {
    const scripted = this.usedMiB[Math.min(this.reads, this.usedMiB.length - 1)];
    if (scripted === undefined) throw new Error('ScriptedGpuMemory needs at least one reading.');
    const used = this.settled ?? scripted;
    this.reads += 1;
    if (used === null) return null;
    return { totalBytes: 24_000 * MIB, usedBytes: used * MIB, freeBytes: (24_000 - used) * MIB };
  }
}

test('managed Tabby stops only once the engine has released its VRAM', async () => {
  await withTempEnv(async (root) => {
    // baseline before launch, two readings still holding the model, then released
    const gpu = new ScriptedGpuMemory([2_000, 20_000, 20_000, 2_100]);
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-vram-release', {}, DEFAULT_FAKE_OPTIONS, { gpuMemory: gpu });
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
    assert.equal(gpu.reads, 1, 'the baseline is read once before launch');

    await fixture.runtime.unloadPreset();

    assert.equal(gpu.reads, 4, 'stop polled until usage returned to the baseline');
    assert.equal(fixture.runtime.getProcessState(), 'stopped');
  });
});

test('managed Tabby fails the stop loudly when VRAM is never released', async () => {
  await withTempEnv(async (root) => {
    const gpu = new ScriptedGpuMemory([2_000, 20_000]);
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-vram-held', {}, DEFAULT_FAKE_OPTIONS,
      { gpuMemory: gpu, shutdownTimeoutMs: 600 });
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

    await assert.rejects(fixture.runtime.unloadPreset(), /GPU memory was not released within 600 ms \(20000 MiB used; 2000 MiB before launch\)/u);
    assert.equal(fixture.runtime.getProcessState(), 'failed');
    gpu.settle(2_000); // lets the fixture's disposal stop cleanly
  });
});

test('managed Tabby fails the stop loudly when GPU memory measured at launch becomes unreadable', async () => {
  await withTempEnv(async (root) => {
    const gpu = new ScriptedGpuMemory([2_000, null]);
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-vram-unreadable', {}, DEFAULT_FAKE_OPTIONS, { gpuMemory: gpu });
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

    await assert.rejects(fixture.runtime.unloadPreset(), /GPU memory could not be read after stopping TabbyAPI \(2000 MiB before launch\)/u);
    assert.equal(fixture.runtime.getProcessState(), 'failed');
    gpu.settle(2_000);
  });
});

test('concurrent Tabby readiness calls perform one model load and unload explicitly', async () => {
  await withTempEnv(async (root) => {
    const model = new FakeTabbyModelState();
    let loadRequests = 0;
    const server = http.createServer((request, response) => {
      if (request.url === '/v1/models') {
        response.setHeader('content-type', 'application/json');
        response.end('{"object":"list","data":[]}');
        return;
      }
      if (request.method === 'POST' && request.url === '/v1/model/load') {
        loadRequests += 1;
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => setTimeout(() => {
          model.applyLoad(body);
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end('data: {"model_type":"model","module":1,"modules":1,"status":"finished"}\n\n');
        }, 20));
        return;
      }
      if (request.method === 'POST' && request.url === '/v1/model/unload') {
        model.clear();
        response.statusCode = 200;
        response.end();
        return;
      }
      if (request.url === '/v1/model') {
        model.respondCurrentModel(response);
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    const port = await listenOnEphemeralPort(server);
    const exl3Preset = standInPresetFor(root, port);
    const flushQueue = new InferenceRunFlushQueue({ idleDelayMs: 0 });
    const runtime = new ManagedTabbyRuntime({
      Managed: false,
      WorkingDirectory: root,
      PythonPath: process.execPath,
      Entrypoint: 'unused',
      ModelRoot: root,
      AdminApiKey: '',
      ShutdownTimeoutMs: 2_000,
      Environment: {},
      RamDisk: { DriveLetter: 'S' },
    }, flushQueue, NEVER_LAUNCHING_ENGINE_HOST);
    try {
      await Promise.all([runtime.ensurePresetReady(exl3Preset), runtime.ensurePresetReady(exl3Preset)]);
      assert.equal(runtime.getProcessState(), 'ready');
      assert.equal(loadRequests, 1);
      assert.equal(runtime.getModelState(), 'ready');
      await runtime.ensurePresetReady(exl3Preset);
      assert.equal(loadRequests, 1);
      await runtime.unloadPreset();
      assert.equal(runtime.getModelState(), 'unloaded');
      await runtime.unloadPreset();
    } finally {
      await runtime.stopProcess();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await flushQueue.close();
    }
  });
});

test('managed Tabby launches with the complete preset environment', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-launch');

    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

    assert.equal(fixture.runtime.getProcessState(), 'ready');
    assert.equal(fixture.runtime.getModelState(), 'ready');
    const [launch] = fixture.launcher.launches;
    assert.equal(launch?.command, fixture.pythonPath);
    assert.deepEqual(launch?.args, [FIXTURE_ENTRYPOINT]);
    assert.equal(launch?.workingDirectory, root);
    // Every TABBY_*/EXL3_* variable the child actually received, so a preset knob that never
    // reaches the process is a failure here rather than something only a live run would catch.
    assert.deepEqual(launchEngineVariables(launch), {
        TABBY_MODEL_MODEL_DIR: root,
        TABBY_MODEL_PROJECTION_DIRECTORY: path.join(process.cwd(), '.siftkit', 'projection-maps'),
        TABBY_MODEL_MODEL_NAME: 'model-a',
        TABBY_MODEL_MAX_SEQ_LEN: '30000',
        TABBY_MODEL_CACHE_SIZE: '30208',
        TABBY_MODEL_CACHE_MODE: '8,4',
        TABBY_MODEL_MAX_BATCH_SIZE: '4',
        TABBY_MODEL_CHUNK_SIZE: '1024',
        TABBY_MEMORY_SYSMEM_KV_CACHE: String(fixture.exl3Preset.CacheRam),
        TABBY_MEMORY_SYSMEM_RECURRENT_CACHE: String(fixture.exl3Preset.CacheRecurrentRam),
        TABBY_DRAFT_MODEL_DRAFT_MODE: 'mtp',
        TABBY_DRAFT_MODEL_DRAFT_NUM_TOKENS: '5',
        TABBY_DRAFT_MODEL_DRAFT_CACHE_MODE: 'Q8',
        TABBY_DRAFT_MODEL_DYNAMIC_DRAFT: 'true',
        TABBY_DRAFT_MODEL_HYBRID_DRAFT_TOKENS: '5',
        TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS: '0',
        TABBY_DRAFT_MODEL_SPARSE_DRAFT_HEAD: '0',
        TABBY_MODEL_VISION: 'false',
        TABBY_MODEL_VISION_OFFLOAD: 'false',
        TABBY_MODEL_CPU_MOE_SPLIT_EXPERTS: '0',
        EXL3_SPARSE_KV_SYSMEM_LAYERS: '0',
        TABBY_MODEL_NGRAM_RAM: 'false',
        TABBY_MODEL_TOOL_FORMAT: 'auto',
        PYTORCH_ALLOC_CONF: 'backend:native,expandable_segments:True',
        PYTORCH_CUDA_ALLOC_CONF: 'backend:native,expandable_segments:True',
        TABBY_MEMORY_CUDA_MALLOC_ASYNC: 'false',
        PYTHONUTF8: '1',
        TABBY_LOG_CONSOLE_WIDTH: '4096',
    });
    assert.equal(fixture.launcher.loadRequestCount, 0);
  });
});

test('managed Tabby reuses residency for equivalent profiles and endpoint spellings', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-reuse');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

    await fixture.runtime.ensurePresetReady({
      ...fixture.exl3Preset,
      id: 'equivalent-profile',
      label: 'Equivalent profile',
      Temperature: 0.125,
      BaseUrl: `${fixture.exl3Preset.BaseUrl}/ignored-path?unused=true`,
    });

    assert.equal(fixture.runtime.getProcessState(), 'ready');
    assert.equal(fixture.runtime.getModelState(), 'ready');
    assert.equal(fixture.launcher.launches.length, 1);
    assert.equal(fixture.launcher.loadRequestCount, 0);
  });
});

test('managed Tabby restarts for changed settings and after an explicit unload', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-restart');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

    await fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, UBatchSize: 2_048 });
    assert.equal(fixture.runtime.getProcessState(), 'ready');
    assert.equal(fixture.runtime.getModelState(), 'ready');
    assert.equal(fixture.launcher.launches.length, 2);

    await fixture.runtime.unloadPreset();
    assert.equal(fixture.runtime.getProcessState(), 'stopped');
    assert.equal(fixture.runtime.getModelState(), 'unloaded');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
    assert.equal(fixture.runtime.getProcessState(), 'ready');
    assert.equal(fixture.runtime.getModelState(), 'ready');
    assert.equal(fixture.launcher.launches.length, 3);
    assert.equal(fixture.launcher.loadRequestCount, 0);
  });
});

test('managed Tabby relaunches with the sparse draft head when SparseDraftHead changes under MTP', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-sparse-head');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

    await fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, SparseDraftHead: 8192 });

    assert.equal(fixture.runtime.getModelState(), 'ready');
    assert.deepEqual(fixture.launcher.launches.map((launch) => launchEngineVariables(launch).TABBY_DRAFT_MODEL_SPARSE_DRAFT_HEAD), ['0', '8192']);
  });
});

test('managed Tabby applies the KV cap to each launch, including a return to GPU-only KV', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-kv-offload');
    const preset = fixture.exl3Preset;
    fs.mkdirSync(preset.ModelPath, { recursive: true });
    fs.writeFileSync(path.join(preset.ModelPath, 'config.json'), JSON.stringify({
      architectures: ['Qwen4ExpForConditionalGeneration'], text_config: { num_hidden_layers: 48 },
    }));
    await fixture.runtime.ensurePresetReady({ ...preset, KvOffloadLayers: 10 });
    await fixture.runtime.ensurePresetReady(preset);
    assert.deepEqual(fixture.launcher.launches.map(launch => launchEngineVariables(launch).EXL3_SPARSE_KV_SYSMEM_LAYERS), ['10', '0']);
  });
});

test('managed Tabby relaunches when DraftMaxRows changes', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-draft-max-rows');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

    await fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, DraftMaxRows: 12 });

    assert.equal(fixture.runtime.getModelState(), 'ready');
    assert.deepEqual(fixture.launcher.launches.map((launch) => launchEngineVariables(launch).TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS), ['0', '12']);
  });
});

test('managed Tabby relaunches when ToolFormat changes', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-tool-format');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

    await fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, ToolFormat: 'qwen3_coder' });

    assert.equal(fixture.runtime.getModelState(), 'ready');
    assert.deepEqual(fixture.launcher.launches.map((launch) => launchEngineVariables(launch).TABBY_MODEL_TOOL_FORMAT), ['auto', 'qwen3_coder']);
  });
});

test('managed Tabby keeps the resident engine when SparseDraftHead changes with speculation off', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-sparse-head-off');
    const withoutMtp = { ...fixture.exl3Preset, SpeculativeEnabled: false };
    await fixture.runtime.ensurePresetReady(withoutMtp);

    await fixture.runtime.ensurePresetReady({ ...withoutMtp, SparseDraftHead: 8192 });

    assert.equal(fixture.runtime.getModelState(), 'ready');
    assert.equal(fixture.launcher.launches.length, 1);
    assert.equal(launchEngineVariables(fixture.launcher.launches[0]).TABBY_DRAFT_MODEL_SPARSE_DRAFT_HEAD, undefined);
  });
});

test('managed Tabby rejects a startup-loaded model whose applied context diverges from the preset', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-clamp', {}, {
      rejectLoads: true,
      appliedMaxSeqLen: 84_992,
    });
    await assert.rejects(fixture.runtime.ensurePresetReady({
      ...fixture.exl3Preset,
      SpeculativeEnabled: false,
      NumCtx: 150_000,
    }), /max_seq_len expected 150000 but Tabby applied 84992/u);
    assert.equal(fixture.runtime.getModelState(), 'failed');
  });
});

test('managed Tabby waits out model probes an engine busy with a cold first generation answers too late', async () => {
  await withTempEnv(async (root) => {
    // Probe 1 is a startup poll that times out and is retried; probe 3 is the one-shot residency check, answered late.
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-busy-probes', {}, {
      ...DEFAULT_FAKE_OPTIONS,
      modelProbeDelaysMs: [600, 0, 600],
    });
    await fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, HealthcheckTimeoutMs: 200 });

    assert.equal(fixture.runtime.getModelState(), 'ready');
    assert.equal(fixture.launcher.launches.length, 1);
    assert.ok(fixture.launcher.modelProbeCount >= 3, `expected the stalled poll retried, got ${fixture.launcher.modelProbeCount}`);
  });
});

test('managed Tabby still fails at the startup deadline when the engine never answers its model probe', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-hung-probes', {}, {
      ...DEFAULT_FAKE_OPTIONS,
      modelProbeDelaysMs: Array.from({ length: 50 }, () => 1_000),
    });
    await assert.rejects(
      fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, HealthcheckTimeoutMs: 100, StartupTimeoutMs: 500 }),
      /Timed out waiting for the TabbyAPI process/u,
    );
    assert.equal(fixture.runtime.getProcessState(), 'failed');
  });
});

test('a failed cleanup stop never replaces a managed startup failure', async (t) => {
  const warnings = t.mock.method(serverLogger, 'warning', () => {});
  await withTempEnv(async (root) => {
    // The engine never answers its model probe (startup failure) and holds VRAM through the stop.
    const gpu = new ScriptedGpuMemory([2_000, 20_000]);
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-startup-stop-failed', {},
      { ...DEFAULT_FAKE_OPTIONS, modelProbeDelaysMs: Array.from({ length: 50 }, () => 1_000) },
      { gpuMemory: gpu, shutdownTimeoutMs: 600 });
    let startupError: Error | null = null;
    try {
      await fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, HealthcheckTimeoutMs: 100, StartupTimeoutMs: 500 });
    } catch (error) {
      startupError = toError(error);
    }
    // The startup error, not the stop's VRAM failure, is what the caller must see.
    assert.ok(startupError instanceof Error, 'the hung startup must fail at its own deadline');
    assert.match(startupError.message, /Timed out waiting for the TabbyAPI process/u);
    assert.doesNotMatch(startupError.message, /GPU memory/u);
    assert.equal(fixture.runtime.getProcessState(), 'failed');
    gpu.settle(2_000); // lets the fixture's disposal stop cleanly
  });
  const stopWarnings = warnings.mock.calls
    .map((call) => call.arguments[0])
    .filter((event) => event?.scope === 'exl3' && event.event === 'startup_stop_failed');
  assert.equal(stopWarnings.length, 1);
  assert.equal(typeof stopWarnings[0]?.alert, 'string');
  assert.match(stopWarnings[0]?.alert ?? '', /GPU memory was not released within 600 ms/u);
});

test('managed Tabby fails the startup deadline when the endpoint answers but never reports the expected model', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-wrong-model');
    // The stand-in answers every probe, but its card names a different model: readiness can only run out the deadline.
    const standIn = new FakeTabbyModelState();
    standIn.applyResidentModel('model-b', 30_000, 30_208, 1_024);
    const server = http.createServer((request, response) => {
      if (request.url === '/v1/models') {
        response.setHeader('content-type', 'application/json');
        response.end('{"object":"list","data":[]}');
        return;
      }
      if (request.url === '/v1/model') {
        standIn.respondCurrentModel(response);
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    const port = await listenOnEphemeralPort(server);
    try {
      await assert.rejects(fixture.runtime.ensurePresetReady({
        ...fixture.exl3Preset,
        BaseUrl: `http://127.0.0.1:${port}`,
        StartupTimeoutMs: 500,
      }), /Timed out waiting for the TabbyAPI process\. Preset 'default' never reported its expected resident model 'model-a'\./u);
      assert.equal(fixture.runtime.getProcessState(), 'failed');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// Read the same way tests/process/temp-env-handoff.test.ts reads it, so a runner change re-anchors this bound.
test('every managed-Tabby preset this file builds starts up inside the runner per-test timeout', () => {
  const timeoutArg = buildNodeTestArgs(process.cwd(), []).find((arg) => arg.startsWith('--test-timeout='));
  if (timeoutArg === undefined) {
    throw new Error('buildNodeTestArgs did not set a per-test timeout');
  }
  const perTestTimeoutMs = Number.parseInt(timeoutArg.split('=')[1] ?? '', 10);
  if (!Number.isFinite(perTestTimeoutMs) || perTestTimeoutMs <= 0) {
    throw new Error(`unexpected per-test timeout: ${timeoutArg}`);
  }
  for (const preset of [
    fixturePresetFor('C:\\siftkit-tests', 9_099),
    standInPresetFor('C:\\siftkit-tests', 9_099),
    externalPresetFor('C:\\siftkit-tests', 'http://127.0.0.1:9099'),
  ]) {
    assert.ok(
      preset.StartupTimeoutMs < perTestTimeoutMs,
      `preset '${preset.id}' startup deadline ${preset.StartupTimeoutMs}ms must stay under the per-test timeout ${perTestTimeoutMs}ms`,
    );
  }
});

test('managed Tabby fails the residency check at the startup deadline when the engine stops answering after ready', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-hung-residency', {}, {
      ...DEFAULT_FAKE_OPTIONS,
      modelProbeDelaysMs: [0, ...Array.from({ length: 50 }, () => 1_000)],
    });
    await assert.rejects(
      fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, HealthcheckTimeoutMs: 100, StartupTimeoutMs: 500 }),
      /The operation was aborted due to timeout/u,
    );
    assert.equal(fixture.runtime.getModelState(), 'failed');
  });
});

test('unmanaged EXL3 preset with speculation fails loud instead of silently losing MTP', async () => {
  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('Default model preset is missing');
  const flushQueue = new InferenceRunFlushQueue({ idleDelayMs: 0 });
  const runtime = new ManagedTabbyRuntime({
    Managed: false,
    WorkingDirectory: '.',
    PythonPath: process.execPath,
    Entrypoint: 'unused',
    ModelRoot: '.',
    AdminApiKey: '',
    ShutdownTimeoutMs: 100,
    Environment: {},
    RamDisk: { DriveLetter: 'S' },
  }, flushQueue, NEVER_LAUNCHING_ENGINE_HOST);

  await assert.rejects(runtime.ensurePresetReady({
    ...preset,
    id: 'external-mtp',
    Backend: 'exl3' as const,
    BaseUrl: DEAD_BASE_URL,
    Model: 'model-a',
    ModelPath: path.join('.', 'model-a'),
    SpeculativeEnabled: true,
  }), /cannot enable MTP drafting/u);
});

test('unmanaged EXL3 preset with a disk cache fails loud instead of silently dropping the disk tier', async () => {
  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('Default model preset is missing');
  const flushQueue = new InferenceRunFlushQueue({ idleDelayMs: 0 });
  const runtime = new ManagedTabbyRuntime({
    Managed: false,
    WorkingDirectory: '.',
    PythonPath: process.execPath,
    Entrypoint: 'unused',
    ModelRoot: '.',
    AdminApiKey: '',
    ShutdownTimeoutMs: 100,
    Environment: {},
    RamDisk: { DriveLetter: 'S' },
  }, flushQueue, NEVER_LAUNCHING_ENGINE_HOST);

  await assert.rejects(runtime.ensurePresetReady({
    ...preset,
    id: 'external-disk-cache',
    Backend: 'exl3' as const,
    BaseUrl: DEAD_BASE_URL,
    Model: 'model-a',
    ModelPath: path.join('.', 'model-a'),
    DiskCacheDir: 'D:\\AI\\exl3-disk-cache',
    CacheRam: 4096,
    SpeculativeEnabled: false,
  }), /sets DiskCacheDir, but the disk cache is a launch setting/u);
});

test('managed engine rejects an external-server EXL3 preset with a disk cache or a RAM disk cache', async () => {
  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('Default model preset is missing');
  const flushQueue = new InferenceRunFlushQueue({ idleDelayMs: 0 });
  const runtime = new ManagedTabbyRuntime({
    Managed: true,
    WorkingDirectory: '.',
    PythonPath: process.execPath,
    Entrypoint: 'unused',
    ModelRoot: '.',
    AdminApiKey: '',
    ShutdownTimeoutMs: 100,
    Environment: {},
    RamDisk: { DriveLetter: 'S' },
  }, flushQueue, NEVER_LAUNCHING_ENGINE_HOST);

  await assert.rejects(runtime.ensurePresetReady({
    ...preset,
    id: 'external-disk-cache',
    Backend: 'exl3' as const,
    BaseUrl: DEAD_BASE_URL,
    Model: 'model-a',
    ModelPath: path.join('.', 'model-a'),
    ExternalServerEnabled: true,
    DiskCacheDir: 'D:\\AI\\exl3-disk-cache',
    CacheRam: 4096,
    SpeculativeEnabled: false,
  }), /sets DiskCacheDir, but the disk cache is a launch setting/u);
  await assert.rejects(runtime.ensurePresetReady({
    ...preset,
    id: 'external-ram-disk-cache',
    Backend: 'exl3' as const,
    BaseUrl: DEAD_BASE_URL,
    Model: 'model-a',
    ModelPath: path.join('.', 'model-a'),
    ExternalServerEnabled: true,
    RamDiskCache: true,
    SpeculativeEnabled: false,
  }), /sets RamDiskCache, but the disk cache is a launch setting/u);
});

test('managed Tabby waits for delayed MTP drafting announced on stderr', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-stderr-mtp', {}, {
      rejectLoads: true,
      mtpAnnouncement: { stream: 'stderr', delayMs: 100 },
    });
    await fixture.runtime.ensurePresetReady({
      ...fixture.exl3Preset,
      HealthcheckTimeoutMs: 1_000,
      HealthcheckIntervalMs: 10,
    });
    assert.equal(fixture.runtime.getModelState(), 'ready');
  });
});

test('managed Tabby refuses to launch a preset whose thinking settings the chat template ignores', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-template-thinking');
    fs.mkdirSync(fixture.exl3Preset.ModelPath, { recursive: true });
    fs.writeFileSync(path.join(fixture.exl3Preset.ModelPath, 'chat_template.jinja'),
      "{%- set e = reasoning_effort if reasoning_effort in ['low', 'high'] else 'max' -%}");

    await assert.rejects(
      fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, Reasoning: 'on', ReasoningEffort: 'xhigh' }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /ReasoningEffort=xhigh is not distinguished by .* chat template; use low, high, max or UnlockAllSettings/u);
        assert.match(error.message, /code=tabby_startup_failed/u);
        assert.ok(!error.message.includes(root));
        return true;
      },
    );
    assert.equal(fixture.runtime.getProcessState(), 'failed');
  });
});

test('managed Tabby rejects a speculative preset when the startup log never reports MTP drafting', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-silent-mtp', {}, { rejectLoads: true });
    await assert.rejects(fixture.runtime.ensurePresetReady({
      ...fixture.exl3Preset,
      HealthcheckTimeoutMs: 100,
      HealthcheckIntervalMs: 10,
    }), /startup log never reported the MTP draft component/u);
    assert.equal(fixture.runtime.getModelState(), 'failed');
  });
});

test('managed Tabby names the engine exception when the process exits during startup', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-exit-error', {}, {
      exitAfterLog: true,
      exitStderrLine: 'RuntimeError: Insufficient VRAM in split for model and cache',
      exitCode: 1,
    });
    await assert.rejects(fixture.runtime.ensurePresetReady(fixture.exl3Preset),
      /TabbyAPI exited unexpectedly \(code=1, signal=null\).*code=tabby_process_exit, instance=[\da-f-]+, exception=RuntimeError, cause=Insufficient VRAM in split for model and cache/u);
  });
});

test('managed Tabby names the engine exception even when stderr drains after the exit', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-exit-error-late-stderr', {}, {
      exitAfterLog: true,
      exitStderrLine: 'RuntimeError: Insufficient VRAM in split for model and cache',
      stderrAfterExit: true,
      exitCode: 1,
    });
    await assert.rejects(fixture.runtime.ensurePresetReady(fixture.exl3Preset),
      /TabbyAPI exited unexpectedly \(code=1, signal=null\).*code=tabby_process_exit, instance=[\da-f-]+, exception=RuntimeError, cause=Insufficient VRAM in split for model and cache/u);
  });
});

/** Runs `fn` against an external TabbyAPI stand-in whose model replies arrive after `replyDelayMs`, like a busy engine. */
async function withExternalTabby(
  root: string,
  replyDelayMs: number,
  fn: (runtime: ManagedTabbyRuntime, preset: ReturnType<typeof externalPresetFor>, launcher: ReturnType<typeof writeFakeEngineHost>['launcher']) => Promise<void>,
): Promise<void> {
  const fakeTabby = writeFakeEngineHost(root, { port: 0 });
  const model = new FakeTabbyModelState();
  const server = http.createServer((request, response) => {
    if (request.url === '/v1/models') {
      response.setHeader('content-type', 'application/json');
      response.end('{"data":[]}');
      return;
    }
    if (request.url === '/v1/model' && request.method === 'GET') {
      setTimeout(() => model.respondCurrentModel(response), replyDelayMs);
      return;
    }
    if (request.url === '/v1/model/load' && request.method === 'POST') {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        model.applyLoad(body);
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end('data: {"model_type":"model","module":1,"modules":1,"status":"finished"}\n\n');
      });
      return;
    }
    if (request.url === '/v1/model/unload' && request.method === 'POST') {
      setTimeout(() => {
        model.clear();
        response.statusCode = 200;
        response.end();
      }, replyDelayMs);
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  const port = await listenOnEphemeralPort(server);
  const flushQueue = new InferenceRunFlushQueue({ idleDelayMs: 0 });
  const runtime = new ManagedTabbyRuntime({
    Managed: true,
    WorkingDirectory: root,
    PythonPath: fakeTabby.pythonPath,
    Entrypoint: 'must-not-launch.py',
    ModelRoot: root,
    AdminApiKey: '',
    ShutdownTimeoutMs: 2_000,
    Environment: {},
    RamDisk: { DriveLetter: 'S' },
  }, flushQueue, fakeTabby.host);
  try {
    await fn(runtime, externalPresetFor(root, `http://127.0.0.1:${port}`), fakeTabby.launcher);
  } finally {
    await runtime.stopProcess();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await flushQueue.close();
  }
}

function externalPresetFor(root: string, baseUrl: string) {
  const preset = getDefaultConfigObject().Server.ModelPresets.Presets[0];
  if (!preset) throw new Error('Default model preset is missing');
  return {
    ...preset,
    id: 'external-exl3',
    Backend: 'exl3' as const,
    ExternalServerEnabled: true,
    BaseUrl: baseUrl,
    Model: 'model-a',
    ModelPath: path.join(root, 'model-a'),
    StartupTimeoutMs: TEST_MANAGED_STARTUP_TIMEOUT_MS,
  };
}

test('external EXL3 preset does not launch the configured managed Tabby process', async () => {
  await withTempEnv(async (root) => {
    await withExternalTabby(root, 0, async (runtime, preset, launcher) => {
      await runtime.ensurePresetReady(preset);
      assert.deepEqual(launcher.launches, []);
      await runtime.unloadPreset();
    });
  });
});

test('external EXL3 preset loads and unloads on an engine too busy to answer within the healthcheck timeout', async () => {
  await withTempEnv(async (root) => {
    await withExternalTabby(root, 400, async (runtime, preset) => {
      const busyPreset = { ...preset, HealthcheckTimeoutMs: 100 };
      await runtime.ensurePresetReady(busyPreset);
      assert.equal(runtime.getModelState(), 'ready');
      await runtime.unloadPreset();
      assert.equal(runtime.getModelState(), 'unloaded');
    });
  });
});

/** The three launch values the child must end up with, whatever the parent shell had set. */
const ManagedAllocatorEnvironmentSchema = z.object({
  PYTORCH_ALLOC_CONF: z.literal('backend:native,expandable_segments:True'),
  PYTORCH_CUDA_ALLOC_CONF: z.literal('backend:native,expandable_segments:True'),
  TABBY_MEMORY_CUDA_MALLOC_ASYNC: z.literal('false'),
});

test('managed Tabby forwards the engine environment beneath the preset environment', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-engine-env', {
      EXL3_MOE_PINNED_ARENA: '1',
      EXL3_MOE_CPU_THREADS: '8',
      TABBY_MODEL_CHUNK_SIZE: '4',   // preset-owned: must not override the preset's value
    });
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

    const recorded = z.object({
      EXL3_MOE_PINNED_ARENA: z.string(),
      EXL3_MOE_CPU_THREADS: z.string(),
      TABBY_MODEL_CPU_MOE_THREADS: z.string(),
      TABBY_MODEL_CHUNK_SIZE: z.string(),
    }).parse(launchEngineVariables(fixture.launcher.launches[0]));
    assert.equal(recorded.EXL3_MOE_PINNED_ARENA, '1');
    assert.equal(recorded.EXL3_MOE_CPU_THREADS, '8');
    assert.equal(recorded.TABBY_MODEL_CPU_MOE_THREADS, '8');
    assert.equal(recorded.TABBY_MODEL_CHUNK_SIZE, '1024');
  });
});

test('managed Tabby rejects replacing engine configuration while a model is running', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-reconfigure-running');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
    const before = fixture.runtime.getPresetResidencyKey(fixture.exl3Preset);
    assert.throws(() => fixture.runtime.replaceEngineConfig(getDefaultConfigObject().Server.Engines.Exl3), /stopped/u);
    assert.equal(fixture.runtime.getPresetResidencyKey(fixture.exl3Preset), before);
    assert.equal(fixture.launcher.liveProcessCount, 1);
  });
});

test('managed Tabby automatic CPU selection ignores inherited thread overrides', async () => {
  const previousExl3 = process.env.EXL3_MOE_CPU_THREADS;
  const previousTabby = process.env.TABBY_MODEL_CPU_MOE_THREADS;
  process.env.EXL3_MOE_CPU_THREADS = '9';
  process.env.TABBY_MODEL_CPU_MOE_THREADS = '10';
  try {
    await withTempEnv(async (root) => {
      await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-auto-cpu');
      await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
      const recorded = launchEngineVariables(fixture.launcher.launches[0]);
      assert.equal(recorded.EXL3_MOE_CPU_THREADS, undefined);
      assert.equal(recorded.TABBY_MODEL_CPU_MOE_THREADS, undefined);
    });
  } finally {
    if (previousExl3 === undefined) delete process.env.EXL3_MOE_CPU_THREADS;
    else process.env.EXL3_MOE_CPU_THREADS = previousExl3;
    if (previousTabby === undefined) delete process.env.TABBY_MODEL_CPU_MOE_THREADS;
    else process.env.TABBY_MODEL_CPU_MOE_THREADS = previousTabby;
  }
});

test('managed Tabby automatic CPU selection removes mixed-case Windows environment overrides', async () => {
  const cpuKeys = ['EXL3_MOE_CPU_THREADS', 'TABBY_MODEL_CPU_MOE_THREADS'];
  const inherited = Object.entries(process.env).filter(([key]) => cpuKeys.includes(key.toUpperCase()));
  for (const [key] of inherited) delete process.env[key];
  process.env.exl3_moe_cpu_threads = '9';
  process.env.Tabby_Model_Cpu_Moe_Threads = '10';
  try {
    await withTempEnv(async (root) => {
      await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-auto-cpu-case');
      await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
      const launch = fixture.launcher.launches[0];
      assert.ok(launch);
      assert.deepEqual(Object.keys(launch.environment).filter(key => cpuKeys.includes(key.toUpperCase())), []);
    });
  } finally {
    for (const key of Object.keys(process.env)) if (cpuKeys.includes(key.toUpperCase())) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(inherited));
  }
});

test('managed Tabby overrides conflicting inherited allocator settings', async () => {
  const inherited = {
    PYTORCH_ALLOC_CONF: 'backend:cudaMallocAsync',
    PYTORCH_CUDA_ALLOC_CONF: 'expandable_segments:False',
    TABBY_MEMORY_CUDA_MALLOC_ASYNC: 'true',
  };
  const previous = new Map(
    Object.keys(inherited).map((key) => [key, process.env[key]] as const),
  );
  Object.assign(process.env, inherited);
  try {
    await withTempEnv(async (root) => {
      await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-allocator');
      await fixture.runtime.ensurePresetReady(fixture.exl3Preset);

      // Parsed rather than asserted field by field: a missing variable must fail here too,
      // since an allocator setting that never reaches the child is silently ineffective.
      const recorded = ManagedAllocatorEnvironmentSchema.parse(
        launchEngineVariables(fixture.launcher.launches[0]),
      );
      assert.equal(recorded.PYTORCH_ALLOC_CONF, 'backend:native,expandable_segments:True');
      assert.equal(recorded.PYTORCH_CUDA_ALLOC_CONF, 'backend:native,expandable_segments:True');
      assert.equal(recorded.TABBY_MEMORY_CUDA_MALLOC_ASYNC, 'false');
    });
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('managed Tabby raises its launched engine process tree once the engine is ready', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-priority');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
    assert.equal(fixture.launcher.launches.length, 1);
    assert.equal(fixture.launcher.priorityRaises.length, 1);
    assert.equal(fixture.launcher.priorityRaises[0]?.exitCode, null);
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
    assert.equal(fixture.launcher.priorityRaises.length, 1, 'an already-ready engine is not swept again');
  });
});

test('managed Tabby logs the engine processes it could not raise under the preset', async (t) => {
  const warnings = t.mock.method(serverLogger, 'warning', () => {});
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-priority-partial');
    fixture.launcher.priorityProblem = 'Could not raise every process to High priority: processes 7 could not be raised.';
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
    assert.equal(fixture.runtime.getProcessState(), 'ready', 'a partial raise does not fail the start');
    const priorityWarnings = warnings.mock.calls
      .map((call) => call.arguments[0])
      .filter((event) => event?.scope === 'exl3' && event.event === 'engine_priority_partial');
    assert.deepEqual(priorityWarnings.map((event) => [event?.id, event?.alert]), [[fixture.exl3Preset.id, fixture.launcher.priorityProblem]]);
  });
});

const DISK_CACHE = { DiskCacheDir: 'D:\\AI\\exl3-disk-cache', CacheRam: 1024 };

test('managed Tabby drains a disk-cache preset through unload before terminating it', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-disk-drain');
    await fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, ...DISK_CACHE });
    await fixture.runtime.unloadPreset();
    assert.deepEqual(fixture.launcher.events, ['unload', 'terminate']);
    assert.equal(fixture.runtime.getProcessState(), 'stopped');
  });
});

test('a disk-cache drain runs while the process reports stopping', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-disk-drain-stopping', {},
      { ...DEFAULT_FAKE_OPTIONS, unloadDelayMs: 300 });
    await fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, ...DISK_CACHE });
    const stop = fixture.runtime.unloadPreset();
    const pollDeadline = Date.now() + 2_000;
    while (!fixture.launcher.events.includes('unload') && Date.now() < pollDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(fixture.runtime.getProcessState(), 'stopping');
    await stop;
    assert.equal(fixture.runtime.getProcessState(), 'stopped');
    assert.deepEqual(fixture.launcher.events, ['unload', 'terminate']);
  });
});

test('a failed disk-cache drain is logged and the engine still stops', async (t) => {
  const warnings = t.mock.method(serverLogger, 'warning', () => {});
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-disk-drain-fail', {},
      { ...DEFAULT_FAKE_OPTIONS, rejectUnloads: true });
    await fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, ...DISK_CACHE });
    await fixture.runtime.unloadPreset();
    assert.deepEqual(fixture.launcher.events, ['unload', 'terminate']);
    assert.equal(fixture.runtime.getProcessState(), 'stopped');
  });
  const drainWarnings = warnings.mock.calls
    .map((call) => call.arguments[0])
    .filter((event) => event?.scope === 'exl3' && event.event === 'disk_cache_flush_failed');
  assert.equal(drainWarnings.length, 1);
  assert.equal(typeof drainWarnings[0]?.alert, 'string');
  assert.notEqual(drainWarnings[0]?.alert, '');
});

test('a preset without a disk cache is terminated without an unload', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-no-disk');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
    await fixture.runtime.unloadPreset();
    assert.deepEqual(fixture.launcher.events, ['terminate']);
  });
});

const RAM_DISK = { RamDiskCache: true, RamDiskCacheGiB: 11, CacheAuto: false, CacheRam: 512 } as const;
const RAM_DISK_MODEL_CONFIG = {
  architectures: ['Qwen4ExpForConditionalGeneration'],
  text_config: {
    indexer_head_dim: 128, indexer_compress_ratio: 4, hidden_size: 2560, ple_layer_ids: [2],
    layer_types: Array.from({ length: 12 }, () => ['linear_attention', 'linear_attention', 'linear_attention', 'full_attention']).flat(),
    num_attention_heads: 16, num_key_value_heads: 2, head_dim: 256,
    linear_num_key_heads: 16, linear_num_value_heads: 48, linear_key_head_dim: 128, linear_value_head_dim: 128,
    linear_conv_kernel_dim: 4, mtp_num_hidden_layers: 1,
  },
};

/** A RAM-disk preset sizes its staging tiers from the model's config.json. */
function writeRamDiskModelConfig(root: string): void {
  fs.mkdirSync(path.join(root, 'model-a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'model-a', 'config.json'), JSON.stringify(RAM_DISK_MODEL_CONFIG));
}

test('a RAM-disk preset readies the disk before its engine launches and caches in its folder', async () => {
  await withTempEnv(async (root) => {
    writeRamDiskModelConfig(root);
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-ram-disk');
    const preset = { ...fixture.exl3Preset, ...RAM_DISK, id: 'next', NumCtx: 262_144, KvCacheQuantization: 'f16' as const };
    fixture.runtime.replaceModelPresets([preset]);
    await fixture.runtime.ensurePresetReady(preset);
    assert.deepEqual(fixture.ramDisk.calls, ['find', `create S ${String(requiredRamDiskBytes([11]))}`]);
    const environment = launchEngineVariables(fixture.launcher.launches.at(-1));
    assert.equal(environment.TABBY_MEMORY_DISK_CACHE_DIR, 'S:\\next');
    assert.equal(environment.TABBY_MEMORY_DISK_CACHE_SIZE, '11264');
    assert.equal(environment.TABBY_MODEL_CACHE_SIZE, '262144');
    assert.equal(environment.TABBY_MEMORY_SYSMEM_KV_CACHE, '14');
    assert.equal(environment.TABBY_MEMORY_SYSMEM_RECURRENT_CACHE, '57');
  });
});

test('switching to a preset without the RAM disk removes it once the old engine stopped', async () => {
  await withTempEnv(async (root) => {
    writeRamDiskModelConfig(root);
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-ram-disk-off');
    const ramDiskPreset = { ...fixture.exl3Preset, ...RAM_DISK, id: 'next' };
    const plain = { ...fixture.exl3Preset, id: 'plain', NumCtx: 20_000 };
    fixture.runtime.replaceModelPresets([ramDiskPreset, plain]);
    await fixture.runtime.ensurePresetReady(ramDiskPreset);
    await fixture.runtime.ensurePresetReady(plain);
    assert.equal(fixture.ramDisk.calls.at(-1), 'remove S');
    assert.deepEqual(fixture.launcher.events.slice(-2), ['unload', 'terminate'], 'the RAM-disk engine drained its cache first');
  });
});

test('stopping the engine, or the process-exit path, leaves the RAM disk to the watcher its creation started', async () => {
  await withTempEnv(async (root) => {
    writeRamDiskModelConfig(root);
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-ram-disk-exit');
    const preset = { ...fixture.exl3Preset, ...RAM_DISK, id: 'next' };
    fixture.runtime.replaceModelPresets([preset]);
    await fixture.runtime.ensurePresetReady(preset);
    const calls = [...fixture.ramDisk.calls];
    await fixture.runtime.stopProcess();
    fixture.runtime.stopForProcessExitSync();
    assert.deepEqual(fixture.ramDisk.calls, calls);
    assert.notEqual(fixture.ramDisk.disk, null);
  });
});

test('the process-exit path terminates the engine before it returns', async () => {
  await withTempEnv(async (root) => {
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-exit-sync');
    await fixture.runtime.ensurePresetReady(fixture.exl3Preset);
    fixture.runtime.stopForProcessExitSync();
    // Nothing is awaited: an exit handler gets no later turn of the event loop.
    assert.equal(fixture.launcher.events.at(-1), 'terminate-sync');
    assert.equal(fixture.launcher.liveProcessCount, 0);
  });
});

test('overlapping starts make one RAM disk; a declined one fails them all, leaves the process failed, and only a new load asks again', async () => {
  await withTempEnv(async (root) => {
    writeRamDiskModelConfig(root);
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-ram-disk-declined');
    const preset = { ...fixture.exl3Preset, ...RAM_DISK, id: 'next' };
    fixture.runtime.replaceModelPresets([preset]);
    const creates = () => fixture.ramDisk.calls.filter((call) => call.startsWith('create')).length;
    fixture.ramDisk.failNext = 'create';
    const declined = await Promise.allSettled([1, 2, 3].map(() => fixture.runtime.ensurePresetReady(preset)));
    assert.deepEqual(declined.map((result) => result.status === 'rejected' && String(result.reason)),
      Array.from({ length: 3 }, () => 'Error: create failed: The operation was canceled by the user. (code=tabby_startup_failed)'));
    assert.equal(creates(), 1);
    assert.equal(fixture.launcher.launches.length, 0);
    // GET /config retries nothing while the process reads failed.
    assert.equal(fixture.runtime.getProcessState(), 'failed');
    await Promise.all([1, 2].map(() => fixture.runtime.ensurePresetReady(preset)));
    assert.equal(creates(), 2);
    assert.equal(fixture.launcher.launches.length, 1);
    assert.equal(fixture.runtime.getProcessState(), 'ready');
  });
});

test('a RAM-disk preset the runtime was not given fails loudly', async () => {
  await withTempEnv(async (root) => {
    writeRamDiskModelConfig(root);
    await using fixture = await createManagedTabbyFixture(root, 'managed-tabby-ram-disk-unlisted');
    await assert.rejects(fixture.runtime.ensurePresetReady({ ...fixture.exl3Preset, ...RAM_DISK, id: 'next' }),
      /Model preset 'next' is not in the runtime's preset list/u);
  });
});
