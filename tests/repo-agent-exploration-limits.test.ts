import assert from 'node:assert/strict';
import test from 'node:test';

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { JsonObject, JsonSerializable } from '../src/lib/json-types.ts';
import { runTaskLoop } from '../src/repo-search/engine.ts';
import { RepoSearchRuntimeProfile } from '../src/repo-search/engine/runtime-profile.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { TEST_THROUGHPUT_AUDIT_OPERATION } from './_test-helpers.ts';
import { parseLoggedEvent } from './helpers/logged-events.ts';
import { createMockLoopDefaults } from './helpers/mock-loop-defaults.ts';
import { repoAgentFinishResponses } from './helpers/repo-agent-mock-responses.ts';
import { DEADLINE_GROWTH_READ_TOKENS, writeSizedReadFile } from './helpers/sized-read-file.ts';

const MOCK_LOOP_DEFAULTS = createMockLoopDefaults('siftkit-exploration-limits-');

function memoryLogger(events: JsonObject[]) {
  return { path: 'memory', write(event: Record<string, JsonSerializable>) { events.push(parseLoggedEvent(event)); } };
}

test('a worker run that only reads is refused before approval and names the read tools', async () => {
  const events: JsonObject[] = [];
  await runTaskLoop({ id: 'worker', question: 'Check the readme.' }, {
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, ...MOCK_LOOP_DEFAULTS,
    plannerToolDefinitions: resolveRepoSearchPlannerToolDefinitions(['run']),
    runtimeProfile: new RepoSearchRuntimeProfile('repo-agent'), maxTurns: 4, minToolCallsBeforeFinish: 0, mockCommandResults: {},
    mockResponses: [{ toolCalls: [{ name: 'run', arguments: { command: 'Get-Content README.md | Select-String install' } }] },
      ...repoAgentFinishResponses('done')],
    logger: memoryLogger(events),
  });
  const run = events.find((event) => event.kind === 'turn_command_result' && event.toolName === 'run');
  assert.equal(run?.rejectionKind, 'safety');
  assert.match(String(run?.rejectionReason), /^`Get-Content` only reads: use your read, grep, find, ls, or git tool instead\./u);
});

const read = (file: string) => ({ toolCalls: [{ name: 'read', arguments: { path: file } }] });
// A late history of about 78k tokens in a 100k window: however large, history alone never trips the deadline,
// which the run's own growth from its first measured turn must reach.
const LATE_HISTORY = [{ role: 'assistant' as const, content: 'H'.repeat(312_000) }];

// Real case (run e85529c8): agent-endpoints read for 93 turns and two context windows and wrote nothing.
// The deadline is the run's own prompt growth from its first measured turn, so the run must explore the three
// quarters itself: the sized reads carry its growth past the 150,000 deadline of a 200,000 window, and the
// next read is the one the deadline refuses until a write lands.
test('a worker that has explored three quarters of its context with nothing written may only write, then reads again', async () => {
  const events: JsonObject[] = [];
  for (const [index, tokens] of DEADLINE_GROWTH_READ_TOKENS.entries()) {
    writeSizedReadFile(MOCK_LOOP_DEFAULTS.repoRoot, `explore-${index + 1}.txt`, tokens);
  }
  writeFileSync(join(MOCK_LOOP_DEFAULTS.repoRoot, 'explore-stop.txt'), 'stop\n', 'utf8');
  await runTaskLoop({ id: 'worker', question: 'Add notes.txt.' }, {
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, ...MOCK_LOOP_DEFAULTS,
    plannerToolDefinitions: resolveRepoSearchPlannerToolDefinitions(['read', 'write']),
    runtimeProfile: new RepoSearchRuntimeProfile('repo-agent'), maxTurns: 45, minToolCallsBeforeFinish: 0, mockCommandResults: {},
    totalContextTokens: 200_000,
    mockResponses: [
      ...DEADLINE_GROWTH_READ_TOKENS.map((unused, index) => read(`explore-${index + 1}.txt`)),
      read('explore-stop.txt'),
      { toolCalls: [{ name: 'write', arguments: { path: 'notes.txt', content: 'notes\n' } }] },
      read('notes.txt'), ...repoAgentFinishResponses('done')],
    logger: memoryLogger(events),
  });
  const results = events.filter((event) => event.kind === 'turn_command_result');
  // Only a rejected result carries its tool name, so the results are in call order:
  // thirteen successful reads, the refused read, the write, and the read after it.
  assert.equal(results.length, 16);
  assert.equal(results[13]?.toolName, 'read');
  assert.equal(results[13]?.rejectionKind, 'budget');
  assert.match(String(results[13]?.rejectionReason),
    /^Edit deadline: the prompt is [\d,]+ of 200,000 context tokens and nothing has been written yet\./u);
  for (let index = 0; index < 13; index += 1) assert.equal(results[index]?.exitCode, 0, `read ${index + 1} ran`);
  assert.equal(results[14]?.exitCode, 0, 'the write runs');
  assert.equal(results[15]?.exitCode, 0, 'after the first write, reading is allowed again');
});

test('a worker without edit or write tools is never held to the edit deadline', async () => {
  const events: JsonObject[] = [];
  await runTaskLoop({ id: 'worker', question: 'Read the readme.' }, {
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, ...MOCK_LOOP_DEFAULTS,
    plannerToolDefinitions: resolveRepoSearchPlannerToolDefinitions(['read']),
    runtimeProfile: new RepoSearchRuntimeProfile('repo-agent'), maxTurns: 4, minToolCallsBeforeFinish: 0, mockCommandResults: {},
    totalContextTokens: 100_000, historyMessages: LATE_HISTORY,
    mockResponses: [read('README.md'), ...repoAgentFinishResponses('done')],
    logger: memoryLogger(events),
  });
  const reads = events.filter((event) => event.kind === 'turn_command_result' && event.toolName === 'read');
  assert.doesNotMatch(String(reads[0]?.rejectionReason), /Edit deadline/u);
});
