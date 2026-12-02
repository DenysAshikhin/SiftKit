import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { CONTAINMENT_FAILED_EXIT_CODE } from '../../src/repo-search/engine/agent-command.ts';
import { AGENT_JOB_HELPER_PATH } from '../../src/repo-search/engine/agent-job-helper.ts';
import { agentProcessMarker, countMarkedProcesses, killMarkedProcesses } from '../helpers/agent-processes.ts';

function startHelper(args: string[]) {
  const child = spawn(AGENT_JOB_HELPER_PATH, args, { stdio: 'pipe', windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const result = new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode) => { resolve({ exitCode, stdout, stderr }); });
  });
  return { child, result };
}

function contained(args: string[], limits = ['--memory-gib', '1', '--processes', '8']) {
  return startHelper([...limits, '--', process.execPath, ...args]);
}

test('the helper runs a program with inherited stdio and keeps its exit code', async () => {
  assert.equal((await contained(['-e', 'process.exit(7)']).result).exitCode, 7);
  const echo = contained(['-e', "process.stdin.pipe(process.stdout); process.stderr.write('err')"]);
  echo.child.stdin.end('abc');
  const output = await echo.result;
  assert.deepEqual([output.exitCode, output.stdout, output.stderr], [0, 'abc', 'err']);
});

test('the helper refuses processes past its limit', async () => {
  const script = "const { spawn } = require('node:child_process'); for (let i = 0; i < 3; i += 1) {"
    + " try { spawn('ping', ['-n', '1', '127.0.0.1'], { stdio: 'ignore' }); } catch (error) { console.log('SPAWN_FAILED ' + error.message); } }";
  const output = await contained(['-e', script], ['--memory-gib', '1', '--processes', '2']).result;
  assert.match(output.stdout, /SPAWN_FAILED/u);
});

test('nothing the program started outlives the terminated helper', async (t) => {
  const marker = agentProcessMarker();
  t.after(() => { killMarkedProcesses(marker); });
  const script = `require('node:child_process').spawn('ping', ['-n', '120', '${marker}'], { stdio: 'ignore', detached: true }).unref(); console.log('ready'); setInterval(() => {}, 1000);`;
  const running = contained(['-e', script]);
  await Promise.race([once(running.child.stdout, 'data'), running.result]);
  assert.equal(countMarkedProcesses(marker), 1);
  running.child.kill();
  await running.result;
  await delay(1_000);
  assert.equal(countMarkedProcesses(marker), 0);
});

test('bad arguments run nothing and exit with the containment-failed code', async () => {
  const output = await startHelper(['--memory-gib', '1', '--processes', '8', process.execPath, '-e', 'console.log(1)']).result;
  assert.equal(output.exitCode, CONTAINMENT_FAILED_EXIT_CODE);
  assert.match(output.stderr, /could not be contained/u);
  assert.equal(output.stdout, '');
});
