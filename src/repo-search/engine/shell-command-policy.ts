import fs from 'node:fs';
import path from 'node:path';

import { parseJsonValueText } from '../../lib/json.ts';
import { z } from '../../lib/zod.ts';
import { UNFILTERED_CHECK_OUTPUT_RULE } from '../../output-digest/types.ts';
import type { RepoNativeToolCall } from '../repo-tool-arguments.ts';
import { resolveRepoScopedDirectory, resolveRepoScopedPath } from './repo-paths.ts';

/**
 * One bash statement: its tokens with quotes removed, where each token starts in its text, the text with quoted
 * content blanked, and which tokens start a command (after a pipe, `(`, `{`, `$(`, a backtick, or assignments).
 */
type Statement = {
  tokens: string[];
  offsets: number[];
  bare: string;
  commandStarts: number[];
  pipeOffsets: number[];
  unsafeFilter: boolean;
};

const LOCATION_COMMANDS = new Set(['cd', 'pushd']);
// A drive path `C:\…` or `C:/…`, or Git Bash's `/c/…`.
const DRIVE_PATH = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s'"`;|(){}]*|(?<![\w./])\/[A-Za-z]\/[^\s'"`;|(){}]*/gu;
const POSIX_DRIVE = /^\/([A-Za-z])(?=\/|$)/u;
const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/u;
const HOME_VARIABLES = 'HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR';
const HOME_REFERENCE = new RegExp(String.raw`(?<![\w$./])(?:~(?:[\\/]|$)|\$(?:(?:${HOME_VARIABLES})\b|\{(?:${HOME_VARIABLES})\})|/tmp(?=/|$))`, 'u');
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
// Reserved words a command follows, so the word after them is still a command start.
const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!']);
// Reserved words that are never a command: closers, and compound heads whose words are not commands.
const NOT_COMMANDS = new Set(['fi', 'done', 'esac', 'for', 'case', 'select', 'function']);
// A check as a command runs it: the executable, by name or path, and the arguments that make it a check.
const VALIDATION_COMMAND_PATTERNS = [
  /^(?:npm(?:\.cmd)?|pnpm(?:\.cmd)?|yarn(?:\.cmd)?|bun(?:\.exe)?)\s+(?:run\s+)?(?:test|build|lint|typecheck|check)[\w:.-]*(?:\s|$)/iu,
  /^(?:(?:node|tsx)(?:\.exe)?\s+[^;|]*run-tests\.ts(?:\s|$)|node(?:\.exe)?\s+(?=[^;|]*--test(?:[=\s]|$)))/iu,
  /^(?:jest|vitest|mocha|ava|eslint|tsc)(?:\.cmd)?(?:\s|$)/iu,
  /^(?:(?:npx|bunx)(?:\.cmd)?|pnpm(?:\.cmd)?\s+exec|yarn(?:\.cmd)?\s+exec)\s+(?:jest|vitest|mocha|ava|eslint|tsc|playwright|cypress)(?:\.cmd)?(?:\s|$)/iu,
  /^(?:playwright(?:\.cmd)?|cypress(?:\.cmd)?\s+run)(?:\s|$)/iu,
  /^(?:(?:python3?|py)(?:\.exe)?\s+-m\s+(?:pytest|mypy)|pytest(?:\.exe)?|ruff(?:\.exe)?(?:\s+check)?|mypy(?:\.exe)?|pyright(?:\.cmd)?)(?:\s|$)/iu,
  /^dotnet(?:\.exe)?\s+(?:build|test)(?:\s|$)/iu,
  /^cargo(?:\.exe)?\s+(?:build|test|check|clippy)(?:\s|$)/iu,
  /^go(?:\.exe)?\s+(?:build|test|vet)(?:\s|$)/iu,
  /^(?:\.?\/)?(?:gradle|gradlew)(?:\.bat)?\b.*\s(?::[a-z0-9_.-]+:)?(?:build|test|check)[a-z0-9_.-]*(?:\s|$)/iu,
  /^(?:\.?\/)?(?:mvn|mvnw)(?:\.cmd)?\b.*\s(?:compile|package|test|verify|check)(?:\s|$)/iu,
  /^cmake(?:\.exe)?\s+--build(?:\s|$)/iu,
  /^ctest(?:\.exe)?(?:\s|$)/iu,
  /^msbuild(?:\.exe)?(?:\s|$)/iu,
] as const;
// A redirect into a file (`>`, `>>`, `&>`, `2>`); `2>&1` and `>&2` only merge streams.
const FILE_REDIRECT = String.raw`(?<![\w-])\d?(&?>>?)(?!&)`;
const OUTPUT_CUT = new RegExp(String.raw`\|&?\s*(tail|head|grep|egrep|fgrep|sed|awk|tee|cut|sort|uniq|wc|less|more)(?![\w-])|${FILE_REDIRECT}`, 'u');
// Words that run the command after them, so the word they wrap is judged as the command.
const COMMAND_WRAPPERS = new Set(['npx', 'pnpx', 'bunx', 'env', 'exec', 'command', 'time', 'nice', 'timeout', 'xargs', 'nohup',
  'cmd', 'cmd.exe', 'start']);
