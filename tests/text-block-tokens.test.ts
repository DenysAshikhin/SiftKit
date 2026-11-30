import test from 'node:test';
import assert from 'node:assert/strict';

import { TEXT_BLOCK_CHARS, TextBlockTokens } from '../src/text-block-tokens.ts';

class RecordingCounter {
  readonly texts: string[] = [];
  private readonly charsPerToken: number;

  constructor(charsPerToken: number) {
    this.charsPerToken = charsPerToken;
  }

  async countToolOutputTokens(text: string): Promise<number> {
    this.texts.push(text);
    return Math.ceil(text.length / this.charsPerToken);
  }
}

const PIECES = Array.from({ length: 700 }, (_value, index) => `${'x'.repeat(10 + ((index * 37) % 70))}\n`);

/** The spec's grouping: consecutive pieces up to TEXT_BLOCK_CHARS, cut only at piece boundaries. */
function groupPieces(pieces: readonly string[]): string[][] {
  const groups: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const piece of pieces) {
    if (current.length > 0 && chars + piece.length > TEXT_BLOCK_CHARS) {
      groups.push(current);
      current = [];
      chars = 0;
    }
    current.push(piece);
    chars += piece.length;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** Largest piece count whose whole-block counts plus the boundary block's partial count fit `maxTokens`. */
function bruteForceFit(groups: readonly string[][], maxTokens: number, charsPerToken: number, fromTail: boolean) {
  const ordered = fromTail ? groups.map((group) => [...group].reverse()).reverse() : groups;
  let best = 0;
  let before = 0;
  let count = 0;
  for (const group of ordered) {
    let length = 0;
    group.forEach((piece, index) => {
      length += piece.length;
      const tokens = before + Math.ceil(length / charsPerToken);
      if (tokens <= maxTokens) best = count + index + 1;
    });
    before += Math.ceil(length / charsPerToken);
    count += group.length;
  }
  return best;
}

test('build counts each block once and the blocks concatenate to the input', async () => {
  const counter = new RecordingCounter(1);
  const blocks = await TextBlockTokens.build(counter, PIECES);

  assert.ok(counter.texts.length > 1, 'the input spans several blocks');
  assert.deepEqual(counter.texts, groupPieces(PIECES).map((group) => group.join('')));
  assert.equal(counter.texts.join(''), PIECES.join(''));
  assert.ok(counter.texts.every((text) => text.length <= TEXT_BLOCK_CHARS));
  assert.equal(blocks.totalTokens, PIECES.join('').length);
});

test('a piece longer than TEXT_BLOCK_CHARS is its own block', async () => {
  const counter = new RecordingCounter(1);
  const long = `${'b'.repeat(TEXT_BLOCK_CHARS + 4_000)}\n`;

  await TextBlockTokens.build(counter, ['a\n', long, 'c\n', 'd']);

  assert.deepEqual(counter.texts, ['a\n', long, 'c\nd']);
});

for (const charsPerToken of [1, 4]) {
  test(`fitHead and fitTail return the largest fitting count at ${String(charsPerToken)} chars per token`, async () => {
    const counter = new RecordingCounter(charsPerToken);
    const blocks = await TextBlockTokens.build(counter, PIECES);
    const groups = groupPieces(PIECES);
    const builtCalls = counter.texts.length;

    for (let maxTokens = 0; maxTokens <= blocks.totalTokens + 2; maxTokens += 53) {
      assert.equal(await blocks.fitHead(maxTokens), bruteForceFit(groups, maxTokens, charsPerToken, false), `head at ${String(maxTokens)}`);
      assert.equal(await blocks.fitTail(maxTokens), bruteForceFit(groups, maxTokens, charsPerToken, true), `tail at ${String(maxTokens)}`);
    }
    assert.equal(await blocks.fitHead(blocks.totalTokens), PIECES.length);
    assert.ok(counter.texts.slice(builtCalls).every((text) => text.length <= TEXT_BLOCK_CHARS), 'fits count only partial blocks');
  });
}
