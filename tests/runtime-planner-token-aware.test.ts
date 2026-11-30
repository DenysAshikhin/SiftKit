import test from 'node:test';
import assert from 'node:assert/strict';

import { asObject } from './helpers/dashboard-http.ts';
import {
  loadConfig,
  getChunkThresholdCharacters,
  getConfiguredEngineNumCtx,
  getEffectiveInputCharactersPerContextToken,
  summarizeRequest,
  getPlannerPromptBudget,
  getDefaultConfig,
  withTempEnv,
  withStubServer,
} from './_runtime-helpers.ts';
import { getActiveModelPreset } from '../src/config/getters.ts';
import { PROMPT_COMPACTION_RESERVE_TOKENS } from '../src/lib/context-token-budget.ts';

test('oversized inference summaries stay on planner status path without leaf chunk markers', async () => {
  await withTempEnv(async () => {
    await withStubServer(async (server) => {
      const config = await loadConfig({ ensure: true });
      const threshold = getChunkThresholdCharacters(config);
      const result = await summarizeRequest({
      repoRoot: process.cwd(),
        question: 'summarize this',
        inputText: 'A'.repeat(threshold * 2),
        format: 'text',
        policyProfile: 'general',
        provider: 'real',
      });

      assert.equal(result.WasSummarized, true);
      const chunkPaths = server.state.statusPosts
        .filter((post) => (
          post.running === true
          && post.phase === 'leaf'
          && post.rawInputCharacterCount === threshold * 2
          && typeof post.chunkPath === 'string'
        ))
        .map((post) => String(post.chunkPath));
      assert.equal(chunkPaths.length, 0);
    }, {
      assistantContent() {
        return { toolCalls: [{ name: 'finish', arguments: { classification: 'summary', raw_review_required: false, output: 'planner finish' } }] };
      },
      tokenizeCharsPerToken: 1,
      metrics: {
        inputCharactersTotal: 3_461_904,
        inputTokensTotal: 1_865_267,
        outputCharactersTotal: 0,
        outputTokensTotal: 0,
        thinkingTokensTotal: 0,
        completedRequestCount: 0,
        requestDurationMsTotal: 0,
      },
    });
  });
});

test('getPlannerPromptBudget subtracts the shared compaction reserve from a 190k context', () => {
  const config = getDefaultConfig();
  getActiveModelPreset(config).NumCtx = 190000;
  getActiveModelPreset(config).Reasoning = 'off';

  const budget = getPlannerPromptBudget(config);
  assert.deepEqual(budget, {
    numCtxTokens: 190000,
    compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS,
    plannerStopLineTokens: 190000 - PROMPT_COMPACTION_RESERVE_TOKENS,
  });
});

test('the planner budget no longer varies with Reasoning: thinking draws from the same reserve', () => {
  const config = getDefaultConfig();
  getActiveModelPreset(config).NumCtx = 190000;
  getActiveModelPreset(config).Reasoning = 'on';

  const budget = getPlannerPromptBudget(config);
  assert.deepEqual(budget, {
    numCtxTokens: 190000,
    compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS,
    plannerStopLineTokens: 190000 - PROMPT_COMPACTION_RESERVE_TOKENS,
  });
});

test('planner activation threshold at exactly 75% stays on non-planner path', async () => {
  await withTempEnv(async () => {
    await withStubServer(async (server) => {
      const config = await loadConfig({ ensure: true });
      const plannerThreshold = Math.floor(
        getConfiguredEngineNumCtx(config) * getEffectiveInputCharactersPerContextToken(config) * 0.75
      );

      const nonPlannerInput = 'A'.repeat(Math.max(plannerThreshold, 1));

      await summarizeRequest({
      repoRoot: process.cwd(),
        question: 'summarize this',
        inputText: nonPlannerInput,
        format: 'text',
        policyProfile: 'general',
        provider: 'real',
      });
      const nonPlannerRequest = server.state.chatRequests[server.state.chatRequests.length - 1];
      assert.doesNotMatch(JSON.stringify(nonPlannerRequest?.response_format || {}), /tool_name/u);
    }, {
      assistantContent(promptText, parsed) {
        if (JSON.stringify(asObject(parsed).response_format || {}).includes('tool_name')) {
          return { toolCalls: [{ name: 'finish', arguments: { classification: 'summary', raw_review_required: false, output: 'planner finish' } }] };
        }

        return '{"classification":"summary","raw_review_required":false,"output":"ok"}';
      },
    });
  });
});
