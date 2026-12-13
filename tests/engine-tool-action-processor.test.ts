import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import type { AgentLoopToolAction } from '../src/agent-loop/types.ts';
import { TaskCommandSchema } from '../src/repo-search/prompts.ts';
import { z } from '../src/lib/zod.ts';
import type { ApprovalRequester } from '../src/repo-search/engine/approval-gate.ts';
import type { OrchestratorToolHost } from '../src/repo-search/engine/orchestrator-tool-host.ts';
import { buildRepoToolRequestedCommand } from '../src/repo-search/engine/repo-tools.ts';
import { QuestionGate } from '../src/repo-search/engine/question-gate.ts';
import { decayInvalidResponses, type LoopCounters } from '../src/repo-search/engine/task-loop-support.ts';
import { REPO_AGENT_VALIDATION_OUTPUT_LINE_LIMIT } from '../src/repo-search/engine/runtime-profile.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';
import type { JsonObject } from '../src/lib/json-types.ts';
import { makeProcessor } from './helpers/tool-action-processor.ts';
import type { RepoSearchMockCommandResult } from '../src/repo-search/types.ts';
import { closeAllRuntimeDatabases, getRuntimeDatabase } from '../src/state/runtime-db.ts';
import { readChatToolResults } from './helpers/chat-tool-results.ts';
import { createTestChatSession } from './helpers/chat-sessions.ts';
import { createTestChatRunRecorder } from './helpers/chat-run-recorder.ts';
import { getDefaultConfigObject } from '../src/config/defaults.ts';
import { ChatJournalStore } from '../src/state/chat-journal.ts';
import { replayChatContext } from '../src/status-server/chat-context-replay.ts';
import { findPlannerContextViolation } from '../src/repo-search/planner-chat-message.ts';
import { digestOutput } from '../src/output-digest/digest.ts';
import { estimateTokenCount } from '../src/lib/token-estimate.ts';
import { OUTPUT_TAIL_CAP_TOKENS } from '../src/repo-search/engine/turn-budget.ts';
import { readDigestFixture } from './helpers/output-digest-fixtures.ts';
import { parseJsonValueText } from '../src/lib/json.ts';
import { formatRejectedCallCut } from '../src/planner-protocol/native-actions.ts';

const NOISY_VALIDATION_LINE_COUNT = REPO_AGENT_VALIDATION_OUTPUT_LINE_LIMIT + 10;
const NOISY_VALIDATION_OUTPUT = Array.from(
  { length: NOISY_VALIDATION_LINE_COUNT },
  (_, index) => `validation-line-${index + 1}`,
).join('\n');
const VALIDATION_COMMAND = buildRepoToolRequestedCommand('run', { command: 'npm test' });
const STABLE_COMMAND = buildRepoToolRequestedCommand('run', { command: 'node scratch/echo.tsstable' });
const VALIDATION_MOCK_COMMAND_RESULTS = {
  [VALIDATION_COMMAND]: { exitCode: 1, stdout: NOISY_VALIDATION_OUTPUT, stderr: '' },
  [STABLE_COMMAND]: { exitCode: 0, stdout: 'stable\n', stderr: '' },
} satisfies Record<string, RepoSearchMockCommandResult>;
const FAILING_GIT_MOCK_COMMAND_RESULTS = {
  [buildRepoToolRequestedCommand('git', { operation: 'log', limit: 1 })]: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' },
} satisfies Record<string, RepoSearchMockCommandResult>;

function grepMockCommandResults(patterns: readonly string[], output: string): Record<string, RepoSearchMockCommandResult> {
  return Object.fromEntries(patterns.map((pattern) => [
    buildRepoToolRequestedCommand('grep', { pattern, path: '.' }),
    { exitCode: 0, stdout: output, stderr: '' },
  ]));
}

const TurnCommandResultSchema = z.object({ perToolCapTokens: z.number() });

function readCanonicalProcessorResults(root: string, events: readonly JsonObject[]) {
  closeAllRuntimeDatabases();
  const database = getRuntimeDatabase(path.join(root, 'runtime.sqlite'));
  database.prepare(`
    INSERT OR REPLACE INTO runtime_artifacts (
      id, artifact_kind, request_id, title, content_text, content_json, created_at_utc, updated_at_utc
    ) VALUES ('transcript', 'repo_search_transcript', 'processor-run', 'transcript', ?, NULL, '2026-09-09', '2026-09-09')
  `).run(events.map((event) => JSON.stringify(event)).join('\n'));
  return readChatToolResults(database, 'processor-run');
}

function perToolCapTokensFromEvents(events: JsonObject[]): number[] {
  return events
    .filter((event) => event.kind === 'turn_command_result')
    .map((event) => TurnCommandResultSchema.parse(event).perToolCapTokens);
}

// The task loop pairs command results back to tool actions by array index, so every processed
// action — including an invalid one — must append exactly one `commands` entry, in order.
test('executeBatch records one command entry per tool action so results stay aligned', async () => {
  const root = createManagedTempDir('siftkit-tool-actions-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, commands } = makeProcessor(root);
  await processor.executeBatch(
    1,
    [
      { kind: 'tool', callId: 'test_call_12', toolName: 'frobnicate', args: {} },
      { kind: 'tool', callId: 'test_call_13', toolName: 'ls', args: { path: '.' } },
    ],
    '',
    0,
    false,
  );
  assert.equal(commands.length, 2);
  assert.equal(commands[0].safe, false);
  assert.equal(commands[0].reason, 'invalid action');
  assert.equal(commands[1].safe, true);
});

test('executeBatch rejects malformed native-tool arguments before execution', async () => {
  const root = createManagedTempDir('siftkit-tool-argument-validation-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, commands, counters, transcript } = makeProcessor(root, ['grep']);

  await processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'test_call_14', toolName: 'grep', args: { pattern: 'alpha', limit: 'ten' } }],
    '',
    0,
    false,
  );

  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.safe, false);
  assert.equal(commands[0]?.reason, 'invalid action');
  assert.match(commands[0]?.output ?? '', /invalid grep arguments/i);
  assert.equal(counters.invalidResponses, 1);
  assert.match(JSON.stringify(transcript.getMessages()), /invalid grep arguments/i);
});

test('non-image command records omit optional image fields from their JSON shape', async () => {
  const root = createManagedTempDir('siftkit-tool-command-image-fields-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, commands } = makeProcessor(root);

  await processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'test_call_15', toolName: 'ls', args: { path: '.' } }],
    '',
    0,
    false,
  );

  const [command] = commands;
  assert.ok(command);
  assert.equal(Object.prototype.hasOwnProperty.call(command, 'imageDataUrls'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(command, 'imageMeta'), false);
});

test('an executed command entry records the turn prompt token count', async () => {
  const root = createManagedTempDir('siftkit-command-prompt-tokens-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, commands } = makeProcessor(root);

  await processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'test_call_16', toolName: 'ls', args: { path: '.' } }],
    '',
    4321,
    false,
  );

  assert.equal(commands[0]?.promptTokenCount, 4321);
});

test('TaskCommandSchema rejects a negative or fractional promptTokenCount', () => {
  const base = {
    toolCallId: 'tc_0',
    command: 'ls .',
    activityKind: 'search',
    activitySubject: { kind: 'none' },
    turn: 1,
    safe: true,
    reason: null,
    exitCode: 0,
    output: 'a.ts',
  };
  assert.equal(TaskCommandSchema.safeParse({ ...base, promptTokenCount: 4321 }).success, true);
  assert.equal(TaskCommandSchema.safeParse(base).success, true);
  assert.equal(TaskCommandSchema.safeParse({ ...base, promptTokenCount: -1 }).success, false);
  assert.equal(TaskCommandSchema.safeParse({ ...base, promptTokenCount: 1.5 }).success, false);
});

test('porcelain status keeps both status columns in the transcript and command history', async () => {
  const root = createManagedTempDir('siftkit-porcelain-');
  const output = ' M src/a.ts\nM  src/b.ts';
  const { processor, commands, transcript } = makeProcessor(root, ['git'], 'repo-search', null,
    { 'git operation="status"': { exitCode: 0, stdout: output + '\n', stderr: '' } });
  await processor.executeBatch(1, [{ kind: 'tool', callId: 'git_status', toolName: 'git', args: { operation: 'status' } }], '', 0, false);
  for (const text of [commands[0]?.output, commands[0]?.promptOutput, transcript.getMessages().find((message) => message.role === 'tool')?.content]) {
    assert.ok(typeof text === 'string');
    assert.equal(text.split('\n').slice(0, 2).join('\n'), output);
  }
});

test('a headed grep result preserves source whitespace in the prompt result', async () => {
  const root = createManagedTempDir('siftkit-grep-heading-whitespace-');
  const output = ' alpha.ts\n1:match\n2-\n\n beta.ts \n1:match  \t';
  const grepCommand = buildRepoToolRequestedCommand('grep', { pattern: 'match', path: '.' });
  const { processor, commands } = makeProcessor(root, ['grep'], 'repo-search', null, {
    [grepCommand]: { exitCode: 0, stdout: output, stderr: '' },
  });

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'grep_heading_whitespace', toolName: 'grep', args: { pattern: 'match', path: '.' } }], '', 0, false);

  assert.equal(commands[0]?.promptOutput?.split('\n\n[tool budget]')[0], output);
});

