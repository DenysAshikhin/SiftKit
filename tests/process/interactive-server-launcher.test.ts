import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { ServerConnection, type PromptIo } from '../../src/cli/interactive/server-launcher.ts';
import {
  buildFakeServerSpec, FAKE_STATUS_SERVER, isHealthy, isListening, waitUntilHealthy,
} from '../helpers/fake-status-server-probes.ts';
import { acquireChildPortLease } from '../helpers/test-endpoints.ts';

/** Prompt streams whose output is captured; `answer` is what the user types. */
function createPromptIo(answer: string): PromptIo & { written: () => string } {
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk: Buffer) => { written += chunk.toString('utf8'); });
  return { input: Readable.from([answer]), output, written: () => written };
}

test('an already running server is attached without prompting and left running by stop', async () => {
  const lease = await acquireChildPortLease('interactive-launcher-attached');
  const fixture = spawn(process.execPath, [FAKE_STATUS_SERVER, String(lease.port)], { stdio: 'ignore', windowsHide: true });
  const fixtureExit = once(fixture, 'exit');
  try {
    await waitUntilHealthy(lease.port);
    let reads = 0;
    const output = new PassThrough();
    const input = new Readable({ read() { reads += 1; this.push(null); } });
    const connection = await ServerConnection.open(buildFakeServerSpec(lease.port, []), { input, output });
    assert.ok(connection);
    try {
      assert.equal(connection.ownership, 'attached');
      assert.equal(connection.logPath, null);
      assert.equal(reads, 0, 'the prompt input is never read');
      assert.equal(output.read(), null, 'nothing is written');
    } finally {
      await connection.stop();
    }
    assert.equal(await isHealthy(lease.port), true, 'an attached server keeps running');
  } finally {
    fixture.kill();
    await fixtureExit;
    await lease.release();
  }
});

test('declining the prompt returns null and starts nothing', async () => {
  const lease = await acquireChildPortLease('interactive-launcher-declined');
  try {
    const io = createPromptIo('n\n');
    const connection = await ServerConnection.open(buildFakeServerSpec(lease.port, [String(lease.port)]), io);
    assert.equal(connection, null);
    assert.match(io.written(), /Start it\? \[Y\/n\]/u);
    assert.match(io.written(), /SiftKit server not started\./u);
    assert.equal(await isListening(lease.port), false);
  } finally {
    await lease.release();
  }
});

test('accepting the prompt starts an owned server that stop shuts down gracefully', async () => {
  const lease = await acquireChildPortLease('interactive-launcher-owned');
  try {
    const io = createPromptIo('\n');
    const connection = await ServerConnection.open(buildFakeServerSpec(lease.port, [String(lease.port), '300']), io);
    assert.ok(connection);
    try {
      assert.equal(connection.ownership, 'owned');
      assert.equal(await isHealthy(lease.port), true);
      assert.match(io.written(), /Starting SiftKit server…/u);
      assert.doesNotMatch(io.written(), /Stopping/u);
    } finally {
      await connection.stop();
    }
    await connection.stop();
    assert.equal(io.written().match(/Stopping SiftKit server…/gu)?.length, 1, 'a repeated stop reports once');
    assert.equal(await isListening(lease.port), false, 'the port is closed');
    assert.ok(connection.logPath);
    assert.match(readFileSync(connection.logPath, 'utf8'), /shutdown-received/u);
  } finally {
    await lease.release();
  }
});

test('a server that crashes on start rejects and names its log', async () => {
  const lease = await acquireChildPortLease('interactive-launcher-crash');
  try {
    const io = createPromptIo('y\n');
    await assert.rejects(ServerConnection.open(buildFakeServerSpec(lease.port, ['crash']), io), /SiftKit server failed to start\./u);
    assert.match(io.written(), /Log: /u);
  } finally {
    await lease.release();
  }
});

test('a server that cannot be spawned fails the start at once and reports why', async () => {
  const lease = await acquireChildPortLease('interactive-launcher-spawn-error');
  try {
    const io = createPromptIo('y\n');
    const fake = buildFakeServerSpec(lease.port, [String(lease.port)]);
    const spec = { ...fake, cwd: join(fake.logDir, 'missing-cwd'), readyTimeoutMs: 60_000 };
    const started = Date.now();
    await assert.rejects(ServerConnection.open(spec, io), /SiftKit server failed to start\./u);
    assert.ok(Date.now() - started < 10_000, 'the start fails without waiting for the deadline');
    await delay(50);
    assert.match(io.written(), /SiftKit server process error: .*ENOENT/u);
  } finally {
    await lease.release();
  }
});

test('an owned server killed externally emits exit once', async () => {
  const lease = await acquireChildPortLease('interactive-launcher-killed');
  try {
    const connection = await ServerConnection.open(buildFakeServerSpec(lease.port, [String(lease.port)]), createPromptIo('yes\n'));
    assert.ok(connection);
    try {
      assert.ok(connection.logPath);
      const pid = Number(/pid=(\d+)/u.exec(readFileSync(connection.logPath, 'utf8'))?.[1]);
      let exits = 0;
      const exited = once(connection, 'exit');
      connection.on('exit', () => { exits += 1; });
      process.kill(pid);
      await exited;
      await delay(100);
      assert.equal(exits, 1);
    } finally {
      await connection.forceStop();
    }
  } finally {
    await lease.release();
  }
});
