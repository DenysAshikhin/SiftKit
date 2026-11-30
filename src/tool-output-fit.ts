import { TextBlockTokens, type ToolOutputTokenCounter } from './text-block-tokens.ts';

export type ToolOutputTruncationUnit = 'lines' | 'files' | 'results' | 'characters';

// Which end of the output survives truncation. 'head' keeps the first segments
// (correct for offset-based reads and search hits); 'tail' keeps the last
// segments (correct for command output whose verdict/errors land at the end).
export type ToolOutputKeep = 'head' | 'tail';

/** The argument that resumes a cut numbered read: `read` takes `offset`, summary `read_lines` takes `startLine`. */
export type ToolOutputContinueArgument = 'offset' | 'startLine';

export type ToolOutputFitResult = {
  visibleText: string;
  returnedLineCount: number;
  truncatedLineCount: number;
  truncationReason: string | null;
};

export type ToolOutputFitInput = {
  headerText?: string;
  segments: readonly string[];
  separator: string;
  maxTokens: number;
  unit: ToolOutputTruncationUnit;
  keep: ToolOutputKeep;
  /** Set only for numbered (`N: text`) line reads; the cut notice then names where to continue. */
  continueArgument: ToolOutputContinueArgument | null;
};

export class ToolOutputFitter {
  private readonly tokenCounter: ToolOutputTokenCounter;

  constructor(tokenCounter: ToolOutputTokenCounter) {
    this.tokenCounter = tokenCounter;
  }

  async fitSegments(input: ToolOutputFitInput): Promise<ToolOutputFitResult> {
    const maxTokens = Math.max(1, Math.floor(input.maxTokens));
    const segments = [...input.segments];
    const totalCount = segments.length;
    if (totalCount === 0) {
      return {
        visibleText: headerOf(input),
        returnedLineCount: 0,
        truncatedLineCount: 0,
        truncationReason: null,
      };
    }

    const pieces = segments.map((segment, index) => (index < totalCount - 1 ? segment + input.separator : segment));
    const blockTokens = await TextBlockTokens.build(this.tokenCounter, pieces);
    const headerText = headerOf(input);
    const headerTokens = headerText ? await this.tokenCounter.countToolOutputTokens(headerText + input.separator) : 0;
    if (headerTokens + blockTokens.totalTokens <= maxTokens) {
      return {
        visibleText: this.buildCandidate(input, totalCount),
        returnedLineCount: totalCount,
        truncatedLineCount: 0,
        truncationReason: null,
      };
    }

    const keepTail = input.keep === 'tail';
    // The longest notice bounds every cut: all kept for a head cut (largest continue line), none kept for a tail cut.
    const noticeTokens = await this.tokenCounter.countToolOutputTokens(describeCut(input, keepTail ? [] : input.segments, keepTail) + input.separator);
    const budget = Math.max(0, Math.max(1, Math.floor(maxTokens * 0.5)) - headerTokens - noticeTokens);
    const bestCount = keepTail ? await blockTokens.fitTail(budget) : await blockTokens.fitHead(budget);
    const visibleText = this.buildCandidate(input, bestCount);
    return {
      visibleText,
      returnedLineCount: bestCount,
      truncatedLineCount: totalCount - bestCount,
      truncationReason: 'per-tool context limit',
    };
  }

  private buildCandidate(input: ToolOutputFitInput, segmentCount: number): string {
    const parts: string[] = [];
    const headerText = headerOf(input);
    if (headerText) {
      parts.push(headerText);
    }
    const total = input.segments.length;
    const truncatedCount = total - segmentCount;
    const keepTail = input.keep === 'tail';
    const kept = keepTail
      ? input.segments.slice(total - segmentCount)
      : input.segments.slice(0, segmentCount);
    const notice = truncatedCount > 0 ? describeCut(input, kept, keepTail) : null;
    // Tail mode leads with the notice so the surviving tail (the summary) stays
    // last; head mode trails it after the surviving head.
    if (notice && keepTail) {
      parts.push(notice);
    }
    const body = kept.join(input.separator).trim();
    if (body) {
      parts.push(body);
    }
    if (notice && !keepTail) {
      parts.push(notice);
    }
    return parts.join(input.separator).trim();
  }
}

function headerOf(input: ToolOutputFitInput): string {
  return (input.headerText ?? '').trim();
}

/** What a cut output still shows; a numbered read also names the argument value that continues it. */
function describeCut(input: ToolOutputFitInput, kept: readonly string[], keepTail: boolean): string {
  const prefix = 'Cut by the per-tool context limit:';
  // A numbered read is cut in file lines: notice segments are not lines the model can continue from.
  const countNumbered = (lines: readonly string[]): number => (
    input.continueArgument === null ? lines.length : lines.filter((line) => /^\d+:/u.test(line)).length
  );
  const lineTotal = countNumbered(input.segments);
  const lineKept = countNumbered(kept);
  if (keepTail) return `${prefix} the first ${String(lineTotal - lineKept)} of ${String(lineTotal)} ${input.unit} are not shown.`;
  const argument = input.continueArgument;
  const lastLine = argument === null ? null : /^(\d+): /u.exec(kept.at(-1) ?? '');
  const next = argument === null || lastLine === null ? '' : ` Continue with ${argument}=${String(Number(lastLine[1]) + 1)}.`;
  return `${prefix} showing the first ${String(lineKept)} of ${String(lineTotal)} ${input.unit}.${next}`;
}

export type ReadRange = {
  start: number;
  end: number;
};

export type UnreadRangeResult =
  | {
    hasUnread: true;
    start: number;
    end: number;
  }
  | {
    hasUnread: false;
    start: number;
    end: number;
  };

export function findContiguousUnreadRange(input: {
  requestedStart: number;
  totalEnd: number;
  returnedRanges: readonly ReadRange[];
}): UnreadRangeResult {
  const totalEnd = Math.max(1, Math.floor(input.totalEnd));
  let start = Math.max(1, Math.floor(input.requestedStart));
  const ranges = [...input.returnedRanges]
    .map((range) => ({
      start: Math.max(1, Math.floor(range.start)),
      end: Math.max(1, Math.floor(range.end)),
    }))
    .filter((range) => range.end > range.start)
    .sort((left, right) => (left.start - right.start) || (left.end - right.end));

  for (const range of ranges) {
    if (range.end <= start) {
      continue;
    }
    if (range.start <= start && start < range.end) {
      start = range.end;
      continue;
    }
    break;
  }

  if (start >= totalEnd) {
    return { hasUnread: false, start: totalEnd, end: totalEnd };
  }

  const nextRange = ranges.find((range) => range.start > start);
  const end = Math.min(totalEnd, nextRange ? nextRange.start : totalEnd);
  if (end <= start) {
    return { hasUnread: false, start, end: start };
  }
  return { hasUnread: true, start, end };
}
