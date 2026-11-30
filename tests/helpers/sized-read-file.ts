import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeFileLines, formatLineCount } from '../../src/lib/source-lines.ts';
import { createManagedTempDir } from './temp-dirs.ts';

// In a 200,000-token window twelve reads stay ~3.6k under the ~138,900 deadline; the thirteenth passes it short of 185,000.
export const DEADLINE_GROWTH_READ_TOKENS = [6_000, 6_000, 6_000, 6_000, 7_000, 9_000, 11_000, 13_000, 15_000, 17_000, 20_000, 18_000, 20_000];

/**
 * Writes a file whose `read` result is exactly `tokens` preflight tokens (4 characters per token in
 * mock mode): the line-numbered body plus the end-of-file marker, solved to the character against the
 * reader's own line split, so the run's prompt growth is a known quantity turn by turn.
 */
export function writeSizedReadFile(root: string, name: string, tokens: number): void {
  const targetChars = 4 * tokens;
  // Measured outside the repo root, so the run never sees the scratch file.
  const measureDir = createManagedTempDir('siftkit-sized-read-measure-');
  const measurePath = join(measureDir, name);
  const resultCharsFor = (lines: string[]): number => {
    writeFileSync(measurePath, lines.join('\n'), 'utf8');
    const described = describeFileLines(measurePath);
    if (described.kind !== 'text') throw new Error(`expected a text file, got ${described.kind}`);
    const numbered = described.lines.map((line, index) => `${index + 1}: ${line}`).join('\n').trim();
    return numbered.length + 1 + `(end of file: ${formatLineCount(described.lines.length)})`.length;
  };
  let built: string[] | null = null;
  try {
    for (let contentLength = 1; built === null && contentLength <= 30; contentLength += 1) {
      const baseLines = Array.from({ length: 2_999 }, () => 'x'.repeat(contentLength));
      const remainder = targetChars - resultCharsFor([...baseLines, 'x'.repeat(contentLength)]);
      if (remainder >= 0 && remainder < 3_000) {
        const candidate = [...baseLines, 'x'.repeat(contentLength + remainder)];
        if (resultCharsFor(candidate) === targetChars) built = candidate;
      }
    }
  } finally {
    rmSync(measureDir, { force: true, recursive: true });
  }
  if (built === null) throw new Error(`no 3,000-line content yields exactly ${targetChars} read-result characters`);
  writeFileSync(join(root, name), built.join('\n'), 'utf8');
}