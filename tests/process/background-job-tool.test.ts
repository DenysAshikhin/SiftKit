import { IsolatedRuntime } from '../helpers/isolated-runtime.ts';
import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { executeRepoSearchRequest } from '../../src/repo-search/execute.ts';
import { buildRepoToolRequestedCommand } from '../../src/repo-search/engine/repo-tools.ts';
import type { RepoSearchMockCommandResult } from '../../src/repo-search/types.ts';
import { INTERACTIVE_REPO_TOOL_NAMES } from '../../src/planner-protocol/repo-search.ts';
import type { MockPlannerResponseInput } from '../../src/planner-protocol/mock-response.ts';
import { BackgroundJobs, BackgroundJobSlots, type StartJobInput } from '../../src/repo-search/engine/background-jobs.ts';
import type { SubmissionGate } from '../../src/repo-search/engine/submission-gate.ts';
import { mockSiftConfig } from '../helpers/mock-config.ts';
import { DEAD_BASE_URL, DeadEndpointEnv } from '../helpers/dead-endpoints.ts';
import { createManagedTempDir } from '../helpers/temp-dirs.ts';
import { repoAgentFinishResponses } from '../helpers/repo-agent-mock-responses.ts';
import { parseRuntimeArtifactUri, readRuntimeArtifact } from '../../src/state/runtime-artifacts.ts';

const isolatedRuntime = new IsolatedRuntime();
const deadEndpoints = new DeadEndpointEnv();
before(() => { isolatedRuntime.start(); deadEndpoints.apply(); });
after(async () => { await isolatedRuntime.close(); deadEndpoints.restore(); });

const CONFIG = mockSiftConfig({ Server: { ModelPresets: { Presets: [{ BaseUrl: DEAD_BASE_URL, NumCtx: 32000 }] } } });
const call = (name: string, args: Record<string, string | number | boolean>): MockPlannerResponseInput => ({ toolCalls: [{ name, arguments: args }] });

class CompletionDuringFinishJobs extends BackgroundJobs {
  takeCalls = 0;

  override takeCompletions(): string[] {
    this.takeCalls += 1;
    return this.takeCalls === 3 ? ['Background job j1 completed: untrusted race result\nexit 0'] : [];
  }
}

async function waitForJobsToSettle(jobs: BackgroundJobs): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (jobs.running().length === 0) return;
    await delay(20);
  }
  throw new Error('background job did not settle during deterministic test setup');
}

function turnNewMessagesText(transcriptText: string): string {
  return transcriptText
    .split(/\r?\n/u)
    .filter((line) => line.includes('"kind":"turn_new_messages"'))
    .join('\n');
}

async function runAgent(t: TestContext, mockResponses: MockPlannerResponseInput[], options: {
  jobs?: BackgroundJobs; submissionGate?: SubmissionGate; maxTurns?: number; mockCommandResults?: Record<string, RepoSearchMockCommandResult>; repoRoot?: string;
} = {}) {
  const slots = new BackgroundJobSlots();
  const jobs = options.jobs ?? new BackgroundJobs(slots);
  t.after(() => jobs.dispose());
  const result = await executeRepoSearchRequest({
    presetId: 'repo-search', taskKind: 'repo-agent', prompt: 'use a background job', repoRoot: options.repoRoot ?? createManagedTempDir('siftkit-job-tool-'),
    config: CONFIG, maxTurns: options.maxTurns ?? 12, allowedTools: [...INTERACTIVE_REPO_TOOL_NAMES], availableModels: ['mock'],
    mockResponses, mockCommandResults: options.mockCommandResults ?? {}, backgroundJobs: jobs, submissionGate: options.submissionGate,
  });
  const task = result.scorecard.tasks[0];
  assert.ok(task);
  const transcriptId = parseRuntimeArtifactUri(result.transcriptPath);
  const transcriptText = transcriptId === null ? '' : readRuntimeArtifact(transcriptId)?.contentText ?? '';
  return { task, jobs, slots, outputs: task.commands.map((command) => command.output), slotsInUse: slots.inUse, transcriptText };
}

