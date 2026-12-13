import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { buildIgnorePolicy } from '../../src/repo-search/command-safety.ts';
import { findShellReadCommand } from '../../src/repo-search/engine/shell-command-policy.ts';
import {
  buildReadOnlyGitCommand,
  buildReadOnlyGitInvocation,
  ReadOnlyGitTool,
} from '../../src/repo-search/engine/read-only-git-tool.ts';
import { GitToolArgsSchema, type GitToolArgs } from '../../src/repo-search/repo-tool-arguments.ts';
import { createManagedTempDir } from '../helpers/temp-dirs.ts';

const BASE_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'diff.external=', '--no-optional-locks'];

function makeGitRepo(): string {
  const root = createManagedTempDir('siftkit-git-audit-');
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'file.ts'), 'first\nneedle\nthird\n', 'utf8');
  fs.writeFileSync(path.join(root, 'README.md'), 'readme\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', 'initial'], { cwd: root });
  return root;
}

function rejectedRun(command: string): Parameters<typeof findShellReadCommand>[0] {
  return { toolName: 'run', args: { command } };
}

test('audit Git shell calls remain rejected with a structured-tool suggestion', () => {
  const rejectedCalls = [
    'git status --short && git diff --stat -- tests/helpers tests/gmail-tools.test.ts src/gmail/tool-policy.ts src/repo-search/types.ts src/repo-search/execute.ts src/repo-search/engine.ts src/repo-search/engine/task-loop.ts src/repo-search/engine/task-loop-support.ts src/repo-search/engine/tool-action-processor.ts src/repo-search/engine/repo-tools.ts',
    'git status --porcelain',
    'git status --porcelain',
    'git status --short | head -60; echo ===; git diff --stat -- src/gmail/service.ts src/gmail/oauth.ts src/status-server/routes/gmail.ts src/status-server/index.ts; echo ===; git diff -- src/status-server/index.ts src/status-server/routes/gmail.ts',
    'git diff --stat -- src/gmail/oauth.ts src/gmail/credential-store.ts tests/gmail-oauth.test.ts tests/gmail-credential-store.test.ts',
  ] as const;

  for (const command of rejectedCalls) {
    const refusal = findShellReadCommand(rejectedRun(command));
    assert.match(String(refusal), /only reads: use your read, grep, find, ls, or git tool instead/u, command);
  }
});

test('structured Git audit equivalents accept scoped status and diff requests', () => {
  const cases: GitToolArgs[] = [
    { operation: 'status', path: ['src', 'README.md'], limit: 60 },
    { operation: 'diff', path: ['src', 'README.md'], stat: true },
    { operation: 'diff', path: ['src/gmail/oauth.ts', 'src/gmail/credential-store.ts'], stat: false },
  ];

  for (const args of cases) {
    assert.deepEqual(GitToolArgsSchema.parse(args), args);
    const root = makeGitRepo();
    const invocation = buildReadOnlyGitInvocation(root, buildIgnorePolicy(root), args);
    assert.equal(invocation.ok, true, JSON.stringify(args));
  }
});

test('status uses porcelain v1, preserves short output, and caps displayed lines', async () => {
  const root = makeGitRepo();
  fs.writeFileSync(path.join(root, 'src', 'file.ts'), 'changed\n', 'utf8');
  fs.writeFileSync(path.join(root, 'untracked.txt'), 'untracked\n', 'utf8');
  const invocation = buildReadOnlyGitInvocation(root, buildIgnorePolicy(root), {
    operation: 'status', path: ['src', 'untracked.txt'], limit: 1,
  });
  assert.ok(invocation.ok);
  assert.deepEqual(invocation.args, [
    ...BASE_ARGS, 'status', '--porcelain=v1', '--', ':(literal)src', ':(literal)untracked.txt',
  ]);
  assert.equal(invocation.outputLimit, 1);

  const result = await new ReadOnlyGitTool({ repoRoot: root, ignorePolicy: buildIgnorePolicy(root) }).execute({
    operation: 'status', path: ['src', 'untracked.txt'], limit: 1,
  });
  assert.ok(result.ok);
  assert.equal(result.output.split(/\r?\n/u).filter(Boolean).length, 1);
  assert.equal(result.output.trimEnd(), ' M src/file.ts');
});

test('diff stat supports multiple literal pathspecs and full diff remains available', async () => {
  const root = makeGitRepo();
  const policy = buildIgnorePolicy(root);
  const stat = buildReadOnlyGitInvocation(root, policy, {
    operation: 'diff', path: ['src', 'README.md'], stat: true,
  });
  assert.ok(stat.ok);
  assert.deepEqual(stat.args, [
    ...BASE_ARGS, 'diff', '--no-ext-diff', '--no-textconv', '--stat', '--', ':(literal)src', ':(literal)README.md',
  ]);

  assert.equal(buildReadOnlyGitCommand({ operation: 'diff', path: ['a,b', 'a b'], stat: true }),
    'git operation="diff" path=["a,b","a b"] stat=true');

  const paths = ['src/gmail/service.ts', 'src/gmail/oauth.ts', 'src/status-server/routes/gmail.ts', 'src/status-server/index.ts'];
  for (const name of paths) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), 'before\n');
  }
  execFileSync('git', ['add', '--', ...paths], { cwd: root });
  for (const name of [...paths, 'README.md']) fs.writeFileSync(path.join(root, name), 'after\n');
  const git = new ReadOnlyGitTool({ repoRoot: root, ignorePolicy: policy });
  const summary = await git.execute({ operation: 'diff', stat: true, path: paths });
  assert.ok(summary.ok);
  assert.match(summary.output, /4 files changed/u);
  assert.doesNotMatch(summary.output, /README|@@/u);
  const diff = await git.execute({ operation: 'diff', path: paths.slice(2) });
  assert.ok(diff.ok);
  assert.equal(diff.output.match(/^diff --git /gmu)?.length, 2);
  assert.match(diff.output, /-before\r?\n\+after/u);
  assert.doesNotMatch(diff.output, /README|oauth\.ts|service\.ts/u);
});

test('every scoped Git path is checked for traversal, ignored paths, options, and symlink escapes', () => {
  const root = makeGitRepo();
  const policy = buildIgnorePolicy(root);
  const unsafe = [
    ['../outside.txt', 'src'],
    ['-C', 'src'],
    ['node_modules/hidden.ts', 'src'],
  ] as const;
  for (const paths of unsafe) {
    const invocation = buildReadOnlyGitInvocation(root, policy, { operation: 'status', path: [...paths] });
    assert.equal(invocation.ok, false, JSON.stringify(paths));
  }

  const outside = createManagedTempDir('siftkit-git-audit-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n', 'utf8');
  fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
  const escaped = buildReadOnlyGitInvocation(root, policy, {
    operation: 'diff', path: ['src', 'escape/secret.txt'], stat: true,
  });
  assert.equal(escaped.ok, false);
});

test('Git schema rejects empty or oversized path arrays and arbitrary flags', () => {
  assert.equal(GitToolArgsSchema.safeParse({ operation: 'status', path: [] }).success, false);
  assert.equal(GitToolArgsSchema.safeParse({ operation: 'diff', path: Array.from({ length: 65 }, () => 'src') }).success, false);
  assert.equal(GitToolArgsSchema.safeParse({ operation: 'status', path: ['-C'] }).success, false);
  assert.equal(GitToolArgsSchema.safeParse({ operation: 'status', flags: ['--short'] }).success, false);
});
