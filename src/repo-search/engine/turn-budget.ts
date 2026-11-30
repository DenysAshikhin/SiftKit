import { resolveContextTokenBudget } from '../../lib/context-token-budget.ts';

// Floor on the share of maxPromptTokens one turn's tool results may consume in
// total. The share grows as a run progresses (later calls are better targeted
// and worth more context), and a batch splits whatever share the turn gets — it is
// never granted per call.
export const MIN_TURN_TOOL_RESULT_RATIO = 0.075;

// Lives here rather than in task-loop-support because it is the denominator of the
// turn share above, and this module has to stay a leaf that any budget consumer can
// import without pulling in the loop.
export const DEFAULT_MAX_TURNS = 45;

// A failed command's output, or the output behind a digest, keeps this small fixed tail (~75-125 lines) instead of
// the per-tool cap: the digest holds every verdict and failure, and runners print their summaries last.
export const OUTPUT_TAIL_CAP_TOKENS = 1_024;

// Below this there is not enough room to write a summary worth resuming from, so the
// run fails loudly instead of emitting a stub that silently loses the conversation.
export const COMPACTION_SUMMARY_MIN_OUTPUT_TOKENS = 512;

// The harness renders ChatML itself while the engine re-renders the summary request through the
// model's chat template and allocates its cache in 256-token pages, so the engine counts the same
// history higher: run e4dee97b's compaction request was rejected at "Job requires 666 pages (only
// 665 available)" 4,625 tokens over the local count, up to +8,805 over 152,593 (5.77%) on the same
// history, and run e85529c8 fell one 1,024-token page short. A flat reservation sized for those
// 170k-class requests (9,984) starved small windows of the summary minimum, so the reservation
// scales with the request it protects: 6% of the measured prompt covers the compaction-shaped
// inflation, the 1,280 base covers the page margin plus alignment slack, and the sum is page-
// aligned up to 256 — 152,593 -> 10,496, 165,871 -> 11,264, 10 -> 1,280, never below 1,280.
export function compactionWireGapReservationTokens(promptTokenCount: number): number {
  const inflationTokens = Math.floor(Math.max(0, Number(promptTokenCount) || 0) * 0.06);
  return Math.ceil((inflationTokens + 1_280) / 256) * 256;
}

// Share of the room between the first prompt and compaction after which exploring stops until a plan or first write.
const EXPLORATION_DEADLINE_SHARE = 0.75;

/**
 * Splits a compaction generation ceiling into a thinking cap and an output share.
 * The output share is a floor internal to the response reserve, not a cap: it
 * guarantees the continuation a minimum, while unspent thinking flows back to the
 * summary. It reserves nothing on the prompt side.
 */
export function splitCompactionGenerationTokens(totalTokens: number): {
  totalTokens: number;
  reasoningTokens: number;
  outputTokens: number;
} {
  const normalizedTotal = Math.max(0, Math.floor(Number(totalTokens) || 0));
  const outputTokens = Math.floor(normalizedTotal / 3);
  return {
    totalTokens: normalizedTotal,
    reasoningTokens: normalizedTotal - outputTokens,
    outputTokens,
  };
}

/**
 * What a tool result may occupy, resolved before the tool runs. `exhausted` means the
 * result could not be represented in the transcript at all, so the tool must not execute.
 */
export type ToolResultCapacity =
  | AvailableToolResultCapacity
  | { kind: 'exhausted' };

export type AvailableToolResultCapacity = {
  kind: 'available';
  perToolCapTokens: number;
  remainingTokenAllowance: number;
};

export class TurnBudget {
  readonly totalContextTokens: number;
  readonly compactionReserveTokens: number;
  readonly maxPromptTokens: number;
  private readonly maxTurns: number;

  constructor(options: { totalContextTokens: number; compactionReserveTokens: number; maxTurns: number }) {
    const context = resolveContextTokenBudget({
      totalContextTokens: options.totalContextTokens,
      compactionReserveTokens: options.compactionReserveTokens,
    });
    this.totalContextTokens = context.totalContextTokens;
    this.compactionReserveTokens = context.compactionReserveTokens;
    this.maxPromptTokens = context.maxPromptTokens;
    this.maxTurns = Math.max(1, options.maxTurns);
  }

  /** The prompt size at which exploring stops: always short of the compaction point, so it fires before reads are lost. */
  explorationDeadlinePromptTokens(firstPromptTokens: number): number {
    const room = Math.max(0, this.maxPromptTokens - firstPromptTokens);
    return firstPromptTokens + Math.floor(room * EXPLORATION_DEADLINE_SHARE);
  }

  perToolCapTokens(completedCommandCount: number, batchCommandCount: number): number {
    const turnShareRatio = Math.max(MIN_TURN_TOOL_RESULT_RATIO, completedCommandCount / this.maxTurns);
    const calls = Math.max(1, Math.floor(batchCommandCount));
    return Math.max(1, Math.floor((this.maxPromptTokens * turnShareRatio) / calls));
  }

  remainingToolAllowance(promptTokenCount: number, acceptedToolPromptTokensThisTurn: number): number {
    return Math.max(this.maxPromptTokens - promptTokenCount - acceptedToolPromptTokensThisTurn, 0);
  }

  resolveToolResultCapacity(options: {
    promptTokenCount: number;
    acceptedToolPromptTokensThisTurn: number;
    completedCommandCount: number;
    batchCommandCount: number;
  }): ToolResultCapacity {
    const perToolCapTokens = this.perToolCapTokens(options.completedCommandCount, options.batchCommandCount);
    const remainingTokenAllowance = this.remainingToolAllowance(
      options.promptTokenCount,
      options.acceptedToolPromptTokensThisTurn,
    );
    if (remainingTokenAllowance === 0) {
      return { kind: 'exhausted' };
    }
    return { kind: 'available', perToolCapTokens, remainingTokenAllowance };
  }
}
