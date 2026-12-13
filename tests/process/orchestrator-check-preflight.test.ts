import assert from 'node:assert/strict';
import test from 'node:test';

import type { OrchestratorVerificationCheck } from '@siftkit/contracts';
import { findUnrunnableChecks } from '../../src/orchestrator/check-preflight.ts';
import { createManagedTempDir } from '../helpers/temp-dirs.ts';

function command(text: string): OrchestratorVerificationCheck {
  return { kind: 'command', command: text, cwd: '.', expectedExitCode: 0 };
}

test('the preflight rejects checks that do not parse or name no command in the check shell, and nothing else', async () => {
  const problems = await findUnrunnableChecks(createManagedTempDir('siftkit-preflight-'), [
    command('node --version'),
    command('node --test 2>&1 | siftkit-missing-tool -E "greets by name"'),
    command('node --test 2>&1 | tail -20'),
    command('echo hello | siftkit-missing-tool'),
    command('if [ -f README.md ]; then exit 0; else exit 1; fi'),
    command('exit 0'),
    command('ls | head -1'),
    command('./scripts/check.sh'),
    command('echo "unterminated'),
    command('node --version'),
    { kind: 'evidence', instruction: 'Read it.', paths: ['README.md'] },
  ], new AbortController().signal);

  assert.equal(problems.length, 3, problems.join('\n'));
  assert.match(problems[0] ?? '', /^Check `node --test 2>&1 \| siftkit-missing-tool -E "greets by name"`.*cuts the output/u);
  assert.match(problems[1] ?? '', /^Check `echo hello \| siftkit-missing-tool` cannot run in bash: 'siftkit-missing-tool' is not a command or a program on PATH\.$/u);
  assert.match(problems[2] ?? '', /^Check `echo "unterminated` cannot run in bash: does not parse as bash: /u);
});

test('the preflight maps each problem back to its own check, whatever characters the checks contain', async () => {
  const problems = await findUnrunnableChecks(createManagedTempDir('siftkit-preflight-'), [
    command('echo one\nif true; then'),
    command('printf "a\tb"; if true; then'),
    command('printf "a\tb"; siftkit-missing-two'),
    command('echo x'),
    command('echo x\t)'),
  ], new AbortController().signal);

  assert.equal(problems.length, 4, problems.join('\n'));
  assert.match(problems[3] ?? '', /^Check `echo x\t\)` cannot run in bash: does not parse as bash: /u);
  assert.match(problems[0] ?? '', /^Check `echo one\nif true; then` cannot run in bash: does not parse as bash: \S/u);
  assert.match(problems[1] ?? '', /^Check `printf "a\tb"; if true; then` cannot run in bash: does not parse as bash: \S/u);
  assert.match(problems[2] ?? '', /^Check `printf "a\tb"; siftkit-missing-two` cannot run in bash: 'siftkit-missing-two' is not a command/u);
});

test('the preflight skips the shell entirely when no check is a command', async () => {
  assert.deepEqual(await findUnrunnableChecks('C:\\does-not-matter', [{ kind: 'evidence', instruction: 'Read it.', paths: ['a'] }],
    new AbortController().signal), []);
});
