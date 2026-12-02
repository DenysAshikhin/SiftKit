/**
 * Every shell command an agent starts: Git Bash runs it inside the job helper's Windows job object,
 * so the kernel ends whatever is left when the helper ends.
 */
import { serverLogger } from '../../status-server/server-logger.ts';
import type { OutputPolicy } from '../../lib/bounded-output.ts';
import { CapturedCommand, toStringRecord, type CapturedCommandResult } from '../../lib/captured-command.ts';
import { AGENT_JOB_HELPER_PATH } from './agent-job-helper.ts';
import { resolveGitBash } from './git-bash.ts';

/** What a command and its descendants may hold together: committed memory, and live processes with the helper itself. */
export type AgentJobLimits = { memoryGib: number; processes: number };
const AGENT_JOB_LIMITS: AgentJobLimits = { memoryGib: 16, processes: 128 };
/** The helper could not contain the command, so it never ran. */
export const CONTAINMENT_FAILED_EXIT_CODE = 125;
/** Kept of each output stream; the middle of a longer one is dropped. */
const AGENT_OUTPUT: OutputPolicy = { kind: 'window', headBytes: 2 * 1024 * 1024, tailBytes: 6 * 1024 * 1024 };
/** The longest value Windows allows one environment variable. */
const MAX_COMMAND_LENGTH = 32_767;
// The command arrives through the environment, avoiding Windows argv quoting and MSYS globbing.
const BASH_RUNNER = 'c=$SIFTKIT_AGENT_COMMAND; unset SIFTKIT_AGENT_COMMAND; eval "$c"';

export type AgentCommandOptions = {
  cwd: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  /** Merged over the inherited environment. */
  env?: Record<string, string>;
  stdinData?: string;
};

/** Runs a command in Git Bash inside a job with these limits; agent commands use `startAgentCommand`. */
export function startContainedCommand(command: string, limits: AgentJobLimits, options: AgentCommandOptions): CapturedCommand {
  if (process.platform !== 'win32') throw new Error('Agent commands run only on Windows.');
  if (command.length > MAX_COMMAND_LENGTH) throw new Error(`Agent command is longer than ${MAX_COMMAND_LENGTH} characters.`);
  const { env, ...captured } = options;
  const args = ['--memory-gib', String(limits.memoryGib), '--processes', String(limits.processes), '--',
    resolveGitBash(), '--noprofile', '--norc', '-c', BASH_RUNNER];
  return new CapturedCommand(AGENT_JOB_HELPER_PATH, args, {
    ...captured, outputPolicy: AGENT_OUTPUT, termination: 'process',
    env: { ...toStringRecord(process.env), ...env, SIFTKIT_AGENT_COMMAND: command },
  });
}

export function startAgentCommand(command: string, options: AgentCommandOptions): CapturedCommand {
  const running = startContainedCommand(command, AGENT_JOB_LIMITS, options);
  void running.result.then((result) => {
    if (result.pipesClosed) return;
    serverLogger.emitBody('agent', String(running.pid ?? 'unknown'), {
      event: 'agent_command_pipes_open', severity: 'warning',
      fields: 'a process outside the command\'s job still held its output pipes after it ended',
    });
  }, () => undefined);
  return running;
}

const PIPES_OPEN_WARNING = 'Warning: something this command started outside its job is still running and may have kept output.';

export async function runAgentCommand(command: string, options: AgentCommandOptions): Promise<CapturedCommandResult> {
  const result = await startAgentCommand(command, options).result;
  return { ...result, output: reportedOutput(result) };
}

/** A command's output, saying so when something it started may have kept the rest. */
export function reportedOutput(result: CapturedCommandResult): string {
  return result.pipesClosed ? result.output : `${result.output}\n\n${PIPES_OPEN_WARNING}`.trim();
}
