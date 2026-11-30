import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeFileLines, formatLineCount } from '../../src/lib/source-lines.ts';

// The reads a deadline-growth run makes while exploring toward the deadline of a 200,000-token window.
// The first twelve grow the run's own prompt by 138,000 tokens, short of the 150,000 deadline share;
// the thirteenth adds 16,000 more, carrying the growth past the deadline, so the run's next read is the
// one the deadline refuses — all of it short of the window's 185,000 compaction point.
export const DEADLINE_GROWTH_READ_TOKENS = [6_000, 6_000, 6_000, 6_000, 7_000, 9_000, 11_000, 13_000, 15_000, 17_000, 20_000, 22_000, 16_000];

/**
 * Writes a file whose `read` result is exactly `tokens` preflight tokens (4 characters per token in
 * mock mode): the line-numbered body plus the end-of-file marker, solved to the character against the
 * reader's own line split, so the run's prompt growth is a known quantity turn by turn.
 */
export function writeSizedReadFile(root: string, name: string, tokens: number): void {
  const targetChars = 4 * tokens;
  const measurePath = join(root, `__measure_${name}`);
  const resultCharsFor = (lines: string[]): number => {
    writeFileSync(measurePath, lines.join('\n'), 'utf8');
    const described = describeFileLines(measurePath);
    if (described.kind !== 'text') throw new Error(`expected a text file, got ${described.kind}`);
    const numbered = described.lines.map((line, index) => `${index + 1}: ${line}`).join('\n').trim();
    return numbered.length + 1 + `(end of file: ${formatLineCount(described.lines.length)})`.length;
  };
  let built: string[] | null = null;
  for (let contentLength = 1; built === null && contentLength <= 30; contentLength += 1) {
    const baseLines = Array.from({ length: 2_999 }, () => 'x'.repeat(contentLength));
    const remainder = targetChars - resultCharsFor([...baseLines, 'x'.repeat(contentLength)]);
    if (remainder >= 0 && remainder < 3_000) {
      const candidate = [...baseLines, 'x'.repeat(contentLength + remainder)];
      if (resultCharsFor(candidate) === targetChars) built = candidate;
    }
  }
  if (built === null) throw new Error(`no 3,000-line content yields exactly ${targetChars} read-result characters`);
  writeFileSync(join(root, name), built.join('\n'), 'utf8');
}