// A wrapper's own arguments: flags, counts (`timeout 10`), and cmd switches (`//c`); an absolute path is the command.
const WRAPPER_ARGUMENT = /^(?:-|\d+$|\/\/?[A-Za-z]$)/u;
const SIFTKIT_EXECUTABLE = /(?:^|[\\/])siftkit(?:\.(?:cmd|exe|js))?$/iu;
// Commands that only read or format what they read; the read, grep, find, ls, and git tools do the same work.
const READ_ONLY_COMMANDS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'ls', 'tree',
  'wc', 'sort', 'uniq', 'cut', 'nl', 'stat', 'file', 'realpath', 'readlink', 'basename', 'dirname', 'test', '[']);
const READ_ONLY_GIT = new Set(['show', 'grep', 'log', 'status', 'diff', 'blame', 'ls-files']);
const WRITES_FILE = new RegExp(FILE_REDIRECT, 'u');
// cmd's null device; bash has none by that name and creates the file instead.
const NUL_REDIRECT = new RegExp(String.raw`${FILE_REDIRECT}\s*nul(?![\w.-])`, 'iu');
// Statements with no output of their own: an exit code says nothing about what the call read.
const CONTROL_COMMANDS = new Set(['exit', 'true', 'false']);
// Commands that only print text: neither a read nor real work, so they never decide whether a call only reads.
const OUTPUT_ONLY_COMMANDS = new Set(['echo', 'printf']);

