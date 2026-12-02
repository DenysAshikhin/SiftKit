/**
 * Shared helpers for spawning PowerShell processes.  All invocations use
 * `-NoProfile -ExecutionPolicy Bypass` to avoid user-profile interference
 * and permit unsigned scripts.
 */

import { spawnSync, type StdioOptions, type SpawnSyncReturns } from 'node:child_process';

import { PARSED_OUTPUT } from './bounded-output.ts';
import { CapturedCommand, toStringRecord, type CapturedCommandResult } from './captured-command.ts';

export const POWERSHELL_EXECUTABLE = 'powershell.exe';
export const POWERSHELL_BASE_ARGS = ['-NoProfile', '-ExecutionPolicy', 'Bypass'] as const;

/** Sets native stdout decoding, native stdin encoding, and shim stdin decoding to UTF-8 before the script runs. */
const POWERSHELL_UTF8_PRELUDE =
  '[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false); ';

function buildPowerShellInvocation(command: string, pipeStdin: boolean): string {
  const commandWithExitGuard = `${command}\nif (-not $?) { exit 1 }`;
  const escapedCommand = commandWithExitGuard.replaceAll("'", "''");
  const invokeCommand = `& ([ScriptBlock]::Create('${escapedCommand}'))`;
  return pipeStdin
    ? `${POWERSHELL_UTF8_PRELUDE}[Console]::In.ReadToEnd() | ${invokeCommand}`
    : `${POWERSHELL_UTF8_PRELUDE}${invokeCommand}`;
}

// ---------------------------------------------------------------------------
// Synchronous
// ---------------------------------------------------------------------------

export type PowerShellSyncOptions = {
  cwd?: string;
  encoding?: BufferEncoding;
  stdio?: StdioOptions;
  windowsHide?: boolean;
};

export function spawnPowerShellSync(
  command: string,
  options: PowerShellSyncOptions = {},
): SpawnSyncReturns<string> {
  return spawnSync(
    POWERSHELL_EXECUTABLE,
    [...POWERSHELL_BASE_ARGS, '-Command', buildPowerShellInvocation(command, false)],
    {
      cwd: options.cwd,
      encoding: options.encoding ?? 'utf8',
      stdio: options.stdio,
      windowsHide: options.windowsHide ?? true,
    },
  );
}

// ---------------------------------------------------------------------------
// Asynchronous (captures stdout + stderr)
// ---------------------------------------------------------------------------

export type PowerShellAsyncResult = CapturedCommandResult;

export type PowerShellAsyncOptions = {
  cwd?: string;
  windowsHide?: boolean;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  /** Merged over the inherited environment, unlike `spawnDirectCommand`'s full replacement. */
  env?: Record<string, string>;
  /** Written to the child's stdin and closed; keeps payloads off the command line. */
  stdinData?: string;
};

export function spawnPowerShellAsync(
  command: string,
  options: PowerShellAsyncOptions = {},
): Promise<PowerShellAsyncResult> {
  const { env, ...captured } = options;
  return new CapturedCommand(
    POWERSHELL_EXECUTABLE,
    [...POWERSHELL_BASE_ARGS, '-Command', buildPowerShellInvocation(command, options.stdinData !== undefined)],
    { ...captured, outputPolicy: PARSED_OUTPUT, termination: 'tree', env: env ? { ...toStringRecord(process.env), ...env } : undefined },
  ).result;
}
