import { parseJsonText } from '../../lib/json.ts';
import { pagesSchema } from '../../web-search/research-tools.ts';
import type { TemporaryTimingRecorder } from '../../lib/temporary-timing-recorder.ts';
import type { SiftConfig } from '../../config/index.ts';
import { estimateTokenCount } from '../../lib/token-estimate.ts';
import { countTokensWithFallbackDetailed } from '../prompt-budget.ts';
import { ToolOutputFitter, type ToolOutputContinueArgument, type ToolOutputTruncationUnit, type ToolOutputKeep } from '../../tool-output-fit.ts';
import { OUTPUT_TAIL_CAP_TOKENS, type AvailableToolResultCapacity } from './turn-budget.ts';

export type FittedToolResult = {
  resultText: string;
  resultTokenCount: number;
  resultTokenCountEstimated: boolean;
  rawResultTokenCount: number;
};

// A digest takes what it needs up to this share of the result, so the output tail behind it always keeps a third.
const DIGEST_MAX_SHARE = 2 / 3;

type CountedTokenResult = {
  tokenCount: number;
  estimated: boolean;
};

/** Keep the heading and leading context with the first match, including across file boundaries. */
function grepResults(output: string): string[] {
  const lines = output.split('\n');
  const segments: string[] = [];
  let start = 0;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i - 1] === '' || !/^\d+:/u.test(lines[i])) continue;
    segments.push(lines.slice(start, i + 1).join('\n'));
    start = i + 1;
  }
  if (segments.length === 0) return [output];
  if (start < lines.length) segments[segments.length - 1] += '\n' + lines.slice(start).join('\n');
  return segments;
}

export class ToolResultBudgeter {
  private readonly config: SiftConfig | undefined;
  private readonly useEstimatedTokensOnly: boolean;
  private readonly timingRecorder: TemporaryTimingRecorder | null;

  constructor(options: {
    config: SiftConfig | undefined;
    useEstimatedTokensOnly: boolean;
    timingRecorder: TemporaryTimingRecorder | null;
  }) {
    this.config = options.config;
    this.useEstimatedTokensOnly = options.useEstimatedTokensOnly;
    this.timingRecorder = options.timingRecorder;
  }

  private async countTokens(text: string): Promise<CountedTokenResult> {
    if (this.useEstimatedTokensOnly) {
      return { tokenCount: estimateTokenCount(this.config, text), estimated: true };
    }
    const result = await countTokensWithFallbackDetailed(this.config, text);
    return { tokenCount: result.tokenCount, estimated: result.source === 'estimate' };
  }

  private async countTokenValue(text: string): Promise<number> {
    return (await this.countTokens(text)).tokenCount;
  }

