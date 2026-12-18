import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { ProjectionBindingSchema, type ModelRuntimePreset, type ProjectionRequest, type ProjectionStatus } from '@siftkit/contracts';
import { readConfig } from './config-store.ts';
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

export class ProjectionMaps {
  private readonly configPath: string;
  private readonly store: ProjectionStore;
  private phase: string | null = null;

  constructor(configPath: string) {
    this.configPath = configPath;
    this.store = new ProjectionStore(join(dirname(configPath), 'projection-maps'), readConfig(configPath).Server.Engines.Exl3.PythonPath);
  }

  async request(request: ProjectionRequest, coordinator?: PresetRuntimeCoordinator): Promise<ProjectionStatus> {
    const { presetId, modelPath, action, expectedMap } = request;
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
    const target = await this.store.identify(model);
    if (!target) return { state: 'unsupported', reason: 'Requires the dense Qwen 27B EXL3 decoder.' };
    if (this.phase) {
      if (action === 'status') return { state: 'busy', phase: this.phase };
      throw new Error('A projection map operation is already running.');
    }
    if (action === 'status') return this.store.inspect(target);
    this.phase = 'Checking map';
    try {
      const previous = await this.store.inspect(target);
      if (action === 'generate' ? previous.state !== 'missing' : !('digest' in previous) || previous.digest !== expectedMap) {
        throw new Error('The map changed. Refresh before continuing.');
      }
      if (action === 'delete') {
        await this.store.delete(target);
        return { state: 'missing' };
      }
      if (!coordinator) throw new Error('Managed runtime is unavailable.');
      const current = readConfig(this.configPath).Server.ModelPresets.Presets.find(item => item.id === presetId);
      if (current?.ModelPath !== modelPath || current.ExternalServerEnabled) throw new Error('The selected preset changed.');
      await mkdir(this.store.root, { recursive: true });
      const scratch = await mkdtemp(join(this.store.root, 'calibration-'));
      try {
        await this.calibrate(coordinator, engine.PythonPath, model, scratch);
        if ((await this.store.identify(model))?.key !== target.key) throw new Error('Model changed during calibration.');
        await this.store.publish(target, join(scratch, 'all-band-32.safetensors'));
        return await this.store.inspect(target);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    } finally {
      this.phase = null;
    }
  }

  async binding(preset: ModelRuntimePreset) {
    if (!preset.ModelPath || preset.ExternalServerEnabled || !preset.ProjectionStrength) {
      throw new Error('Projection requires a local model with a positive strength.');
    }
    const result = await this.request({ action: 'status', modelPath: preset.ModelPath, presetId: preset.id });
    if (result.state !== 'ready') throw new Error('Projection map is not ready. Check Model presets or turn off Projection.');
    return ProjectionBindingSchema.parse({ digest: result.digest, strength: preset.ProjectionStrength });
  }

  private async calibrate(coordinator: PresetRuntimeCoordinator, python: string, model: string, scratch: string) {
    const script = join(EXL3_SOURCE, 'projection_freeweights.py');
    await access(script);
    await access(python);
    this.phase = 'Verifying calibration data';
    const source = await calibrationSource(this.store.root);
    this.phase = 'Waiting for the GPU';
    const lease = await coordinator.acquireCalibration();
    try {
      this.phase = 'Generating map';
      await runWorker(python, ['-u', script, model, source, '--out', scratch], {
        cwd: EXL3_SOURCE, windowsHide: true, timeout: 15 * 60_000,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONPATH: EXL3_SOURCE, OMP_NUM_THREADS: '2' },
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
