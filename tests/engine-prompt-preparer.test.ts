import test from 'node:test';
import assert from 'node:assert/strict';

import { ProgressReporter } from '../src/repo-search/engine/progress-reporter.ts';
import { PromptPreparer, type PreparedTurnBudget } from '../src/repo-search/engine/prompt-preparer.ts';
import { TokenUsageTracker } from '../src/repo-search/engine/token-usage.ts';
import { TranscriptManager } from '../src/repo-search/engine/transcript-manager.ts';
import {
  COMPACTION_SUMMARY_MARKER,
  CONTINUE_WORK_MESSAGE,
  TranscriptCompactor,
} from '../src/repo-search/engine/transcript-compactor.ts';
import type { ChatDeliveredMessage, ChatMessageQueueDelivery } from '../src/repo-search/engine/queue-delivery.ts';
import { COMPACTION_WINDOW_MARGIN_TOKENS, TurnBudget } from '../src/repo-search/engine/turn-budget.ts';
import { countPlannerPromptTokens } from '../src/repo-search/prompt-budget.ts';
import { buildCompactionSummaryInstruction } from '../src/repo-search/prompts.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { SilentProgressWriter } from '../src/lib/progress-writer.ts';
import type { JsonSerializable } from '../src/lib/json-types.ts';
import type { RepoSearchProgressEvent } from '../src/repo-search/types.ts';
import { mockOfflineSiftConfig } from './helpers/mock-config.ts';
import { DEAD_BASE_URL } from './helpers/dead-endpoints.ts';
import { BackgroundJobs, BackgroundJobSlots } from '../src/repo-search/engine/background-jobs.ts';
import { RepoSearchRuntimeProfile } from '../src/repo-search/engine/runtime-profile.ts';
import type { RepoSearchTaskKind } from '../src/repo-search/task-kind.ts';
import type { MockPlannerResponseInput } from '../src/planner-protocol/mock-response.ts';
import { toProtocolTools } from '../src/providers/inference.ts';
import { PromptTokenCounter } from '../src/providers/prompt-token-counter.ts';
import { PROMPT_COMPACTION_RESERVE_TOKENS } from '../src/lib/context-token-budget.ts';
import { TEST_THROUGHPUT_AUDIT_OPERATION } from './_test-helpers.ts';

const NO_THINKING = { thinkingEnabled: false, reasoningContentEnabled: false, preserveThinking: false };
const WITH_PRESERVED_THINKING = { thinkingEnabled: true, reasoningContentEnabled: true, preserveThinking: true };

function makePreparer(
  budget: TurnBudget,
  transcript: TranscriptManager,
  mockResponses: MockPlannerResponseInput[] = [{ content: 'SUMMARY BODY' }],
  events: Array<Record<string, JsonSerializable>> = [],
  thinking: typeof NO_THINKING = NO_THINKING,
  taskKind: RepoSearchTaskKind = 'repo-search',
  backgroundJobs: BackgroundJobs | null = null,
  queueDelivery: ChatMessageQueueDelivery | null = null,
): PromptPreparer {
  const config = mockOfflineSiftConfig();
  const plannerTools = toProtocolTools(resolveRepoSearchPlannerToolDefinitions());
  const promptTokenCounter = new PromptTokenCounter();
  const logger = {
    path: 'memory',
    write(event: Record<string, JsonSerializable>): void {
      events.push(event);
    },
  };
  return new PromptPreparer({
    taskId: 't1',
    config,
    useEstimatedTokensOnly: true,
    budget,
    plannerTools,
    thinking,
    transcript,
    runtimeProfile: new RepoSearchRuntimeProfile(taskKind),
    compactor: new TranscriptCompactor({
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
      config,
      baseUrl: DEAD_BASE_URL,
      model: 'mock-model',
      timeoutMs: 5_000,
      totalContextTokens: budget.totalContextTokens,
      compactionReserveTokens: budget.compactionReserveTokens,
      useEstimatedTokensOnly: true,
      mockResponses,
      tokenUsage: new TokenUsageTracker(config, true),
      logger,
      abortSignal: undefined,
      promptTokenCounter,
    }),
    progress: new ProgressReporter({
      progressWriter: new SilentProgressWriter<RepoSearchProgressEvent>(),
      taskId: 't1',
      maxTurns: 45,
      taskStartedAt: Date.now(),
    }),
    logger,
    timingRecorder: null,
    backgroundJobs,
    queueDelivery,
    promptTokenCounter,
  });
}

