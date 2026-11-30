import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChatTemplateKwargs,
  resolveThinkingPolicy,
} from '../src/llm-protocol/inference-request-builder.ts';
import { mockModelPreset } from './helpers/mock-config.ts';

const CASES = [
  {
    name: 'reasoning off',
    preset: mockModelPreset({ Reasoning: 'off' }),
    override: undefined,
    expected: { enable_thinking: false },
  },
  {
    name: 'reasoning on with medium effort',
    preset: mockModelPreset({ Reasoning: 'on', ReasoningEffort: 'medium', ReasoningContent: false, PreserveThinking: false }),
    override: undefined,
    expected: { enable_thinking: true, reasoning_effort: 'medium' },
  },
  {
    name: 'reasoning on with reasoning content and preserved thinking',
    preset: mockModelPreset({ Reasoning: 'on', ReasoningEffort: 'medium', ReasoningContent: true, PreserveThinking: true }),
    override: undefined,
    expected: { enable_thinking: true, preserve_thinking: true, reasoning_effort: 'medium' },
  },
  {
    name: 'override off on a reasoning-on preset',
    preset: mockModelPreset({ Reasoning: 'on', ReasoningContent: true, PreserveThinking: true }),
    override: 'off',
    expected: { enable_thinking: false },
  },
] as const;

for (const testCase of CASES) {
  test(`chat template kwargs: ${testCase.name}`, () => {
    assert.deepEqual(
      buildChatTemplateKwargs(resolveThinkingPolicy(testCase.preset, testCase.override)),
      testCase.expected,
    );
  });
}
