import test from 'node:test';
import assert from 'node:assert/strict';

import { ReadWindowGovernor } from '../src/repo-search/engine/read-window-governor.ts';
import { ToolResultBudgeter } from '../src/repo-search/engine/tool-result-budgeter.ts';
import { findContiguousUnreadRange } from '../src/tool-output-fit.ts';

function recordRead(
  governor: ReadWindowGovernor,
  start: number,
  endExclusive: number,
  options: { returnedEndExclusive?: number; pathKey?: string } = {},
) {
  return governor.recordNativeRead({
    pathKey: options.pathKey ?? 'src/a.ts',
    returnedStart: start,
    returnedEndExclusive: options.returnedEndExclusive ?? endExclusive,
  });
}

test('a fresh governor reports an empty summary', () => {
  const governor = new ReadWindowGovernor();
  const summary = governor.summary();
  assert.deepEqual(summary.byFile, []);
  assert.equal(summary.totalLinesRead, 0);
  assert.equal(summary.overlapRatePct, 0);
});

test('a first read counts every line as unique with no overlap', () => {
  const governor = new ReadWindowGovernor();
  const metrics = recordRead(governor, 1, 51);
  assert.equal(metrics.overlapLines, 0);
  assert.equal(metrics.newLinesCovered, 50);
  assert.equal(metrics.cumulativeUniqueLines, 50);
  const summary = governor.summary();
  assert.equal(summary.totalLinesRead, 50);
  assert.equal(summary.totalUniqueLinesRead, 50);
  assert.equal(summary.overlapRatePct, 0);
});

test('a disjoint follow-up read stays overlap-free', () => {
  const governor = new ReadWindowGovernor();
  recordRead(governor, 1, 51);
  const metrics = recordRead(governor, 51, 101);
  assert.equal(metrics.overlapLines, 0);
  assert.equal(metrics.newLinesCovered, 50);
  assert.equal(metrics.cumulativeUniqueLines, 100);
  assert.equal(governor.summary().overlapRatePct, 0);
});

test('a re-read of covered lines is counted as overlap, not new coverage', () => {
  const governor = new ReadWindowGovernor();
  recordRead(governor, 1, 51);
  const metrics = recordRead(governor, 26, 76);
  assert.equal(metrics.overlapLines, 25);
  assert.equal(metrics.newLinesCovered, 25);
  assert.equal(metrics.cumulativeUniqueLines, 75);
  const summary = governor.summary();
  assert.equal(summary.totalLinesRead, 100);
  assert.equal(summary.totalUniqueLinesRead, 75);
  assert.equal(summary.overlapRatePct, 25);
});

test('only the range actually returned after output fitting is recorded', () => {
  const governor = new ReadWindowGovernor();
  // The read planned 200 lines but output fitting truncated it to 20.
  const metrics = recordRead(governor, 1, 201, { returnedEndExclusive: 21 });
  assert.equal(metrics.newLinesCovered, 20);
  assert.equal(governor.summary().totalLinesRead, 20);
  // The untruncated remainder is still unread, so the state map must not claim it.
  assert.deepEqual(governor.stateMap.get('src/a.ts')?.mergedReturnedRanges, [{ start: 1, end: 21 }]);
});

test('read state is tracked per file', () => {
  const governor = new ReadWindowGovernor();
  recordRead(governor, 1, 11);
  recordRead(governor, 1, 21, { pathKey: 'src/b.ts' });
  const summary = governor.summary();
  assert.deepEqual(summary.byFile.map((entry) => entry.pathKey), ['src/a.ts', 'src/b.ts']);
  assert.equal(summary.totalLinesRead, 30);
  assert.equal(summary.byFile[1].totalLinesRead, 20);
});

test('returned ranges are exposed so planRead can skip them', () => {
  const governor = new ReadWindowGovernor();
  recordRead(governor, 1, 11);
  recordRead(governor, 21, 31);
  assert.deepEqual(governor.stateMap.get('src/a.ts')?.mergedReturnedRanges, [
    { start: 1, end: 11 },
    { start: 21, end: 31 },
  ]);
});

