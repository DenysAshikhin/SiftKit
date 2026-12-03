import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';

import { visibleWidth } from '@earendil-works/pi-tui';
import { ChatOperationSnapshotSchema, PersistedChatTranscriptMessageSchema, type PersistedChatTranscriptMessage } from '@siftkit/contracts';

import { FooterView } from '../src/cli/interactive/footer-view.ts';
import { formatPercent, formatTokenRate } from '../src/lib/chat-telemetry.ts';
import { TranscriptView } from '../src/cli/interactive/transcript-view.ts';

const OPERATION_ID = '4f9c1f9a-0000-4000-8000-000000000000';

function message(fields: Partial<PersistedChatTranscriptMessage> & Pick<PersistedChatTranscriptMessage, 'kind' | 'content'>) {
  return PersistedChatTranscriptMessageSchema.parse({ id: `m-${fields.content}`, role: 'assistant', inputTokensEstimate: 0,
    outputTokensEstimate: 0, thinkingTokens: 0, createdAtUtc: '2026-12-02T00:00:00.000Z', ...fields });
}

function toolCall(command: string, exitCode: number | null, status: 'running' | 'done') {
  return message({ kind: 'assistant_tool_call', role: 'assistant', content: command, toolCallCommand: command, toolCallActivityKind: 'search',
    toolCallActivitySubject: { kind: 'none' }, toolCallTurn: 1, toolCallMaxTurns: 10, toolCallExitCode: exitCode,
    toolCallStatus: status, toolCallExecutionState: status === 'done' ? 'completed' : 'executing', outputTokensEstimate: 1500 });
}

function renderPlain(view: { render(width: number): string[] }, width: number): string[] {
  return view.render(width).map((line) => stripVTControlCharacters(line));
}

test('transcript view renders history, live snapshot and notices within the width', () => {
  const view = new TranscriptView();
  view.setHistory([
    message({ kind: 'user_text', role: 'user', content: 'hi' }),
    message({ kind: 'assistant_thinking', content: 'line1\nline2' }),
    toolCall('repo_rg "x"', 0, 'done'),
    message({ kind: 'assistant_answer', content: '**bold** done' }),
    message({ kind: 'memory_context', content: 'secret memory' }),
    message({ kind: 'repo_agent_approval', role: 'user', content: 'deny', approvalDecision: 'deny', approvalToolName: 'shell',
      approvalCommand: 'rm x', approvalReason: 'unsafe' }),
  ]);
  let text = renderPlain(view, 80).join('\n');
  assert.match(text, /you {2}hi/u);
  assert.match(text, /line1…/u);
  assert.doesNotMatch(text, /line2/u);
  assert.match(text, /⚙ repo_rg "x" → exit 0 · 1\.5k tok/u);
  assert.match(text, /bold done/u);
  assert.doesNotMatch(text, /secret memory/u);
  assert.match(text, /✖ denied: unsafe/u);

  view.setLive(ChatOperationSnapshotSchema.parse({ sessionId: 's1', operationId: OPERATION_ID, runOrder: 1,
    controlOperationId: OPERATION_ID, operationKind: 'repo-agent', recordKind: 'execution', startedAtUtc: '2026-12-02T00:00:00.000Z',
    terminalCause: null, status: 'ok', cursor: { operationId: OPERATION_ID, sequence: 1 }, approval: null, question: null,
    tools: [], tokenTurns: [], streamedCharsSinceBase: 0, compactedEarlierHistory: false, warnings: [], issues: [],
    messages: [toolCall('repo_read "a.ts"', null, 'running')] }));
  view.addNotice('error', 'boom');
  const lines = renderPlain(view, 80);
  text = lines.join('\n');
  const liveIndex = lines.findIndex((line) => line.includes('repo_read "a.ts"'));
  assert.ok(liveIndex > lines.findIndex((line) => line.includes('bold done')));
  assert.match(lines[liveIndex] ?? '', /running/u);
  assert.match(text, /boom/u);
  assert.ok(view.render(20).every((line) => visibleWidth(line) <= 20));

  view.clear();
  assert.deepEqual(renderPlain(view, 80), []);
});

test('footer view renders one line: session, context, speeds, cache hit rate, server, then the cwd that truncation drops first', () => {
  const footer = new FooterView();
  footer.set({ mode: 'agent', approval: 'auto', model: 'qwen', usedTokens: 14200, windowTokens: 128000,
    promptTokensPerSecond: 512, generationTokensPerSecond: 32.25, cacheHitRate: 0.756, cwd: 'C:/r', ownership: 'owned' });
  assert.deepEqual(renderPlain(footer, 140), [
    `agent · approval:auto · qwen · 14.2k/128.0k tok · prompt ${formatTokenRate(512)} · gen ${formatTokenRate(32.25)} · cache ${formatPercent(0.756)} · server:owned · C:/r`,
  ]);
  footer.set({ mode: 'chat', approval: 'off', model: null, usedTokens: null, windowTokens: 999,
    promptTokensPerSecond: null, generationTokensPerSecond: null, cacheHitRate: null, cwd: 'C:/r', ownership: 'attached' });
  assert.deepEqual(renderPlain(footer, 140), ['chat · approval:off · no model · -/999 tok · prompt - · gen - · cache - · server:attached · C:/r']);
  assert.equal(footer.render(10).length, 1);
  assert.ok(visibleWidth(footer.render(10)[0] ?? '') <= 10);
});

test('shared stat formatters round a token rate to a tenth and a ratio to a whole percent', () => {
  assert.equal(formatTokenRate(32.25), `${(32.3).toLocaleString()} t/s`);
  assert.equal(formatTokenRate(512), '512 t/s');
  assert.equal(formatPercent(0.756), '76%');
  assert.equal(formatPercent(0), '0%');
});