test('a typed Git action executes through the native tool path', async () => {
  const root = createManagedTempDir('siftkit-git-prefix-');
  const { processor, commands, counters, events } = makeProcessor(
    root,
    ['git'],
    'repo-search',
    null,
    { 'git operation="status"': { exitCode: 0, stdout: '', stderr: '' } },
  );

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'test_call_17', toolName: 'git', args: { operation: 'status' } }], '', 0, false);

  assert.equal(counters.invalidResponses, 0);
  assert.equal(commands[0]?.command, 'git operation="status"');
  assert.equal(events.some((event) => event.kind === 'turn_command_start' && event.native === true), true);
});

test('a start and its result carry one shared identity, and repeats stay distinct', async () => {
  const root = createManagedTempDir('siftkit-tool-call-identity-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, commands, events } = makeProcessor(root, ['ls']);

  await processor.executeBatch(
    1,
    [
      { kind: 'tool', callId: 'test_call_id_1', toolName: 'ls', args: { path: '.' } },
      { kind: 'tool', callId: 'test_call_id_2', toolName: 'ls', args: { path: '.' } },
    ],
    '',
    0,
    false,
  );

  const starts = events.filter((event) => event.kind === 'turn_command_start');
  const results = events.filter((event) => event.kind === 'turn_command_result');
  assert.equal(starts.length, 1);
  assert.equal(results.length, 2);
  const start = starts[0];
  const executed = results[0];
  const duplicate = results[1];
  assert.ok(start && executed && duplicate);
  assert.equal(start.toolCallId, executed.toolCallId);
  // The screened repeat never executed, so it must not borrow the executed call's identity.
  assert.notEqual(executed.toolCallId, duplicate.toolCallId);
  assert.equal(duplicate.exitCode, null);
  assert.deepEqual(commands.map((command) => command.toolCallId), [executed.toolCallId, duplicate.toolCallId]);
});

test('an invalid action still records an identity so later outcomes stay aligned', async () => {
  const root = createManagedTempDir('siftkit-invalid-identity-');
  const { processor, commands } = makeProcessor(root, ['ls']);

  await processor.executeBatch(
    1,
    [
      { kind: 'tool', callId: 'test_call_id_3', toolName: 'not_a_tool', args: {} },
      { kind: 'tool', callId: 'test_call_id_4', toolName: 'ls', args: { path: '.' } },
    ],
    '',
    0,
    false,
  );

  const identities = commands.map((command) => command.toolCallId);
  assert.equal(identities.length, 2);
  assert.equal(new Set(identities).size, 2);
});

test('native command start is observable before delayed execution completes', async () => {
  const root = createManagedTempDir('siftkit-native-start-order-');
  const { processor, events } = makeProcessor(
    root,
    ['git'],
    'repo-search',
    null,
    { 'git operation="status"': { exitCode: 0, stdout: '', stderr: '', delayMs: 50 } },
  );

  const pending = processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'test_call_18', toolName: 'git', args: { operation: 'status' } }],
    '',
    0,
    false,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  const startedBeforeCompletion = events.some((event) => event.kind === 'turn_command_start');
  await pending;

  assert.equal(startedBeforeCompletion, true);
});

test('accepted native tools do not emit obsolete command-safety telemetry', async () => {
  const root = createManagedTempDir('siftkit-no-safety-event-');
  const { processor, events } = makeProcessor(root);

  await processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'test_call_19', toolName: 'ls', args: { path: '.' } }],
    '',
    0,
    false,
  );

  assert.equal(events.some((event) => event.kind === 'turn_command_safety'), false);
});

test('decayInvalidResponses steps the counter down and floors at zero', () => {
  const counters: LoopCounters = { invalidResponses: 2, rejectedCalls: 0, nonZeroExits: 0, safetyRejects: 0, reason: 'max_turns' };

  decayInvalidResponses(counters);
  assert.equal(counters.invalidResponses, 1);
  decayInvalidResponses(counters);
  assert.equal(counters.invalidResponses, 0);
  decayInvalidResponses(counters);
  assert.equal(counters.invalidResponses, 0);
});

test('a valid tool action decays the invalid-response counter', async () => {
  const root = createManagedTempDir('siftkit-decay-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, counters } = makeProcessor(root);
  counters.invalidResponses = 2;

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'test_call_20', toolName: 'ls', args: { path: '.' } }], '', 0, false);

  assert.equal(counters.invalidResponses, 1);
});

test('an invalid action followed by two valid ones leaves the counter at zero', async () => {
  const root = createManagedTempDir('siftkit-decay-streak-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, counters } = makeProcessor(root);

  await processor.executeBatch(
    1,
    [
      { kind: 'tool', callId: 'test_call_21', toolName: 'frobnicate', args: {} },
      { kind: 'tool', callId: 'test_call_22', toolName: 'ls', args: { path: '.' } },
      { kind: 'tool', callId: 'test_call_23', toolName: 'ls', args: { path: '.' } },
    ],
    '',
    0,
    false,
  );

  assert.equal(counters.invalidResponses, 0);
});

test('a valid action whose command exits non-zero still decays the counter', async () => {
  const root = createManagedTempDir('siftkit-decay-red-');
  const { processor, commands, counters } = makeProcessor(root, ['git'], 'repo-search', null, FAILING_GIT_MOCK_COMMAND_RESULTS);
  counters.invalidResponses = 2;

  await processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'test_call_24', toolName: 'git', args: { operation: 'log', limit: 1 } }],
    '',
    0,
    false,
  );

  assert.notEqual(commands[0]?.exitCode, 0);
  assert.equal(counters.invalidResponses, 1);
});

test('a duplicate-rejected action does not decay the invalid-response counter', async () => {
  const root = createManagedTempDir('siftkit-decay-duplicate-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, commands, counters } = makeProcessor(root);
  counters.invalidResponses = 2;

  await processor.executeBatch(
    1,
    [
      { kind: 'tool', callId: 'test_call_25', toolName: 'ls', args: { path: '.' } },
      { kind: 'tool', callId: 'test_call_26', toolName: 'ls', args: { path: '.' } },
    ],
    '',
    0,
    false,
  );

  assert.equal(commands[1]?.reason, 'duplicate command');
  assert.equal(counters.invalidResponses, 1);
});

test('a rejected call and a non-zero exit increment separate counters', async () => {
  const root = createManagedTempDir('siftkit-counter-split-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, counters } = makeProcessor(root);

  // The second `ls` is rejected as a duplicate before anything runs.
  await processor.executeBatch(
    1,
    [
      { kind: 'tool', callId: 'test_call_43', toolName: 'ls', args: { path: '.' } },
      { kind: 'tool', callId: 'test_call_44', toolName: 'ls', args: { path: '.' } },
    ],
    '',
    0,
    false,
  );
  assert.equal(counters.rejectedCalls, 1);
  assert.equal(counters.nonZeroExits, 0);

  // An executed command that exits non-zero does the reverse.
  const failing = makeProcessor(root, ['git'], 'repo-search', null, FAILING_GIT_MOCK_COMMAND_RESULTS);
  await failing.processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'test_call_45', toolName: 'git', args: { operation: 'log', limit: 1 } }],
    '',
    0,
    false,
  );
  assert.equal(failing.counters.nonZeroExits, 1);
  assert.equal(failing.counters.rejectedCalls, 0);
});

// A tool-bearing response is one turn of budget even when every call in it is screened out —
// the turn-counted gate makes that structural, so what still needs asserting is that the
// screened call is recorded as a rejection rather than silently dropped.
test('a batch whose only call is screened as a duplicate records the rejection', async () => {
  const root = createManagedTempDir('siftkit-batch-budget-unit-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, counters } = makeProcessor(root);

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'test_call_60', toolName: 'ls', args: { path: '.' } }], '', 0, false);
  await processor.executeBatch(2, [{ kind: 'tool', callId: 'test_call_61', toolName: 'ls', args: { path: '.' } }], '', 0, false);

  assert.equal(counters.rejectedCalls, 1);
});

test('malformed actions alternating with invalid Git operations still hit the invalid-response limit', async () => {
  const root = createManagedTempDir('siftkit-decay-unsafe-');
  const { processor, counters } = makeProcessor(root, ['ls', 'git']);
  const actions: AgentLoopToolAction[] = [];
  for (let index = 0; index < 3; index += 1) {
    actions.push({ kind: 'tool', callId: 'test_call_27', toolName: 'frobnicate', args: {} });
    actions.push({ kind: 'tool', callId: 'test_call_28', toolName: 'git', args: { operation: `push-${index}` } });
  }

  await processor.executeBatch(1, actions, '', 0, false);

  assert.equal(counters.invalidResponses, 3);
  assert.equal(counters.reason, 'invalid_response_limit');
});