test('invalidatePath clears returned ranges for one file and leaves other files alone', () => {
  const governor = new ReadWindowGovernor();
  recordRead(governor, 1, 51);
  recordRead(governor, 1, 21, { pathKey: 'src/b.ts' });
  governor.invalidatePath('src/a.ts');
  assert.deepEqual(governor.stateMap.get('src/a.ts')?.mergedReturnedRanges, []);
  assert.deepEqual(governor.stateMap.get('src/b.ts')?.mergedReturnedRanges, [{ start: 1, end: 21 }]);
});

test('invalidatePath is a no-op for a file that was never read', () => {
  const governor = new ReadWindowGovernor();
  recordRead(governor, 1, 51);
  governor.invalidatePath('src/never-read.ts');
  assert.equal(governor.stateMap.has('src/never-read.ts'), false);
  assert.deepEqual(governor.stateMap.get('src/a.ts')?.mergedReturnedRanges, [{ start: 1, end: 51 }]);
});

test('invalidateAll clears returned ranges for every file', () => {
  const governor = new ReadWindowGovernor();
  recordRead(governor, 1, 51);
  recordRead(governor, 1, 21, { pathKey: 'src/b.ts' });
  governor.invalidateAll();
  assert.deepEqual(governor.stateMap.get('src/a.ts')?.mergedReturnedRanges, []);
  assert.deepEqual(governor.stateMap.get('src/b.ts')?.mergedReturnedRanges, []);
});

test('invalidation keeps cumulative counters and re-read lines count as unique, not overlap', () => {
  const governor = new ReadWindowGovernor();
  recordRead(governor, 1, 51);
  governor.invalidatePath('src/a.ts');
  const metrics = recordRead(governor, 1, 51);
  assert.equal(metrics.overlapLines, 0);
  assert.equal(metrics.newLinesCovered, 50);
  assert.equal(metrics.cumulativeUniqueLines, 100);
  const summary = governor.summary();
  assert.equal(summary.totalLinesRead, 100);
  assert.equal(summary.totalUniqueLinesRead, 100);
  assert.equal(summary.overlapRatePct, 0);
});

// Audit repro: a past-end read cut by the per-tool budget used to record one line past the last
// line shown, because the fitter counted the past-end notice as a returned line. Recording only
// the numbered lines shown leaves the cut notice's continuation offset as the first unread line.
test('a budget-cut past-end read records exactly the numbered lines shown, so the notice offset stays the first unread line', async () => {
  const governor = new ReadWindowGovernor();
  const budgeter = new ToolResultBudgeter({ config: undefined, useEstimatedTokensOnly: true, timingRecorder: null });
  const numbered = Array.from({ length: 40 }, (unused, index) => `${261 + index}: line-${261 + index}`).join('\n');
  const readOutput = `offset 1000 is past the end of src/a.ts (300 lines); showing lines 261-300.\n${numbered}\n(end of file: 300 lines)`;
  const fitted = await budgeter.fit({
    taskId: 't1', turn: 1, toolName: 'read',
    resultText: readOutput, rawResultText: readOutput,
    capacity: { kind: 'available', perToolCapTokens: 140, remainingTokenAllowance: 10_000 },
    commandSucceededForFitting: true, outputUnit: 'lines', keep: 'head', digest: null, fullOutputRequested: false, continueArgument: 'offset',
  });
  assert.match(fitted.resultText, /Cut by the per-tool context limit/u);
  const shownLines = fitted.resultText.split(/\r?\n/u).filter((line) => /^\d+:/u.test(line));
  assert.ok(shownLines.length > 0, 'the cut still shows numbered lines');
  const continueMatch = /Continue with offset=(\d+)/u.exec(fitted.resultText);
  assert.ok(continueMatch, 'the cut names its continuation offset');
  const continueOffset = Number(continueMatch[1]);
  // The recording rule: only the numbered lines present in the text the model received.
  governor.recordNativeRead({ pathKey: 'src/a.ts', returnedStart: 261, returnedEndExclusive: 261 + shownLines.length });
  const continuation = findContiguousUnreadRange({
    requestedStart: continueOffset,
    totalEnd: 301,
    returnedRanges: governor.stateMap.get('src/a.ts')?.mergedReturnedRanges ?? [],
  });
  assert.equal(continuation.hasUnread, true);
  // A window over-recorded past the last shown line would push the continuation start past the notice's offset.
  assert.equal(continuation.start, continueOffset);
});
