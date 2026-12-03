import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { getRuntimePaths } from '../../config/paths.ts';
import { getStatusServerHealthUrl, HealthResponseSchema } from '../../config/status-backend.ts';
import { stopChildProcessTree, stopStatusChild } from '../../lib/child-process-stop.ts';
import { httpClient } from '../../lib/http-client.ts';

const PROBE_TIMEOUT_MS = 2_000;
const READY_POLL_MS = 250;
const READY_TIMEOUT_MS = 120_000;
const LOG_TAIL_LINES = 20;

export type ServerLaunchSpec = {
  entry: string; args: string[]; cwd: string;
  logDir: string; healthUrl: string; readyTimeoutMs: number;
};
export type PromptIo = { input: NodeJS.ReadableStream; output: NodeJS.WritableStream };
export type ServerOwnership = 'owned' | 'attached';

/** The SiftKit checkout this CLI runs from. */
export const PACKAGE_ROOT = resolve(import.meta.dirname, '..', '..', '..');

export function buildStartDevLaunchSpec(): ServerLaunchSpec {
  return {
    entry: join(PACKAGE_ROOT, 'scripts', 'start-dev.ts'),
    args: ['--stable'],
    cwd: PACKAGE_ROOT,
    logDir: getRuntimePaths().Logs,
    healthUrl: getStatusServerHealthUrl(),
    readyTimeoutMs: READY_TIMEOUT_MS,
  };
}

async function isServerHealthy(healthUrl: string): Promise<boolean> {
  try {
    const response = await httpClient.requestJson({ url: healthUrl, method: 'GET', timeoutMs: PROBE_TIMEOUT_MS }, HealthResponseSchema);
    return response.ok === true;
  } catch {
    return false;
  }
}

async function confirmStart(io: PromptIo): Promise<boolean> {
  const prompt = createInterface({ input: io.input, output: io.output, terminal: false });
  try {
    const answer = (await prompt.question('SiftKit server is not running. Start it? [Y/n] ')).trim().toLowerCase();
    return answer === '' || answer === 'y' || answer === 'yes';
  } finally {
    prompt.close();
  }
}

function readLogTail(logPath: string): string {
  return readFileSync(logPath, 'utf8').trimEnd().split(/\r?\n/u).slice(-LOG_TAIL_LINES).join('\n');
}

/** The status server the CLI talks to; `exit` fires only when an owned server dies unasked. */
export class ServerConnection extends EventEmitter<{ exit: [code: number | null] }> {
  readonly ownership: ServerOwnership;
  readonly logPath: string | null;
  private readonly child: ChildProcess | null;
  /** Progress lines go to the prompt output, like the start prompt itself. */
  private readonly output: NodeJS.WritableStream;
  private stopRequested = false;
  private stopping: Promise<void> | null = null;

  private constructor(child: ChildProcess | null, logPath: string | null, output: NodeJS.WritableStream) {
    super();
    this.child = child;
    this.logPath = logPath;
    this.output = output;
    this.ownership = child ? 'owned' : 'attached';
    child?.once('exit', (code) => {
      if (!this.stopRequested) this.emit('exit', code);
    });
    // Logged, not printed: the TUI may own the screen. A failed spawn has no pid, so `isRunning` ends the wait and the log tail shows it.
    if (child && logPath) child.on('error', (error) => { appendFileSync(logPath, `SiftKit server process error: ${error.message}\n`); });
  }

  /** Attaches to a healthy server, or asks to start one; null when the user declines. */
  static async open(spec: ServerLaunchSpec, io: PromptIo): Promise<ServerConnection | null> {
    if (await isServerHealthy(spec.healthUrl)) return new ServerConnection(null, null, io.output);
    if (!(await confirmStart(io))) {
      io.output.write('SiftKit server not started.\n');
      return null;
    }
    mkdirSync(spec.logDir, { recursive: true });
    const logPath = join(spec.logDir, `cli-server-${new Date().toISOString().replace(/[:.]/gu, '-')}.log`);
    const logFd = openSync(logPath, 'a');
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [spec.entry, ...spec.args], {
        cwd: spec.cwd,
        stdio: ['ignore', logFd, logFd, 'ipc'],
        windowsHide: true,
      });
    } finally {
      closeSync(logFd);
    }
    const connection = new ServerConnection(child, logPath, io.output);
    // Settles after the spawn outcome is known, so a spawn error is already in the log before any tail is read.
    await new Promise<void>((settle) => { child.once('spawn', () => settle()); child.once('error', () => settle()); });
    io.output.write('Starting SiftKit server…\n');
    if (await connection.waitUntilHealthy(spec)) return connection;
    await connection.forceStop();
    io.output.write(`SiftKit server failed to start. Log: ${logPath}\n${readLogTail(logPath)}\n`);
    throw new Error('SiftKit server failed to start.');
  }

  /** Owned: graceful IPC shutdown with the tree-kill fallback. Attached: no-op. Idempotent. */
  stop(): Promise<void> {
    this.stopping ??= this.child ? this.stopOwned(this.child) : Promise.resolve();
    return this.stopping;
  }

  /** Owned: tree-kills the server at once and waits for its exit. */
  async forceStop(): Promise<void> {
    const child = this.child;
    if (!child || !this.isRunning()) return;
    this.stopRequested = true;
    const exited = once(child, 'exit');
    if (await stopChildProcessTree(child)) await exited;
  }

  private async stopOwned(child: ChildProcess): Promise<void> {
    this.stopRequested = true;
    if (!this.isRunning()) return;
    this.output.write('Stopping SiftKit server…\n');
    await stopStatusChild(child, 'SIGTERM');
  }

  private isRunning(): boolean {
    return this.child?.pid !== undefined && this.child.exitCode === null && this.child.signalCode === null;
  }

  private async waitUntilHealthy(spec: ServerLaunchSpec): Promise<boolean> {
    const deadline = Date.now() + spec.readyTimeoutMs;
    while (this.isRunning() && Date.now() < deadline) {
      if (await isServerHealthy(spec.healthUrl)) return true;
      await delay(READY_POLL_MS);
    }
    return false;
  }
}
