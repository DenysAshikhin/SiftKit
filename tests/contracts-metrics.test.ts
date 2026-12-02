import test from 'node:test';
import assert from 'node:assert/strict';
import { MetricsResponseSchema, TaskMetricKindSchema, ToolStatsByTaskSchema } from '@siftkit/contracts';

const ALL_TASK_TOOL_STATS = { summary: {}, 'repo-search': {}, 'repo-agent': {}, orchestrator: {}, plan: {}, chat: {} };

test('TaskMetricKindSchema lists the six task kinds in display order', () => {
  assert.deepEqual(TaskMetricKindSchema.options, ['summary', 'repo-search', 'repo-agent', 'orchestrator', 'plan', 'chat']);
});

test('ToolStatsByTaskSchema requires all six task keys', () => {
  assert.deepEqual(ToolStatsByTaskSchema.parse(ALL_TASK_TOOL_STATS), ALL_TASK_TOOL_STATS);
  const { 'repo-agent': _omitted, ...withoutRepoAgent } = ALL_TASK_TOOL_STATS;
  assert.throws(() => ToolStatsByTaskSchema.parse(withoutRepoAgent));
});

test('MetricsResponseSchema accepts a shaped empty payload', () => {
  const payload = {
    days: [], taskDays: [],
    toolStats: ALL_TASK_TOOL_STATS,
    webSearchUsage: { currentMonth: '2026-06', currentMonthCount: 0, allTimeCount: 0 },
  };
  assert.deepEqual(MetricsResponseSchema.parse(payload), payload);
});
