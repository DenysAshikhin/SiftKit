import type { LiveContentResult } from './types.ts';

export type LiveContentSnapshot = {
  rawText: string;
  narrationText: string;
};

export function toLiveContentResult(snapshot: LiveContentSnapshot): LiveContentResult {
  return { ...snapshot, text: snapshot.narrationText };
}

export function completeLiveContent(
  rawText: string,
  hasNativeToolCalls: boolean,
  onContent?: (snapshot: LiveContentSnapshot) => void,
): LiveContentResult {
  const narration = new LiveNarration();
  narration.observeContent(rawText);
  if (hasNativeToolCalls) narration.observeNativeToolCall();
  const snapshot = narration.snapshot();
  onContent?.(snapshot);
  return toLiveContentResult(snapshot);
}

/** Streamed content is narration until the first native tool-call delta; content after it is not shown. */
export class LiveNarration {
  private rawText = '';
  private nativeToolBoundary: number | null = null;

  observeContent(accumulatedContent: string): LiveContentSnapshot {
    this.rawText = accumulatedContent;
    return this.snapshot();
  }

  observeNativeToolCall(): LiveContentSnapshot {
    this.nativeToolBoundary ??= this.rawText.length;
    return this.snapshot();
  }

  snapshot(): LiveContentSnapshot {
    return { rawText: this.rawText, narrationText: this.rawText.slice(0, this.nativeToolBoundary ?? this.rawText.length) };
  }
}
