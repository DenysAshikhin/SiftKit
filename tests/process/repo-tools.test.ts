import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildRepoToolRequestedCommand,
  buildEffectiveTranscriptAction,
  executeRepoTool,
} from '../../src/repo-search/engine/repo-tools.ts';
import { REPO_AGENT_VALIDATION_OUTPUT_LINE_LIMIT } from '../../src/repo-search/engine/runtime-profile.ts';
import { makeContext, makeRepo, nativeCall } from '../helpers/repo-tools-fixtures.ts';
import { LINE_COUNT_FIXTURES, writeLineCountFixtures } from '../helpers/line-count-fixtures.ts';
import { fingerprintToolCall } from '../../src/tool-loop-governor.ts';

const NOISY_VALIDATION_LINE_COUNT = REPO_AGENT_VALIDATION_OUTPUT_LINE_LIMIT + 10;

function writeNoisyFailingTest(root: string): void {
  fs.writeFileSync(
    path.join(root, 'validation.cjs'),
    [
      `for (let index = 1; index <= ${NOISY_VALIDATION_LINE_COUNT}; index += 1) console.log(\`validation-line-\${index}\`);`,
      'process.exitCode = 1;',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ scripts: { test: 'node validation.cjs' } }),
    'utf8',
  );
}

test('grep numbers a file\'s last line with the count find reports', async () => {
  const root = makeRepo();
  const directory = writeLineCountFixtures(root);
  const grepped = await executeRepoTool(nativeCall('grep', { pattern: '.', path: directory }), makeContext(root));
  assert.ok(grepped.ok, grepped.ok ? '' : grepped.reason);
  // A blank last line cannot match '.', so those fixtures are checked by the other tools only.
  for (const fixture of LINE_COUNT_FIXTURES.filter((entry) => !entry.lastLineBlank)) {
    const lineNumbers: number[] = [];
    let currentPath = '';
    for (const entry of grepped.output.split('\n')) {
      if (entry !== '' && entry !== '--' && !/^\d+[:-]/u.test(entry)) {
        currentPath = entry;
        continue;
      }
      const match = /^(\d+):/u.exec(entry);
      if (match !== null && currentPath === `${directory}/${fixture.name}`) lineNumbers.push(Number(match[1]));
    }
    assert.equal(Math.max(...lineNumbers), fixture.lines, `grep ${fixture.name}:\n${grepped.output}`);
  }
});

test('grep uses native headings and preserves match, context, gaps, and source whitespace', async () => {
  const root = makeRepo();
  fs.writeFileSync(
    path.join(root, 'whitespace.txt'),
    'before\nneedle  with spaces  \nafter\n\nfar\nneedle two\nend\n',
    'utf8',
  );

  const result = await executeRepoTool(
    nativeCall('grep', { pattern: 'needle', path: 'whitespace.txt', context: 1 }),
    makeContext(root),
  );

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(
    result.output,
    'whitespace.txt\n1-before\n2:needle  with spaces  \n3-after\n--\n5-far\n6:needle two\n7-end',
  );
});

test('grep maxLines counts notices and never leaves an orphan heading or context group', async () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, 'many.txt'), 'needle one\nneedle two\nneedle three\nneedle four\n', 'utf8');

  const result = await executeRepoTool(
    nativeCall('grep', { pattern: 'needle', path: 'many.txt', maxLines: 4 }),
    makeContext(root),
  );

  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.output, [
    'many.txt',
    '1:needle one',
    '2:needle two',
    '... 2 more lines beyond maxLines=4; narrow the pattern, glob, or path.',
  ].join('\n'));
});

test('grep finds matches with headings and line anchors while respecting the ignore policy', async () => {
  const root = makeRepo();
  const result = await executeRepoTool(nativeCall('grep', { pattern: 'alpha' }), makeContext(root));
  assert.ok(result.ok, `grep failed: ${result.ok ? '' : result.reason}`);
  // Paths use '/' on every platform, as find, ls, and read print them.
  assert.match(result.output, /^src\/a\.ts$/mu);
  assert.match(result.output, /^2:alpha$/mu);
  assert.match(result.output, /^src\/nested\/b\.ts$/mu);
  assert.match(result.output, /^1:alpha nested$/mu);
  assert.doesNotMatch(result.output, /node_modules/u);
});

test('grep resolves an absolute in-repo path exactly like its repository-relative form', async () => {
  const root = makeRepo();
  const absolute = await executeRepoTool(nativeCall('grep', { pattern: 'alpha', path: path.join(root, 'src') }), makeContext(root));
  const relative = await executeRepoTool(nativeCall('grep', { pattern: 'alpha', path: 'src' }), makeContext(root));
  assert.ok(absolute.ok, absolute.ok ? '' : absolute.reason);
  assert.ok(relative.ok);
  // rg emits matches in thread order, so compare line sets rather than sequence.
  assert.deepEqual(absolute.output.split('\n').sort(), relative.output.split('\n').sort());
});

