import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { spawnDirectCommand, type DirectCommandResult } from '../lib/command-spawn.ts';
import { toError } from '../lib/errors.ts';
import { SAFE_GIT_BASE_ARGS, scrubGitEnvironment } from '../repo-search/engine/read-only-git-tool.ts';

const ORCHESTRATOR_ARTIFACT_ROOT = '.siftkit/orchestrator/';

/** Repository-relative POSIX directory holding one run's plan, scratch, and evidence. */
export function orchestratorArtifactDir(runId: string): string {
  return `${ORCHESTRATOR_ARTIFACT_ROOT}${runId}`;
}

export function orchestratorScratchDir(runId: string): string {
  return `${orchestratorArtifactDir(runId)}/scratch`;
}


/** Dirty files at one moment: path -> content (null for a deleted file). */
export type WorkspaceSnapshot = ReadonlyMap<string, Buffer | null>;

export type WorkspaceChanges = {
  /** Paths whose content differs from the baseline, sorted. */
  paths: string[];
  /** Digest of exactly these paths and contents; null when nothing changed. */
  digest: string | null;
};

/** Git with fsmonitor, external diff, and inherited GIT_* variables disabled. */
function runGit(repoRoot: string, args: string[]): Promise<DirectCommandResult> {
  return spawnDirectCommand('git', [...SAFE_GIT_BASE_ARGS, ...args], { cwd: repoRoot, env: scrubGitEnvironment() });
}

async function git(repoRoot: string, args: string[]): Promise<string> {
  const result = await runGit(repoRoot, args);
  if (result.exitCode !== 0) throw new Error(`git ${args[0] ?? ''} failed (${result.exitCode}): ${result.stderr.trim()}`);
  return result.stdout;
}

function readContent(repoRoot: string, path: string): Buffer | null {
  const absolute = join(repoRoot, path);
  return existsSync(absolute) && lstatSync(absolute).isFile() ? readFileSync(absolute) : null;
}

function contentHash(content: Buffer | null): string {
  return content === null ? 'deleted' : createHash('sha256').update(content).digest('hex');
}