// A 3-wide batch must not consume more prompt budget than one call would have been
// allowed on its own: the per-turn tool share is divided across the batch, not
// granted to each member. Regression guard for batches eating the context window.
test('a parallel batch spends no more tool budget in total than a single call is allowed', async () => {
  const root = createManagedTempDir('siftkit-batch-budget-');
  const lines: string[] = [];
  for (let index = 0; index < 4000; index += 1) {
    lines.push(`big.ts:${index + 1}:export const alpha${index} = 'beta${index} gamma${index} delta${index}';`);
  }
  const grepResults = grepMockCommandResults(['alpha', 'beta', 'gamma'], `${lines.join('\n')}\n`);

  const single = makeProcessor(root, ['grep'], 'repo-search', null, grepResults);
  // Both runs start from an empty command log, so the progress term is at its floor
  // and the only difference between them is how the turn share is split.
  const singleCallCapTokens = single.budget.perToolCapTokens(0, 1);
  await single.processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'test_call_29', toolName: 'grep', args: { pattern: 'alpha', path: '.' } }],
    '',
    0,
    false,
  );
  const singleCallToolTokens = single.tokenUsage.snapshot().toolTokens;
  assert.ok(singleCallToolTokens > 0, 'the single grep produced no tool tokens');
  assert.ok(
    singleCallToolTokens <= singleCallCapTokens,
    `single grep spent ${singleCallToolTokens} tool tokens, above its own cap ${singleCallCapTokens}`,
  );

  const batch = makeProcessor(root, ['grep'], 'repo-search', null, grepResults);
  await batch.processor.executeBatch(
    1,
    [
      { kind: 'tool', callId: 'test_call_30', toolName: 'grep', args: { pattern: 'alpha', path: '.' } },
      { kind: 'tool', callId: 'test_call_31', toolName: 'grep', args: { pattern: 'beta', path: '.' } },
      { kind: 'tool', callId: 'test_call_32', toolName: 'grep', args: { pattern: 'gamma', path: '.' } },
    ],
    '',
    0,
    false,
  );
  assert.equal(batch.commands.length, 3);
  for (const command of batch.commands) {
    assert.equal(command.safe, true);
  }
  const batchToolTokens = batch.tokenUsage.snapshot().toolTokens;

  assert.ok(
    batchToolTokens <= singleCallCapTokens,
    `batch of 3 spent ${batchToolTokens} tool tokens, above the single-call cap ${singleCallCapTokens}`,
  );
});

// The turn share grows with commands completed *before* the turn. Reading that counter
// live would let it climb inside a batch, handing each successive member a larger cap
// than the one before and breaking the even split.
test('every member of a batch is capped at the same share regardless of position', async () => {
  const root = createManagedTempDir('siftkit-batch-cap-snapshot-');
  const { processor, commands, events, budget } = makeProcessor(
    root,
    ['grep'],
    'repo-search',
    null,
    grepMockCommandResults(['alpha', 'beta', 'gamma'], 'a.ts:1:alpha beta gamma\n'),
  );
  // Put the run far enough along that the progress term, not the floor, sets the share.
  for (let index = 0; index < 3; index += 1) {
    commands.push({ toolCallId: `tc_prior_${index}`, command: `ls prior-${index}`, activityKind: 'search', activitySubject: { kind: 'none' }, turn: index + 1, safe: true, reason: null, exitCode: 0, output: 'prior' });
  }

  await processor.executeBatch(
    4,
    [
      { kind: 'tool', callId: 'test_call_33', toolName: 'grep', args: { pattern: 'alpha', path: '.' } },
      { kind: 'tool', callId: 'test_call_34', toolName: 'grep', args: { pattern: 'beta', path: '.' } },
      { kind: 'tool', callId: 'test_call_35', toolName: 'grep', args: { pattern: 'gamma', path: '.' } },
    ],
    '',
    0,
    false,
  );

  const caps = perToolCapTokensFromEvents(events);
  assert.equal(caps.length, 3);
  assert.deepEqual(caps, [caps[0], caps[0], caps[0]]);
  // The share is the one 3 completed commands earn, split 3 ways — not re-derived here.
  assert.equal(caps[0], budget.perToolCapTokens(3, 3));
});

// The gate's whole retry affordance depends on the duplicate screen letting the granted
// back-to-back identical `run` through; only the third identical call is a duplicate again.
test('a validation run is automatically shaped without an output retry mode', async () => {
  const root = createManagedTempDir('siftkit-run-validation-retry-');
  const { processor, commands } = makeProcessor(root, ['run'], 'repo-agent', null, VALIDATION_MOCK_COMMAND_RESULTS);
  const runAction: AgentLoopToolAction = { kind: 'tool', callId: 'test_call_36', toolName: 'run', args: { command: 'npm test' } };

  await processor.executeBatch(1, [{ ...runAction, args: { ...runAction.args } }], '', 0, false);
  await processor.executeBatch(2, [{ ...runAction, args: { ...runAction.args } }], '', 0, false);
  await processor.executeBatch(3, [{ ...runAction, args: { ...runAction.args } }], '', 0, false);

  assert.equal(commands.length, 3);
  assert.equal(commands[0]?.safe, true);
  assert.doesNotMatch(commands[0]?.output ?? '', /outputMode|Notice:/u);
  assert.doesNotMatch(commands[0]?.output ?? '', /validation-line-1\b/u);
  assert.equal(commands[1]?.safe, true);
  assert.equal(commands[1]?.reason, null);
  assert.equal(commands[2]?.safe, true);
});

test('a mocked validation run is automatically shaped', async () => {
  const root = createManagedTempDir('siftkit-run-validation-mock-');
  const command = buildRepoToolRequestedCommand('run', { command: 'npm test' });
  const output = Array.from(
    { length: NOISY_VALIDATION_LINE_COUNT },
    (_, index) => `validation-line-${index + 1}`,
  ).join('\n');
  const { processor, commands } = makeProcessor(
    root,
    ['run'],
    'repo-agent',
    null,
    { [command]: { exitCode: 1, stdout: output, stderr: '' } },
  );
  const validation: AgentLoopToolAction = {
    kind: 'tool', callId: 'test_call_37',
    toolName: 'run',
    args: { command: 'npm test' },
  };

  await processor.executeBatch(1, [validation], '', 0, false);
  await processor.executeBatch(2, [validation], '', 0, false);

  assert.doesNotMatch(commands[0]?.output ?? '', /outputMode|Notice:/u);
  assert.doesNotMatch(commands[0]?.output ?? '', /validation-line-1\b/u);
  assert.equal(commands[1]?.reason, null);
  assert.doesNotMatch(commands[1]?.output ?? '', /validation-line-1\b/u);
});

test('a validation display filter executes its underlying command and keeps the full failure digest', async () => {
  const root = createManagedTempDir('siftkit-run-validation-filter-');
  const output = readDigestFixture('pytest/fail.txt').trimEnd();
  const requested = 'npm test | tail -2';
  const underlying = buildRepoToolRequestedCommand('run', { command: 'npm test' });
  const { processor, commands, events } = makeProcessor(root, ['run'], 'repo-agent', null, {
    [underlying]: { exitCode: 1, stdout: output, stderr: '' },
  });

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'filtered_validation', toolName: 'run', args: { command: requested } }], '', 0, false);

  const command = commands[0];
  assert.ok(command);
  assert.equal(command.exitCode, 1);
  assert.equal(command.command, underlying);
  assert.match(command.output, /Digest of the whole output:\npytest: FAILED/u);
  assert.match(command.output, /test_throws/u);
  assert.match(command.output, /test_math\.py:7|test_math\.py::test_throws/u);
  assert.doesNotMatch(command.output, /platform win32/u);
  const result = events.find((event) => event.kind === 'turn_command_result');
  const start = events.find((event) => event.kind === 'turn_command_start');
  assert.equal(start?.requestedCommand, buildRepoToolRequestedCommand('run', { command: requested }));
  assert.equal(start?.commandToRun, underlying);
  assert.equal(result?.requestedCommand, buildRepoToolRequestedCommand('run', { command: requested }));
  assert.equal(result?.executedCommand, underlying);
});

test('a filtered validation asks approval for the underlying command', async () => {
  const root = createManagedTempDir('siftkit-run-validation-filter-approval-');
  const underlying = buildRepoToolRequestedCommand('run', { command: 'npm test' });
  let approvedCommand = '';
  const approvalGate: ApprovalRequester = {
    request(input): Promise<{ kind: 'approve' }> {
      approvedCommand = input.command;
      return Promise.resolve({ kind: 'approve' });
    },
  };
  const { processor, commands } = makeProcessor(root, ['run'], 'repo-agent', approvalGate, {
    [underlying]: { exitCode: 0, stdout: 'passed\n', stderr: '' },
  });

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'filtered_approval', toolName: 'run', args: { command: 'npm test | tail -2' } }], '', 0, false);

  assert.equal(approvedCommand, underlying);
  assert.equal(commands[0]?.command, underlying);
});

test('run_check passes the original request to its host while logging the underlying command', async () => {
  const root = createManagedTempDir('siftkit-run-check-filter-');
  const requested = buildRepoToolRequestedCommand('run_check', { command: 'npm test | tail -2', cwd: '.' });
  const underlying = buildRepoToolRequestedCommand('run_check', { command: 'npm test', cwd: '.' });
  let hostCommand = '';
  const host: OrchestratorToolHost = {
    execute(call): Promise<{ ok: boolean; output: string }> {
      if (call.toolName !== 'run_check') throw new Error(`Unexpected host tool ${call.toolName}`);
      hostCommand = call.args.command;
      return Promise.resolve({ ok: true, output: 'exit 0\nchecked' });
    },
    contextDigest(): string { return ''; },
    planSaved(): boolean { return true; },
  };
  const { processor, commands, events } = makeProcessor(root, ['run_check'], 'orchestrator', null, undefined, { orchestratorTools: host });

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'run_check_filter', toolName: 'run_check', args: {
    command: 'npm test | tail -2', cwd: '.',
  } }], '', 0, false);

  assert.equal(hostCommand, 'npm test | tail -2');
  assert.equal(commands[0]?.command, underlying);
  const start = events.find((event) => event.kind === 'turn_command_start');
  const result = events.find((event) => event.kind === 'turn_command_result');
  assert.equal(start?.requestedCommand, requested);
  assert.equal(start?.commandToRun, underlying);
  assert.equal(result?.requestedCommand, requested);
  assert.equal(result?.executedCommand, underlying);
});

