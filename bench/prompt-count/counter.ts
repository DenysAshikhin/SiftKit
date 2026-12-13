import { Tokenizer } from '@anush008/tokenizers';

import { parseJsonText } from '../../src/lib/json.ts';
import { z } from '../../src/lib/zod.ts';

const TokenizerMetadataSchema = z.object({
  added_tokens: z.array(z.object({
    id: z.number().int().nonnegative(), content: z.string().min(1), special: z.boolean(),
    single_word: z.boolean(), lstrip: z.boolean(), rstrip: z.boolean(), normalized: z.boolean(),
  })).default([]),
  model: z.object({ type: z.string(), dropout: z.number().nullish() }),
  truncation: z.null().optional(),
  padding: z.null().optional(),
});

type Boundary = { offset: number; count: number };

// A later edit could extend even a previously isolated marker into another added token.
function overlaps(marker: string, other: string): boolean {
  if (marker !== other && (other.includes(marker) || marker.includes(other))) return true;
  for (let i = 1; i < marker.length; i++) {
    if (other.startsWith(marker.slice(i)) || other.endsWith(marker.slice(0, i))) return true;
  }
  return false;
}

function independentMarkers(json: string): Map<number, string> {
  const { added_tokens: tokens, model } = parseJsonText(json, TokenizerMetadataSchema);
  const markers = new Map<number, string>();
  if (model.dropout || !['BPE', 'WordLevel'].includes(model.type)) return markers;
  for (const token of tokens) {
    if (!token.special || token.normalized || token.lstrip || token.rstrip || token.single_word) continue;
    if (!tokens.some((other) => overlaps(token.content, other.content))) markers.set(token.id, token.content);
  }
  return markers;
}

export class IncrementalPromptCounter {
  private readonly tokenizer: Tokenizer;
  private readonly markers: Map<number, string>;
  private cache: { key: string; rendered: string; ids: number[]; boundaries: Boundary[] } | null = null;

  constructor(tokenizerJson: string) {
    this.markers = independentMarkers(tokenizerJson);
    this.tokenizer = Tokenizer.fromString(tokenizerJson);
  }

  async encode(rendered: string, key: string): Promise<{ ids: number[]; reusedTokens: number }> {
    const previous = this.cache?.key === key ? this.cache : null;
    let common = 0;
    if (previous) {
      while (common < rendered.length && previous.rendered[common] === rendered[common]) common++;
    }
    const boundaries = previous?.boundaries.filter((entry) => entry.offset <= common) ?? [];
    const { offset, count } = boundaries.at(-1) ?? { offset: 0, count: 0 };
    const encoding = await this.tokenizer.encode(rendered.slice(offset), null, { addSpecialTokens: false });
    const suffix = encoding.getIds();
    const ids = (previous?.ids.slice(0, count) ?? []).concat(suffix);
    const offsets = encoding.getOffsets();

    // Native offsets count Unicode code points. Walk the original UTF-16 string once, without decoding IDs.
    let source = offset;
    let point = 0;
    for (const [index, id] of suffix.entries()) {
      const marker = this.markers.get(id);
      const [start, end] = offsets[index] ?? [];
      if (!marker || start === undefined || end === undefined || start < point || end <= start) continue;
      if (offsets[index - 1]?.[1] > start || offsets[index + 1]?.[0] < end) continue;
      while (point < start && source < rendered.length) {
        source += (rendered.codePointAt(source) ?? 0) > 0xffff ? 2 : 1;
        point++;
      }
      if (end - start !== Array.from(marker).length || !rendered.startsWith(marker, source)) continue;
      boundaries.push({ offset: source + marker.length, count: count + index + 1 });
    }
    this.cache = { key, rendered, ids, boundaries };
    return { ids: ids.slice(), reusedTokens: count };
  }
}