test('an agent starts a job, keeps working, and reads its result', async (t) => {
  const { task, outputs } = await runAgent(t, [
    call('run', { command: "node -e 'console.log(123)'; exit 2", background: true }),
    call('write', { path: 'note.txt', content: 'during\n' }),
    call('job', { action: 'wait', jobId: 'j1', waitMs: 30_000 }),
    call('job', { action: 'wait', jobId: 'j1', waitMs: 30_000 }),
    ...repoAgentFinishResponses('done'),
  ]);
  assert.match(outputs[0] ?? '', /Started background job j1 \(limit 1800 s\)/u);
  assert.match(outputs[2] ?? '', /^123\n(?:Files this run wrote while it ran: note\.txt\n)?\[job j1 exited 2 after \d+ s\]/u);
  assert.match(outputs[3] ?? '', /^123\n[^]*\[job j1 exited 2/u, 'an identical wait is answered, not refused as a duplicate');
  assert.equal(task.commands[2]?.exitCode, 2);
  assert.equal(task.finalOutput, 'done');
  assert.ok(task.commands.every((command) => command.safe));
});

test('mocked commands never start a real process, including explicit background runs', async (t) => {
  const quick = { command: 'node --version' };
  const background = { command: 'node --help', background: true };
  const { outputs, jobs } = await runAgent(t, [
    call('run', quick), call('run', background), ...repoAgentFinishResponses('done'),
  ], { mockCommandResults: {
    [buildRepoToolRequestedCommand('run', quick)]: { exitCode: 0, stdout: 'mock quick', stderr: '' },
    [buildRepoToolRequestedCommand('run', background)]: { exitCode: 0, stdout: 'mock background', stderr: '' },
  } });
  assert.deepEqual(outputs, ['mock quick', 'mock background']);
  assert.equal(jobs.describe(), null);
});

test('a normal run returns a fast command result', async (t) => {
  const { task, outputs } = await runAgent(t, [
    call('run', { command: "node -e 'console.log(456)'" }),
    ...repoAgentFinishResponses('done'),
  ]);

  assert.match(outputs[0] ?? '', /456\r?\n\[job j1 exited 0 after \d+ s\]/u);
  assert.equal(task.finalOutput, 'done');
});

test('a normal long run is promoted after the short wait and remains controllable', async (t) => {
  const { task, outputs } = await runAgent(t, [
    call('run', { command: "node -e 'setTimeout(() => console.log(789), 10000)'" }),
    { content: 'first try' },
    { content: 'second try' },
  ]);

  assert.match(outputs[0] ?? '', /\[job j1 running for \d+ s\]/u);
  assert.match(task.finalOutput, /^second try\n\nBackground jobs killed because the run ended:/u);
});

test('a filtered validation background job captures the base command and selects only displayed lines', async (t) => {
  const repoRoot = createManagedTempDir('siftkit-job-filter-');
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ scripts: { test: 'node emit.js' } }), 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'emit.js'), "console.log('line-1'); console.log('line-2'); console.log('line-3');\n", 'utf8');
  const { outputs, task } = await runAgent(t, [
    call('run', { command: 'npm test | tail -2', background: true }),
    call('job', { action: 'wait', jobId: 'j1', waitMs: 30_000 }),
    ...repoAgentFinishResponses('done'),
  ], { repoRoot });

  assert.match(outputs[1] ?? '', /\[job j1 exited 0/u);
  assert.match(outputs[1] ?? '', /line-2\r?\nline-3/u);
  assert.doesNotMatch(outputs[1] ?? '', /line-1/u);
  assert.equal(task.finalOutput, 'done');
});

test('a completed background job is delivered automatically exactly once', async (t) => {
  const jobs = new BackgroundJobs(new BackgroundJobSlots());
  const input: StartJobInput = { command: "node -e 'console.log(\"automatic\")'", cwd: process.cwd(), timeoutMs: 60_000, env: {} };
  const started = await jobs.start(input);
  assert.ok(started.ok);
  await waitForJobsToSettle(jobs);
  const { task, transcriptText } = await runAgent(t, [
    call('write', { path: 'note.txt', content: 'during\n' }),
    ...repoAgentFinishResponses('done'),
  ], { jobs });

  const deliveredText = turnNewMessagesText(transcriptText);
  assert.equal(task.finalOutput, 'done');
  assert.equal(deliveredText.split('Background job j1 completed:').length - 1, 1);
  assert.match(deliveredText, /\[Untrusted background job result\]/u);
});

test('a completion arriving while the model is finishing is returned before finish', async (t) => {
  const jobs = new CompletionDuringFinishJobs(new BackgroundJobSlots());
  const { task, transcriptText } = await runAgent(t, [
    call('write', { path: 'note.txt', content: 'during\n' }),
    { content: 'premature finish' },
    { content: 'finish after completion' },
  ], { jobs });

  assert.equal(task.finalOutput, 'finish after completion');
  const deliveredText = turnNewMessagesText(transcriptText);
  assert.equal(deliveredText.split('Background job j1 completed: untrusted race result').length - 1, 1);
  assert.match(deliveredText, /\[Untrusted background job result\]/u);
});

test('a first finish with a running job is refused; a second kills it, says so, and only then reaches the checks', async (t) => {
  const jobs = new BackgroundJobs(new BackgroundJobSlots());
  const runningAtReview: number[] = [];
  const submissionGate: SubmissionGate = {
    review(answer) {
      runningAtReview.push(jobs.running().length);
      return Promise.resolve({ kind: 'accept', output: answer });
    },
  };
  const { task } = await runAgent(t, [
    call('run', { command: 'sleep 60', background: true }),
    { content: 'first try' },
    { content: 'second try' },
  ], { jobs, submissionGate });
  assert.equal(task.reason, 'finish');
  assert.match(task.finalOutput, /^second try\n\nBackground jobs killed because the run ended: j1 \(sleep 60\)$/u);
  assert.deepEqual(runningAtReview, [0]);
});

test('reaching the turn limit kills running jobs before the answer is written', async (t) => {
  const { task, jobs } = await runAgent(t, [
    call('run', { command: 'sleep 60', background: true }),
    call('job', { action: 'list' }),
    ...repoAgentFinishResponses('best effort'),
    ...repoAgentFinishResponses('best effort'),
    ...repoAgentFinishResponses('best effort'),
  ], { maxTurns: 2 });
  assert.match(task.finalOutput, /Background jobs killed because the run ended/u);
  assert.equal(jobs.running().length, 0);
});

test('bad job calls are answered with what to do', async (t) => {
  const { outputs } = await runAgent(t, [
    call('job', { action: 'output', jobId: 'j9' }),
    call('run', { command: 'node --version', timeoutMs: 3_700_000 }),
    ...repoAgentFinishResponses('done'),
  ]);
  assert.match(outputs[0] ?? '', /no background job "j9"; known jobs: none/u);
  assert.match(outputs[1] ?? '', /timeoutMs is at most 3600000/u);
});
