import type { ChildProcess } from 'node:child_process';

import { raiseProcessTreePriority } from '../src/lib/process-priority.ts';
import { ShutdownMessageSchema } from '../src/status-server/shutdown-message.ts';

export type ShutdownSignal = 'SIGINT' | 'SIGTERM';
export interface ShutdownHandler { shutdown(signal: ShutdownSignal): Promise<void> }

/** Stops gracefully on signals, an IPC shutdown message, or the parent's IPC channel closing. */
export function bindShutdownTriggers(source: NodeJS.EventEmitter, handler: ShutdownHandler): void {
  source.on('SIGINT', () => { void handler.shutdown('SIGINT'); });
  for (const event of ['SIGTERM', 'SIGHUP', 'disconnect']) {
    source.on(event, () => { void handler.shutdown('SIGTERM'); });
  }
  source.on('message', (message) => {
    if (ShutdownMessageSchema.safeParse(message).success) void handler.shutdown('SIGTERM');
  });
}

/** Raises a started child and the processes it started so far to High, reporting what it could not raise. */
export async function raiseChildTreePriority(child: ChildProcess, name: string): Promise<void> {
  if (child.pid === undefined) return;
  const problem = await raiseProcessTreePriority(child.pid);
  if (problem !== null) process.stderr.write(`[start-dev] ${name}: ${problem}\n`);
}
