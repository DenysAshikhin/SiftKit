export type InteractiveInvocation = { continueSession: boolean };

/** A bare `siftkit` or `siftkit -c` on a TTY opens the session; anything else keeps the one-shot CLI. */
export function resolveInteractiveInvocation(argv: string[], stdinIsTty: boolean, stdoutIsTty: boolean): InteractiveInvocation | null {
  if (!stdinIsTty || !stdoutIsTty) return null;
  if (argv.length === 0) return { continueSession: false };
  return argv.length === 1 && (argv[0] === '-c' || argv[0] === '--continue') ? { continueSession: true } : null;
}
