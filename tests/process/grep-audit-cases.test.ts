import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { findShellReadCommand } from '../../src/repo-search/engine/shell-command-policy.ts';
import {
  buildRepoToolRequestedCommand,
  executeRepoTool,
} from '../../src/repo-search/engine/repo-tools.ts';
import { GrepToolArgsSchema } from '../../src/repo-search/repo-tool-arguments.ts';
import { fingerprintToolCall } from '../../src/tool-loop-governor.ts';
import { makeContext, makeRepo, nativeCall } from '../helpers/repo-tools-fixtures.ts';

test('maxLines drops a detached context window when its first match cannot fit', async () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, '1-file.ts'), 'first\nneedle\nthird\nfourth\nfifth\nneedle\nneedle last\n');
  const result = await executeRepoTool(
    nativeCall('grep', { path: '1-file.ts', pattern: 'needle', before: 1, maxLines: 6 }),
    makeContext(root),
  );
  assert.ok(result.ok);
  assert.equal(result.output, '1-file.ts\n1-first\n2:needle\n... 4 more lines beyond maxLines=6; narrow the pattern, glob, or path.');
});

test('598b061c:20 stays refused while structured grep provides asymmetric context and a line cap', async () => {
  const original = String.raw`grep -n "ALLOW_UNSEALED" -A 12 -B 6 tests/gmail-credential-store.test.ts | head -60`;
  const refusal = findShellReadCommand(nativeCall('run', { command: original }));
  assert.match(String(refusal), /use your read, grep, find, ls, or git tool instead/u);

  const root = makeRepo();
  const file = path.join(root, 'tests', 'gmail-credential-store.test.ts');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    Array.from({ length: 120 }, (_unused, index) => {
      const line = index + 1;
      return line % 10 === 0 ? `line-${line} ALLOW_UNSEALED` : `line-${line}`;
    }).join('\n'),
    'utf8',
  );

  const args = { pattern: 'ALLOW_UNSEALED', path: 'tests/gmail-credential-store.test.ts', before: 6, after: 12, maxLines: 60, limit: 8 };
  const result = await executeRepoTool(nativeCall('grep', args), makeContext(root));
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.ok(result.output.split('\n').length <= 60, result.output);
  assert.match(result.output, /tests\/gmail-credential-store\.test\.ts\n/u);
  assert.match(result.output, /^20:line-20 ALLOW_UNSEALED$/mu);
  assert.match(result.output, /^14-line-14$/mu);
  assert.match(result.output, /^32-line-32$/mu);
  assert.match(result.output, /more matches beyond limit=8/u);
  assert.match(result.output, /maxLines=60/u);
  assert.match(result.command, /before=6 after=12 maxLines=60/u);
});

test('0e476148:22 stays refused while files-only grep returns distinct scoped filenames', async () => {
  const original = String.raw`ls tests | grep -iE "routes|route-table" ; echo ---; grep -rln "SKILL_ROUTES\|god-function\|handleDashboardRoute" tests | head -20`;
  const refusal = findShellReadCommand(nativeCall('run', { command: original }));
  assert.match(String(refusal), /use your read, grep, find, ls, or git tool instead/u);

  const root = makeRepo();
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'routes.ts'), 'SKILL_ROUTES\n', 'utf8');
  fs.writeFileSync(path.join(root, 'tests', 'route-table.ts'), 'god-function\n', 'utf8');
  fs.writeFileSync(path.join(root, 'tests', 'dashboard.ts'), 'handleDashboardRoute\n', 'utf8');
  fs.writeFileSync(path.join(root, 'tests', 'unmatched.ts'), 'nothing\n', 'utf8');
  fs.mkdirSync(path.join(root, 'tests', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests', 'node_modules', 'hidden-match.ts'), 'SKILL_ROUTES\n', 'utf8');
  for (const glob of ['*ROUTES*', '*ROUTE-TABLE*']) {
    const listed = await executeRepoTool(nativeCall('ls', { path: 'tests', glob }), makeContext(root));
    assert.ok(listed.ok);
    assert.equal(listed.output, glob.slice(1, -1).toLowerCase() + '.ts (1 line)');
  }

  const result = await executeRepoTool(
    nativeCall('grep', { pattern: 'SKILL_ROUTES|god-function|handleDashboardRoute', path: 'tests', filesOnly: true, limit: 20 }),
    makeContext(root),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.deepEqual(result.output.split('\n').sort(), ['tests/dashboard.ts', 'tests/route-table.ts', 'tests/routes.ts']);
  assert.doesNotMatch(result.output, /hidden-match/u);
  assert.doesNotMatch(result.output, /^\d+:/mu);
});

test('grep schema rejects conflicting context modes and files-only line controls', () => {
  const valid = {
    pattern: 'needle',
    before: 6,
    after: 12,
    maxLines: 60,
    filesOnly: false,
  };
  assert.equal(GrepToolArgsSchema.safeParse(valid).success, true);

  for (const args of [
    { pattern: 'needle', context: 2, before: 1 },
    { pattern: 'needle', context: 2, after: 1 },
    { pattern: 'needle', filesOnly: true, context: 1 },
    { pattern: 'needle', filesOnly: true, before: 1 },
    { pattern: 'needle', filesOnly: true, after: 1 },
    { pattern: 'needle', filesOnly: true, maxLines: 10 },
  ]) {
    assert.equal(GrepToolArgsSchema.safeParse(args).success, false, JSON.stringify(args));
  }
});

test('grep files-only limit counts filenames and command fingerprints include output controls', async () => {
  const root = makeRepo();
  const result = await executeRepoTool(
    nativeCall('grep', { pattern: 'alpha', filesOnly: true, limit: 2 }),
    makeContext(root),
  );
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.output.split('\n').filter((line) => !line.startsWith('... ')).length, 2);
  assert.match(result.output, /more files beyond limit=2/u);

  const first = { pattern: 'alpha', before: 1, after: 2, maxLines: 20 };
  const second = { pattern: 'alpha', before: 2, after: 1, maxLines: 20 };
  const firstCommand = buildRepoToolRequestedCommand('grep', first);
  const secondCommand = buildRepoToolRequestedCommand('grep', second);
  assert.notEqual(firstCommand, secondCommand);
  assert.notEqual(
    fingerprintToolCall({ toolName: 'grep', command: firstCommand, args: first }),
    fingerprintToolCall({ toolName: 'grep', command: secondCommand, args: second }),
  );
});
