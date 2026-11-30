import assert from 'node:assert/strict';
import test from 'node:test';

import { PlannerChatMessagesSchema } from '../src/repo-search/planner-chat-message.ts';
import type { SummaryPlannerLoopController } from '../src/summary/planner/agent-loop-adapter.ts';
import {
  SummaryPlannerCompletionState,
  SummaryPlannerLoopRuntime,
  SummaryPlannerTranscriptState,
} from '../src/summary/planner/mode.ts';
import { renderPlannerTranscriptSegments } from '../src/summary/planner/prompts.ts';
import {
  getChunkThresholdCharacters,
  loadConfig,
  summarizeRequest,
  withStubServer,
  withTempEnv,
} from './_runtime-helpers.ts';

test('SummaryPlannerLoopRuntime keeps the existing controller surface', () => {
  type RuntimeIsController = SummaryPlannerLoopRuntime extends SummaryPlannerLoopController ? true : false;
  const runtimeIsController: RuntimeIsController = true;

  assert.equal(runtimeIsController, true);
});

test('SummaryPlannerCompletionState records completed and failed planner outcomes', () => {
  const completion = new SummaryPlannerCompletionState();

  assert.equal(completion.isFinished(), false);
  completion.complete({
    classification: 'summary',
    rawReviewRequired: false,
    output: 'done',
  });

  assert.equal(completion.isFinished(), true);
  assert.deepEqual(completion.getDecision(), {
    classification: 'summary',
    rawReviewRequired: false,
    output: 'done',
  });

  completion.fail();
  assert.equal(completion.isFinished(), true);
  assert.equal(completion.getDecision(), null);
});

test('SummaryPlannerTranscriptState owns mutable planner transcript state', () => {
  const transcript = new SummaryPlannerTranscriptState({
    messages: [],
    toolResults: [],
    inputText: 'first\r\nsecond\nthird',
  });

  assert.equal(transcript.getToolResultCount(), 0);
  assert.deepEqual(transcript.inputLines, ['first', 'second', 'third']);

  transcript.toolResults.push({
    callId: 'read-lines-1',
    toolName: 'read_lines',
    args: { startLine: 1, endLine: 1 },
    result: { text: 'first' },
    resultText: '1: first',
  });

  assert.equal(transcript.getToolResultCount(), 1);
});

test('planner transcript counts tokenize only the messages each turn appends', async () => {
  await withTempEnv(async () => {
    await withStubServer(async (server) => {
      const config = await loadConfig({ ensure: true });
      const lines: string[] = [];
      for (let length = 0; length < getChunkThresholdCharacters(config) + 1000; length += 128) {
        lines.push(`line ${lines.length + 1} ${'x'.repeat(120)}`);
      }

      const result = await summarizeRequest({
        repoRoot: process.cwd(),
        question: 'Search twice, then summarize.',
        inputText: lines.join('\n'),
        format: 'text',
        policyProfile: 'general',
        provider: 'real',
        allowedPlannerTools: ['find_text'],
      });

      assert.equal(result.Summary, 'finished after the tool limit');
      assert.equal(server.state.chatRequests.length, 4);
      const transcripts = server.state.chatRequests.map((request) => (
        renderPlannerTranscriptSegments(PlannerChatMessagesSchema.parse(request.messages))
      ));
      const wholeTranscripts = transcripts.map((segments) => segments.join(''));
      const transcriptCounts = server.state.tokenizeRequests.filter((body) => (
        body.add_bos_token === false || (typeof body.text === 'string' && wholeTranscripts.includes(body.text))
      ));
      // Turn 1 counts exactly; turns 2-3 and the forced prompt send only their appended segments.
      assert.deepEqual(transcriptCounts, [
        { text: transcripts[0].join('') },
        { text: transcripts[1].slice(transcripts[0].length).join(''), add_bos_token: false },
        { text: transcripts[2].slice(transcripts[1].length).join(''), add_bos_token: false },
        { text: transcripts[3].slice(transcripts[2].length).join(''), add_bos_token: false },
      ]);
    }, {
      tokenizeTokenCount: (content) => Math.ceil(content.length / 4),
      assistantContent(promptText, parsed, requestIndex) {
        if (requestIndex === 1 || requestIndex === 2) {
          return { toolCalls: [{ name: 'find_text', arguments: { query: `line ${requestIndex} `, mode: 'literal' } }] };
        }
        if (requestIndex === 3) {
          return {
            toolCalls: Array.from({ length: 29 }, (_, index) => ({
              name: 'find_text',
              arguments: { query: `line ${index + 10} `, mode: 'literal' },
            })),
          };
        }
        if (requestIndex === 4) {
          return { toolCalls: [{ name: 'finish', arguments: { classification: 'summary', raw_review_required: false, output: 'finished after the tool limit' } }] };
        }
        throw new Error(`unexpected planner request ${requestIndex}: ${promptText.slice(0, 120)}`);
      },
    });
  });
});
