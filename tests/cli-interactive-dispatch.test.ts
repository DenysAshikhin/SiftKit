import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';

import { runCli } from '../src/cli/index.ts';
import { resolveInteractiveInvocation } from '../src/cli/interactive/invocation.ts';
import { makeCaptureStream } from './_test-helpers.ts';

test('resolveInteractiveInvocation opens a session only for bare or -c invocations on a TTY', () => {
  const cases = [
    { argv: [], stdinTty: true, stdoutTty: true, expected: { continueSession: false } },
    { argv: ['-c'], stdinTty: true, stdoutTty: true, expected: { continueSession: true } },
    { argv: ['--continue'], stdinTty: true, stdoutTty: true, expected: { continueSession: true } },
    { argv: [], stdinTty: false, stdoutTty: true, expected: null },
    { argv: [], stdinTty: true, stdoutTty: false, expected: null },
    { argv: ['-c'], stdinTty: false, stdoutTty: false, expected: null },
    { argv: ['summary'], stdinTty: true, stdoutTty: true, expected: null },
    { argv: ['-c', 'extra'], stdinTty: true, stdoutTty: true, expected: null },
  ];
  for (const { argv, stdinTty, stdoutTty, expected } of cases) {
    assert.deepEqual(resolveInteractiveInvocation(argv, stdinTty, stdoutTty), expected, JSON.stringify({ argv, stdinTty, stdoutTty }));
  }
});

test('a bare invocation without a TTY on both ends still shows help', async () => {
  for (const stdinTty of [false, true]) {
    const stdout = makeCaptureStream();
    const stderr = makeCaptureStream();
    const code = await runCli({ argv: [], stdin: Object.assign(Readable.from([]), { isTTY: stdinTty }), stdout: stdout.stream, stderr: stderr.stream });
    assert.equal(code, 0);
    assert.match(stdout.read(), /SiftKit CLI/u);
    assert.equal(stderr.read(), '');
  }
});
