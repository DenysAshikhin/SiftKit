import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { findShellReadCommand } from '../../src/repo-search/engine/shell-command-policy.ts';
import { executeRepoTool } from '../../src/repo-search/engine/repo-tools.ts';
import { LsToolArgsSchema } from '../../src/repo-search/repo-tool-arguments.ts';
import { READ_MAX_BYTES } from '../../src/lib/source-lines.ts';
import { makeContext, makeRepo, nativeCall } from '../helpers/repo-tools-fixtures.ts';
import { createManagedTempDir } from '../helpers/temp-dirs.ts';

const REJECTED_READ_ONLY_CALLS = [
  'wc -l docs/superpowers/specs/2026-12-09-gmail-extension-design.md dashboard/src/settings-sections.ts dashboard/src/tabs/SettingsTab.tsx dashboard/src/skills-api.ts dashboard/src/tabs/SkillsTab.tsx dashboard/tests/skills-tab.test.tsx tests/settings-sections.test.ts; ls dashboard/tests | head -50; ls dashboard/src',
  'wc -l src/status-server/routes/chat.ts src/status-server/server-types.ts src/gmail/tools-types.ts tests/helpers/gmail-stub.ts src/gmail/service.ts src/status-server/chat-repo-operation-runner.ts src/status-server/routes/gmail.ts tests/status-server-gmail.test.ts src/planner-protocol/repo-search.ts',
  'ls tests | grep -i "status-server"',
  'cat tsconfig.json; ls *.json; cat package.json | head -60',
] as const;

function writeNamedFiles(root: string, names: readonly string[]): void {
  for (const [index, name] of names.entries()) {
    const absolutePath = path.join(root, ...name.split('/'));
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, Array.from({ length: index + 1 }, (_, line) => `${name}-${line + 1}`).join('\n') + '\n', 'utf8');
  }
}

test('audit shell listing calls remain rejected with a structured-tool suggestion', () => {
  for (const command of REJECTED_READ_ONLY_CALLS) {
    const refusal = findShellReadCommand(nativeCall('run', { command }));
    assert.match(String(refusal), /only reads: use your read, grep, find, ls, or git tool instead/u, command);
  }
});

test('ls exact-file paths are non-empty, bounded, and normalized by the schema', () => {
  assert.deepEqual(LsToolArgsSchema.parse({ path: [' src/a.ts ', 'src/notes.md'], limit: 2 }), {
    path: ['src/a.ts', 'src/notes.md'],
    limit: 2,
  });
  assert.throws(() => LsToolArgsSchema.parse({ path: [] }), /too_small/u);
  assert.throws(() => LsToolArgsSchema.parse({ path: Array.from({ length: 101 }, (_, index) => `file-${index}.ts`) }), /too_big/u);
  assert.throws(() => LsToolArgsSchema.parse({ path: ['src/a.ts', 7] }), /invalid_type/u);
});

test('ls rejects a directory glob on an exact file list', () => {
  assert.equal(LsToolArgsSchema.safeParse({ path: ['src/a.ts'], glob: '*.ts' }).success, false);
});

test('ls counts a bounded set of named files without returning their contents', async () => {
  const root = makeRepo();
  const files = [
    'docs/superpowers/specs/2026-12-09-gmail-extension-design.md',
    'dashboard/src/settings-sections.ts',
    'dashboard/src/tabs/SettingsTab.tsx',
    'dashboard/src/skills-api.ts',
    'dashboard/src/tabs/SkillsTab.tsx',
    'dashboard/tests/skills-tab.test.tsx',
    'tests/settings-sections.test.ts',
  ];
  writeNamedFiles(root, files);
  const result = await executeRepoTool(nativeCall('ls', { path: files }), makeContext(root));

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.deepEqual(result.output.split('\n'), files.map((name, index) => `${name} (${index + 1} ${index === 0 ? 'line' : 'lines'})`));
  assert.equal(result.requestedCommand, `ls path=${JSON.stringify(files)}`);

  const firstDirectory = await executeRepoTool(nativeCall('ls', { path: 'dashboard/tests', limit: 50 }), makeContext(root));
  const secondDirectory = await executeRepoTool(nativeCall('ls', { path: 'dashboard/src' }), makeContext(root));
  assert.ok(firstDirectory.ok && secondDirectory.ok);
  assert.match(firstDirectory.output, /skills-tab\.test\.tsx \(6 lines\)/u);
  assert.match(secondDirectory.output, /settings-sections\.ts \(2 lines\)/u);
});

