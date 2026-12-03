import { ProcessTerminal, type Terminal } from '@earendil-works/pi-tui';

import { getStatusBackendUrl } from '../../config/status-backend.ts';
import { getErrorMessage } from '../../lib/errors.ts';
import { CLI_REASONING_EFFORT, InteractiveApp } from './app.ts';
import { buildStartDevLaunchSpec, ServerConnection, type PromptIo, type ServerLaunchSpec } from './server-launcher.ts';
import { SessionClient } from './session-client.ts';
import type { InteractiveInvocation } from './invocation.ts';
import { sessionsNewestFirst } from './slash-commands.ts';

const EXIT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const SIGNAL_EXIT_CODE = 130;

export type RunInteractiveOptions = {
  terminal: Terminal; prompt: PromptIo; launch: ServerLaunchSpec;
  baseUrl: string; cwd: string; continueSession: boolean; stderr: NodeJS.WritableStream;
};
type OpenedSession = { connection: ServerConnection; app: InteractiveApp };

async function chooseSession(client: SessionClient, cwd: string, continueSession: boolean) {
  if (continueSession) {
    const [newest] = sessionsNewestFirst(await client.listSessions(), cwd, false);
    if (newest !== undefined) return { session: await client.getSession(newest.id), notice: undefined, followActiveRun: true };
  }
  const session = await client.createSession(cwd, 'agent', CLI_REASONING_EFFORT);
  return { session, notice: continueSession ? 'No previous session here; started a new one.' : undefined, followActiveRun: false };
}

/** Connects to (or starts) the server and builds the app; null after a declined or failed start, reported on stderr. */
async function openInteractive(options: RunInteractiveOptions): Promise<OpenedSession | null> {
  let connection: ServerConnection | null = null;
  try {
    connection = await ServerConnection.open(options.launch, options.prompt);
    if (connection === null) return null;
    const client = new SessionClient(options.baseUrl);
    const { session, notice, followActiveRun } = await chooseSession(client, options.cwd, options.continueSession);
    const app = new InteractiveApp({
      terminal: options.terminal, client, cwd: options.cwd, ownership: connection.ownership, logPath: connection.logPath,
      session, notice, followActiveRun,
    });
    connection.on('exit', (code) => app.serverExited(code));
    return { connection, app };
  } catch (error) {
    await connection?.stop();
    options.stderr.write(`${getErrorMessage(error)}\n`);
    return null;
  }
}

/** Every exit path stops a server this session started. */
async function runOpened({ connection, app }: OpenedSession): Promise<number> {
  try {
    await app.run();
  } finally {
    await connection.stop();
  }
  return 0;
}

export async function runInteractive(options: RunInteractiveOptions): Promise<number> {
  const opened = await openInteractive(options);
  return opened === null ? 1 : await runOpened(opened);
}

/** An exit signal quits like `/quit`; one after any exit trigger kills an owned server and exits at once. */
export async function runInteractiveCli(
  invocation: InteractiveInvocation, stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream,
): Promise<number> {
  const opened = await openInteractive({
    terminal: new ProcessTerminal(), prompt: { input: stdin, output: stdout }, launch: buildStartDevLaunchSpec(),
    baseUrl: new URL(getStatusBackendUrl()).origin, cwd: process.cwd(), continueSession: invocation.continueSession, stderr,
  });
  if (opened === null) return 1;
  const onSignal = (): void => {
    if (!opened.app.quitting) {
      opened.app.quit();
      return;
    }
    void opened.connection.forceStop().finally(() => process.exit(SIGNAL_EXIT_CODE));
  };
  for (const signal of EXIT_SIGNALS) process.on(signal, onSignal);
  try {
    return await runOpened(opened);
  } finally {
    for (const signal of EXIT_SIGNALS) process.off(signal, onSignal);
  }
}