/** Splits a bash command into statements on `;`, newlines, `&&`, `||`, and a lone `&` outside quotes. */
function splitStatements(command: string): Statement[] {
  const statements: Statement[] = [];
  let tokens: string[] = [];
  let offsets: number[] = [];
  let commandStarts: number[] = [];
  let pipeOffsets: number[] = [];
  let unsafeFilter = false;
  let atCommandStart = true;
  let token = '';
  let tokenStart: number | null = null;
  let bare = '';
  let quote: string | null = null;
  let inBacktick = false;
  const endToken = (): void => {
    if (token !== '' && tokenStart !== null) {
      const prefix = atCommandStart && (ASSIGNMENT.test(token) || SHELL_KEYWORDS.has(token));
      if (atCommandStart && !prefix) commandStarts.push(tokens.length);
      atCommandStart = prefix;
      tokens.push(token);
      offsets.push(tokenStart);
    }
    token = '';
    tokenStart = null;
  };
  const endStatement = (): void => {
    endToken();
    if (tokens.length > 0) {
      statements.push({ tokens, offsets, bare, commandStarts, pipeOffsets, unsafeFilter: unsafeFilter || quote !== null });
    }
    tokens = [];
    offsets = [];
    commandStarts = [];
    pipeOffsets = [];
    unsafeFilter = false;
    atCommandStart = true;
    bare = '';
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command.charAt(index);
    const next = command.charAt(index + 1);
    if (quote !== null) {
      if (quote === '"' && char === '$' && next === '(') unsafeFilter = true;
      if (quote === '"' && char === '`') unsafeFilter = true;
      if (char === '\\' && quote === '"' && /["\\$`]/u.test(next)) {
        token += next;
        index += 1;
        bare += ' ';
      } else if (char === quote) {
        quote = null;
      } else {
        token += char;
      }
      bare += ' ';
      continue;
    }
    const pair = command.slice(index, index + 2);
    if (char === '\\') {
      // An escaped newline continues the line.
      tokenStart ??= bare.length;
      if (next !== '\n') token += next;
      index += 1;
      bare += '  ';
    } else if (char === "'" || char === '"') {
      quote = char;
      tokenStart ??= bare.length;
      bare += ' ';
    } else if (pair === '&&' || pair === '||') {
      unsafeFilter = true;
      endStatement();
      index += 1;
    } else if (char === ';' || char === '\n' || char === '\r' || (char === '&' && next !== '>' && !/[<>|]/u.test(command.charAt(index - 1)))) {
      endStatement();
    } else if (pair === '$(') {
      unsafeFilter = true;
      endToken();
      bare += pair;
      index += 1;
      atCommandStart = true;
    } else if (pair === '${') {
      unsafeFilter = true;
      const close = command.indexOf('}', index);
      const end = close < 0 ? command.length : close + 1;
      tokenStart ??= bare.length;
      token += command.slice(index, end);
      bare += command.slice(index, end);
      index = end - 1;
    } else {
      if (char === '#' && (index === 0 || /\s/u.test(command.charAt(index - 1)))) unsafeFilter = true;
      if (char === '<') unsafeFilter = true;
      if (char === '>') {
        const streamMerge = /(?:^|\s)2$/u.test(command.slice(0, index)) && /^>&1\s*\|/u.test(command.slice(index));
        if (!streamMerge) unsafeFilter = true;
      }
      if (/[\s|(){}`]/u.test(char)) {
        endToken();
      } else {
        tokenStart ??= bare.length;
        token += char;
      }
      bare += char;
      if (char === '`') {
        inBacktick = !inBacktick;
        unsafeFilter = true;
      }
      if (char === '|' && next !== '|') pipeOffsets.push(index);
      if (char === '(' || char === ')' || char === '{' || char === '}') unsafeFilter = true;
      if (char === '|' || char === '(' || char === '{' || (char === '`' && inBacktick)) atCommandStart = true;
    }
  }
  endStatement();
  return statements;
}

function outsideRoot(named: string, repoRoot: string): string {
  return `\`${named}\` is outside the repository root ${repoRoot}; run every command inside the repository, with repository-relative paths.`;
}

function resolveInside(repoRoot: string, cwd: string, candidate: string): string | null {
  return resolveRepoScopedPath(repoRoot, path.resolve(cwd, candidate.replace(POSIX_DRIVE, '$1:')))?.absolutePath ?? null;
}

/** The paths a token names: drive paths anywhere in it, a UNC path, or a path that climbs with `..`. */
function pathCandidates(token: string): string[] {
  // A `/x/…` token on a drive this machine lacks is a pattern such as sed's `/a/p`, not a path.
  const drives = [...token.matchAll(DRIVE_PATH)].map((match) => match[0])
    .filter((drive) => { const letter = POSIX_DRIVE.exec(drive)?.[1]; return letter === undefined || fs.existsSync(`${letter}:\\`); });
  if (drives.length > 0) return drives;
  return token.startsWith('\\\\') || PARENT_SEGMENT.test(token) ? [token] : [];
}

/** Follows `cd`-style statements so a relative path is judged from where the shell will be. */
function findEscapingPath(command: string, startCwd: string, repoRoot: string): string | null {
  let cwd = startCwd;
  for (const statement of splitStatements(command)) {
    const { tokens } = statement;
    let locationIndex = -1;
    for (const { head, end } of statementCommands(statement)) {
      if (!LOCATION_COMMANDS.has((tokens[head] ?? '').toLowerCase())) continue;
      locationIndex = tokens.findIndex((token, index) => index > head && index < end && !token.startsWith('-'));
      const target = tokens.at(locationIndex);
      if (locationIndex > 0 && target !== undefined && !target.startsWith('$')) {
        const resolved = resolveInside(repoRoot, cwd, target);
        if (resolved === null) return outsideRoot(target, repoRoot);
        cwd = resolved;
      }
    }
    for (const [index, token] of tokens.entries()) {
      const home = HOME_REFERENCE.exec(token);
      if (home !== null) return outsideRoot(home[0], repoRoot);
      if (index === locationIndex) continue;
      const escaping = pathCandidates(token).find((candidate) => resolveInside(repoRoot, cwd, candidate) === null);
      if (escaping !== undefined) return outsideRoot(escaping, repoRoot);
    }
  }
  return null;
}

/** The token a command runs, past wrappers such as `npx`, `cmd /c`, or `timeout 10`, their flags, and `NAME=value`. */
function commandHead(tokens: readonly string[], start: number): number {
  let index = start;
  while (COMMAND_WRAPPERS.has((tokens[index] ?? '').toLowerCase()) || ASSIGNMENT.test(tokens[index] ?? '')
    || (index > start && WRAPPER_ARGUMENT.test(tokens[index] ?? ''))) index += 1;
  return index;
}

/** Each command a statement runs: the token it runs, past wrappers and assignments, and where the next command starts. */
function statementCommands({ tokens, commandStarts }: Statement): { head: number; end: number }[] {
  return commandStarts.map((start, order) => ({ head: commandHead(tokens, start), end: commandStarts[order + 1] ?? tokens.length }))
    .filter(({ head, end }) => head < end && !NOT_COMMANDS.has(tokens[head] ?? ''));
}

/** Each command a command line runs, as its words from the token it runs to where the next command starts. */
function commandWords(command: string): string[][] {
  return splitStatements(command).flatMap((statement) => statementCommands(statement)
    .map(({ head, end }) => statement.tokens.slice(head, end)));
}

/** The commands a command line runs, past wrappers and assignments; path-like names are left out. */
export function commandNames(command: string): string[] {
  return commandWords(command).map((words) => words[0] ?? '').filter((name) => name !== '' && !/[\\/]/u.test(name));
}

/** Each command a command line runs, as its words joined by single spaces (`NODE_ENV=1 npm test | tail` → `npm test`, `tail`). */
export function commandTexts(command: string): string[] {
  return commandWords(command).map((words) => words.join(' '));
}

export type DisplaySelection =
  | { kind: 'head' | 'tail'; count: number }
  | { kind: 'range'; first: number; last: number };

export type PreparedValidationCommand =
  | { ok: true; command: string; selection: DisplaySelection | null }
  | { ok: false; reason: string };

function isValidationText(text: string): boolean {
  const command = text.replace(/^[^\s|]*[\\/](?=[^\s|]*\s|$)/u, '');
  return VALIDATION_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

/** Whether a command contains one of the validation command families understood by the digest. */
export function isValidationCommand(command: string): boolean {
  return commandTexts(command).some(isValidationText);
}

function oneValidationCommand(command: string): boolean {
  const texts = commandTexts(command);
  return texts.length === 1 && isValidationText(texts[0] ?? '');
}

function parseDisplaySelection(command: string): DisplaySelection | null {
  const headTail = /^(head|tail)\s+(-\d+|-n\s+\d+)$/u.exec(command.trim());
  if (headTail !== null) {
    const countText = headTail[2]?.replace(/^-n\s+/u, '').replace(/^-/u, '');
    const count = Number(countText);
    if (Number.isSafeInteger(count) && count > 0) {
      return { kind: headTail[1] === 'head' ? 'head' : 'tail', count };
    }
    return null;
  }
  const sed = /^sed\s+-n\s+(['"]?)(\d+),(\d+)p\1$/u.exec(command.trim());
  if (sed !== null) {
    const first = Number(sed[2]);
    const last = Number(sed[3]);
    if (Number.isSafeInteger(first) && Number.isSafeInteger(last) && first > 0 && last >= first) {
      return { kind: 'range', first, last };
    }
  }
  return null;
}

function validationProblem(command: string, fallback: string): string {
  const cut = OUTPUT_CUT.exec(command);
  const named = cut?.[1] ?? cut?.[2] ?? fallback;
  return `\`${named}\` cuts the output of a test, build, lint, or typecheck command. ${UNFILTERED_CHECK_OUTPUT_RULE}`;
}

/** Parses the only display filters permitted after a recognized validation command. */
export function prepareValidationCommand(command: string): PreparedValidationCommand {
  const statements = splitStatements(command);
  let hasCheck = false;
  for (const statement of statements) {
    for (const { head, end } of statementCommands(statement)) {
      if (!isValidationText(statement.tokens.slice(head, end).join(' '))) continue;
      hasCheck = true;
      const rest = statement.bare.slice(statement.offsets[head]);
      if (statement.pipeOffsets.length === 0 && OUTPUT_CUT.test(rest)) {
        return { ok: false, reason: validationProblem(rest, 'redirect') };
      }
    }
  }
  if (!hasCheck) return { ok: true, command, selection: null };
  const syntax = statements[0];
  // Compound commands without a display pipeline retain their existing shell behaviour.
  const pipeOffsets = statements.flatMap((statement) => statement.pipeOffsets);
  if (pipeOffsets.length === 0) return { ok: true, command, selection: null };
  if (statements.length !== 1 || syntax === undefined || syntax.unsafeFilter
    || pipeOffsets.length !== 1) {
    return { ok: false, reason: validationProblem(command, 'shell syntax') };
  }

  const pipe = pipeOffsets[0];
  const left = command.slice(0, pipe).trim();
  const right = command.slice(pipe + 1).trim();
  const selection = parseDisplaySelection(right);
  const base = left.replace(/\s+2>&1$/u, '');
  if (selection === null || !oneValidationCommand(base)) {
    return { ok: false, reason: validationProblem(command, right.split(/\s/u)[0] || 'pipeline') };
  }
  // Both streams are captured by the runner, so the executed command need not merge them itself.
  return { ok: true, command: base, selection };
}

/** Keep original line endings and scan at most twice, without materializing every line. */
export function selectDisplayLines(output: string, selection: DisplaySelection): string {
  const endings = /\r\n?|\n/gu;
  let skip = selection.kind === 'range' ? selection.first - 1 : 0;
  if (selection.kind === 'tail') {
    let lines = /[\r\n]$/u.test(output) ? 0 : 1;
    while (endings.test(output)) lines += 1;
    skip = Math.max(0, lines - selection.count);
  }
  for (let line = 0; line < skip; line += 1) {
    if (!endings.test(output)) return '';
  }
  const start = endings.lastIndex;
  const take = selection.kind === 'range' ? selection.last - skip : selection.count;
  for (let line = 0; line < take; line += 1) {
    if (!endings.test(output)) return output.slice(start);
  }
  return output.slice(start, endings.lastIndex);
}

/** A check run as a command whose output the rest of its statement pipes or redirects away. */
function findCutCheckOutput(command: string): string | null {
  const prepared = prepareValidationCommand(command);
  return prepared.ok ? null : prepared.reason;
}

/** A redirect to `nul`, which in bash writes a file of that name into the repository. */
function findNulRedirect(command: string): string | null {
  return splitStatements(command).some(({ bare }) => NUL_REDIRECT.test(bare))
    ? 'Commands run in bash, where a redirect to `nul` writes a file named `nul`; redirect to /dev/null instead.'
    : null;
}

/** A command that starts SiftKit: agents search with their own tools, and only the orchestrator dispatches work. */
function findSiftKitInvocation(command: string): string | null {
  return commandWords(command).some(([head = '']) => SIFTKIT_EXECUTABLE.test(head))
    ? 'Agents may not run `siftkit`: search with your own read, grep, find, and ls tools, and leave repo-agent work to the orchestrator.'
    : null;
}

/** A command that asks another service to start a process, which no job can hold or stop. */
const ESCAPE_FORMS = [
  { heads: ['wmic'], args: /\bprocess\s+call\s+create\b/iu, named: 'wmic process call create' },
  { heads: ['schtasks'], args: /(?:^|\s)[/-]create\b/iu, named: 'schtasks /create' },
  // Only a service creation names binPath=.
  { heads: ['sc'], args: /^create\s.*\bbinpath=/iu, named: 'sc create' },
  { heads: ['docker'], args: /^(?:container\s+)?run\b.*\s(?:-[it]*d[it]*|--detach)(?:\s|$)/iu, named: 'docker run -d' },
  { heads: ['docker'], args: /^compose\b.*\sup\b.*\s(?:-d|--detach)(?:\s|$)/iu, named: 'docker compose up -d' },
  { heads: ['docker-compose'], args: /^(?:.*\s)?up\b.*\s(?:-d|--detach)(?:\s|$)/iu, named: 'docker compose up -d' },
] as const;

function findEscapeForm(command: string): string | null {
  for (const [token = '', ...words] of commandWords(command)) {
    const head = path.win32.basename(token).toLowerCase().replace(/\.exe$/u, '');
    const rest = words.join(' ');
    const form = ESCAPE_FORMS.find(({ heads, args }) => heads.some((name) => name === head) && args.test(rest));
    if (form !== undefined) {
      return `\`${form.named}\` starts a process this run could not stop. Run it as a normal command, or as \`run\` with background=true.`;
    }
  }
  return null;
}

/** A run or run_check whose every command reads, skipping variables, exit, and output-only commands, is refused. */
export function findShellReadCommand(call: RepoNativeToolCall): string | null {
  if (call.toolName !== 'run' && call.toolName !== 'run_check') return null;
  let first: string | null = null;
  for (const statement of splitStatements(call.args.command)) {
    if (WRITES_FILE.test(statement.bare)) return null;
    for (const { head: index, end } of statementCommands(statement)) {
      const [token = '', next = ''] = statement.tokens.slice(index, end);
      const head = token.toLowerCase();
      if (token.startsWith('$') || CONTROL_COMMANDS.has(head) || OUTPUT_ONLY_COMMANDS.has(head)) continue;
      const subcommand = next.toLowerCase();
      if (head === 'git' ? !READ_ONLY_GIT.has(subcommand) : !READ_ONLY_COMMANDS.has(head)) return null;
      first ??= head === 'git' ? `git ${subcommand}` : token;
    }
  }
  if (first === null) return null;
  const prefix = `\`${first}\` only reads: use your read, grep, find, ls, or git tool instead. `;
  switch (first.toLowerCase()) {
    case 'wc': return prefix + 'For line counts use ls with a path array of named files.';
    case 'ls': return prefix + 'Filter ls with glob and limit. Send independent calls together.';
    case 'grep':
    case 'rg': return prefix + 'Use grep with before and after for context, or filesOnly for matching filenames.';
    case 'git diff':
    case 'git status': return prefix + 'Use git status for porcelain output and git diff with stat and a path array for scoped statistics.';
    default: return prefix + 'Send independent read operations together.';
  }
}

const SCRIPT_HOSTS = new Set(['node', 'tsx', 'python', 'python3', 'py', 'bun', 'deno', 'bash', 'sh']);
const SCRIPT_FILE = /\.(?:[cm]?[jt]s|tsx|py|sh)$/iu;
// Options whose operand is a module, inline code, or tests: no script file follows them.
const NO_SCRIPT_OPTION = /^(?:-m|-e|-c|-p|--eval|--print|--test)$/iu;
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const PACKAGE_LIFECYCLE = new Map([['test', 'test'], ['t', 'test'], ['tst', 'test'], ['start', 'start'], ['stop', 'stop'], ['restart', 'restart']]);
// Options that run the script of another directory's or workspace's package.json.
const PACKAGE_ELSEWHERE = /^(?:-w|-C|-F|--workspaces?|--prefix|--dir|--cwd|--filter|--include-workspace-root)(?:=|$)/u;
const RETURN_COMMANDS = new Set(['popd']);
const PackageJsonSchema = z.object({ scripts: z.record(z.string(), z.string()).default({}) });

export type RunScript = { relativePath: string; absolutePath: string; sizeBytes: number };
/** A package.json script a command runs; its command is null when it is missing or which package it belongs to is unclear. */
export type RunPackageScript = { name: string; command: string | null };
export type RunScripts = { packageScripts: RunPackageScript[]; files: RunScript[] };

type NamedPackageScript = { name: string; elsewhere: boolean; onlyIfPresent: boolean };

/** The package script a package-manager command names. Every manager but npm also runs one by its bare name, if there is one. */
function namedPackageScript(manager: string, args: readonly string[]): NamedPackageScript | null {
  const option = args.findIndex((arg) => PACKAGE_ELSEWHERE.test(arg));
  const valueIndex = option >= 0 && !(args[option] ?? '').includes('=') ? option + 1 : -1;
  const positional = args.filter((arg, index) => index !== valueIndex && !arg.startsWith('-'));
  const workspace = manager === 'yarn' && positional[0] === 'workspace';
  const [verb, target] = workspace ? positional.slice(2) : positional;
  if (verb === undefined) return null;
  const elsewhere = workspace || option >= 0;
  if (verb === 'run' || verb === 'run-script') return target === undefined ? null : { name: target, elsewhere, onlyIfPresent: false };
  const lifecycle = PACKAGE_LIFECYCLE.get(verb);
  if (manager === 'npm') return lifecycle === undefined ? null : { name: lifecycle, elsewhere, onlyIfPresent: false };
  return { name: lifecycle ?? verb, elsewhere, onlyIfPresent: true };
}

/** The package npm would use from a directory: the nearest package.json at or above it, inside the repository. */
function findPackage(cwd: string, repoRoot: string): { directory: string; scripts: Record<string, string> } | null {
  for (let directory = cwd; resolveRepoScopedPath(repoRoot, directory) !== null; directory = path.dirname(directory)) {
    const file = path.join(directory, 'package.json');
    if (!fs.existsSync(file)) continue;
    const scripts = parsePackageScripts(fs.readFileSync(file, 'utf8'));
    return scripts === null ? null : { directory, scripts };
  }
  return null;
}

/** Null for text that is no package.json, which npm would refuse too. */
function parsePackageScripts(text: string): Record<string, string> | null {
  try {
    return PackageJsonSchema.parse(parseJsonValueText(text)).scripts;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) return null;
    throw error;
  }
}

/** Collects what a command runs, following its directory changes and the package scripts it starts. */
class RunScriptCollector {
  private readonly repoRoot: string;
  /** Keyed by package directory and name, so the same name in two packages stays two scripts. */
  private readonly packageScripts = new Map<string, RunPackageScript>();
  /** Names whose package is not known. */
  private readonly unplacedScripts = new Set<string>();
  private readonly files = new Map<string, RunScript>();

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
  }

  collect(command: string, startCwd: string): void {
    let cwd: string | null = startCwd;
    for (const [token = '', ...args] of commandWords(command)) {
      const name = path.win32.basename(token).toLowerCase().replace(/\.(?:exe|cmd)$/u, '');
      if (RETURN_COMMANDS.has(name)) cwd = null;
      else if (LOCATION_COMMANDS.has(name)) cwd = this.follow(cwd, args);
      else {
        if (PACKAGE_MANAGERS.has(name)) this.addPackageScript(namedPackageScript(name, args), cwd);
        else if (name === 'node' && args[0] === '--run') this.addPackageScript(namedPackageScript('npm', ['run', ...args.slice(1)]), cwd);
        this.addFiles(token, name, args, cwd);
      }
    }
  }

  result(): RunScripts {
    return {
      packageScripts: [...this.packageScripts.values(), ...[...this.unplacedScripts].map((name) => ({ name, command: null }))],
      files: [...this.files.values()],
    };
  }

  private follow(cwd: string | null, args: readonly string[]): string | null {
    const target = args.find((arg) => !arg.startsWith('-'));
    return cwd === null || target === undefined || target.startsWith('$') ? null : resolveInside(this.repoRoot, cwd, target);
  }

  private addPackageScript(named: NamedPackageScript | null, cwd: string | null): void {
    if (named === null) return;
    const { name } = named;
    const owner = cwd === null || named.elsewhere ? null : findPackage(cwd, this.repoRoot);
    if (owner === null) {
      this.unplacedScripts.add(name);
      return;
    }
    if (named.onlyIfPresent && owner.scripts[name] === undefined) return;
    for (const step of [`pre${name}`, name, `post${name}`]) {
      const command = owner.scripts[step] ?? null;
      const key = `${owner.directory}:${step}`;
      if (this.packageScripts.has(key) || (command === null && step !== name)) continue;
      this.packageScripts.set(key, { name: step, command });
      if (command !== null) this.collect(command, owner.directory);
    }
  }

  /** Script files run directly or by their host: option values (`--import ./a.ts`), then the first operand. */
  private addFiles(head: string, host: string, args: readonly string[], cwd: string | null): void {
    if (cwd === null) return;
    if (!SCRIPT_HOSTS.has(host)) {
      this.addFile(head, cwd);
      return;
    }
    for (const [index, arg] of args.entries()) {
      if (NO_SCRIPT_OPTION.test(arg)) return;
      if (arg.startsWith('-')) continue;
      this.addFile(arg, cwd);
      if (!(args[index - 1] ?? '').startsWith('-')) return;
    }
  }

  private addFile(script: string, cwd: string): void {
    if (!SCRIPT_FILE.test(script)) return;
    const resolved = resolveRepoScopedPath(this.repoRoot, path.resolve(cwd, script));
    const stats = resolved === null ? undefined : fs.statSync(resolved.absolutePath, { throwIfNoEntry: false });
    if (resolved === null || stats?.isFile() !== true) return;
    const relativePath = resolved.relativePath.replace(/\\/gu, '/');
    this.files.set(resolved.absolutePath, { relativePath, absolutePath: resolved.absolutePath, sizeBytes: stats.size });
  }
}

/** The package scripts and repository files a command runs (`npm test`, `node probe.ts`, `./probe.sh`). */
export function findRunScripts(command: string, repoRoot: string, startCwd = repoRoot): RunScripts {
  const collector = new RunScriptCollector(repoRoot);
  collector.collect(command, startCwd);
  return collector.result();
}

/** Absolute paths in free text, such as a child's instruction, that lie outside the repository root. */
export function findPathsOutsideRepo(text: string, repoRoot: string): string[] {
  const named = [...text.matchAll(DRIVE_PATH)].map((match) => match[0].replace(/[.:]+$/u, ''));
  return [...new Set(named)].filter((candidate) => resolveInside(repoRoot, repoRoot, candidate) === null);
}

/** The agent asked a person to decide this `run` call, so its command skips the pre-approval refusals below. */
export function requiresManualReview(call: RepoNativeToolCall): boolean {
  return call.toolName === 'run' && call.args.escalate === true;
}

/** Check the actual working directory before reviewing any shell operations. */
export function findShellCommandProblem(call: RepoNativeToolCall, repoRoot: string): string | null {
  if (call.toolName !== 'run' && call.toolName !== 'run_check') return null;
  const cwd = call.args.cwd ?? '.';
  const directory = cwd === '.' ? repoRoot : resolveRepoScopedDirectory(repoRoot, cwd)?.absolutePath;
  if (directory === undefined) {
    return resolveRepoScopedPath(repoRoot, cwd) === null
      ? outsideRoot(cwd, repoRoot)
      : `cwd \`${cwd}\` must be an existing directory inside the repository root ${repoRoot}.`;
  }
  return findEscapingPath(call.args.command, directory, repoRoot)
    ?? findSiftKitInvocation(call.args.command)
    ?? findEscapeForm(call.args.command)
    ?? findNulRedirect(call.args.command)
    ?? findCutCheckOutput(call.args.command);
}
