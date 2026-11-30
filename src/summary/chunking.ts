import type { SiftConfig } from '../config/index.ts';
import {
  getChunkThresholdCharacters,
  getConfiguredCompactionReserveTokens,
  getConfiguredEngineNumCtx,
  getEffectiveInputCharactersPerContextToken,
} from '../config/index.ts';
import { resolveContextTokenBudget } from '../lib/context-token-budget.ts';
import type { PlannerPromptBudget } from './types.ts';

export const PLANNER_TRIGGER_CONTEXT_RATIO = 0.75;

export function getPlannerPromptBudget(config: SiftConfig): PlannerPromptBudget {
  const budget = resolveContextTokenBudget({
    totalContextTokens: getConfiguredEngineNumCtx(config),
    compactionReserveTokens: getConfiguredCompactionReserveTokens(config),
  });
  return {
    numCtxTokens: budget.totalContextTokens,
    compactionReserveTokens: budget.compactionReserveTokens,
    plannerStopLineTokens: budget.maxPromptTokens,
  };
}

export function estimatePromptTokenCount(config: SiftConfig, text: string): number {
  return Math.max(
    1,
    Math.ceil(text.length / Math.max(getEffectiveInputCharactersPerContextToken(config), 0.1)),
  );
}

export function getInferenceChunkThresholdCharacters(config: SiftConfig): number {
  const reserveChars = Math.ceil(
    getPlannerPromptBudget(config).compactionReserveTokens * getEffectiveInputCharactersPerContextToken(config)
  );
  return Math.max(getChunkThresholdCharacters(config) - reserveChars, 1);
}

export function getPlannerActivationThresholdCharacters(config: SiftConfig): number {
  return Math.max(
    1,
    Math.floor(getConfiguredEngineNumCtx(config) * getEffectiveInputCharactersPerContextToken(config) * PLANNER_TRIGGER_CONTEXT_RATIO),
  );
}

export function sumTokenCounts(...values: Array<number | null | undefined>): number | null {
  let total = 0;
  let hasValue = false;
  for (const value of values) {
    if (Number.isFinite(value)) {
      total += Number(value);
      hasValue = true;
    }
  }
  return hasValue ? total : null;
}