/** Every dirty path outside run artifacts, from `git status -z` (a rename contributes both sides). */
async function listDirtyPaths(repoRoot: string): Promise<string[]> {
  const fields = (await git(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0');
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? '';
    if (field.length < 4) continue;
    paths.push(field.slice(3));
    if (field[0] === 'R' || field[0] === 'C') {
      const source = fields[index + 1];
      if (source) paths.push(source);
      index += 1;
    }
  }
  return [...new Set(paths)].filter((path) => !path.startsWith(ORCHESTRATOR_ARTIFACT_ROOT)).sort();
}

/** Tracked and untracked files that are not ignored, as repository-relative POSIX paths. */
export async function listRepositoryFiles(repoRoot: string): Promise<string[]> {
  return (await git(repoRoot, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).split('\0').filter((entry) => entry.length > 0);
}

export async function captureWorkspace(repoRoot: string): Promise<WorkspaceSnapshot> {
  const snapshot = new Map<string, Buffer | null>();
  for (const path of await listDirtyPaths(repoRoot)) snapshot.set(path, readContent(repoRoot, path));
  return snapshot;
}

/** Content changed since `baseline`; a pre-existing edit left untouched is not a change. */
export async function diffWorkspace(repoRoot: string, baseline: WorkspaceSnapshot): Promise<WorkspaceChanges> {
  const candidates = new Set([...baseline.keys(), ...await listDirtyPaths(repoRoot)]);
  const changed: string[] = [];
  const digest = createHash('sha256');
  for (const path of [...candidates].sort()) {
    const current = readContent(repoRoot, path);
    const before = baseline.has(path) ? baseline.get(path) ?? null : await headContent(repoRoot, path);
    if (contentHash(before) === contentHash(current)) continue;
    changed.push(path);
    digest.update(`${path}\0${contentHash(current)}\n`);
  }
  return { paths: changed, digest: changed.length === 0 ? null : digest.digest('hex') };
}

async function headContent(repoRoot: string, path: string): Promise<Buffer | null> {
  const result = await runGit(repoRoot, ['cat-file', '-p', `HEAD:${path}`]);
  return result.exitCode === 0 ? Buffer.from(result.stdout) : null;
}

/** The tree at one moment, restorable: its dirty files, and the commit they are dirty against (null before any commit). */
export type WorkspaceCheckpoint = { head: string | null; files: WorkspaceSnapshot };

async function headCommit(repoRoot: string): Promise<string | null> {
  const result = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

export async function checkpointWorkspace(repoRoot: string): Promise<WorkspaceCheckpoint> {
  return { head: await headCommit(repoRoot), files: await captureWorkspace(repoRoot) };
}

/** Stable fingerprint of the repository head and every tracked or untracked dirty file in a checkpoint. */
export function fingerprintWorkspace(checkpoint: WorkspaceCheckpoint): string {
  const digest = createHash('sha256');
  digest.update(checkpoint.head ?? 'unborn');
  for (const path of [...checkpoint.files.keys()].sort()) {
    digest.update(`\n${path}\0${contentHash(checkpoint.files.get(path) ?? null)}`);
  }
  return digest.digest('hex');
}

/** How many paths one `git restore` takes, to stay under the Windows command-line limit. */
const RESTORE_BATCH = 50;

/**
 * Puts every file that changed since `checkpoint` back as it was and returns those paths. Files git ignores are not
 * part of a checkpoint, and a commit made since refuses the restore.
 */
export async function restoreWorkspace(repoRoot: string, checkpoint: WorkspaceCheckpoint): Promise<string[]> {
  const head = await headCommit(repoRoot);
  if (head !== checkpoint.head) {
    throw new Error(`Cannot roll back: HEAD is ${head ?? 'unborn'}, but the approach began at ${checkpoint.head ?? 'no commit'}.`);
  }
  const changed = (await diffWorkspace(repoRoot, checkpoint.files)).paths;
  const fromHead: string[] = [];
  for (const path of changed) {
    const recorded = checkpoint.files.get(path);
    if (recorded !== undefined) writeOrRemove(repoRoot, path, recorded);
    // Clean at the checkpoint: the file is HEAD's version, or did not exist.
    else if ((await runGit(repoRoot, ['cat-file', '-e', `HEAD:${path}`])).exitCode === 0) fromHead.push(path);
    else writeOrRemove(repoRoot, path, null);
  }
  for (let index = 0; index < fromHead.length; index += RESTORE_BATCH) {
    await git(repoRoot, ['restore', '--source=HEAD', '--worktree', '--', ...fromHead.slice(index, index + RESTORE_BATCH)]);
  }
  return changed;
}

/** Writes `content` to `path`; null deletes the file and every folder the deletion leaves empty, up to the root. */
function writeOrRemove(repoRoot: string, path: string, content: Buffer | null): void {
  const absolute = join(repoRoot, path);
  if (content !== null) {
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
    return;
  }
  rmSync(absolute, { force: true });
  for (let folder = dirname(absolute); isWithin(resolve(repoRoot), folder) && existsSync(folder) && readdirSync(folder).length === 0;
    folder = dirname(folder)) {
    rmdirSync(folder);
  }
}

/** One changed path's line counts against its baseline; null counts mean a binary file. */
export type DiffstatEntry = { path: string; change: 'added' | 'modified' | 'deleted'; added: number | null; removed: number | null };

/** Line counts of `paths` from their baseline content to now, staged through the run's scratch. */
export async function diffstatWorkspace(input: {
  repoRoot: string;
  baseline: WorkspaceSnapshot;
  paths: readonly string[];
  scratchDir: string;
}): Promise<DiffstatEntry[]> {
  const stagingRoot = join(input.repoRoot, input.scratchDir, '.diff-staging');
  const stage = (name: string, content: Buffer | null): string => {
    const staged = join(stagingRoot, name);
    mkdirSync(dirname(staged), { recursive: true });
    writeFileSync(staged, content ?? '');
    return staged;
  };
  const entries: DiffstatEntry[] = [];
  try {
    for (const path of input.paths) {
      const before = input.baseline.has(path) ? input.baseline.get(path) ?? null : await headContent(input.repoRoot, path);
      const exists = existsSync(join(input.repoRoot, path));
      const result = await runGit(input.repoRoot, ['diff', '--no-index', '--numstat', '--no-color', '--no-ext-diff', '--no-textconv',
        '--ignore-cr-at-eol', '--', stage(`before/${path}`, before), exists ? path : stage(`deleted/${path}`, null)]);
      const [added = '0', removed = '0'] = result.stdout.trim().split('\t');
      const count = (field: string): number | null => (field === '-' ? null : Number(field));
      entries.push({ path, change: !exists ? 'deleted' : before === null ? 'added' : 'modified', added: count(added), removed: count(removed) });
    }
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
  return entries;
}

function isWithin(root: string, candidate: string): boolean {
  const offset = relative(root, candidate);
  return offset !== '' && !offset.startsWith('..') && !isAbsolute(offset);
}

/**
 * Deletes one run-owned temporary path. The candidate must resolve, through real paths, strictly
 * inside the scratch root; the root itself, traversal, sibling prefixes, and links out are rejected.
 */
export function removeOwnedTemporaryPath(repoRoot: string, scratchDir: string, candidate: string): void {
  const scratchRoot = resolve(repoRoot, scratchDir);
  mkdirSync(scratchRoot, { recursive: true });
  const realScratch = realpathSync.native(scratchRoot);
  const target = resolve(repoRoot, candidate);
  if (!isWithin(scratchRoot, target)) throw new Error(`Refusing to delete '${candidate}': it is not inside the run scratch directory.`);
  if (!existsSync(target) && !isSymbolicLink(target)) return;
  const realParent = realpathSync.native(dirname(target));
  if (realParent !== realScratch && !isWithin(realScratch, realParent)) {
    throw new Error(`Refusing to delete '${candidate}': its real location is outside the run scratch directory.`);
  }
  // A link inside scratch is removed as the link itself; its outside target is never followed.
  rmSync(target, { recursive: !isSymbolicLink(target), force: true });
}

function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Empties the run scratch directory entry by entry through the containment check. */
export function cleanupScratch(repoRoot: string, scratchDir: string): void {
  const scratchRoot = resolve(repoRoot, scratchDir);
  if (!existsSync(scratchRoot)) return;
  const failures: string[] = [];
  for (const entry of readdirSync(scratchRoot)) {
    try {
      removeOwnedTemporaryPath(repoRoot, scratchDir, `${scratchDir}${sep}${entry}`);
    } catch (error) {
      failures.push(toError(error).message);
    }
    if (existsSync(join(scratchRoot, entry)) || isSymbolicLink(join(scratchRoot, entry))) {
      failures.push(`Temporary path '${scratchDir}/${entry}' could not be deleted.`);
    }
  }
  if (failures.length > 0) throw new Error(`Scratch cleanup failed: ${[...new Set(failures)].join(' ')}`);
}
