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

test('footer view renders one line: session, thinking level, context, speeds, cache hit rate, server, then the cwd that truncation drops first', () => {
  const footer = new FooterView();
  footer.set({ mode: 'agent', approval: 'auto', model: 'qwen', thinkingEnabled: true, reasoningEffort: 'xhigh', usedTokens: 14200, windowTokens: 128000,
    promptTokensPerSecond: 512, generationTokensPerSecond: 32.25, cacheHitRate: 0.756, cwd: 'C:/r', ownership: 'owned' });
  assert.deepEqual(renderPlain(footer, 140), [
    `agent · approval:auto · qwen · think:xhigh · 14.2k/128.0k tok · prompt ${formatTokenRate(512)} · gen ${formatTokenRate(32.25)} · cache ${formatPercent(0.756)} · server:owned · C:/r`,
  ]);
  footer.set({ mode: 'chat', approval: 'off', model: null, thinkingEnabled: true, reasoningEffort: 'medium', usedTokens: null, windowTokens: 999,
    promptTokensPerSecond: null, generationTokensPerSecond: null, cacheHitRate: null, cwd: 'C:/r', ownership: 'attached' });
  assert.deepEqual(renderPlain(footer, 140), ['chat · approval:off · no model · think:medium · -/999 tok · prompt - · gen - · cache - · server:attached · C:/r']);
  footer.set({ mode: 'chat', approval: 'off', model: null, thinkingEnabled: false, reasoningEffort: 'max', usedTokens: null, windowTokens: 999,
    promptTokensPerSecond: null, generationTokensPerSecond: null, cacheHitRate: null, cwd: 'C:/r', ownership: 'attached' });
  assert.match(renderPlain(footer, 140)[0] ?? '', / · think:off · /u, 'thinking turned off outranks the level');
});

test('footer view compresses step by step as the window narrows and always stays on one row', () => {
  const footer = new FooterView();
  const cwd = 'C:\Windows\System32';
  footer.set({ mode: 'agent', approval: 'auto', model: 'Qwen3.8-Flash-Next-exl3-4.18bpw_h6_ng8', thinkingEnabled: true, reasoningEffort: 'xhigh',
    usedTokens: 9, windowTokens: 200000, promptTokensPerSecond: 512, generationTokensPerSecond: 32.25, cacheHitRate: 0.756, cwd, ownership: 'owned' });
  const at = (width: number) => renderPlain(footer, width)[0] ?? '';
  const full = at(500);
  assert.ok(full.endsWith(` · server:owned · ${cwd}`));
  assert.equal(at(full.length - 1), full.replace(` · ${cwd}`, ''), 'the cwd goes first; the header shows it');
  const noServer = full.replace(` · server:owned · ${cwd}`, '');
  assert.equal(at(noServer.length), noServer, 'then the server');
  const rates = `${(512).toLocaleString()}/${(32.3).toLocaleString()} t/s`;
  const compact = `agent · auto · Qwen3.8-Flash-Next-… · think:xhigh · 9/200.0k · ${rates} · cache 76%`;
  assert.equal(at(noServer.length - 1), compact, 'then short labels and a shortened model name');
  const essentials = `agent · think:xhigh · 9/200.0k · ${rates}`;
  assert.equal(at(compact.length - 1), essentials);
  const minimal = 'agent · xhigh · 9/200.0k';
  assert.equal(at(essentials.length - 1), minimal);
  for (let width = 1; width <= full.length + 5; width += 1) {
    const lines = footer.render(width);
    assert.equal(lines.length, 1);
    assert.ok(visibleWidth(lines[0] ?? '') <= width, `fits ${width} columns`);
  }
});

test('shared stat formatters round a token rate to a tenth and a ratio to a whole percent', () => {
  assert.equal(formatTokenRate(32.25), `${(32.3).toLocaleString()} t/s`);
  assert.equal(formatTokenRate(512), '512 t/s');
  assert.equal(formatPercent(0.756), '76%');
  assert.equal(formatPercent(0), '0%');
});
