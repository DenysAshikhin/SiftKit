import assert from 'node:assert/strict';
import test from 'node:test';

import { keepOutput } from '../src/output-digest/kept-output.ts';

test('an output no digest parser recognises keeps only its tail', () => {
  assert.deepEqual(keepOutput('abcdef', { tailChars: 3, digestChars: 100 }), { output: 'def', digest: null });
});

test('output within the limits is kept whole', () => {
  assert.deepEqual(keepOutput('abcdef', { tailChars: 10, digestChars: 100 }), { output: 'abcdef', digest: null });
});

test('a tsc failure digests the whole output, cut to its budget, while the output keeps its tail', () => {
  const output = `${'x'.repeat(100)}\nsrc/a.ts(1,2): error TS2304: Cannot find name 'x'.`;
  const result = keepOutput(output, { tailChars: 50, digestChars: 100 });
  assert.equal(result.output, output.slice(-50));
  assert.ok(result.digest !== null, 'the tsc failure must produce a digest');
  assert.ok(result.digest.length <= 100, String(result.digest.length));
});

test('dropped bytes state on the kept digest heading; zero or omitted keep the whole-output one', () => {
  const output = `${'x'.repeat(100)}\nsrc/a.ts(1,2): error TS2304: Cannot find name 'x'.`;
  const limits = { tailChars: 50, digestChars: 1000 };

  const dropped = keepOutput(output, limits, 1234);
  assert.equal(dropped.output, output.slice(-50));
  assert.ok(dropped.digest !== null, 'the tsc failure must produce a digest');
  assert.ok(dropped.digest.startsWith('Digest of the visible output (1234 bytes dropped mid-stream):'), dropped.digest);

  const zero = keepOutput(output, limits, 0);
  assert.equal(zero.output, output.slice(-50));
  assert.ok(zero.digest !== null, 'the tsc failure must produce a digest');
  assert.ok(zero.digest.startsWith('Digest of the whole output:'), zero.digest);

  const omitted = keepOutput(output, limits);
  assert.equal(omitted.output, output.slice(-50));
  assert.ok(omitted.digest !== null, 'the tsc failure must produce a digest');
  assert.ok(omitted.digest.startsWith('Digest of the whole output:'), omitted.digest);
});