test('an ambiguous validation filter is rejected before escalation approval', async () => {
  const root = createManagedTempDir('siftkit-run-validation-filter-ambiguous-');
  let approvalRequestCount = 0;
  const approvalGate: ApprovalRequester = {
    request(): Promise<{ kind: 'approve' }> {
      approvalRequestCount += 1;
      return Promise.resolve({ kind: 'approve' });
    },
  };
  const { processor, commands, events } = makeProcessor(root, ['run'], 'repo-agent', approvalGate);

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'ambiguous_filter', toolName: 'run', args: {
    command: 'npm test | tail -2 | head -1', escalate: true,
  } }], '', 0, false);

  assert.equal(approvalRequestCount, 0);
  assert.equal(commands[0]?.safe, false);
  assert.match(String(events.find((event) => event.kind === 'turn_command_result')?.rejectionReason), /ambiguous|filter|pipeline/u);
});

test('an intervening duplicate leaves validation shaping unchanged', async () => {
  const root = createManagedTempDir('siftkit-run-validation-forfeit-');
  const { processor, commands } = makeProcessor(
    root,
    ['run'],
    'repo-agent',
    null,
    VALIDATION_MOCK_COMMAND_RESULTS,
  );
  const stable: AgentLoopToolAction = {
    kind: 'tool', callId: 'test_call_38',
    toolName: 'run',
    args: { command: 'node scratch/echo.tsstable' },
  };
  const validation: AgentLoopToolAction = {
    kind: 'tool', callId: 'test_call_39',
    toolName: 'run',
    args: { command: 'npm test' },
  };

  await processor.executeBatch(1, [stable], '', 0, false);
  await processor.executeBatch(2, [validation], '', 0, false);
  await processor.executeBatch(3, [stable, stable], '', 0, false);
  await processor.executeBatch(4, [validation], '', 0, false);

  assert.equal(commands[3]?.reason, 'duplicate command');
  assert.equal(commands[4]?.reason, null);
  assert.doesNotMatch(commands[4]?.output ?? '', /validation-line-1\b/u);
});

test('each repeated validation call requires its own approval', async () => {
  let requestCount = 0;
  const approvalGate: ApprovalRequester = {
    request(): Promise<{ kind: 'approve' } | { kind: 'deny'; reason: string }> {
      requestCount += 1;
      return Promise.resolve(
        requestCount === 2
          ? { kind: 'deny', reason: 'test denial' }
          : { kind: 'approve' },
      );
    },
  };
  const root = createManagedTempDir('siftkit-run-validation-denied-');
  const { processor, commands } = makeProcessor(
    root,
    ['run'],
    'repo-agent',
    approvalGate,
    VALIDATION_MOCK_COMMAND_RESULTS,
  );
  const validation: AgentLoopToolAction = {
    kind: 'tool', callId: 'test_call_40',
    toolName: 'run',
    args: { command: 'npm test' },
  };

  await processor.executeBatch(1, [validation], '', 0, false);
  await processor.executeBatch(2, [validation], '', 0, false);
  await processor.executeBatch(3, [validation], '', 0, false);

  assert.equal(requestCount, 3);
  assert.match(commands[1]?.reason ?? '', /test denial/u);
  assert.equal(commands[2]?.reason, null);
});

test('an approval-denied call keeps its whole arguments in the transcript, while other large rejections are shortened', async () => {
  let requestCount = 0;
  const approvalGate: ApprovalRequester = {
    request(): Promise<{ kind: 'approve' } | { kind: 'deny'; reason: string }> {
      requestCount += 1;
      return Promise.resolve(requestCount === 1 ? { kind: 'deny', reason: 'test denial' } : { kind: 'approve' });
    },
  };
  const root = createManagedTempDir('siftkit-denied-args-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, transcript } = makeProcessor(root, ['edit'], 'repo-agent', approvalGate);
  const deniedArgs = { path: 'a.ts', edits: [{ oldText: 'alpha', newText: 'b'.repeat(600) }] };
  const missedArgs = { path: 'a.ts', edits: [{ oldText: 'absent', newText: 'c'.repeat(600) }] };

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'denied_1', toolName: 'edit', args: deniedArgs }], '', 0, false);
  await processor.executeBatch(2, [{ kind: 'tool', callId: 'missed_1', toolName: 'edit', args: missedArgs }], '', 0, false);

  const callArguments = transcript.getMessages().flatMap((message) => message.tool_calls ?? []).map((call) => call.function.arguments);
  assert.deepEqual(parseJsonValueText(callArguments[0] ?? ''), deniedArgs);
  assert.deepEqual(parseJsonValueText(callArguments[1] ?? ''),
    { path: 'a.ts', edits: [{ oldText: 'absent', newText: `${'c'.repeat(40)}${formatRejectedCallCut(560)}` }] });
});

// An invalid call is answered with its complete arguments, which the corrected retry must re-send.
test('an invalid-action rejection keeps its complete arguments in the model-visible transcript', async () => {
  const root = createManagedTempDir('siftkit-invalid-args-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, transcript } = makeProcessor(root, ['edit'], 'repo-agent');
  const invalidArgs = { path: 'a.ts', edits: [{ oldText: 'alpha', newText: 'b'.repeat(600) }] };

  processor.recordInvalidResponse(1, {
    callId: 'invalid_1',
    toolName: 'edit',
    args: invalidArgs,
    rawArguments: JSON.stringify(invalidArgs),
    message: 'Tool "edit" was called with the shortened copy SiftKit keeps of a rejected call; re-send the call with its complete arguments.',
    thinkingText: '',
  });

  const callArguments = transcript.getMessages().flatMap((message) => message.tool_calls ?? []).map((call) => call.function.arguments);
  assert.deepEqual(parseJsonValueText(callArguments[0] ?? ''), invalidArgs);
});

test('a reissue-after-compaction rejection keeps its complete arguments in the model-visible transcript', async () => {
  const root = createManagedTempDir('siftkit-reissue-args-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, budget, transcript } = makeProcessor(root, ['edit'], 'repo-agent');
  const reissueArgs = { path: 'a.ts', edits: [{ oldText: 'alpha', newText: 'b'.repeat(600) }] };

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'reissue_1', toolName: 'edit', args: reissueArgs }], '', budget.maxPromptTokens, false);

  const callArguments = transcript.getMessages().flatMap((message) => message.tool_calls ?? []).map((call) => call.function.arguments);
  assert.deepEqual(parseJsonValueText(callArguments[0] ?? ''), reissueArgs);
});

// A shell-policy refusal names the corrected command to send, so the refused call stays whole in the transcript.
test('a shell-policy refusal keeps its complete arguments in the model-visible transcript', async () => {
  const root = createManagedTempDir('siftkit-shell-policy-args-');
  const { processor, transcript, events } = makeProcessor(root, ['run'], 'repo-agent');
  const refusedArgs = { command: `cat src/${'a'.repeat(600)}.ts` };

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'policy_1', toolName: 'run', args: refusedArgs }], '', 0, false);

  const refusal = events.find((event) => event.kind === 'turn_command_result');
  assert.match(String(refusal?.rejectionReason), /only reads: use your read, grep, find, ls, or git tool instead/u);
  const callArguments = transcript.getMessages().flatMap((message) => message.tool_calls ?? []).map((call) => call.function.arguments);
  assert.deepEqual(parseJsonValueText(callArguments[0] ?? ''), refusedArgs);
});

test('an intervening read leaves validation shaping unchanged', async () => {
  const root = createManagedTempDir('siftkit-run-validation-non-run-');
  const { processor, commands } = makeProcessor(
    root,
    ['run', 'ls'],
    'repo-agent',
    null,
    VALIDATION_MOCK_COMMAND_RESULTS,
  );
  const validation: AgentLoopToolAction = {
    kind: 'tool', callId: 'test_call_41',
    toolName: 'run',
    args: { command: 'npm test' },
  };

  await processor.executeBatch(1, [validation], '', 0, false);
  await processor.executeBatch(2, [{ kind: 'tool', callId: 'test_call_42', toolName: 'ls', args: {} }], '', 0, false);
  await processor.executeBatch(3, [validation], '', 0, false);

  assert.equal(commands[2]?.reason, null);
  assert.doesNotMatch(commands[2]?.output ?? '', /validation-line-1\b/u);
});

