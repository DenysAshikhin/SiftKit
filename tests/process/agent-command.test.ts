import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

import { CapturedCommand } from '../../src/lib/captured-command.ts';
import { spawnDirectCommand } from '../../src/lib/command-spawn.ts';
import { CONTAINMENT_FAILED_EXIT_CODE, runAgentCommand, startAgentCommand, startContainedCommand, type AgentJobLimits } from '../../src/repo-search/engine/agent-command.ts';
import { agentProcessMarker, countMarkedProcesses, killMarkedProcesses, leaveProcessesCommand } from '../helpers/agent-processes.ts';

const CWD = process.cwd();
const TIMEOUT_MS = 60_000;

function printBytes(bytes: number): string {
  return `node -e "const c = Buffer.alloc(65536, 97); let n = ${bytes}; const next = () => { while (n > 0) { const k = Math.min(n, c.length); n -= k; if (!process.stdout.write(c.subarray(0, k))) { process.stdout.once('drain', next); return; } } }; next();"`;
}

function runLimited(limits: AgentJobLimits, command: string) {
  return startContainedCommand(command, limits, { cwd: CWD, timeoutMs: TIMEOUT_MS }).result;
}

test('a contained command keeps exit codes, output, grammar and encoding', async () => {
  const run = (command: string) => runAgentCommand(command, { cwd: CWD, timeoutMs: TIMEOUT_MS });
  const ok = await run('echo 42');
  assert.deepEqual([ok.exitCode, ok.stdout, ok.timedOut, ok.pipesClosed], [0, '42\n', false, true]);
  assert.equal((await run('exit 3')).exitCode, 3);
  assert.equal((await run('node -e "process.exit(7)"')).exitCode, 7);
  assert.equal((await run("printf 'a\\nb\\n' | tr a-z A-Z")).stdout, 'A\nB\n');
  assert.equal((await run('node -e "console.log(\'\\u2139 caf\\u00e9\')"')).stdout, 'ℹ café\n');
});

test('a command gets its env and stdin, but not its own source', async () => {
  const run = (command: string, env: Record<string, string>, stdinData?: string) => runAgentCommand(command, { cwd: CWD, timeoutMs: TIMEOUT_MS, env, stdinData });
  assert.equal((await run('echo "$FOO"; cat', { FOO: 'bar' }, 'in')).stdout, 'bar\nin');
  assert.equal((await run('echo "${SIFTKIT_AGENT_COMMAND:-unset}"', {})).stdout, 'unset\n');
});

for (const ending of ['normal exit', 'timeout', 'abort', 'terminate'] as const) {
  test(`nothing a command started outlives it: ${ending}`, async (t) => {
    const marker = agentProcessMarker();
    t.after(() => { killMarkedProcesses(marker); });
    const abort = new AbortController();
    const running = startAgentCommand(`${leaveProcessesCommand(marker)}; echo ready; ${ending === 'normal exit' ? 'sleep 2' : 'sleep 120'}`, {
      cwd: CWD, abortSignal: abort.signal, timeoutMs: ending === 'timeout' ? 8_000 : TIMEOUT_MS,
    });
    while (countMarkedProcesses(marker) < 2) await delay(100);
    if (ending === 'abort') abort.abort(new Error('stopped'));
    if (ending === 'terminate') running.terminate();
    const result = await running.result;
    assert.equal(result.timedOut, ending === 'timeout');
    assert.equal(result.exitCode === 124, ending === 'timeout');
    await delay(500);
    assert.equal(countMarkedProcesses(marker), 0);
  });
}

test('nothing a command started outlives a server that is force-killed', async (t) => {
  const marker = agentProcessMarker();
  t.after(() => { killMarkedProcesses(marker); });
  const server = spawn(process.execPath, [path.resolve('tests/helpers/agent-command-host.ts'), `${leaveProcessesCommand(marker)}; sleep 120`], { stdio: 'ignore' });
  while (countMarkedProcesses(marker) < 2) await delay(100);
  server.kill('SIGKILL');
  await delay(1_500);
  assert.equal(countMarkedProcesses(marker), 0);
});