  async fit(options: {
    taskId: string;
    turn: number;
    toolName: string;
    resultText: string;
    rawResultText: string;
    /** Resolved before the tool ran; zero capacity never reaches the budgeter. */
    capacity: AvailableToolResultCapacity;
    commandSucceededForFitting: boolean;
    outputUnit: ToolOutputTruncationUnit;
    keep: ToolOutputKeep;
    continueArgument: ToolOutputContinueArgument | null;
    /** A rendered digest of the whole command output, which leads the result; null when no parser recognised it. */
    digest: string | null;
    /** Explicit `job output` asks for the retained result rather than the ordinary output tail. */
    retainOutput?: boolean;
  }): Promise<FittedToolResult> {
    const rawToolTokenSpan = this.timingRecorder?.start('repo.tool.tokenize_raw', {
      taskId: options.taskId, turn: options.turn, toolName: options.toolName, inputChars: options.rawResultText.length,
    });
    const rawResultTokenResult = await this.countTokens(options.rawResultText);
    const rawResultTokenCount = rawResultTokenResult.tokenCount;
    rawToolTokenSpan?.end({ tokenCount: rawResultTokenCount });

    const candidateText = options.digest === null ? options.resultText : `${options.digest}\n${options.resultText}`;
    const promptToolTokenSpan = this.timingRecorder?.start('repo.tool.tokenize_prompt', {
      taskId: options.taskId, turn: options.turn, toolName: options.toolName, inputChars: candidateText.length,
    });
    const candidateResultTokenResult = await this.countTokens(candidateText);
    const candidateResultTokenCount = candidateResultTokenResult.tokenCount;
    promptToolTokenSpan?.end({ tokenCount: candidateResultTokenCount });

    let resultText = candidateText;
    let resultTokenCount = candidateResultTokenCount;
    let resultTokenCountEstimated = candidateResultTokenResult.estimated;

    const successBudgetTokens = Math.min(options.capacity.perToolCapTokens, options.capacity.remainingTokenAllowance);
    if (options.toolName === 'web_search' && candidateResultTokenCount > successBudgetTokens && candidateText.startsWith('{')) {
      const { pages } = parseJsonText(candidateText, pagesSchema);
      const kept: typeof pages = [];
      for (const page of pages) {
        const next = JSON.stringify({ pages: [...kept, page] });
        if (await this.countTokenValue(next) <= successBudgetTokens) kept.push(page);
      }
      resultText = kept.length ? JSON.stringify({ pages: kept }) : 'No complete page fits in the remaining context.';
      const counted = await this.countTokens(resultText);
      return { resultText, resultTokenCount: counted.tokenCount, resultTokenCountEstimated: counted.estimated, rawResultTokenCount };
    }
    const fullOutput = options.retainOutput === true
      || (options.commandSucceededForFitting && options.digest === null);
    const outputBudgetTokens = fullOutput ? successBudgetTokens : Math.min(OUTPUT_TAIL_CAP_TOKENS, successBudgetTokens);
    // The digest is short; counting it, not the raw output a second time, sizes both parts.
    const digestTokenCount = options.digest === null ? 0 : await this.countTokenValue(options.digest);

    if (candidateResultTokenCount > Math.min(successBudgetTokens, digestTokenCount + outputBudgetTokens)) {
      const budgeter = this;
      const fitter = new ToolOutputFitter({
        async countToolOutputTokens(text: string): Promise<number> {
          return budgeter.countTokenValue(text);
        },
      });
      // The digest leads whole within two thirds of the result; a longer one is cut from its end, so verdicts and failure names survive.
      const digestBudgetTokens = Math.max(1, Math.floor(successBudgetTokens * DIGEST_MAX_SHARE));
      let headerText = options.digest ?? undefined;
      let headerTokenCount = digestTokenCount;
      if (options.digest !== null && digestTokenCount > digestBudgetTokens) {
        headerText = (await fitter.fitSegments({
          segments: options.digest.split('\n'), separator: '\n', maxTokens: digestBudgetTokens, unit: 'lines', keep: 'head', continueArgument: null,
        })).visibleText;
        headerTokenCount = await this.countTokenValue(headerText);
      }
      const headed = options.toolName === 'grep' && options.outputUnit === 'lines';
      const fitResult = await fitter.fitSegments({
        segments: headed ? grepResults(options.resultText) : options.resultText.split(/\r?\n/u).filter((line) => line.length > 0),
        separator: '\n',
        maxTokens: Math.max(1, Math.min(outputBudgetTokens, successBudgetTokens - headerTokenCount)),
        unit: headed ? 'results' : options.outputUnit,
        keep: fullOutput ? options.keep : 'tail',
        continueArgument: options.continueArgument,
      });
      resultText = headerText === undefined ? fitResult.visibleText : `${headerText}\n${fitResult.visibleText}`;
      const fitTokenSpan = this.timingRecorder?.start('repo.tool.tokenize_fit', {
        taskId: options.taskId, turn: options.turn, toolName: options.toolName, inputChars: resultText.length,
      });
      const resultTokenResult = await this.countTokens(resultText);
      resultTokenCount = resultTokenResult.tokenCount;
      fitTokenSpan?.end({ tokenCount: resultTokenCount });
      resultTokenCountEstimated = resultTokenResult.estimated;
    }

    return { resultText, resultTokenCount, resultTokenCountEstimated, rawResultTokenCount };
  }
}