// The duplicate-replay path (3rd identical call) replaces a transcript message instead of
// pushing a batchOutcome, so the batch ends with batchOutcomes empty — yet it still consumed
// a budget unit. The notice must then arrive as a user message, not vanish.
test('budget notice still reaches the model when a batch collapses onto a duplicate replay', async () => {
  const root = createManagedTempDir('siftkit-replay-budget-notice-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  const { processor, transcript } = makeProcessor(root);

  await processor.executeBatch(1, [{ kind: 'tool', callId: 'replay_1', toolName: 'ls', args: { path: '.' } }], '', 0, false);
  await processor.executeBatch(2, [{ kind: 'tool', callId: 'replay_2', toolName: 'ls', args: { path: '.' } }], '', 0, false);
  await processor.executeBatch(3, [{ kind: 'tool', callId: 'replay_3', toolName: 'ls', args: { path: '.' } }], '', 0, false);

  // Batch 3 took the replay path (no batchOutcomes); with the helper's maxTurns of 5
  // the countdown notice for turn 3 of 5 must land as a trailing user message.
  const messages = transcript.getMessages();
  const last = messages[messages.length - 1];
  assert.equal(last?.role, 'user');
  assert.match(String(last?.content ?? ''), /2 tool-call turns remaining \(3\/5 used\)/u);
});

for (const outcomeKind of ['accepted', 'rejected', 'duplicate', 'invalid'] as const) {
  test(`canonical ${outcomeKind} outcomes equal the actual transcript including a turn budget notice`, async () => {
    const root = createManagedTempDir('siftkit-canonical-notice-');
    fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
    const gate: ApprovalRequester | null = outcomeKind === 'rejected'
      ? { request: async () => ({ kind: 'deny', reason: 'test denial' }) }
      : null;
    const { processor, commands, events, transcript } = makeProcessor(root, ['ls'], 'repo-agent', gate);
    const actions: AgentLoopToolAction[] = [
      { kind: 'tool', callId: 'notice_call_1', toolName: outcomeKind === 'invalid' ? 'invalid_tool' : 'ls', args: { path: '.' } },
    ];
    if (outcomeKind === 'duplicate') {
      actions.push({ kind: 'tool', callId: 'notice_call_2', toolName: 'ls', args: { path: '.' } });
    }
    await processor.executeBatch(3, actions, '', 0, false);
    const modelOutputs = transcript.getMessages().filter((message) => message.role === 'tool').map((message) => message.content);
    assert.match(String(modelOutputs.at(-1)), /2 tool-call turns remaining \(3\/5 used\)/u);
    const canonical = readCanonicalProcessorResults(root, events);
    assert.deepEqual(canonical.outcomes.map((outcome) => outcome.output), modelOutputs);
    assert.deepEqual(commands.map((command) => command.promptOutput ?? command.output), modelOutputs);
    assert.equal(events.filter((event) => event.kind === 'turn_command_result').length, actions.length);
    assert.equal(events.filter((event) => event.kind === 'turn_command_result_finalized').length, 1);
  });
}

test('canceling a later batch tool retains completed canonical evidence and earlier finalized notices', async () => {
  const root = createManagedTempDir('siftkit-canonical-notice-stop-');
  fs.writeFileSync(path.join(root, 'a.ts'), 'alpha\n', 'utf8');
  fs.writeFileSync(path.join(root, 'b.ts'), 'beta\n', 'utf8');
  let requestedApprovals = 0;
  const gate: ApprovalRequester = {
    async request() {
      requestedApprovals += 1;
      return requestedApprovals === 3 ? { kind: 'abort', reason: 'stop between tools' } : { kind: 'approve' };
    },
  };
  const { processor, commands, events, transcript } = makeProcessor(root, ['ls', 'read'], 'repo-agent', gate);
  await processor.executeBatch(3, [{ kind: 'tool', callId: 'finished', toolName: 'ls', args: { path: '.' } }], '', 0, false);
  const completedModelOutput = transcript.getMessages().find((message) => message.role === 'tool')?.content;
  await assert.rejects(processor.executeBatch(4, [
    { kind: 'tool', callId: 'partial_done', toolName: 'read', args: { path: 'a.ts' } },
    { kind: 'tool', callId: 'partial_aborted', toolName: 'read', args: { path: 'b.ts' } },
  ], '', 0, false), /stop between tools/u);
  const canonical = readCanonicalProcessorResults(root, events);
  assert.equal(canonical.outcomes.length, 2);
  assert.equal(canonical.outcomes[0]?.output, completedModelOutput);
  assert.deepEqual(canonical.outcomes.map((outcome) => outcome.output), commands.map((command) => command.promptOutput ?? command.output));
  assert.match(canonical.outcomes[1]?.output ?? '', /alpha/u);
  assert.equal(events.filter((event) => event.kind === 'turn_command_result_finalized').length, 1);
});

// A tool whose result cannot be represented in the transcript must not run: no approval
// request, no start event, no side effect — only an aligned budget rejection.
test('a zero-capacity tool is rejected before approval and before execution', async () => {
  let approvalRequestCount = 0;
  const approvalGate: ApprovalRequester = {
    request(): Promise<{ kind: 'approve' }> {
      approvalRequestCount += 1;
      return Promise.resolve({ kind: 'approve' });
    },
  };
  const root = createManagedTempDir('siftkit-zero-capacity-');
  const command = buildRepoToolRequestedCommand('run', { command: 'node scratch/echo.tsshould-not-run' });
  const { processor, commands, counters, budget, events, transcript } = makeProcessor(
    root,
    ['run'],
    'repo-search',
    approvalGate,
    { [command]: { exitCode: 0, stdout: 'should-not-run', stderr: '' } },
  );

  await processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'zero_capacity', toolName: 'run', args: { command: 'node scratch/echo.tsshould-not-run' } }],
    '',
    budget.maxPromptTokens,
    false,
  );

  assert.equal(approvalRequestCount, 0);
  assert.equal(events.some((event) => event.kind === 'turn_command_start'), false);
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.safe, false);
  assert.equal(commands[0]?.exitCode, null);
  assert.match(commands[0]?.reason ?? '', /context budget exhausted/u);
  assert.match(commands[0]?.reason ?? '', /prompt_tokens=\d+ max_prompt_tokens=\d+ remaining_tool_tokens=0/u);
  assert.match(commands[0]?.output ?? '', /tool was not executed/u);
  assert.match(JSON.stringify(transcript.getMessages()), /Reissue the action after compaction/u);
  assert.equal(counters.rejectedCalls, 1);
  assert.equal(counters.invalidResponses, 0);
  const resultEvent = events.find((event) => event.kind === 'turn_command_result');
  assert.equal(resultEvent?.rejectionKind, 'budget');
  assert.equal(resultEvent?.exitCode, null);
});

test('every action of a zero-capacity batch is rejected without execution, in order', async () => {
  let approvalRequestCount = 0;
  const approvalGate: ApprovalRequester = {
    request(): Promise<{ kind: 'approve' }> {
      approvalRequestCount += 1;
      return Promise.resolve({ kind: 'approve' });
    },
  };
  const root = createManagedTempDir('siftkit-zero-capacity-batch-');
  const commandTexts = ['node scratch/echo.tsone', 'node scratch/echo.tstwo', 'node scratch/echo.tsthree'];
  const mockCommandResults = Object.fromEntries(commandTexts.map((text) => [
    buildRepoToolRequestedCommand('run', { command: text }),
    { exitCode: 0, stdout: text, stderr: '' },
  ]));
  const { processor, commands, budget, events } = makeProcessor(
    root,
    ['run'],
    'repo-search',
    approvalGate,
    mockCommandResults,
  );

  await processor.executeBatch(
    1,
    commandTexts.map((text, index) => ({
      kind: 'tool' as const,
      callId: `zero_capacity_${index}`,
      toolName: 'run',
      args: { command: text },
    })),
    '',
    budget.maxPromptTokens,
    false,
  );

  assert.equal(approvalRequestCount, 0);
  assert.equal(events.some((event) => event.kind === 'turn_command_start'), false);
  assert.equal(commands.length, 3);
  assert.deepEqual(
    commands.map((entry) => entry.command),
    commandTexts.map((text) => buildRepoToolRequestedCommand('run', { command: text })),
  );
  for (const entry of commands) {
    assert.equal(entry.safe, false);
    assert.equal(entry.exitCode, null);
    assert.match(entry.reason ?? '', /context budget exhausted/u);
  }
});

test('a tool with one token of capacity still executes', async () => {
  const root = createManagedTempDir('siftkit-one-token-capacity-');
  const command = buildRepoToolRequestedCommand('run', { command: 'node scratch/echo.tsruns' });
  const { processor, commands, budget, events } = makeProcessor(
    root,
    ['run'],
    'repo-search',
    null,
    { [command]: { exitCode: 0, stdout: 'runs', stderr: '' } },
  );

  await processor.executeBatch(
    1,
    [{ kind: 'tool', callId: 'one_token', toolName: 'run', args: { command: 'node scratch/echo.tsruns' } }],
    '',
    budget.maxPromptTokens - 1,
    false,
  );

  assert.equal(events.some((event) => event.kind === 'turn_command_start'), true);
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.safe, true);
  assert.equal(commands[0]?.exitCode, 0);
});

// Regression: a past-end read cut by the per-tool budget carries non-numbered segments (the
// past-end notice, the EOF marker). The recorded window must cover only the numbered lines the
// model actually received, so the cut notice's continuation offset lands on the first unread line.
test('a budget-cut past-end read records only the shown lines, so the notice offset continues without a gap', async () => {
  const root = createManagedTempDir('siftkit-cut-past-end-read-');
  fs.writeFileSync(path.join(root, 'big.ts'), Array.from({ length: 300 }, (unused, index) => `line-${index + 1}`).join('\n') + '\n', 'utf8');
  const { processor, commands, budget } = makeProcessor(root, ['read'], 'repo-agent');
  // Leaves a 140-token allowance: big enough for the cut to keep a few lines, small enough to cut.
  const promptTokenCount = budget.maxPromptTokens - 140;
  await processor.executeBatch(1, [{ kind: 'tool', callId: 'cut_past_end', toolName: 'read', args: { path: 'big.ts', offset: 1000 } }], '', promptTokenCount, false);

  const firstOutput = String(commands[0]?.promptOutput ?? '');
  assert.match(firstOutput, /offset 1000 is past the end of big\.ts \(300 lines\); showing lines 261-300\./u);
  assert.match(firstOutput, /Cut by the per-tool context limit/u);
  // The 40-line window carried 42 segments (notice + 40 lines + EOF marker); the notice must
  // count the 40 file lines, and its shown count must match the numbered lines actually shown.
  const shown = firstOutput.split(/\r?\n/u).filter((line) => /^\d+:/u.test(line)).length;
  assert.ok(shown > 0);
  assert.match(firstOutput, new RegExp(`Cut by the per-tool context limit: showing the first ${String(shown)} of 40 lines\\. Continue with offset=(\\d+)\\.`));
  const continueMatch = /Continue with offset=(\d+)/u.exec(firstOutput);
  assert.ok(continueMatch);
  const continueOffset = Number(continueMatch[1]);
  // The recorded window (the transcript's rewritten command) must end exactly where the continuation begins.
  const recorded = /^read path="big\.ts" offset=(\d+) limit=(\d+)$/u.exec(String(commands[0]?.command ?? ''));
  assert.ok(recorded, String(commands[0]?.command));
  assert.equal(Number(recorded[1]) + Number(recorded[2]), continueOffset, 'the recorded window must end at the continuation offset');

  await processor.executeBatch(2, [{ kind: 'tool', callId: 'cut_past_end_continuation', toolName: 'read', args: { path: 'big.ts', offset: continueOffset } }], '', promptTokenCount, false);
  const secondOutput = String(commands.at(-1)?.promptOutput ?? '');
  assert.ok(secondOutput.startsWith(`${String(continueOffset)}: `), `the continuation must return line ${String(continueOffset)} first: ${secondOutput.slice(0, 80)}`);
});