test('a command that cannot be contained does not run', async () => {
  // Bad limits are refused; a job with room only for the helper refuses to start bash.
  const cases = [
    [{ memoryGib: 0, processes: 0 }, /could not be contained/u],
    [{ memoryGib: 1, processes: 1 }, /could not be contained\. could not start /u],
  ] as const;
  for (const [limits, reason] of cases) {
    const result = await runLimited(limits, 'echo SHOULD_NOT_RUN');
    assert.equal(result.exitCode, CONTAINMENT_FAILED_EXIT_CODE);
    assert.match(result.output, reason);
    assert.doesNotMatch(result.output, /SHOULD_NOT_RUN/u);
  }
});

test('a command longer than the environment allows is refused before it starts', async () => {
  await assert.rejects(runAgentCommand(`echo ${'x'.repeat(32_763)}`, { cwd: CWD, timeoutMs: TIMEOUT_MS }), /longer than 32767/u);
  const longest = await runAgentCommand(`echo ${'x'.repeat(32_762)}`, { cwd: CWD, timeoutMs: TIMEOUT_MS });
  assert.equal(longest.output.trim(), 'x'.repeat(32_762));
});

test('600 MB of output keeps its window and leaves this process small', async () => {
  const before = process.memoryUsage().rss;
  const result = await runAgentCommand(`echo first; ${printBytes(600 * 1024 * 1024)}`, { cwd: CWD, timeoutMs: TIMEOUT_MS });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^first\n/u);
  assert.match(result.stdout, /\[\d+ bytes of output dropped here/u);
  assert.ok(result.stdout.length < 9 * 1024 * 1024, String(result.stdout.length));
  const grew = (process.memoryUsage().rss - before) / 1024 / 1024;
  assert.ok(grew < 150, `grew ${Math.round(grew)} MiB`);
});

test('a parsed command past its limit fails without a partial result', async () => {
  const script = 'process.stdout.write(Buffer.alloc(2000, 97))';
  const start = (bytes: number) => new CapturedCommand(process.execPath, ['-e', script], { outputPolicy: { kind: 'limit', bytes }, termination: 'tree' });
  assert.equal((await start(2000).result).stdout.length, 2000);
  await assert.rejects(start(1999).result, /passed 1999 bytes/u);
  assert.equal((await spawnDirectCommand(process.execPath, ['-e', script])).stdout.length, 2000);
});

test('the job refuses memory and processes past its limits', async () => {
  // The helper and Git Bash's launcher and shell take three slots, leaving room for one command at a time.
  const limits = { memoryGib: 1, processes: 5 };
  const memory = await runLimited(limits, 'node -e "const held = []; for (let i = 0; i < 2; i += 1) held.push(Buffer.alloc(1024 ** 3, 1)); console.log(\'ALLOCATED\')"');
  assert.notEqual(memory.exitCode, 0);
  assert.doesNotMatch(memory.output, /ALLOCATED/u);
  const one = await runLimited(limits, 'ping -n 1 127.0.0.1 >/dev/null && echo ONE');
  assert.deepEqual([one.exitCode, one.stdout], [0, 'ONE\n']);
  const six = await runLimited(limits, 'for i in 1 2 3 4 5 6; do ping -n 3 127.0.0.1 >/dev/null & done; wait');
  assert.match(six.stderr, /Input\/output error/u);
});

test('a process outside the job that holds the pipes cannot keep a command open', async () => {
  const command = new CapturedCommand(process.execPath, ['-e',
    "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit', detached: true }).unref(); process.exit(0)"],
  { outputPolicy: { kind: 'limit', bytes: 1000 }, termination: 'process' });
  const startedAt = Date.now();
  const result = await command.result;
  assert.deepEqual([result.exitCode, result.pipesClosed], [0, false]);
  assert.ok(Date.now() - startedAt < 6_000);
});
