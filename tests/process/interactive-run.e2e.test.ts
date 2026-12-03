import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { CLI_REASONING_EFFORT } from '../../src/cli/interactive/app.ts';
import { runInteractive } from '../../src/cli/interactive/run-interactive.ts';
import type { ServerLaunchSpec } from '../../src/cli/interactive/server-launcher.ts';
import { SessionClient } from '../../src/cli/interactive/session-client.ts';
import { makeCaptureStream } from '../_test-helpers.ts';
import { buildFakeServerSpec, FAKE_STATUS_SERVER, isHealthy, isListening, waitUntilHealthy } from '../helpers/fake-status-server-probes.ts';
import { FakeTuiTerminal, KEYS } from '../helpers/fake-tui-terminal.ts';
import { startHarness } from '../helpers/streamed-op-harness.ts';
import { acquireChildPortLease } from '../helpers/test-endpoints.ts';

const OPEN_TIMEOUT_MS = 15_000;

/** A port for the fake status server (lifecycle), released when the test ends. */
async function leasePort(name: string, t: TestContext): Promise<number> {
  const lease = await acquireChildPortLease(name);
  t.after(() => lease.release());
  return lease.port;
}

/** A fake status server already running before the session opens; killed when the test ends. */
async function startRunningServer(port: number, t: TestContext): Promise<void> {
  const fixture = spawn(process.execPath, [FAKE_STATUS_SERVER, String(port)], { stdio: 'ignore', windowsHide: true });
  const fixtureExit = once(fixture, 'exit');
  t.after(async () => {
    fixture.kill();
    await fixtureExit;
  });
  await waitUntilHealthy(port);
}

/** The session API; `cwd` is the harness temp repo, resolved after it is entered. */
async function openSessionServer(prefix: string, t: TestContext) {
  const harness = await startHarness(prefix, t);
  return { baseUrl: harness.baseUrl, cwd: process.cwd(), client: new SessionClient(harness.baseUrl) };
}