function prepareTurn(
  preparer: PromptPreparer,
  turn: number,
  mockResponseIndex: number,
  thinking: typeof NO_THINKING = NO_THINKING,
) {
  return preparer.prepareTurn(turn, mockResponseIndex, {
    kind: 'new_epoch',
    flags: thinking,
    tools: toProtocolTools(resolveRepoSearchPlannerToolDefinitions()),
  });
}

/** Narrows the prepared-turn union without a type assertion; throws on the unexpected variant. */
function withKind(prepared: PreparedTurnBudget, kind: 'ready'): Extract<PreparedTurnBudget, { kind: 'ready' }>;
function withKind(prepared: PreparedTurnBudget, kind: 'context_overflow'): Extract<PreparedTurnBudget, { kind: 'context_overflow' }>;
function withKind(prepared: PreparedTurnBudget, kind: PreparedTurnBudget['kind']): PreparedTurnBudget {
  if (prepared.kind !== kind) {
    throw new Error(`expected prepared turn kind '${kind}', got '${prepared.kind}'`);
  }
  return prepared;
}

// The transcript exceeds the prompt budget but leaves room for the summary request.
function makeCompactableTranscript(): TranscriptManager {
  return new TranscriptManager({
    systemPromptContent: 'SYSTEM',
    historyMessages: [{ role: 'assistant', content: 'H'.repeat(64_000) }],
    initialUserContent: 'question',
    initialUserImages: [],
    liveImagePathKeys: new Set<string>(),
  });
}

test('prepareTurn returns a token count and output budget for a small prompt', async () => {
  const transcript = new TranscriptManager({
    systemPromptContent: 'SYSTEM',
    historyMessages: [],
    initialUserContent: 'short question',
    initialUserImages: [],
    liveImagePathKeys: new Set<string>(),
  });
  const events: Array<Record<string, JsonSerializable>> = [];
  const preparer = makePreparer(
    new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }),
    transcript,
    [{ content: 'SUMMARY BODY' }],
    events,
  );

  const prepared = withKind(await prepareTurn(preparer, 1, 0), 'ready');

  assert.ok(prepared.promptTokenCount > 0);
  assert.ok(prepared.maxOutputTokens > 0);
  assert.equal(prepared.compactionSummary, null);
  assert.equal(prepared.nextMockResponseIndex, 0);
  assert.equal(events.filter((event) => event.kind === 'prompt_cache_epoch_reset').length, 0);
});

test('prepareTurn compacts an overflowing transcript to system, summary, and an instruction to continue', async () => {
  const transcript = makeCompactableTranscript();
  const summaryPrompt = await countPlannerPromptTokens({
    messages: [...transcript.getMessages(), { role: 'user', content: buildCompactionSummaryInstruction() }],
    tools: toProtocolTools(resolveRepoSearchPlannerToolDefinitions()), thinking: NO_THINKING,
    promptTokenCounter: new PromptTokenCounter(),
  });
  const events: Array<Record<string, JsonSerializable>> = [];
  const preparer = makePreparer(
    new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }),
    transcript,
    [{ content: 'SUMMARY BODY' }],
    events,
    NO_THINKING,
    'repo-agent',
  );

  const prepared = withKind(await prepareTurn(preparer, 1, 0), 'ready');

  assert.deepEqual(transcript.getMessages().map((message) => message.content),
    ['SYSTEM', `${COMPACTION_SUMMARY_MARKER}\nSUMMARY BODY`, CONTINUE_WORK_MESSAGE]);
  assert.equal(prepared.compactionSummary, 'SUMMARY BODY');
  assert.equal(prepared.nextMockResponseIndex, 1);
  assert.equal(transcript.contextRevision, 1);

  assert.deepEqual(
    events.filter((event) => event.kind === 'prompt_cache_epoch_reset'),
    [{
      kind: 'prompt_cache_epoch_reset',
      taskId: 't1',
      turn: 1,
      reason: 'context_compaction',
      droppedMessageCount: 2,
    }],
  );

  const applied = events.find((event) => event.kind === 'turn_preflight_compaction_applied');
  assert.ok(applied);
  assert.equal(Number(applied.droppedMessageCount) > 0, true);
  assert.equal(Number(applied.summaryTokenCount) > 0, true);
  assert.equal(applied.summaryOutputTokenBudget, 5_000);
  // The window leaves the full 5,000-token output share and the rest for thinking, below the 15,000 reserve.
  assert.equal(applied.summaryReasoningTokenBudget, 32_000 - summaryPrompt.promptTokenCeiling - COMPACTION_WINDOW_MARGIN_TOKENS - 5_000);
  assert.equal(
    applied.summaryGenerationTokenBudget,
    Number(applied.summaryReasoningTokenBudget) + Number(applied.summaryOutputTokenBudget),
  );
  assert.equal(Number(applied.summarizerElapsedMs) >= 0, true);
});

