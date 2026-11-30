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
/** Writes the sized reads that carry a 200,000-token run past its exploration deadline, plus a small stop file. */
function writeDeadlineReads(): void {
  for (const [index, tokens] of DEADLINE_GROWTH_READ_TOKENS.entries()) {
    writeSizedReadFile(MOCK_LOOP_DEFAULTS.repoRoot, `explore-${index + 1}.txt`, tokens);
  }
  writeFileSync(join(MOCK_LOOP_DEFAULTS.repoRoot, 'explore-stop.txt'), 'stop\n', 'utf8');
}
const deadlineReads = () => [...DEADLINE_GROWTH_READ_TOKENS.map((unused, index) => read(`explore-${index + 1}.txt`)), read('explore-stop.txt')];

// Real case (run e85529c8): agent-endpoints read for 93 turns and two context windows and wrote nothing.
test('a worker that has explored three quarters of its context with nothing written may only write, then reads again', async () => {
  const events: JsonObject[] = [];
  writeDeadlineReads();
  await runTaskLoop({ id: 'worker', question: 'Add notes.txt.' }, {
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, ...MOCK_LOOP_DEFAULTS,
    plannerToolDefinitions: resolveRepoSearchPlannerToolDefinitions(['read', 'write']),
    runtimeProfile: new RepoSearchRuntimeProfile('repo-agent'), maxTurns: 45, minToolCallsBeforeFinish: 0, mockCommandResults: {},
    totalContextTokens: 200_000,
    mockResponses: [
      ...deadlineReads(),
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
  writeDeadlineReads();
  await runTaskLoop({ id: 'worker', question: 'Read the files.' }, {
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION, ...MOCK_LOOP_DEFAULTS,
    plannerToolDefinitions: resolveRepoSearchPlannerToolDefinitions(['read']),
    runtimeProfile: new RepoSearchRuntimeProfile('repo-agent'), maxTurns: 45, minToolCallsBeforeFinish: 0, mockCommandResults: {},
    totalContextTokens: 200_000,
    mockResponses: [...deadlineReads(), ...repoAgentFinishResponses('done')],
    logger: memoryLogger(events),
  });
  const results = events.filter((event) => event.kind === 'turn_command_result');
  assert.equal(results.length, 14);
  for (const [index, result] of results.entries()) assert.equal(result.exitCode, 0, `read ${index + 1} ran past the deadline`);
});