// Regression: the repetition guard's warning line is a segment, not a line; a cut that follows
// it must still record only the numbered lines the model received.
test('a budget-cut read whose output trips the repetition guard records only the numbered lines it shows', async () => {
  const root = createManagedTempDir('siftkit-cut-guarded-read-');
  // The final line of the window repeats one token ten times, so the guard cuts the output there.
  const lines = [...Array.from({ length: 99 }, () => 'alpha beta gamma delta'),
    'omega omega omega omega omega omega omega omega omega omega',
    ...Array.from({ length: 100 }, () => 'alpha beta gamma delta')];
  fs.writeFileSync(path.join(root, 'repeat.ts'), lines.join('\n') + '\n', 'utf8');
  const { processor, commands, budget } = makeProcessor(root, ['read'], 'repo-agent');
  const promptTokenCount = budget.maxPromptTokens - 140;
  await processor.executeBatch(1, [{ kind: 'tool', callId: 'cut_guarded', toolName: 'read', args: { path: 'repeat.ts', offset: 1, limit: 100 } }], '', promptTokenCount, false);

  const firstOutput = String(commands[0]?.promptOutput ?? '');
  assert.match(firstOutput, /^SiftKit stopped tool output early: /u);
  assert.match(firstOutput, /Cut by the per-tool context limit/u);
  const shown = firstOutput.split(/\r?\n/u).filter((line) => /^\d+:/u.test(line)).length;
  assert.ok(shown > 0);
  // The 100-line window carried 101 segments (warning + 100 lines); the notice counts the 100 lines.
  assert.match(firstOutput, new RegExp(`Cut by the per-tool context limit: showing the first ${String(shown)} of 100 lines\\. Continue with offset=(\\d+)\\.`));
  const continueMatch = /Continue with offset=(\d+)/u.exec(firstOutput);
  assert.ok(continueMatch);
  const continueOffset = Number(continueMatch[1]);
  const recorded = /^read path="repeat\.ts" offset=(\d+) limit=(\d+)$/u.exec(String(commands[0]?.command ?? ''));
  assert.ok(recorded, String(commands[0]?.command));
  assert.equal(Number(recorded[1]) + Number(recorded[2]), continueOffset, 'the recorded window must end at the continuation offset');

  await processor.executeBatch(2, [{ kind: 'tool', callId: 'cut_guarded_continuation', toolName: 'read', args: { path: 'repeat.ts', offset: continueOffset } }], '', promptTokenCount, false);
  const secondOutput = String(commands.at(-1)?.promptOutput ?? '');
  assert.ok(secondOutput.startsWith(`${String(continueOffset)}: `), `the continuation must return line ${String(continueOffset)} first: ${secondOutput.slice(0, 80)}`);
});

/** Executes one batch per turn against a real journal and returns the recorder plus the journal store. */
function recordedProcessor(root: string) {
  const session = createTestChatSession(root);
  const recorder = createTestChatRunRecorder(root, session, getDefaultConfigObject());
  const made = makeProcessor(root, ['ls'], 'repo-search', null, undefined, { evidenceRecorder: recorder });
  const store = new ChatJournalStore(getRuntimeDatabase(path.join(root, 'runtime.sqlite')));
  return { ...made, recorder, store };
}

function ls(callId: string, dir: string): AgentLoopToolAction {
  return { kind: 'tool', callId, toolName: 'ls', args: { path: dir } };
}

for (const [label, thirdBatch, collapsedCount, freshIndex] of [
  ['first', [ls('c1', '.'), ls('c2', 'subdir')], 1, 1],
  ['twice before a fresh call', [ls('c1', '.'), ls('c2', '.'), ls('c3', 'subdir')], 2, 2],
  ['for every call', [ls('c1', '.'), ls('c2', '.')], 2, null],
] as const) test(`a duplicate collapsed ${label} keeps every call's original identity and replays as completed`, async () => {
  const root = createManagedTempDir('siftkit-collapse-');
  fs.mkdirSync(path.join(root, 'subdir'), { recursive: true });
  const { processor, recorder, store, transcript } = recordedProcessor(root);
  await processor.executeBatch(1, [ls('a1', '.')], '', 0, false);
  await processor.executeBatch(2, [ls('b1', '.')], '', 0, false);
  await processor.executeBatch(3, thirdBatch, '', 0, false);

  const events = [...store.readAll(recorder.operationId)];
  const proposals = events.flatMap(envelope => envelope.event.kind === 'tool_proposed' && envelope.event.call.turn === 3 ? [envelope.event.call] : []);
  assert.deepEqual(proposals.map(call => call.indexInBatch), thirdBatch.map((_, index) => index));
  const collapsed = proposals.filter(call => thirdBatch.find(action => action.callId === call.toolCallId)?.args.path === '.');
  assert.equal(collapsed.length, collapsedCount);
  const splices = events.flatMap(envelope => envelope.event.kind === 'context_spliced' && envelope.event.coalescedToolCallIds.length > 0 ? [envelope.event] : []);
  assert.deepEqual(splices.map(splice => splice.reason), collapsed.map(() => 'tool_result_replaced'));
  assert.deepEqual(splices.flatMap(splice => splice.coalescedToolCallIds), collapsed.map(call => call.displayToolCallId));
  for (const call of collapsed) {
    assert.equal(events.some(envelope => envelope.event.kind === 'tool_result' && envelope.event.call.displayToolCallId === call.displayToolCallId
      && envelope.event.executionState === 'rejected'), true);
  }

  const finalized = events.flatMap(envelope => envelope.event.kind === 'tool_result_finalized' && envelope.event.call.turn === 3 ? [envelope.event.call] : []);
  if (freshIndex === null) {
    assert.deepEqual(finalized, []);
  } else {
    assert.deepEqual(finalized, [proposals[freshIndex]]);
    assert.equal(finalized[0]?.indexInBatch, freshIndex);
  }
  assert.equal(events.filter(envelope => envelope.event.kind === 'tool_started').length, 1 + thirdBatch.length - collapsedCount);

  const replay = replayChatContext(events);
  assert.equal(replay.status, 'ok');
  assert.equal(findPlannerContextViolation(replay.messages), null);
  assert.deepEqual(replay.messages, transcript.getMessages());
  for (const call of collapsed) assert.equal(replay.messages.some(message => message.tool_call_id === call.toolCallId), false);
});

for (const [label, actions] of [
  ['unknown tool name', [{ kind: 'tool', callId: 'x1', toolName: 'not_a_tool', args: { anything: 1 } }]],
  ['disallowed tool name', [{ kind: 'tool', callId: 'x1', toolName: 'grep', args: { pattern: 'needle', path: '.' } }]],
  ['invalid arguments', [{ kind: 'tool', callId: 'x1', toolName: 'ls', args: { path: 42 } }]],
  ['invalid arguments before a valid sibling', [{ kind: 'tool', callId: 'x1', toolName: 'ls', args: { path: 42 } }, ls('x2', '.')]],
] satisfies [string, AgentLoopToolAction[]][]) test(`a processor-level ${label} is journalled as proposal then rejection before its exchange`, async () => {
  const root = createManagedTempDir('siftkit-invalid-journal-');
  const { processor, recorder, store, transcript, events: logged } = recordedProcessor(root);
  await processor.executeBatch(1, actions, '', 0, false);
  const kinds = [...store.readAll(recorder.operationId)].map(envelope => envelope.event.kind).filter(kind => kind.startsWith('tool_') || kind === 'context_spliced');
  assert.equal(kinds[0], 'tool_proposed');
  assert.equal(kinds[1], 'tool_result');
  assert.equal(kinds.at(-1), 'context_spliced');
  const events = [...store.readAll(recorder.operationId)];
  const rejected = events.flatMap(envelope => envelope.event.kind === 'tool_result' && envelope.event.executionState === 'rejected' ? [envelope.event] : []);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.call.toolCallId, 'x1');
  assert.equal(logged.filter(event => event.kind === 'turn_action_invalid').length, 1, 'counted once; a valid sibling may decay it afterwards');
  const replay = replayChatContext(events);
  assert.equal(replay.status, 'ok');
  assert.deepEqual(replay.messages, transcript.getMessages());
  assert.equal(transcript.getMessages().filter(message => message.role === 'tool').length, actions.length);
});

