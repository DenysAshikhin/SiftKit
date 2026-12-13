import { copyText } from '../../lib/bounded-output.ts';
import { isValidationCommand, selectDisplayLines, type DisplaySelection } from './shell-command-policy.ts';

/** Select from the captured stream before limiting the displayed text. Never use it to decide the check result. */
export function selectedCheckOutput(captured: string, selection: DisplaySelection, limit: number, droppedBytes: number): string {
  const text = selectDisplayLines(captured, selection);
  const warning = droppedBytes > 0 ? 'The capture window omitted bytes. Selected lines may be incomplete.\n' : '';
  if (text.length + warning.length <= limit) return copyText(warning + text);
  const marker = '[selected output truncated]';
  const available = limit - warning.length - marker.length - 1;
  const body = selection.kind === 'tail'
    ? `${marker}\n${text.slice(-available)}` : `${text.slice(0, available)}\n${marker}`;
  return copyText(warning + body);
}

function pluralizeLines(count: number): string {
  return count === 1 ? 'line' : 'lines';
}

export class ValidationCommandOutputPolicy {
  private readonly lineLimit: number;

  constructor(lineLimit: number) {
    this.lineLimit = Math.max(1, Math.trunc(lineLimit));
  }

  isValidationCommand(command: string): boolean {
    return isValidationCommand(command);
  }

  /** Keeps the last `lineLimit` lines; the run's digest, taken from the whole output first, carries its verdict and failures. */
  apply(options: {
    command: string;
    output: string;
  }): string {
    if (!this.isValidationCommand(options.command)) {
      return options.output;
    }
    const lines = options.output.split(/\r\n|\r|\n/u);
    if (lines[lines.length - 1] === '') {
      lines.pop();
    }
    if (lines.length <= this.lineLimit) {
      return options.output;
    }
    const omittedLineCount = lines.length - this.lineLimit;
    return [
      `${omittedLineCount} ${pluralizeLines(omittedLineCount)} omitted from validation command output.`,
      ...lines.slice(-this.lineLimit),
    ].join('\n');
  }
}