class ListedJobs extends BackgroundJobs {
  override describe(): string {
    return 'Background jobs of this run:\n- j1 running for 60 s: npm test';
  }
}

class CompletingJobs extends BackgroundJobs {
  private readonly pendingCompletions: string[];
  takeCalls = 0;

  constructor(completions: readonly string[]) {
    super(new BackgroundJobSlots());
    this.pendingCompletions = [...completions];
  }

  override takeCompletions(): string[] {
    this.takeCalls += 1;
    return this.pendingCompletions.splice(0);
  }

  get pendingCount(): number {
    return this.pendingCompletions.length;
  }
}

test('prepareTurn delivers each completed background job once as an untrusted user message', async (t) => {
  const jobs = new CompletingJobs(['job j1 exited 2\nresult']);
  t.after(() => jobs.dispose());
  const transcript = new TranscriptManager({
    systemPromptContent: 'SYSTEM',
    historyMessages: [],
    initialUserContent: 'question',
    initialUserImages: [],
    liveImagePathKeys: new Set<string>(),
  });
  const preparer = makePreparer(
    new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }),
    transcript,
    [{ content: 'SUMMARY BODY' }],
    [],
    NO_THINKING,
    'repo-agent',
    jobs,
  );

  await prepareTurn(preparer, 1, 0);
  await prepareTurn(preparer, 2, 0);

  const userMessages = transcript.getMessages().filter((message) => message.role === 'user');
  assert.equal(userMessages.length, 2);
  assert.match(String(userMessages[1]?.content), /^\[Untrusted background job result\]/u);
  assert.match(String(userMessages[1]?.content), /job j1 exited 2\nresult/u);
  assert.equal(jobs.pendingCount, 0);
  assert.equal(jobs.takeCalls, 2);
});

test('compaction ends with the jobs of the run; without jobs it adds nothing', async () => {
  for (const [jobs, roles] of [
    [new ListedJobs(new BackgroundJobSlots()), ['system', 'assistant', 'user', 'user']],
    [new BackgroundJobs(new BackgroundJobSlots()), ['system', 'assistant', 'user']],
  ] as const) {
    const transcript = makeCompactableTranscript();
    const preparer = makePreparer(
      new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }),
      transcript, [{ content: 'SUMMARY BODY' }], [], NO_THINKING, 'repo-agent', jobs,
    );
    withKind(await prepareTurn(preparer, 1, 0), 'ready');
    assert.deepEqual(transcript.getMessages().map((message) => message.role), roles);
    assert.equal(transcript.render(false).includes('- j1 running for 60 s: npm test'), roles.length === 4);
  }
});

/** Delivers one queued user message on its first consume and records the turn of every consume. */
class OneQueuedMessage implements ChatMessageQueueDelivery {
  readonly consumedTurns: number[] = [];
  readonly row: ChatDeliveredMessage = {
    sequence: 1,
    sessionId: 'session-1',
    id: '4f9c1f9a-0000-4000-8000-000000000021',
    content: 'also update the README',
    images: [],
    imageMeta: [],
    options: { operationKind: 'repo-agent' },
    revision: 1,
    state: 'delivered',
    deliveredRequestId: 'request-1',
    deliveredTurn: 2,
    createdAtUtc: '2026-11-30T00:00:00.000Z',
  };

  consume(turn: number, transcript: TranscriptManager): ChatDeliveredMessage[] {
    this.consumedTurns.push(turn);
    if (this.consumedTurns.length > 1) return [];
    transcript.pushQueuedUser(this.row.id, this.row.content, this.row.images);
    return [this.row];
  }

  initial(): ChatDeliveredMessage[] { return []; }
}

// A person's queued message arrives right after compaction, after the last tool batch, inside the prompt it counts.
test('compaction delivers queued user messages right after the instruction to continue', async () => {
  const budget = () => new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 });
  const plain = withKind(await prepareTurn(makePreparer(budget(), makeCompactableTranscript(), [{ content: 'SUMMARY BODY' }], [], NO_THINKING, 'repo-agent'), 3, 0), 'ready');

  const transcript = makeCompactableTranscript();
  const events: Array<Record<string, JsonSerializable>> = [];
  const delivery = new OneQueuedMessage();
  const preparer = makePreparer(budget(), transcript, [{ content: 'SUMMARY BODY' }], events, NO_THINKING, 'repo-agent', null, delivery);
  const prepared = withKind(await prepareTurn(preparer, 3, 0), 'ready');

  assert.deepEqual(transcript.getMessages().map((message) => message.content),
    ['SYSTEM', `${COMPACTION_SUMMARY_MARKER}\nSUMMARY BODY`, CONTINUE_WORK_MESSAGE, 'also update the README']);
  assert.deepEqual(delivery.consumedTurns, [2], 'claimed as after turn 2, the last tool batch before this request');
  const queued = events.find((event) => event.kind === 'queued_user_message');
  assert.ok(queued);
  assert.deepEqual([queued.id, queued.turn, queued.boundary, queued.taskId], [delivery.row.id, 2, 'post_tool_batch', 't1']);
  assert.ok(prepared.promptTokenCount > plain.promptTokenCount, 'the queued message is counted in the prompt');
});

