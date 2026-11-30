
export const TEXT_BLOCK_CHARS = 16_000;

export type ToolOutputTokenCounter = {
  countToolOutputTokens(text: string): Promise<number>;
};

type TextBlock = {
  pieces: readonly string[];
  tokens: number;
};

/** A text given as pieces joined with no separator, tokenized once per block of at most TEXT_BLOCK_CHARS. */
export class TextBlockTokens {
  private readonly counter: ToolOutputTokenCounter;
  private readonly blocks: readonly TextBlock[];
  private readonly total: number;

  private constructor(counter: ToolOutputTokenCounter, blocks: readonly TextBlock[]) {
    this.counter = counter;
    this.blocks = blocks;
    this.total = blocks.reduce((sum, block) => sum + block.tokens, 0);
  }

  /** Counts every block once; a piece longer than TEXT_BLOCK_CHARS is its own block. */
  static async build(counter: ToolOutputTokenCounter, pieces: readonly string[]): Promise<TextBlockTokens> {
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
    const blocks: TextBlock[] = [];
    for (const group of groups) {
      blocks.push({ pieces: group, tokens: await counter.countToolOutputTokens(group.join('')) });
    }
    return new TextBlockTokens(counter, blocks);
  }

  get totalTokens(): number {
    return this.total;
  }

  /** Most leading pieces whose text fits `maxTokens`; counts only the one partial block at the cut. */
  fitHead(maxTokens: number): Promise<number> {
    return this.fit(maxTokens, false);
  }

  /** Most trailing pieces whose text fits `maxTokens`; counts only the one partial block at the cut. */
  fitTail(maxTokens: number): Promise<number> {
    return this.fit(maxTokens, true);
  }

  private async fit(maxTokens: number, fromTail: boolean): Promise<number> {
    const blocks = fromTail ? [...this.blocks].reverse() : this.blocks;
    let count = 0;
    let tokens = 0;
    for (const block of blocks) {
      if (tokens + block.tokens <= maxTokens) {
        count += block.pieces.length;
        tokens += block.tokens;
        continue;
      }
      // The whole block does not fit, so search only its strict partials.
      let low = 1;
      let high = block.pieces.length - 1;
      let best = 0;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const kept = fromTail ? block.pieces.slice(block.pieces.length - mid) : block.pieces.slice(0, mid);
        const keptTokens = await this.counter.countToolOutputTokens(kept.join(''));
        if (tokens + keptTokens <= maxTokens) {
          best = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      return count + best;
    }
    return count;
  }
}
