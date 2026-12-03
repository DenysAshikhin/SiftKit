import { truncateToWidth, type Component } from '@earendil-works/pi-tui';
import type { ApprovalMode } from '@siftkit/contracts';

import { formatPercent, formatTokenRate } from '../../lib/chat-telemetry.ts';
import type { ServerOwnership } from './server-launcher.ts';
import type { InteractiveMode } from './session-client.ts';
import { formatTokens, theme } from './transcript-view.ts';

export type FooterState = {
  mode: InteractiveMode; approval: ApprovalMode; model: string | null;
  usedTokens: number | null; windowTokens: number | null;
  promptTokensPerSecond: number | null; generationTokensPerSecond: number | null; cacheHitRate: number | null;
  cwd: string; ownership: ServerOwnership;
};

function tokenText(tokens: number | null): string {
  return tokens === null ? '-' : formatTokens(tokens);
}

function rateText(rate: number | null): string {
  return rate === null ? '-' : formatTokenRate(rate);
}

/** One status line; the cwd goes last, so a narrow terminal truncates it first (the header shows it too). */
export class FooterView implements Component {
  private state: FooterState | null = null;

  set(state: FooterState): void {
    this.state = state;
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (this.state === null) return [];
    const { mode, approval, model, usedTokens, windowTokens, promptTokensPerSecond, generationTokensPerSecond, cacheHitRate, cwd, ownership } = this.state;
    const parts = [mode, `approval:${approval}`, model ?? 'no model', `${tokenText(usedTokens)}/${tokenText(windowTokens)} tok`,
      `prompt ${rateText(promptTokensPerSecond)}`, `gen ${rateText(generationTokensPerSecond)}`,
      `cache ${cacheHitRate === null ? '-' : formatPercent(cacheHitRate)}`, `server:${ownership}`, cwd];
    return [truncateToWidth(theme.dim(parts.join(' · ')), width)];
  }
}
