import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { parseJsonValueText } from '../src/lib/json.ts';
import { AGENT_JOB_HELPER_PATH, AGENT_JOB_PROJECT } from '../src/repo-search/engine/agent-job-helper.ts';

const BUILD_RECORD_PATH = path.join(path.dirname(AGENT_JOB_HELPER_PATH), 'build.json');
// Everything that decides the exe's bytes; a change to any of them needs a rebuild.
const SOURCE_FILES = ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', path.join('src', 'main.rs')];

export const BuildSchema = z.object({
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  rustc: z.string().startsWith('rustc '),
  target: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});

export function readBuildRecord(): z.infer<typeof BuildSchema> {
  return BuildSchema.parse(parseJsonValueText(readFileSync(BUILD_RECORD_PATH, 'utf8')));
}

export function hashFile(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** One hash over the helper's sources, line endings normalised so a checkout's eol setting cannot change it. */
export function hashSources(): string {
  const hash = createHash('sha256');
  for (const file of SOURCE_FILES) hash.update(`${file}\0${readFileSync(path.join(AGENT_JOB_PROJECT, file), 'utf8').replace(/\r\n/gu, '\n')}\0`);
  return hash.digest('hex');
}

function run(executable: string, args: string[], env = process.env) {
  const result = spawnSync(executable, args, { cwd: AGENT_JOB_PROJECT, env, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${executable} ${args.join(' ')} exited ${result.status}: ${result.stderr.trim()}`);
  process.stderr.write(result.stderr);
  return result.stdout.trim();
}

// Builds the release exe with a static C runtime, copies it next to its build record, and records how it was built.
function buildAgentJob() {
  run('cargo', ['build', '--release', '--locked'], { ...process.env, RUSTFLAGS: '-C target-feature=+crt-static' });
  copyFileSync(path.join(AGENT_JOB_PROJECT, 'target', 'release', path.basename(AGENT_JOB_HELPER_PATH)), AGENT_JOB_HELPER_PATH);
  const build = BuildSchema.parse({
    sourceSha256: hashSources(),
    rustc: run('rustc', ['-V']),
    target: /^host: (\S+)$/mu.exec(run('rustc', ['-vV']))?.[1],
    sha256: hashFile(AGENT_JOB_HELPER_PATH),
  });
  writeFileSync(BUILD_RECORD_PATH, `${JSON.stringify(build, null, 2)}\n`);
  return build;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(buildAgentJob(), null, 2));
}
