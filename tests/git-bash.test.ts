import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { findGitBash, resolveGitBash } from '../src/repo-search/engine/git-bash.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

function makeFiles(root: string, files: string[]): void {
  for (const file of files) {
    const target = path.win32.join(root, file);
    fs.mkdirSync(path.win32.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
  }
}

test('findGitBash maps the first git.exe on PATH to its bin\\bash.exe', () => {
  const cmdRoot = createManagedTempDir('git-bash-cmd-');
  makeFiles(cmdRoot, ['cmd/git.exe', 'bin/bash.exe']);
  const binRoot = createManagedTempDir('git-bash-bin-');
  makeFiles(binRoot, ['bin/git.exe', 'bin/bash.exe']);
  const mingwRoot = createManagedTempDir('git-bash-mingw-');
  makeFiles(mingwRoot, ['mingw64/bin/git.exe', 'bin/bash.exe']);
  const wslLike = createManagedTempDir('git-bash-wsl-');
  makeFiles(wslLike, ['bash.exe']);

  assert.equal(findGitBash(path.win32.join(cmdRoot, 'cmd')), path.win32.join(cmdRoot, 'bin', 'bash.exe'));
  assert.equal(findGitBash(path.win32.join(binRoot, 'bin')), path.win32.join(binRoot, 'bin', 'bash.exe'));
  assert.equal(
    findGitBash(path.win32.join(mingwRoot, 'mingw64', 'bin')),
    path.win32.join(mingwRoot, 'bin', 'bash.exe'),
  );
  assert.equal(
    findGitBash([wslLike, path.win32.join(cmdRoot, 'cmd')].join(';')),
    path.win32.join(cmdRoot, 'bin', 'bash.exe'),
  );
  // Windows allows a PATH entry in quotes.
  assert.equal(findGitBash(`"${path.win32.join(cmdRoot, 'cmd')}"`), path.win32.join(cmdRoot, 'bin', 'bash.exe'));
});

test('findGitBash throws when git or its bash.exe is missing', () => {
  const noBash = createManagedTempDir('git-bash-nobash-');
  makeFiles(noBash, ['cmd/git.exe']);
  const elsewhere = createManagedTempDir('git-bash-else-');
  makeFiles(elsewhere, ['git.exe']);

  assert.throws(() => findGitBash(''), /Git Bash not found/);
  assert.throws(() => findGitBash(path.win32.join(noBash, 'cmd')), /Git Bash not found/);
  assert.throws(() => findGitBash(elsewhere), /Git Bash not found/);
});

test('resolveGitBash returns the installed Git Bash, never the WSL launcher', () => {
  const bash = resolveGitBash();
  assert.ok(fs.existsSync(bash));
  assert.ok(bash.toLowerCase().endsWith('\\bin\\bash.exe'));
  assert.ok(!bash.toLowerCase().includes('system32'));
  assert.equal(resolveGitBash(), bash);
});
