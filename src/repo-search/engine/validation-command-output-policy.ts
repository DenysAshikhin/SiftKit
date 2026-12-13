import { commandTexts } from './shell-command-policy.ts';

const VALIDATION_COMMAND_PATTERNS = [
  /^(?:npm(?:\.cmd)?|pnpm(?:\.cmd)?|yarn(?:\.cmd)?|bun(?:\.exe)?)\s+(?:run\s+)?(?:test|build|lint|typecheck)(?::[a-z0-9_.-]+)?(?:\s|$)/iu,
  /^node(?:\.exe)?\s+(?=[^;|]*--test(?:[=\s]|$))/iu,
  /^(?:jest|vitest|mocha|ava|eslint|tsc)(?:\.cmd)?(?:\s|$)/iu,
  /^(?:(?:npx|bunx)(?:\.cmd)?|pnpm(?:\.cmd)?\s+exec|yarn(?:\.cmd)?\s+exec)\s+(?:jest|vitest|mocha|ava|eslint|tsc|playwright|cypress)(?:\.cmd)?(?:\s|$)/iu,
  /^(?:playwright(?:\.cmd)?\s+test|cypress(?:\.cmd)?\s+run)(?:\s|$)/iu,
  /^(?:python(?:3)?(?:\.exe)?\s+-m\s+pytest|pytest(?:\.exe)?|ruff(?:\.exe)?(?:\s+check)?|mypy(?:\.exe)?|pyright(?:\.cmd)?)(?:\s|$)/iu,
  /^dotnet(?:\.exe)?\s+(?:build|test)(?:\s|$)/iu,
  /^cargo(?:\.exe)?\s+(?:build|test|check|clippy)(?:\s|$)/iu,
  /^go(?:\.exe)?\s+(?:build|test|vet)(?:\s|$)/iu,
  /^(?:\.?\/)?(?:gradle|gradlew)(?:\.bat)?\b.*\s(?::[a-z0-9_.-]+:)?(?:build|test|check)[a-z0-9_.-]*(?:\s|$)/iu,
  /^(?:\.?\/)?(?:mvn|mvnw)(?:\.cmd)?\b.*\s(?:compile|package|test|verify|check)(?:\s|$)/iu,
  /^cmake(?:\.exe)?\s+--build(?:\s|$)/iu,
  /^ctest(?:\.exe)?(?:\s|$)/iu,
] as const;

export function isValidationCommand(command: string): boolean {
  return commandTexts(command).some((text) => VALIDATION_COMMAND_PATTERNS.some((pattern) => pattern.test(text)));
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
