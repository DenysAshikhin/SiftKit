import type { StreamErrorFrame } from './stream-error-frame.ts';
import { formatProviderDiagnostic } from './provider-diagnostic.ts';

export type ProviderStreamDegenerateReason = 'no_frames' | 'missing_done_sentinel';

/**
 * A streaming chat request completed without behaving like a stream. Usually a
 * proxy or server that buffered the whole response, which silently disables the
 * reasoning budget and idle-timeout semantics.
 */
export class ProviderStreamDegenerateError extends Error {
  readonly url: string;
  readonly reason: ProviderStreamDegenerateReason;
  readonly frameCount: number;

  constructor(
    url: string,
    reason: ProviderStreamDegenerateReason,
    frameCount: number,
  ) {
    super(
      reason === 'no_frames'
        ? `Chat stream produced no frames (url=${url}). The endpoint is not streaming; `
          + 'the reasoning-budget guard cannot run.'
        : `Chat stream ended without a [DONE] sentinel after ${frameCount} frame(s) (url=${url}). `
          + 'The response may be truncated.',
    );
    this.url = url;
    this.reason = reason;
    this.frameCount = frameCount;
    this.name = 'ProviderStreamDegenerateError';
  }
}

/** A streaming chat request ran past its total wall-clock budget. */
export class ProviderStreamDeadlineError extends Error {
  readonly url: string;
  readonly totalDeadlineMs: number;
  readonly maxTokens: number;

  constructor(url: string, totalDeadlineMs: number, maxTokens: number) {
    super(
      `Chat stream exceeded its total deadline of ${totalDeadlineMs} ms `
      + `(maxTokens=${maxTokens}, url=${url}).`,
    );
    this.url = url;
    this.totalDeadlineMs = totalDeadlineMs;
    this.maxTokens = maxTokens;
    this.name = 'ProviderStreamDeadlineError';
  }
}

/** OpenAI's code for a prompt that exceeds the served context window. */
export const CONTEXT_LENGTH_EXCEEDED_CODE = 'context_length_exceeded';

/** Preserve the original server message separately from the diagnostic used for display. */
export class ProviderStreamErrorFrameError extends Error {
  readonly url: string;
  readonly serverMessage: string;
  readonly serverCode: string | null;
  readonly requestId?: string;

  constructor(url: string, frame: StreamErrorFrame, requestId?: string) {
    const prefix = frame.code === CONTEXT_LENGTH_EXCEEDED_CODE
      ? 'Provider rejected the prompt as too long' : 'Provider stream returned an error frame';
    super(`${prefix}: ${formatProviderDiagnostic(frame, { code: 'generation_failed', requestId })}`);
    this.name = new.target.name;
    this.url = url;
    this.serverMessage = frame.message;
    this.serverCode = frame.code;
    this.requestId = frame.requestId ?? requestId;
  }

  get retryMessage(): string {
    return this.serverMessage;
  }
}

export class ProviderContextLengthError extends ProviderStreamErrorFrameError {}

export function buildStreamErrorFrameError(url: string, frame: StreamErrorFrame, requestId?: string): ProviderStreamErrorFrameError {
  return frame.code === CONTEXT_LENGTH_EXCEEDED_CODE
    ? new ProviderContextLengthError(url, frame, requestId)
    : new ProviderStreamErrorFrameError(url, frame, requestId);
}
