import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { ProjectionBindingSchema, type ChatSession, type Exl3EngineConfig, type ModelRuntimePreset, type ProjectionRequest, type ProjectionStatus } from '@siftkit/contracts';
import { getActiveModelPreset, readConfig } from './config-store.ts';
import type { SiftConfig } from '../config/types.ts';
import type { ServerContext } from './server-types.ts';
import type { PresetRuntimeCoordinator } from './preset-runtime-coordinator.ts';
import { ProjectionStore, sha256 } from './projection-store.ts';
import { EXL3_SOURCE } from '../config/constants.ts';

const CALIBRATION_SHA = '5147355c57f35c090fb487946d5ba13dc418fe46bc806f8d57d27da397e21253';

const runWorker = promisify(execFile);
const revision = '8351b766016831e8d5ca1af7f929038b7f278c1c';
const sourceUrl = 'https://raw.githubusercontent.com/JakeATX/freeweights/' + revision + '/src/decensor.cpp';

async function calibrationSource(root: string) {
  const file = join(root, CALIBRATION_SHA + '.cpp');
  if (existsSync(file) && sha256(await readFile(file)) === CALIBRATION_SHA) return file;
  const response = await fetch(sourceUrl, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error('Calibration source download failed. HTTP ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== CALIBRATION_SHA) throw new Error('Calibration source checksum mismatch.');
  await writeFile(file, bytes);
  return file;
}

export function calibrationCommand(engine: Exl3EngineConfig, preset: ModelRuntimePreset, model: string, data: string, output: string) {
  const script = join(EXL3_SOURCE, 'projection_freeweights.py');
  const env: NodeJS.ProcessEnv = {
    ...process.env, ...engine.Environment, PYTHONUTF8: '1', PYTHONPATH: EXL3_SOURCE,
    OMP_NUM_THREADS: '2', EXL3_MOE_CPU_PROMOTE_BUDGET: '0',
  };
  return {
    python: engine.PythonPath, script, env,
    args: ['-u', script, model, data, '--out', output, '--cpu-experts', String(preset.NcpuMoe)],
  };
}

export function chatProjection(ctx: ServerContext, settings: Pick<ChatSession, 'projectionEnabled' | 'projectionStrengthOverride'>) {
  if (!settings.projectionEnabled) return undefined;
  return { maps: ProjectionMaps.forServer(ctx), strengthOverride: settings.projectionStrengthOverride ?? null };
}

export type ChatProjection = ReturnType<typeof chatProjection>;

export function projectionStrength(preset: ModelRuntimePreset, override: number | null) {
  const strength = override ?? preset.ProjectionStrength;
  if (!strength) throw new Error('Projection requires a positive strength.');
  return strength;
}

export async function projectChatTurn(config: SiftConfig, selection: ChatProjection): Promise<SiftConfig> {
  if (!selection) return config;
  const projection = await selection.maps.binding(getActiveModelPreset(config), selection.strengthOverride);
  return { ...config, Runtime: { ...config.Runtime, Projection: projection } };
}

export class ProjectionMaps {
  private readonly configPath: string;
  private store?: ProjectionStore;
  private phase: string | null = null;

  constructor(configPath: string) {
    this.configPath = configPath;
  }

  static forServer(ctx: ServerContext) {
    return ctx.projectionMaps ??= new ProjectionMaps(ctx.configPath);
  }

  async request(request: ProjectionRequest, coordinator?: PresetRuntimeCoordinator): Promise<ProjectionStatus> {
    const { presetId, modelPath, action } = request;
    const expectedMap = 'expectedMap' in request ? request.expectedMap : undefined;
    const { Server } = readConfig(this.configPath);
    const preset = Server.ModelPresets.Presets.find(item => item.id === presetId);
    const engine = Server.Engines.Exl3;
    if (!preset || preset.ModelPath !== modelPath) throw new Error('Save the selected preset and model path first.');
    if (!engine.Managed || preset.ExternalServerEnabled || preset.Backend !== 'exl3') {
      return { state: 'unsupported', reason: 'Requires a managed local EXL3 model.' };
    }
    const model = await realpath(modelPath);
    const local = relative(await realpath(engine.ModelRoot), model);
    if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) throw new Error('Model must be inside ModelRoot.');
    if (this.store?.python !== engine.PythonPath) {
      this.store = new ProjectionStore(join(dirname(this.configPath), 'projection-maps'), engine.PythonPath);
    }
    const store = this.store;
    const target = await store.identify(model);
    if (!target) return { state: 'unsupported', reason: 'No projection profile for this EXL3 decoder.' };
    if (this.phase) {
      if (action === 'status') return { state: 'busy', phase: this.phase };
      throw new Error('A projection map operation is already running.');
    }
    if (action === 'status') return store.inspect(target);
    this.phase = 'Checking map';
    try {
      if (request.action === 'delete') {
        await store.delete(target, request.expectedMap);
        return { state: 'missing' };
      }
      const previous = await store.inspect(target);
      if (action === 'generate' ? previous.state !== 'missing' : !('digest' in previous) || previous.digest !== expectedMap) {
        throw new Error('The map changed. Refresh before continuing.');
      }
      if (!coordinator) throw new Error('Managed runtime is unavailable.');
      const current = readConfig(this.configPath).Server.ModelPresets.Presets.find(item => item.id === presetId);
      if (current?.ModelPath !== modelPath || current.ExternalServerEnabled) throw new Error('The selected preset changed.');
      await mkdir(store.root, { recursive: true });
      const scratch = await mkdtemp(join(store.root, 'calibration-'));
      try {
        await this.calibrate(coordinator, engine, current, model, scratch);
        if ((await store.identify(model))?.key !== target.key) throw new Error('Model changed during calibration.');
        await store.publish(target, join(scratch, 'all-band-32.safetensors'), expectedMap);
        return await store.inspect(target);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    } finally {
      this.phase = null;
    }
  }

  async binding(preset: ModelRuntimePreset, strengthOverride: number | null) {
    const strength = projectionStrength(preset, strengthOverride);
    if (!preset.ModelPath || preset.ExternalServerEnabled) throw new Error('Projection requires a local model.');
    const result = await this.request({ action: 'status', modelPath: preset.ModelPath, presetId: preset.id });
    if (result.state === 'missing') throw new Error('Generate a projection map under Settings → Model presets → Identity & launch.');
    if (result.state === 'busy') throw new Error('Projection map is busy. ' + result.phase);
    if (result.state !== 'ready') throw new Error(result.reason);
    return ProjectionBindingSchema.parse({ digest: result.digest, strength });
  }

  private async calibrate(coordinator: PresetRuntimeCoordinator, engine: Exl3EngineConfig, preset: ModelRuntimePreset,
    model: string, scratch: string) {
    this.phase = 'Verifying calibration data';
    const source = await calibrationSource(dirname(scratch));
    const { python, script, args, env } = calibrationCommand(engine, preset, model, source, scratch);
    await access(script);
    await access(python);
    this.phase = 'Waiting for the GPU';
    const lease = await coordinator.acquireCalibration();
    try {
      this.phase = 'Generating map';
      await runWorker(python, args, {
        cwd: EXL3_SOURCE, windowsHide: true, timeout: 15 * 60_000, env,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message.trim().split('\n').at(-1) : String(error);
      throw new Error('Calibration failed. ' + reason, { cause: error });
    } finally {
      this.phase = 'Restoring model';
      await lease[Symbol.asyncDispose]();
    }
  }
}
