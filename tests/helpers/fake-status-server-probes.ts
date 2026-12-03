import { once } from 'node:events';
import { connect } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { ServerLaunchSpec } from '../../src/cli/interactive/server-launcher.ts';
import { createManagedTempDir } from './temp-dirs.ts';

export const FAKE_STATUS_SERVER = path.join(import.meta.dirname, '..', 'fixtures', 'interactive', 'fake-status-server.ts');
const HEALTH_TIMEOUT_MS = 10_000;

/** Launches the fake status server with `args` instead of start-dev; it answers `/health` on `port`. */
export function buildFakeServerSpec(port: number, args: string[]): ServerLaunchSpec {
  return {
    entry: FAKE_STATUS_SERVER,
    args,
    cwd: process.cwd(),
    logDir: createManagedTempDir('siftkit-launcher-'),
    healthUrl: `http://127.0.0.1:${port}/health`,
    readyTimeoutMs: HEALTH_TIMEOUT_MS,
  };
}

export async function isHealthy(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    return response.ok;
  } catch {
    return false;
  }
}

export async function isListening(port: number): Promise<boolean> {
  const socket = connect(port, '127.0.0.1');
  try {
    await once(socket, 'connect');
    return true;
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
}

export async function waitUntilHealthy(port: number): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (!(await isHealthy(port))) {
    if (Date.now() >= deadline) throw new Error(`Fixture on port ${port} never became healthy.`);
    await delay(50);
  }
}