test('grep glob filters to matching files only', async () => {
  const root = makeRepo();
  const result = await executeRepoTool(nativeCall('grep', { pattern: 'alpha', glob: '*.md' }), makeContext(root));
  assert.ok(result.ok);
  assert.match(result.output, /notes\.md/u);
  assert.doesNotMatch(result.output, /a\.ts/u);
});

test('grep limit caps returned matches and says so', async () => {
  const root = makeRepo();
  const result = await executeRepoTool(nativeCall('grep', { pattern: 'alpha', limit: 1 }), makeContext(root));
  assert.ok(result.ok);
  assert.equal(result.output.split('\n').filter((line) => /^\d+:/u.test(line)).length, 1);
  assert.match(result.output, /limit/u);
});

test('grep limit counts matches, not context lines', async () => {
  const root = makeRepo();
  const body = Array.from({ length: 6 }, (_unused, index) => `pad${index}\nneedle ${index}\n`).join('');
  fs.writeFileSync(path.join(root, 'haystack.txt'), body, 'utf8');
  const result = await executeRepoTool(nativeCall('grep', { pattern: 'needle', path: 'haystack.txt', context: 1, limit: 5 }), makeContext(root));
  assert.ok(result.ok);
  const matchLines = result.output.split('\n').filter((line) => /^\d+:needle/u.test(line));
  assert.equal(matchLines.length, 5);
  assert.ok(result.output.includes('pad5'), `shared trailing context was removed: ${result.output}`);
  assert.ok(result.output.includes('1 more matches beyond limit=5'), `unexpected output: ${result.output}`);
});

test('grep accepts context 0 as matches-only output', async () => {
  const root = makeRepo();
  const result = await executeRepoTool(
    nativeCall('grep',
    { pattern: 'alpha', path: 'src/a.ts', context: 0 }),
    makeContext(root),
  );
  assert.ok(result.ok, `grep context 0 rejected: ${result.ok ? '' : result.reason}`);
  const lines = result.output.split(/\r\n|\r|\n/u).filter((line) => line.trim() !== '');
  assert.deepEqual(lines, ['src/a.ts', '2:alpha', '4:alpha']);
});

test('grep limit removes the detached context group of the first omitted match', async () => {
  const root = makeRepo();
  fs.writeFileSync(
    path.join(root, 'separated.txt'),
    [
      'before first',
      'needle first',
      'after first',
      'gap one',
      'gap two',
      'before second',
      'needle second',
      'after second',
    ].join('\n'),
    'utf8',
  );

  const result = await executeRepoTool(
    nativeCall('grep',
    { pattern: 'needle', path: 'separated.txt', context: 1, limit: 1 }),
    makeContext(root),
  );

  assert.ok(result.ok);
  assert.match(result.output, /needle first/u);
  assert.match(result.output, /after first/u);
  assert.doesNotMatch(result.output, /\n--\n/u);
  assert.doesNotMatch(result.output, /before second/u);
  assert.doesNotMatch(result.output, /needle second/u);
  assert.match(result.output, /1 more matches beyond limit=1/u);
});

test('grep reports no matches as a successful empty search, not a failure', async () => {
  const root = makeRepo();
  const result = await executeRepoTool(nativeCall('grep', { pattern: 'zzz-nothing-matches-zzz' }), makeContext(root));
  assert.ok(result.ok);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /No matches/iu);
});

test('grep runs backreference and lookaround patterns, which the default regex engine refuses', async () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, 'repeats.txt'), 'say the the word\nonce only\n', 'utf8');
  for (const pattern of [String.raw`\b(\w+) \1\b`, String.raw`the(?= word)`]) {
    const result = await executeRepoTool(nativeCall('grep', { pattern, path: 'repeats.txt' }), makeContext(root));
    assert.ok(result.ok, `${pattern}: ${result.ok ? '' : result.reason}`);
    assert.match(result.output, /repeats\.txt\n1:say the the word/u, pattern);
  }
});

test('grep treats literal patterns as fixed strings', async () => {
  const root = makeRepo();
  const regex = await executeRepoTool(nativeCall('grep', { pattern: 'a.pha' }), makeContext(root));
  assert.ok(regex.ok);
  assert.match(regex.output, /alpha/u);
  const literal = await executeRepoTool(nativeCall('grep', { pattern: 'a.pha', literal: true }), makeContext(root));
  assert.ok(literal.ok);
  assert.match(literal.output, /No matches/iu);
});

test('grep excludes ignored names case-insensitively and as plain files, like the native ignore check', async () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, 'Node_Modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Node_Modules', 'dep.ts'), 'alpha dep\n', 'utf8');
  fs.writeFileSync(path.join(root, 'vendor'), 'alpha vendored\n', 'utf8');
  const result = await executeRepoTool(nativeCall('grep', { pattern: 'alpha' }), makeContext(root));
  assert.ok(result.ok);
  assert.ok(!result.output.includes('dep.ts'), `case-variant ignored dir leaked: ${result.output}`);
  assert.ok(!result.output.includes('vendored'), `ignored file name leaked: ${result.output}`);
});