/** The pid an owned fake server logged, or null before it started. */
function ownedServerPid(launch: ServerLaunchSpec): number | null {
  const [logName] = existsSync(launch.logDir) ? readdirSync(launch.logDir) : [];
  const match = logName === undefined ? null : /pid=(\d+)/u.exec(readFileSync(join(launch.logDir, logName), 'utf8'));
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** `launch` stands in for start-dev; `server` serves the sessions; `answer` replies to the start prompt. */
function startInteractive(
  t: TestContext, server: { baseUrl: string; cwd: string }, launch: ServerLaunchSpec, answer: string, continueSession = false,
) {
  const terminal = new FakeTuiTerminal();
  const stderr = makeCaptureStream();
  const output = makeCaptureStream();
  const exit = runInteractive({
    terminal, prompt: { input: Readable.from([answer]), output: output.stream }, launch,
    baseUrl: server.baseUrl, cwd: server.cwd, continueSession, stderr: stderr.stream,
  });
  // A failed test leaves the session open; killing its owned server lets the test process exit.
  t.after(() => {
    const pid = ownedServerPid(launch);
    try {
      if (pid !== null) process.kill(pid);
    } catch {
      // Already stopped.
    }
  });
  return { terminal, stderr, output, exit };
}

async function waitForHeader(terminal: FakeTuiTerminal, title = ''): Promise<void> {
  await terminal.waitFor(`SiftKit · ${title}`, 0, OPEN_TIMEOUT_MS);
}

function quit(terminal: FakeTuiTerminal): void {
  terminal.type('/quit');
  terminal.press(KEYS.enter);
}

test('an accepted start owns the server and /quit stops it', { timeout: 60_000 }, async (t) => {
  const port = await leasePort('interactive-run-owned', t);
  const server = await openSessionServer('siftkit-interactive-run-owned-', t);
  const launch = buildFakeServerSpec(port, [String(port)]);
  const { terminal, output, exit } = startInteractive(t, server, launch, '\n');

  await waitForHeader(terminal);
  assert.equal(await isHealthy(port), true);
  assert.doesNotMatch(output.read(), /Stopping/u);
  quit(terminal);
  assert.equal(await exit, 0);
  assert.match(output.read(), /Stopping SiftKit server…/u);
  const [logName = ''] = readdirSync(launch.logDir);
  assert.match(readFileSync(join(launch.logDir, logName), 'utf8'), /shutdown-received/u);
  assert.equal(await isListening(port), false, 'the owned server port is closed');
});

test('a running server is attached and left running after /quit', { timeout: 60_000 }, async (t) => {
  const port = await leasePort('interactive-run-attached', t);
  await startRunningServer(port, t);
  const server = await openSessionServer('siftkit-interactive-run-attached-', t);
  const { terminal, exit } = startInteractive(t, server, buildFakeServerSpec(port, []), '');

  await waitForHeader(terminal);
  quit(terminal);
  assert.equal(await exit, 0);
  assert.equal(await isHealthy(port), true, 'an attached server keeps running');
});

test('a declined or failed start exits 1 without starting the terminal', { timeout: 60_000 }, async (t) => {
  const port = await leasePort('interactive-run-declined', t);
  const server = await openSessionServer('siftkit-interactive-run-declined-', t);

  const declined = startInteractive(t, server, buildFakeServerSpec(port, [String(port)]), 'n\n');
  assert.equal(await declined.exit, 1);
  assert.equal(declined.terminal.started, false);
  assert.equal(await isListening(port), false);

  const crashed = startInteractive(t, server, buildFakeServerSpec(port, ['crash']), 'y\n');
  assert.equal(await crashed.exit, 1);
  assert.equal(crashed.terminal.started, false);
  assert.match(crashed.stderr.read(), /SiftKit server failed to start\./u);
});

test('-c resumes the newest session of the cwd, or starts one with a notice', { timeout: 60_000 }, async (t) => {
  const port = await leasePort('interactive-run-continue', t);
  await startRunningServer(port, t);
  const server = await openSessionServer('siftkit-interactive-run-continue-', t);
  const launch = buildFakeServerSpec(port, []);

  const fresh = startInteractive(t, server, launch, '', true);
  await fresh.terminal.waitFor('No previous session here; started a new one.', 0, OPEN_TIMEOUT_MS);
  quit(fresh.terminal);
  assert.equal(await fresh.exit, 0);

  const seeds = [
    { repoRoot: server.cwd, title: 'Older here' },
    { repoRoot: server.cwd, title: 'Newest here' },
    { repoRoot: join(server.cwd, 'elsewhere'), title: 'Newest elsewhere' },
  ];
  for (const { repoRoot, title } of seeds) {
    const created = await server.client.createSession(repoRoot, 'agent', CLI_REASONING_EFFORT);
    await delay(20);
    await server.client.updateSession(created.session.id, { title });
  }
  const resumed = startInteractive(t, server, launch, '', true);
  await waitForHeader(resumed.terminal, 'Newest here');
  quit(resumed.terminal);
  assert.equal(await resumed.exit, 0);
  for (const absent of ['Older here', 'Newest elsewhere', 'No previous session here']) {
    assert.ok(!resumed.terminal.text().includes(absent), absent);
  }
});

test('an owned server dying mid-session is reported and refuses sends', { timeout: 60_000 }, async (t) => {
  const port = await leasePort('interactive-run-killed', t);
  const server = await openSessionServer('siftkit-interactive-run-killed-', t);
  const launch = buildFakeServerSpec(port, [String(port)]);
  const { terminal, exit } = startInteractive(t, server, launch, 'y\n');

  await waitForHeader(terminal);
  const pid = ownedServerPid(launch);
  assert.ok(pid !== null);
  process.kill(pid);
  await terminal.waitFor('SiftKit server exited', 0, OPEN_TIMEOUT_MS);
  terminal.type('hello');
  terminal.press(KEYS.enter);
  await terminal.waitFor('SiftKit server is not running');
  terminal.press(KEYS.ctrlC);
  quit(terminal);
  assert.equal(await exit, 0);
});
