import type { OrchestratorVerificationCheck } from '@siftkit/contracts';

import { runAgentCommand } from '../repo-search/engine/agent-command.ts';
import { AGENT_SHELL } from '../repo-search/engine/git-bash.ts';
import { commandNames, prepareValidationCommand } from '../repo-search/engine/shell-command-policy.ts';
import { z } from '../lib/zod.ts';

const PREFLIGHT_MARKER = 'SIFTKIT_CHECK_PREFLIGHT:';
const PREFLIGHT_DONE = 'SIFTKIT_CHECK_PREFLIGHT_DONE';
const PREFLIGHT_TIMEOUT_MS = 30_000;
// `<marker>S <i> <error>` names the i-th command that does not parse; `<marker>N <j>` the j-th name not found.
const PREFLIGHT_RECORD = /^(S) (\d+) (.*)$|^(N) (\d+)$/u;
const IndexSchema = z.coerce.number().int().nonnegative();

/** The item a preflight record's index names; one past the items is a broken preflight. */
function recordItem(items: readonly string[], index: string | undefined): string {
  const item = items[IndexSchema.parse(index)];
  if (item === undefined) throw new Error(`The check preflight named item ${index ?? ''} of ${items.length}.`);
  return item;
}

// Reads NUL-separated records in order: `S<command>` is parsed with `bash -n`, `N<name>` is looked up with `command -v`.
const PREFLIGHT_SCRIPT = [
  's=0; n=0',
  "while IFS= read -r -d '' rec; do",
  '  case $rec in',
  '    S*) err=$(bash -n -c "${rec:1}" 2>&1) || echo "${SIFTKIT_PREFLIGHT_MARKER}S $s ${err%%$\'\\n\'*}"; s=$((s + 1)) ;;',
  '    N*) command -v -- "${rec:1}" >/dev/null || echo "${SIFTKIT_PREFLIGHT_MARKER}N $n"; n=$((n + 1)) ;;',
  '  esac',
  'done',
  'echo "$SIFTKIT_PREFLIGHT_DONE"',
].join('\n');

/** Why declared command checks cannot run in the check shell: a parse error or an unresolvable command name. */
export async function findUnrunnableChecks(repoRoot: string, checks: readonly OrchestratorVerificationCheck[],
  abortSignal: AbortSignal): Promise<string[]> {
  const distinct = new Set<string>();
  const refused = new Set<string>();
  for (const check of checks) {
    if (check.kind !== 'command') continue;
    const prepared = prepareValidationCommand(check.command);
    if (prepared.ok) distinct.add(prepared.command);
    else refused.add(`Check \`${check.command}\` cannot run in ${AGENT_SHELL}: ${prepared.reason}`);
  }
  const commands = [...distinct];
  if (commands.length === 0) return [...refused];
  const names = [...new Set(commands.flatMap(commandNames))];
  const stdinData = [...commands.map((command) => `S${command}\0`), ...names.map((name) => `N${name}\0`)].join('');
  const result = await runAgentCommand(PREFLIGHT_SCRIPT, { cwd: repoRoot, abortSignal, timeoutMs: PREFLIGHT_TIMEOUT_MS, stdinData,
    env: { SIFTKIT_PREFLIGHT_MARKER: PREFLIGHT_MARKER, SIFTKIT_PREFLIGHT_DONE: PREFLIGHT_DONE } });
  abortSignal.throwIfAborted();
  const lines = result.output.split(/\r?\n/u);
  if (!lines.includes(PREFLIGHT_DONE)) throw new Error(`The check preflight produced no result (exit ${result.exitCode}): ${result.output.slice(-2_000)}`);
  const parseErrors = new Map<string, string>();
  const missing = new Set<string>();
  for (const line of lines.filter((entry) => entry.startsWith(PREFLIGHT_MARKER))) {
    const record = PREFLIGHT_RECORD.exec(line.slice(PREFLIGHT_MARKER.length));
    if (record === null) throw new Error(`The check preflight wrote an unreadable record: ${line}`);
    if (record[1] === 'S') parseErrors.set(recordItem(commands, record[2]), record[3] ?? '');
    else missing.add(recordItem(names, record[5]));
  }
  const unavailable = commands.flatMap((command) => {
    const parseError = parseErrors.get(command);
    const problems = parseError === undefined
      ? [...new Set(commandNames(command))].filter((name) => missing.has(name)).map((name) => `'${name}' is not a command or a program on PATH`)
      : [`does not parse as ${AGENT_SHELL}: ${parseError}`];
    return problems.map((problem) => `Check \`${command}\` cannot run in ${AGENT_SHELL}: ${problem}.`);
  });
  return [...refused, ...unavailable];
}