test('a parser-rejected native call is durably rejected with its validated identity and arguments', async () => {
  const root = createManagedTempDir('siftkit-invalid-response-');
  const { processor, recorder, store, counters, transcript, commands } = recordedProcessor(root);
  const outcome = processor.recordInvalidResponse(1, { callId: 'call_bad', toolName: 'read', args: { raw: '{not json' }, rawArguments: '{not json',
    message: 'Tool "read" returned invalid JSON arguments.', thinkingText: 'thinking' });
  assert.equal(outcome, 'next');
  assert.equal(counters.invalidResponses, 1);
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.safe, false);
  const events = [...store.readAll(recorder.operationId)];
  const proposal = events.flatMap(envelope => envelope.event.kind === 'tool_proposed' ? [envelope.event] : [])[0];
  assert.deepEqual(proposal?.arguments, { raw: '{not json' });
  assert.equal(proposal?.call.toolCallId, 'call_bad');
  assert.equal(events.some(envelope => envelope.event.kind === 'tool_started'), false);
  const messages = transcript.getMessages();
  assert.equal(messages.at(-2)?.tool_calls?.[0]?.id, 'call_bad');
  assert.equal(messages.at(-2)?.reasoning_content, 'thinking');
  assert.equal(messages.at(-1)?.tool_call_id, 'call_bad');
  assert.equal(messages.at(-1)?.content, 'Tool "read" returned invalid JSON arguments.');
  assert.deepEqual(replayChatContext(events).messages, messages);
});

test('native finish feedback closes the worker call in live and replayed history without consuming invalid responses', () => {
  const { processor, recorder, store, counters, transcript } = recordedProcessor(createManagedTempDir('siftkit-finish-feedback-'));
  const args = { status: 'completed', deviations: [] };
  processor.recordWorkerFinish(1, 'failed-check', args, 'Reviewing', 'Run lint again.');
  processor.recordWorkerFinish(2, 'accepted', args, 'Done', null);
  const messages = transcript.getMessages();
  assert.equal(messages.at(-4)?.tool_calls?.[0]?.function.name, 'finish');
  assert.equal(messages.at(-4)?.reasoning_content, 'Reviewing');
  assert.equal(messages.at(-3)?.tool_call_id, 'failed-check');
  assert.equal(messages.at(-3)?.content, 'Run lint again.');
  assert.equal(messages.at(-1)?.tool_call_id, 'accepted');
  assert.equal(counters.invalidResponses, 0);
  assert.deepEqual(replayChatContext([...store.readAll(recorder.operationId)]).messages, messages);
});

test('repeated parser-rejected responses still hit the invalid-response ceiling', async () => {
  const root = createManagedTempDir('siftkit-invalid-ceiling-');
  const { processor, counters } = recordedProcessor(root);
  const outcomes: string[] = [];
  for (let turn = 1; turn <= 3; turn += 1) {
    outcomes.push(processor.recordInvalidResponse(turn, { callId: `c${String(turn)}`, toolName: 'read', args: {}, rawArguments: '{}', message: 'bad',
      thinkingText: '' }));
  }
  assert.equal(outcomes.includes('stop_batch'), true);
  assert.equal(counters.reason, 'invalid_response_limit');
});

for (const [kind, failAt] of [['proposal', 'tool_proposed'], ['rejected result', 'tool_result'], ['context splice', 'context_spliced']] as const) {
  test(`a failed ${kind} write stops the rejection before any later step`, async () => {
    const root = createManagedTempDir('siftkit-invalid-fault-');
    const { processor, recorder, store, counters, transcript, commands, database } = { ...recordedProcessor(root), database: getRuntimeDatabase(path.join(root, 'runtime.sqlite')) };
    const before = transcript.getMessages().length;
    database.exec(`CREATE TRIGGER reject_write BEFORE INSERT ON chat_run_events WHEN NEW.kind='${failAt}' BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END;`);
    await assert.rejects(processor.executeBatch(1, [{ kind: 'tool', callId: 'x1', toolName: 'ls', args: { path: 42 } }], '', 0, false), /journal unavailable/u);
    database.exec('DROP TRIGGER reject_write');
    assert.equal(transcript.getMessages().length, before);
    const kinds = [...store.readAll(recorder.operationId)].map(envelope => envelope.event.kind);
    assert.equal(kinds.includes(failAt), false);
    if (failAt !== 'context_spliced') {
      assert.equal(counters.invalidResponses, 0);
      assert.equal(commands.length, 0);
    }
  });
}

const ASK_USER_ACTION: AgentLoopToolAction = { kind: 'tool', callId: 'ask_call_1', toolName: 'ask_user', args: { question: 'Which database?', choices: ['PostgreSQL', 'SQLite'] } };

test('ask_user parks on the question gate the run was given and returns the answer as the tool result', async () => {
  const root = createManagedTempDir('siftkit-ask-user-gate-');
  const controller = new AbortController();
  const gate = new QuestionGate({ abortSignal: controller.signal, recordQuestionRequested: () => {}, recordQuestionResolved: () => {} });
  const { processor, commands } = makeProcessor(root, ['ask_user'], 'repo-search', null, undefined, { questionGate: gate });
  const running = processor.executeBatch(1, [ASK_USER_ACTION], '', 0, false);
  while (gate.pendingQuestionId === null) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gate.answer(gate.pendingQuestionId, { choiceIndex: 1, note: '' }), 'answered');
  await running;
  assert.match(commands[0]?.output ?? '', /^The user chose: SQLite$/mu);
});

test('ask_user in a run without a question gate fails loudly instead of running as a repository tool', async () => {
  const root = createManagedTempDir('siftkit-ask-user-no-gate-');
  const { processor } = makeProcessor(root, ['ask_user']);
  await assert.rejects(processor.executeBatch(1, [ASK_USER_ACTION], '', 0, false), /ask_user reached a run without a web chat question gate/u);
});

// The failures end the raw output's first lines; validation shaping keeps only the 100 noise lines' last 50.
test('a validation run leads with the digest of its raw output, taken before shaping keeps its last 50 lines', async () => {
  const root = createManagedTempDir('siftkit-run-digest-');
  const noise = Array.from({ length: 100 }, (unused, index) => `noise line ${index} of the test log`);
  const output = [readDigestFixture('pytest/fail.txt').trimEnd(), ...noise].join('\n');
  const npmTest = buildRepoToolRequestedCommand('run', { command: 'npm test' });
  const { processor, commands } = makeProcessor(root, ['run'], 'repo-agent', null, {
    [npmTest]: { exitCode: 1, stdout: output, stderr: '' },
    [STABLE_COMMAND]: { exitCode: 0, stdout: 'stable\n', stderr: '' },
  });
  await processor.executeBatch(1, [{ kind: 'tool', callId: 'test_call_digest_1', toolName: 'run', args: { command: 'npm test' } }], '', 0, false);
  await processor.executeBatch(2, [{ kind: 'tool', callId: 'test_call_digest_2', toolName: 'run', args: { command: 'node scratch/echo.tsstable' } }], '', 0, false);
  const digest = digestOutput(output)?.text ?? null;
  assert.ok(digest !== null);
  assert.match(digest, /^Digest of the whole output:\npytest: FAILED \(2 failed, 1 passed\)\n/u);
  const shown = commands[0]?.promptOutput ?? '';
  assert.ok(shown.startsWith(`${digest}\n`), shown);
  assert.match(shown, /\d+ lines omitted from validation command output\./u);
  assert.doesNotMatch(shown, /short test summary info/u, 'the shaped tail itself holds none of the failures');
  assert.doesNotMatch(commands[1]?.promptOutput ?? '', /Digest of the whole output/u);
});

// The same raw output, windowed and unwindowed: only the windowed digest may say it is not the whole output.
test('a windowed run leads with a digest that names the bytes its output window dropped', async () => {
  const root = createManagedTempDir('siftkit-run-window-digest-');
  const output = readDigestFixture('pytest/fail.txt').trimEnd();
  const droppedBytes = 4_823_451;
  const windowed = buildRepoToolRequestedCommand('run', { command: 'npm test' });
  const unwindowed = buildRepoToolRequestedCommand('run', { command: 'node scratch/run-pytest.ts' });
  const { processor, commands } = makeProcessor(root, ['run'], 'repo-agent', null, {
    [windowed]: { exitCode: 1, stdout: output, stderr: '', droppedBytes },
    [unwindowed]: { exitCode: 1, stdout: output, stderr: '' },
    [STABLE_COMMAND]: { exitCode: 0, stdout: 'stable\n', stderr: '' },
  });
  await processor.executeBatch(1, [{ kind: 'tool', callId: 'test_call_window_digest_1', toolName: 'run', args: { command: 'npm test' } }], '', 0, false);
  await processor.executeBatch(2, [{ kind: 'tool', callId: 'test_call_window_digest_2', toolName: 'run', args: { command: 'node scratch/run-pytest.ts' } }], '', 0, false);
  const shown = commands[0]?.promptOutput ?? '';
  const digest = digestOutput(output, droppedBytes)?.text ?? '';
  assert.ok(digest.length > 0);
  assert.ok(shown.startsWith(`${digest}\n`), shown);
  assert.match(shown, /^Digest of the visible output \(4823451 bytes dropped mid-stream\):\npytest: FAILED/u);
  assert.doesNotMatch(shown, /^Digest of the whole output:/u, 'the windowed digest does not claim whole-output coverage');
  assert.match(commands[1]?.promptOutput ?? '', /^Digest of the whole output:\npytest: FAILED/u, 'the unwindowed run keeps the whole-output heading');
});