test('ls counts the nine named files from the second audit case in one call', async () => {
  const root = makeRepo();
  const files = [
    'src/status-server/routes/chat.ts',
    'src/status-server/server-types.ts',
    'src/gmail/tools-types.ts',
    'tests/helpers/gmail-stub.ts',
    'src/gmail/service.ts',
    'src/status-server/chat-repo-operation-runner.ts',
    'src/status-server/routes/gmail.ts',
    'tests/status-server-gmail.test.ts',
    'src/planner-protocol/repo-search.ts',
  ];
  writeNamedFiles(root, files);
  const result = await executeRepoTool(nativeCall('ls', { path: files }), makeContext(root));

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.deepEqual(result.output.split('\n'), files.map((name, index) => `${name} (${index + 1} ${index === 0 ? 'line' : 'lines'})`));
});

test('ls exact-file paths preserve binary and oversized labels', async () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, 'assets'));
  fs.writeFileSync(path.join(root, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  fs.writeFileSync(path.join(root, 'assets', 'big.log'), Buffer.alloc(READ_MAX_BYTES + 1, 0x61));

  const result = await executeRepoTool(nativeCall('ls', { path: ['assets/logo.png', 'assets/big.log'] }), makeContext(root));

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.deepEqual(result.output.split('\n'), [
    'assets/logo.png (binary)',
    `assets/big.log (${(READ_MAX_BYTES + 1).toLocaleString('en-US')} bytes; too large to read)`,
  ]);
});

test('ls and read cover the audit shell case for root JSON files and a bounded file window', async () => {
  const root = makeRepo();
  writeNamedFiles(root, ['tsconfig.json', 'package.json', 'README.md']);
  const context = makeContext(root);

  const listed = await executeRepoTool(nativeCall('ls', { glob: '*.json' }), context);
  const readConfig = await executeRepoTool(nativeCall('read', { path: 'tsconfig.json' }), context);
  const readPackage = await executeRepoTool(nativeCall('read', { path: 'package.json', offset: 1, limit: 60 }), context);

  assert.ok(listed.ok && readConfig.ok && readPackage.ok);
  assert.deepEqual(listed.output.split('\n'), ['package.json (2 lines)', 'tsconfig.json (1 line)']);
  assert.match(readConfig.output, /^1: tsconfig\.json-1/mu);
  assert.match(readPackage.output, /^1: package\.json-1/mu);
});

test('ls filters immediate entries case-insensitively before applying its limit', async () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, 'Status-Server.ts'), 'one\n', 'utf8');
  fs.writeFileSync(path.join(root, 'status-server-extra.txt'), 'one\ntwo\n', 'utf8');
  fs.writeFileSync(path.join(root, 'other.ts'), 'not selected\n', 'utf8');
  fs.mkdirSync(path.join(root, 'status-server-dir'));

  const result = await executeRepoTool(nativeCall('ls', { glob: '*STATUS-server*', limit: 3 }), makeContext(root));

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.deepEqual(result.output.split('\n'), [
    'status-server-dir/',
    'status-server-extra.txt (2 lines)',
    'Status-Server.ts (1 line)',
  ]);
  assert.equal(result.requestedCommand, 'ls path="." glob="*STATUS-server*" limit=3');
});

test('ls does not silently omit a named file when its limit is too small', async () => {
  const root = makeRepo();
  const result = await executeRepoTool(nativeCall('ls', { path: ['src/a.ts', 'src/notes.md'], limit: 1 }), makeContext(root));

  assert.equal(result.ok, false);
  assert.match(result.reason, /limit/u);
});

test('ls applies ignore and symlink containment to every named file', async () => {
  const root = makeRepo();
  const outside = createManagedTempDir('siftkit-listing-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n', 'utf8');
  fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
  const context = makeContext(root);

  const ignored = await executeRepoTool(nativeCall('ls', { path: ['node_modules/hidden.ts'] }), context);
  assert.equal(ignored.ok, false);
  assert.match(ignored.reason, /ignored by runtime policy/u);

  const escaped = await executeRepoTool(nativeCall('ls', { path: ['escape/secret.txt'] }), context);
  assert.equal(escaped.ok, false);
  assert.match(escaped.reason, /repository root/u);
});