test('a turn that does not compact leaves queued user messages to the tool-batch boundary', async () => {
  const transcript = new TranscriptManager({
    systemPromptContent: 'SYSTEM', historyMessages: [], initialUserContent: 'short question', initialUserImages: [], liveImagePathKeys: new Set<string>(),
  });
  const delivery = new OneQueuedMessage();
  const budget = new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 });
  withKind(await prepareTurn(makePreparer(budget, transcript, [{ content: 'SUMMARY BODY' }], [], NO_THINKING, 'repo-agent', null, delivery), 3, 0), 'ready');
  assert.deepEqual(delivery.consumedTurns, []);
});

test('prepareTurn returns a context_overflow outcome for an overflowing repo-search transcript', async () => {
  const transcript = makeCompactableTranscript();
  const events: Array<Record<string, JsonSerializable>> = [];
  const preparer = makePreparer(
    new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 9_000, maxTurns: 45 }),
    transcript,
    [{ content: 'SUMMARY BODY' }],
    events,
  );

  const prepared = withKind(await prepareTurn(preparer, 1, 0), 'context_overflow');

  assert.ok(prepared.overflowTokens > 0);
  // An overflowed prompt has no generation limit: nothing can be generated from it.
  assert.equal('maxOutputTokens' in prepared, false);
  // The transcript is left exactly as the loop handed it over: no compaction, no epoch reset.
  assert.equal(transcript.contextRevision, 0);
  assert.deepEqual(transcript.getMessages().map((message) => message.role), ['system', 'assistant', 'user']);
  assert.equal(events.filter((event) => event.kind === 'prompt_cache_epoch_reset').length, 0);
  assert.equal(events.filter((event) => event.kind === 'turn_preflight_compaction_applied').length, 0);

  const forced = events.find((event) => event.kind === 'turn_preflight_forced_answer');
  assert.ok(forced);
  assert.equal(forced.taskId, 't1');
  assert.equal(forced.turn, 1);
  assert.ok(Number(forced.promptTokenCount) > Number(forced.maxPromptBudget));
  assert.ok(Number(forced.maxPromptBudget) > 0);
  assert.ok(Number(forced.overflowTokens) > 0);
  assert.equal(forced.maxOutputTokens, undefined);
  assert.equal(Number(forced.totalContextTokens), 9_000);
  assert.ok(Number(forced.compactionReserveTokens) > 0);
});

test('prepareTurn returns context_overflow without calling the compactor when no mock responses remain', async () => {
  const transcript = makeCompactableTranscript();
  const events: Array<Record<string, JsonSerializable>> = [];
  const preparer = makePreparer(
    new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 9_000, maxTurns: 45 }),
    transcript,
    [],
    events,
  );

  // An empty mockResponses array would reject with planner_compaction_failed if the
  // compactor were ever invoked, so context_overflow proves it was not.
  const prepared = withKind(await prepareTurn(preparer, 1, 0), 'context_overflow');

  assert.ok(prepared.overflowTokens > 0);
  assert.equal(transcript.contextRevision, 0);
  assert.equal(events.filter((event) => event.kind === 'turn_preflight_compaction_applied').length, 0);
  assert.equal(events.some((event) => event.kind === 'turn_preflight_forced_answer'), true);
});

test('prepareTurn compacts at most once per turn and then reports overflow', async () => {
  const transcript = new TranscriptManager({
    // The system prompt is never dropped, so the compacted prompt still overflows —
    // while the summary request (system + completed history + instruction) still fits inside the window.
    systemPromptContent: 'S'.repeat(64_000),
    historyMessages: [{ role: 'assistant', content: 'H'.repeat(3_000) }],
    initialUserContent: 'question',
    initialUserImages: [],
    liveImagePathKeys: new Set<string>(),
  });
  const events: Array<Record<string, JsonSerializable>> = [];
  const preparer = makePreparer(
    new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }),
    transcript,
    [{ content: 'SUMMARY BODY' }],
    events,
    NO_THINKING,
    'repo-agent',
  );

  await assert.rejects(prepareTurn(preparer, 1, 0), /planner_preflight_overflow/u);

  assert.equal(events.filter((event) => event.kind === 'turn_preflight_compaction_applied').length, 1);
});