// The real case: a worker's passing suite once came back as 153,089 characters, about 60,000 tokens of its context.
test('a recognised check that passed comes back as its verdict and a capped tail', async () => {
  const root = createManagedTempDir('siftkit-run-pass-');
  const output = readDigestFixture('node-test/real-run-pass.txt');
  const auto = { command: 'node .\\src\\test-runner\\run-tests.ts orchestrator contracts' };
  const full = { command: 'node .\\src\\test-runner\\run-tests.ts contracts orchestrator' };
  const failing = { command: 'node .\\src\\test-runner\\run-tests.ts orchestrator' };
  const { processor, commands } = makeProcessor(root, ['run'], 'repo-agent', null, {
    [buildRepoToolRequestedCommand('run', auto)]: { exitCode: 0, stdout: output, stderr: '' },
    [buildRepoToolRequestedCommand('run', full)]: { exitCode: 0, stdout: `${output}full run\n`, stderr: '' },
    [buildRepoToolRequestedCommand('run', failing)]: { exitCode: 1, stdout: output, stderr: '' },
  });
  for (const [turn, args] of [[1, auto], [2, full], [3, failing]] as const) {
    await processor.executeBatch(turn, [{ kind: 'tool', callId: `test_call_pass_${turn}`, toolName: 'run', args }], '', 0, false);
  }
  const [passed = '', fullOutput = '', exitedNonZero = ''] = commands.map((command) => command.promptOutput ?? '');
  const digest = 'Digest of the whole output:\nnode:test: passed (263 tests, 263 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo)\n';
  assert.ok(passed.startsWith(digest), passed.slice(0, 300));
  assert.ok(estimateTokenCount(undefined, passed.slice(digest.length)) <= OUTPUT_TAIL_CAP_TOKENS, passed.slice(digest.length));
  assert.match(passed, /ℹ duration_ms 40987\.0442/u, 'the tail still ends with the runner summary');
  assert.ok(fullOutput.startsWith(digest));
  assert.match(fullOutput, /full run/u);
  assert.doesNotMatch(fullOutput, /assistant public contracts round-trip/u);
  assert.match(exitedNonZero, /ℹ duration_ms 40987\.0442/u, 'a nonzero exit keeps its tail whatever the digest says');
});

test('a run leads with the digest over its unshaped output', async () => {
  const root = createManagedTempDir('siftkit-run-validation-');
  const output = readDigestFixture('pytest/fail.txt').trimEnd();
  const args = { command: 'node scratch/cat-log.ts' };
  const { processor, commands } = makeProcessor(root, ['run'], 'repo-agent', null, {
    [buildRepoToolRequestedCommand('run', args)]: { exitCode: 0, stdout: output, stderr: '' },
    [STABLE_COMMAND]: { exitCode: 0, stdout: 'stable\n', stderr: '' },
  });
  await processor.executeBatch(1, [{ kind: 'tool', callId: 'test_call_full_1', toolName: 'run', args }], '', 0, false);
  await processor.executeBatch(2, [{ kind: 'tool', callId: 'test_call_full_2', toolName: 'run', args: { command: 'node scratch/echo.tsstable' } }], '', 0, false);
  const shown = commands[0]?.promptOutput ?? '';
  const digest = digestOutput(output)?.text ?? '';
  assert.ok(digest.length > 0);
  assert.ok(shown.startsWith(`${digest}\n`), shown);
  assert.match(shown, /short test summary info/u, 'the whole raw output follows the digest');
  assert.doesNotMatch(shown, /lines omitted from validation command output/u);
});

// A compaction shrinks the prompt but keeps none of what was read, so the deadline holds until a write lands.
test('a worker past its exploration deadline stays held to writing after its prompt shrinks, until a write lands', async () => {
  const root = createManagedTempDir('siftkit-edit-deadline-');
  const { processor, events, budget } = makeProcessor(root, ['ls', 'write', 'read'], 'repo-agent');
  const ls = (callId: string, dir: string) => ({ kind: 'tool' as const, callId, toolName: 'ls', args: { path: dir } });
  const deadlineRejections = () => events.filter((event) => event.kind === 'turn_command_result'
    && /^Edit deadline:/u.test(String(event.rejectionReason))).length;

  await processor.executeBatch(1, [ls('deadline_1', '.')], '', 0, false);
  await processor.executeBatch(2, [ls('deadline_2', 'sub_a')], '', budget.explorationDeadlinePromptTokens(0), false);
  await processor.executeBatch(3, [ls('deadline_3', 'sub_b')], '', 100, false);
  assert.equal(deadlineRejections(), 2, 'refused once the growth reached the deadline, and again after the prompt shrank');

  await processor.executeBatch(4, [{ kind: 'tool', callId: 'deadline_4', toolName: 'write', args: { path: 'notes.txt', content: 'n\n' } }], '', 100, false);
  await processor.executeBatch(5, [{ kind: 'tool', callId: 'deadline_5', toolName: 'read', args: { path: 'notes.txt' } }], '', 100, false);
  assert.equal(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8'), 'n\n');
  assert.equal(deadlineRejections(), 2, 'the first write lifts the deadline');
});

// A chat history at 76% of the window must not be refused on its first reads: the deadline is a share of the room left.
test('a worker starting past three quarters of its window keeps reading up to the deadline in its remaining room', async () => {
  const root = createManagedTempDir('siftkit-edit-deadline-baseline-');
  fs.mkdirSync(path.join(root, 'sub_a'));
  fs.mkdirSync(path.join(root, 'sub_b'));
  const { processor, events, budget } = makeProcessor(root, ['ls', 'write'], 'repo-agent', null, undefined, { totalContextTokens: 200_000 });
  const ls = (callId: string, dir: string) => ({ kind: 'tool' as const, callId, toolName: 'ls', args: { path: dir } });
  const deadlineRejections = () => events.filter((event) => event.kind === 'turn_command_result'
    && /Edit deadline|Plan deadline/u.test(String(event.rejectionReason))).length;

  const oversizedStart = Math.floor(budget.totalContextTokens * 0.76);
  await processor.executeBatch(1, [ls('baseline_1', '.')], '', oversizedStart, false);
  await processor.executeBatch(2, [ls('baseline_2', 'sub_a')], '', oversizedStart + 2_000, false);
  await processor.executeBatch(3, [ls('baseline_3', 'sub_b')], '', budget.explorationDeadlinePromptTokens(oversizedStart) - 1, false);
  assert.equal(deadlineRejections(), 0, 'reads run up to one token short of the deadline');
  const executed = events.filter((event) => event.kind === 'turn_command_result');
  assert.equal(executed.length, 3, 'every read ran');
  for (const entry of executed) assert.equal(entry.rejectionKind, undefined, String(entry.rejectionReason));
});

// The same late start trips at the deadline in its remaining room and stays held across a compaction until a write.
test('a worker starting past three quarters of its window trips the deadline in its remaining room, and stays held', async () => {
  const root = createManagedTempDir('siftkit-edit-deadline-growth-');
  const { processor, events, budget } = makeProcessor(root, ['ls', 'write', 'read'], 'repo-agent', null, undefined, { totalContextTokens: 200_000 });
  const ls = (callId: string, dir: string) => ({ kind: 'tool' as const, callId, toolName: 'ls', args: { path: dir } });
  const deadlineRejections = () => events.filter((event) => event.kind === 'turn_command_result'
    && /^Edit deadline:/u.test(String(event.rejectionReason))).length;

  const oversizedStart = Math.floor(budget.totalContextTokens * 0.76);
  await processor.executeBatch(1, [ls('growth_1', '.')], '', oversizedStart, false);
  await processor.executeBatch(2, [ls('growth_2', 'sub_a')], '', budget.explorationDeadlinePromptTokens(oversizedStart), false);
  await processor.executeBatch(3, [ls('growth_3', 'sub_b')], '', 100, false);
  assert.equal(deadlineRejections(), 2, 'refused at the deadline, and again after the prompt shrank');

  await processor.executeBatch(4, [{ kind: 'tool', callId: 'growth_4', toolName: 'write', args: { path: 'notes.txt', content: 'n\n' } }], '', 100, false);
  await processor.executeBatch(5, [{ kind: 'tool', callId: 'growth_5', toolName: 'read', args: { path: 'notes.txt' } }], '', 100, false);
  assert.equal(deadlineRejections(), 2, 'the first write lifts the deadline');
});

// A deadline past the compaction point never fires, so one token short of compaction must already be held.
test('a worker is held to writing before its compaction point, however large its first prompt', async () => {
  for (const { totalContextTokens, firstPromptTokens } of [
    { totalContextTokens: 200_000, firstPromptTokens: 152_000 }, // a chat history at 76% of the window
    { totalContextTokens: 100_000, firstPromptTokens: 12_000 }, // a fresh run whose system prompt and task fill 12%
  ]) {
    const label = `${String(totalContextTokens)}-token window starting at ${String(firstPromptTokens)}`;
    const root = createManagedTempDir('siftkit-edit-deadline-room-');
    fs.mkdirSync(path.join(root, 'sub_a'));
    const { processor, events, budget } = makeProcessor(root, ['ls', 'write'], 'repo-agent', null, undefined, { totalContextTokens });
    const ls = (callId: string, dir: string) => ({ kind: 'tool' as const, callId, toolName: 'ls', args: { path: dir } });
    const deadlineRejections = () => events.filter((event) => event.kind === 'turn_command_result'
      && /^Edit deadline:/u.test(String(event.rejectionReason))).length;

    await processor.executeBatch(1, [ls('room_1', '.')], '', firstPromptTokens, false);
    assert.equal(deadlineRejections(), 0, `${label}: the first turn reads`);
    await processor.executeBatch(2, [ls('room_2', 'sub_a')], '', budget.maxPromptTokens - 1, false);
    assert.equal(deadlineRejections(), 1, `${label}: one token short of compaction, reading has stopped`);
  }
});
