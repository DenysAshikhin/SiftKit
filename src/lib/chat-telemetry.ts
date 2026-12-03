import type { ChatSession } from '@siftkit/contracts';

import { getAcceptanceRate, getPromptCacheHitRate, toNonNegativeNumber } from './telemetry-metrics.ts';

type TokenCountField = 'promptCacheTokens' | 'promptEvalTokens' | 'speculativeAcceptedTokens' | 'speculativeGeneratedTokens';

const RATE_FORMAT = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

/** A token rate rounded to a tenth, in the locale's digits; the dashboard and the CLI footer share it. */
export function formatTokenRate(rate: number): string {
  return `${formatRateValue(rate)} t/s`;
}

/** `formatTokenRate` without its unit, for a compact pair such as `512/32.3 t/s`. */
export function formatRateValue(rate: number): string {
  return RATE_FORMAT.format(rate);
}

/** A 0..1 ratio as a whole percent. */
export function formatPercent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

function sumTokens(session: ChatSession, field: TokenCountField): number {
  return session.messages.reduce((sum, message) => sum + toNonNegativeNumber(message[field]), 0);
}

export function getSessionTelemetryStats(session: ChatSession | null): {
  promptCacheTokens: number;
  promptEvalTokens: number;
  cacheHitRate: number | null;
  speculativeAcceptedTokens: number;
  speculativeGeneratedTokens: number;
  acceptanceRate: number | null;
  promptTokensPerSecond: number | null;
  generationTokensPerSecond: number | null;
} {
  if (!session) {
    return {
      promptCacheTokens: 0,
      promptEvalTokens: 0,
      cacheHitRate: null,
      speculativeAcceptedTokens: 0,
      speculativeGeneratedTokens: 0,
      acceptanceRate: null,
      promptTokensPerSecond: null,
      generationTokensPerSecond: null,
    };
  }
  const promptCacheTokens = sumTokens(session, 'promptCacheTokens');
  const promptEvalTokens = sumTokens(session, 'promptEvalTokens');
  const speculativeAcceptedTokens = sumTokens(session, 'speculativeAcceptedTokens');
  const speculativeGeneratedTokens = sumTokens(session, 'speculativeGeneratedTokens');
  return {
    promptCacheTokens,
    promptEvalTokens,
    cacheHitRate: getPromptCacheHitRate(promptCacheTokens, promptEvalTokens),
    speculativeAcceptedTokens,
    speculativeGeneratedTokens,
    acceptanceRate: getAcceptanceRate(speculativeAcceptedTokens, speculativeGeneratedTokens),
    promptTokensPerSecond: session.sessionThroughput.promptTokensPerSecond,
    generationTokensPerSecond: session.sessionThroughput.generationTokensPerSecond,
  };
}

export type LastTurnTelemetry = {
  promptTokensPerSecond: number | null;
  generationTokensPerSecond: number | null;
  ttftMs: number | null;
};

function positiveOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * The HUD reports the newest completed turn, not the running average, so a slow prompt
 * shows up the moment it happens. Rates only ride the terminal `done` payload, so this
 * never sees an in-flight turn.
 */
export function getLastTurnTelemetry(session: ChatSession | null): LastTurnTelemetry {
  if (!session) {
    return { promptTokensPerSecond: null, generationTokensPerSecond: null, ttftMs: null };
  }
  for (const message of [...session.messages].reverse()) {
    if (message.role !== 'assistant') continue;
    const promptTokensPerSecond = positiveOrNull(message.promptTokensPerSecond);
    const generationTokensPerSecond = positiveOrNull(message.generationTokensPerSecond);
    const ttftMs = positiveOrNull(message.promptEvalDurationMs);
    if (promptTokensPerSecond !== null || generationTokensPerSecond !== null || ttftMs !== null) {
      return { promptTokensPerSecond, generationTokensPerSecond, ttftMs };
    }
  }
  // No measured turn (an orchestrator run's session never has one): show the session's own rates.
  return { ...session.sessionThroughput, ttftMs: null };
}