test('grep excludes ignored root-relative paths as exact files and case-insensitive descendants', async () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, 'tmp-find'), 'alpha exact ignored path\n', 'utf8');
  fs.mkdirSync(path.join(root, 'Eval', 'Results'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Eval', 'Results', 'leak.ts'), 'alpha ignored descendant\n', 'utf8');

  const result = await executeRepoTool(nativeCall('grep', { pattern: 'alpha' }), makeContext(root));

  assert.ok(result.ok);
  assert.match(result.output, /src\/a\.ts/u);
  assert.ok(!result.output.includes('tmp-find'), `exact ignored path leaked: ${result.output}`);
  assert.ok(!result.output.includes('leak.ts'), `case-variant ignored descendant leaked: ${result.output}`);
});

test('run executes a command in the repository root', async () => {
  const root = makeRepo();
  const result = await executeRepoTool(nativeCall('run', { command: 'echo marker-ok' }), makeContext(root));
  assert.ok(result.ok);
  assert.match(result.output, /marker-ok/u);
});

test('run executes from an explicit repository-relative cwd and records it', async () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, 'nested'));
  const result = await executeRepoTool(nativeCall('run', {
    command: 'node -e "process.stdout.write(process.cwd())"', cwd: 'nested',
  }), makeContext(root));
  assert.ok(result.ok, result.ok ? '' : result.reason);
  assert.equal(result.output.trim(), path.join(root, 'nested'));
  assert.match(result.command, /cwd="nested"/u);
});

test('run refuses an explicit cwd whose symlink leaves the repository', async () => {
  const root = makeRepo();
  const outside = path.dirname(root);
  fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
  const result = await executeRepoTool(nativeCall('run', { command: 'echo should-not-run', cwd: 'escape' }), makeContext(root));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /repository root/u);
});

test('run keeps the bash host wrapper out of visible commands, fingerprints, and transcripts', async () => {
  const root = makeRepo();
  const args = { command: 'echo marker-clean' };
  const result = await executeRepoTool(nativeCall('run', args), makeContext(root));
  assert.ok(result.ok);
  const hostWrapper = /SIFTKIT_AGENT_COMMAND|eval "\$c"|bash/u;

  const requestedCommand = buildRepoToolRequestedCommand('run', args);
  assert.equal(result.requestedCommand, requestedCommand);
  assert.equal(result.command, requestedCommand);
  assert.doesNotMatch(result.command, hostWrapper);

  const fingerprint = fingerprintToolCall({
    toolName: 'run',
    command: result.command,
    args,
  });
  assert.doesNotMatch(fingerprint, hostWrapper);

  const transcriptAction = buildEffectiveTranscriptAction({
    toolName: 'run',
    rawArgs: args,
    commandToRun: result.command,
  });
  assert.deepEqual(transcriptAction, { toolName: 'run', args });
  assert.doesNotMatch(JSON.stringify(transcriptAction), hostWrapper);
});

test('run declares tail-biased output truncation on its execution result', async () => {
  const root = makeRepo();
  const result = await executeRepoTool(nativeCall('run', { command: 'echo marker-ok' }), makeContext(root));
  assert.ok(result.ok);
  assert.equal(result.outputKeep, 'tail');
});

test('run keeps the start of a diff, log or file dump, whose meaning is at the top', async () => {
  const root = makeRepo();
  const headFirst = [
    "echo 'diff --git a/src/a.ts b/src/a.ts'", 'git --no-pager log -3', 'git -c core.pager=cat show HEAD',
    'git -C . log -p -3', 'cd .; git log', 'cat README.md', 'head -5 README.md',
    'FOO=1 cat README.md', '(cat README.md)', 'if true; then cat README.md; fi', 'echo x || git log -1',
  ];
  for (const command of headFirst) {
    const result = await executeRepoTool(nativeCall('run', { command }), makeContext(root));
    assert.ok(result.ok, command);
    assert.equal(result.outputKeep, 'head', command);
  }
  for (const command of ['git status', 'echo done', 'echo catalog | grep cat']) {
    const result = await executeRepoTool(nativeCall('run', { command }), makeContext(root));
    assert.ok(result.ok, command);
    assert.equal(result.outputKeep, 'tail', command);
  }
});

test('run returns raw validation output for runtime-profile processing', async () => {
  const root = makeRepo();
  try {
    writeNoisyFailingTest(root);
    const result = await executeRepoTool(
      nativeCall('run', { command: 'npm test' }),
      makeContext(root),
    );

    assert.ok(result.ok);
    assert.equal(result.exitCode, 1);
    assert.match(result.output, /validation-line-1\b/u);
    assert.match(result.output, /validation-line-60\b/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('executeRun exposes the run marker and its server to spawned commands', async () => {
  const root = makeRepo();
  const context = { ...makeContext(root), agentRunId: 'run-abc-123', agentServerUrl: 'http://127.0.0.1:4999/status' };
  const result = await executeRepoTool(nativeCall('run', { command: 'echo "$SIFTKIT_AGENT_RUN_ID@$SIFTKIT_AGENT_SERVER_URL"' }), context);
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.output.trim(), 'run-abc-123@http://127.0.0.1:4999/status');
});
