import { truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui';
import type { ApprovalMode, ReasoningEffort } from '@siftkit/contracts';

import { formatPercent, formatRateValue, formatTokenRate } from '../../lib/chat-telemetry.ts';
import type { ServerOwnership } from './server-launcher.ts';
import type { InteractiveMode } from './session-client.ts';
import { formatTokens, theme } from './transcript-view.ts';

export type FooterState = {
  mode: InteractiveMode; approval: ApprovalMode; model: string | null;
  /** `reasoningEffort` is the session's effective level: its override, else its model preset's own. */
  thinkingEnabled: boolean; reasoningEffort: ReasoningEffort;
  usedTokens: number | null; windowTokens: number | null;
  promptTokensPerSecond: number | null; generationTokensPerSecond: number | null; cacheHitRate: number | null;
  cwd: string; ownership: ServerOwnership;
};

/** The model name's width once the footer switches to short labels. */
const COMPACT_MODEL_WIDTH = 20;
/** One ellipsis for the shortened model name and the final cut, so a line never mixes two. */
const ELLIPSIS = '…';

function tokenText(tokens: number | null): string {
  return tokens === null ? '-' : formatTokens(tokens);
}

function rateText(rate: number | null): string {
  return rate === null ? '-' : formatTokenRate(rate);
}

function rateValue(rate: number | null): string {
  return rate === null ? '-' : formatRateValue(rate);
}

/**
 * One status line that always fits: as the width shrinks it drops the cwd (the header shows it), then the server,
 * then switches to short labels and a shortened model name, then keeps only the essentials, and finally truncates.
 */
export class FooterView implements Component {
  private state: FooterState | null = null;

  set(state: FooterState): void {
    this.state = state;
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (this.state === null) return [];
    const variants = footerVariants(this.state).map((parts) => parts.join(' · '));
    const line = variants.find((text) => visibleWidth(text) <= width) ?? variants.at(-1) ?? '';
    return [theme.dim(truncateToWidth(line, width, ELLIPSIS))];
  }
}

/** The footer's parts, fullest first; each step drops or shortens what matters least. */
function footerVariants(state: FooterState): string[][] {
  const { mode, approval, model, thinkingEnabled, reasoningEffort, usedTokens, windowTokens, cwd, ownership } = state;
  const { promptTokensPerSecond: prompt, generationTokensPerSecond: generation, cacheHitRate } = state;
  const level = thinkingEnabled ? reasoningEffort : 'off';
  const think = `think:${level}`;
  const server = `server:${ownership}`;
  const used = `${tokenText(usedTokens)}/${tokenText(windowTokens)}`;
  const cache = `cache ${cacheHitRate === null ? '-' : formatPercent(cacheHitRate)}`;
  const rates = `${rateValue(prompt)}/${rateValue(generation)} t/s`;
  const modelName = model ?? 'no model';
  const full = [mode, `approval:${approval}`, modelName, think, `${used} tok`, `prompt ${rateText(prompt)}`, `gen ${rateText(generation)}`, cache];
  return [
    [...full, server, cwd],
    [...full, server],
    full,
    [mode, approval, truncateToWidth(modelName, COMPACT_MODEL_WIDTH, ELLIPSIS), think, used, rates, cache],
    [mode, think, used, rates],
    [mode, level, used],
  ];
}
