import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { ProjectionStatusSchema, type ProjectionStatus } from '@siftkit/contracts';
import { EXL3_SOURCE } from '../config/constants.ts';

const run = promisify(execFile);
const checksum = z.string().regex(/^[0-9a-f]{64}$/u);
const binding = z.object({ key: checksum, identity: z.object({ quant: checksum }) });
type Target = z.infer<typeof binding> & { model: string };
const inspector = join(EXL3_SOURCE, 'projection_profile.py');

export function sha256(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function signature(model: string) {
  const files = (await readdir(model)).filter(name => /\.(json|safetensors|jinja)$/u.test(name)).sort();
  if (!files.some(name => name.endsWith('.safetensors'))) return null;
  const stamps = await Promise.all(files.map(async name => {
    const info = await stat(join(model, name), { bigint: true });
    return [name, info.size, info.ino, info.mtimeNs, info.ctimeNs].join('/');
  }));
  return stamps.join('|');
}

export class ProjectionStore {
  readonly root: string;
  private readonly python: string;
  private readonly targets = new Map<string, { stamp: string; pending: Promise<Target | null> }>();
  private readonly validated = new Map<string, ProjectionStatus>();

  constructor(root: string, python: string) {
    this.root = root;
    this.python = python;
  }

  private async profile(model: string, candidate?: string) {
    const args = [inspector, model, this.root];
    if (candidate) args.push('--candidate', candidate);
    const { stdout } = await run(this.python, args, {
      cwd: EXL3_SOURCE, windowsHide: true, timeout: 300_000,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONPATH: EXL3_SOURCE, OMP_NUM_THREADS: '2' },
    });
    const { key, identity, ...rest } = z.looseObject({ key: checksum.optional(), identity: z.record(z.string(), z.string()).optional() }).parse(JSON.parse(stdout));
    const status = ProjectionStatusSchema.parse(rest);
    if (status.state === 'unsupported') return null;
    return { target: { ...binding.parse({ key, identity }), model }, status };
  }

  async identify(model: string) {
    const stamp = await signature(model);
    if (stamp === null) return null;
    const cached = this.targets.get(model);
    if (cached?.stamp === stamp) return cached.pending;
    const pending = this.profile(model).then(async result => {
      if (await signature(model) !== stamp) throw new Error('Model changed during fingerprinting.');
      if (!result) return null;
      this.validated.set(result.target.key, result.status);
      if (result.status.state === 'missing') await this.importExisting(result.target);
      return result.target;
    });
    this.targets.set(model, { stamp, pending });
    try { return await pending; }
    catch (error) {
      if (this.targets.get(model)?.pending === pending) this.targets.delete(model);
      throw error;
    }
  }

  file(target: Target) {
    return join(this.root, target.key, 'projection.safetensors');
  }

  async inspect(target: Target): Promise<ProjectionStatus> {
    const file = this.file(target);
    if (!existsSync(file)) return { state: 'missing' };
    const digest = sha256(await readFile(file));
    const current = this.validated.get(target.key);
    if (current && 'digest' in current && current.digest === digest) return current;
    const result = await this.profile(target.model, file);
    if (!result || result.target.key !== target.key || !('digest' in result.status) || result.status.digest !== digest) {
      return { state: 'invalid', digest, reason: 'Map or model changed during inspection.' };
    }
    this.validated.set(target.key, result.status);
    return result.status;
  }

  private async importExisting(target: Target) {
    const candidate = join(dirname(EXL3_SOURCE), 'projection-results', 'freeweights', 'maps', 'all-band-32.safetensors');
    if (existsSync(dirname(this.file(target))) || !existsSync(candidate)) return;
    await this.publish(target, candidate, true);
  }

  async publish(target: Target, candidate: string, importing = false) {
    const result = await this.profile(target.model, candidate);
    if (result?.target.key !== target.key || result.status.state !== 'ready') {
      if (importing) return;
      throw new Error('Candidate map did not match the selected model and calibration.');
    }
    const bytes = await readFile(candidate);
    if (sha256(bytes) !== result.status.digest) throw new Error('Candidate map changed during validation.');
    await mkdir(join(this.root, target.key), { recursive: true });
    const output = this.file(target);
    const staging = output + '.' + randomUUID();
    try {
      await writeFile(staging, bytes, { flag: 'wx' });
      await rename(staging, output);
      this.validated.set(target.key, result.status);
    } finally {
      await rm(staging, { force: true });
    }
  }

  async delete(target: Target) {
    await rm(this.file(target));
    this.validated.delete(target.key);
  }
}