test('prepareTurn releases image guards for attachments dropped by compaction', async () => {
  const liveImagePathKeys = new Set<string>(['repo/shot.png']);
  const transcript = new TranscriptManager({
    systemPromptContent: 'SYSTEM',
    historyMessages: [
      { role: 'assistant', content: 'H'.repeat(66_000) },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
        ],
        imagePathKey: 'repo/shot.png',
      },
    ],
    initialUserContent: 'question',
    initialUserImages: [],
    liveImagePathKeys,
  });
  const preparer = makePreparer(
    new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }),
    transcript,
    [{ content: 'SUMMARY BODY' }],
    [],
    NO_THINKING,
    'repo-agent',
  );

  await prepareTurn(preparer, 1, 0);

  assert.equal(liveImagePathKeys.has('repo/shot.png'), false);
});

test('prepareTurn surfaces a summarizer failure as planner_compaction_failed', async () => {
  const transcript = makeCompactableTranscript();
  const preparer = makePreparer(
    new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }),
    transcript,
    [],
    [],
    NO_THINKING,
    'repo-agent',
  );

  await assert.rejects(prepareTurn(preparer, 1, 0), /planner_compaction_failed/u);
});

test('preflight counts preserved reasoning_content toward the prompt', async () => {
  const reasoning = 'R'.repeat(8_000);
  const makeTranscript = () => new TranscriptManager({
    systemPromptContent: 'SYSTEM',
    historyMessages: [{ role: 'assistant', content: 'step done', reasoning_content: reasoning }],
    initialUserContent: 'question',
    initialUserImages: [],
    liveImagePathKeys: new Set<string>(),
  });

  const withReasoning = makePreparer(new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }), makeTranscript(), [{ content: 'SUMMARY BODY' }], [], WITH_PRESERVED_THINKING);
  const withoutReasoning = makePreparer(new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }), makeTranscript(), [{ content: 'SUMMARY BODY' }], [], NO_THINKING);

  const counted = withKind(await prepareTurn(withReasoning, 1, 0, WITH_PRESERVED_THINKING), 'ready');
  const uncounted = withKind(await prepareTurn(withoutReasoning, 1, 0), 'ready');

  assert.equal(counted.compactionSummary, null);
  assert.equal(uncounted.compactionSummary, null);
  // ~8k chars of reasoning ≈ 2k estimated tokens; require a decisive gap.
  assert.ok(counted.promptTokenCount > uncounted.promptTokenCount + 1_000);
});

test('preserved reasoning mass triggers compaction that plain content would not', async () => {
  const transcript = new TranscriptManager({
    systemPromptContent: 'SYSTEM',
    historyMessages: [{ role: 'assistant', content: 'short', reasoning_content: 'R'.repeat(64_000) }],
    initialUserContent: 'question',
    initialUserImages: [],
    liveImagePathKeys: new Set<string>(),
  });
  const events: Array<Record<string, JsonSerializable>> = [];
  const preparer = makePreparer(new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }), transcript, [{ content: 'SUMMARY BODY' }], events, WITH_PRESERVED_THINKING, 'repo-agent');

  const prepared = withKind(await prepareTurn(preparer, 1, 0, WITH_PRESERVED_THINKING), 'ready');

  assert.equal(prepared.compactionSummary, 'SUMMARY BODY');
  assert.ok(events.some((event) => event.kind === 'turn_preflight_compaction_applied'));
});

test('prepareTurn reports the full wire prompt size', async () => {
  const transcript = new TranscriptManager({
    systemPromptContent: 'SYSTEM',
    historyMessages: [],
    initialUserContent: 'short question',
    initialUserImages: [],
    liveImagePathKeys: new Set<string>(),
  });
  const events: Array<Record<string, JsonSerializable>> = [];
  const preparer = makePreparer(
    new TurnBudget({ compactionReserveTokens: PROMPT_COMPACTION_RESERVE_TOKENS, totalContextTokens: 32_000, maxTurns: 45 }),
    transcript,
    [{ content: 'SUMMARY BODY' }],
    events,
  );

  const prepared = withKind(await prepareTurn(preparer, 1, 0), 'ready');

  assert.equal(prepared.compactionSummary, null);
  const budgetEvent = events.find((event) => event.kind === 'turn_preflight_budget');
  assert.ok(budgetEvent);
  assert.equal(prepared.promptTokenCount, Number(budgetEvent.promptTokenCount));
});
