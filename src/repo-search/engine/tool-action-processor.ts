import { randomUUID } from 'node:crypto';
import { isReadExpansionEnabled, type SiftConfig } from '../../config/index.ts';
import type { ImageMetadata, ImageTokenBudget, ToolActivity } from '@siftkit/contracts';
import type { TemporaryTimingRecorder } from '../../lib/temporary-timing-recorder.ts';
import {
  type IgnorePolicy,
} from '../command-safety.ts';
import {
  isTreeMutatingToolName,
  rewritesAnyFile,
} from '../planner-protocol.ts';
import { BACKGROUND_JOB_TOOL_NAME } from '../../planner-protocol/repo-search.ts';
import type { ChatRunEvidenceRecorder } from './chat-run-evidence.ts';
import type { ChatToolCallIdentity } from '../../state/chat-journal-schema.ts';
import type { AgentLoopToolAction } from '../../agent-loop/types.ts';
import type { JsonObject } from '../../lib/json-types.ts';
import { estimateTokenCount } from '../../lib/token-estimate.ts';
import type { TaskCommand } from '../prompts.ts';
import {
  buildRepeatedToolCallSummary,
  buildGitPromptToolResult,
  buildPromptToolResult,
  buildRunPromptToolResult,
  classifyToolOutputNovelty,
  fingerprintGitToolCall,
  fingerprintToolCall,
} from '../../tool-loop-governor.ts';
import { ChatGroundingPolicy } from '../chat-grounding-policy.ts';
import type { JsonLogger, RepoSearchMockCommandResult } from '../types.ts';
import { type ToolBatchOutcome } from '../../tool-call-messages.ts';
import type { ResearchLoop } from '../../web-search/research-loop.ts';
import { screenText } from '../../web-search/screening.ts';
import { unavailable } from '../../web-search/gateway-contract.ts';
import type { GmailRequestBudget } from '../../gmail/client.ts';
import type { GmailTools } from '../../gmail/tools-types.ts';
import {
  buildEffectiveTranscriptAction,
  buildNativeToolRequestedCommand,
  buildRejectedTranscriptAction,
  buildReadCommand,
  executeRepoTool,
  type RejectedCallFollowUp,
  type RepoToolExecution,
} from './repo-tools.ts';
import { buildApprovalReviewPayload, type ApprovalRequester } from './approval-gate.ts';
import { formatQuestionReply, type QuestionGate } from './question-gate.ts';
import { buildDuplicateFingerprint, DuplicateTracker } from './duplicate-tracker.ts';
import { FORCED_FINISH_MAX_ATTEMPTS, ForcedFinishController } from './forced-finish.ts';
import { ActivitySummaryCollector } from './activity-summary-collector.ts';
import { ProgressReporter } from './progress-reporter.ts';
import { getToolActivity } from '../tool-activity.ts';
import { buildReadPathKey } from './read-overlap.ts';
import { ReadWindowGovernor } from './read-window-governor.ts';
import {
  applyToolOutputRepetitionGuard,
  buildToolBudgetNotice,
  decayInvalidResponses,
  type LoopCounters,
  type RejectionKind,
  type TaskDefinition,
  type TurnOutcome,
} from './task-loop-support.ts';
import { ToolResultBudgeter } from './tool-result-budgeter.ts';
import { digestOutput } from '../../output-digest/digest.ts';
import { TokenUsageTracker } from './token-usage.ts';
import { ToolStatsRecorder } from './tool-stats.ts';
import { TranscriptManager } from './transcript-manager.ts';
import { TurnBudget, type AvailableToolResultCapacity } from './turn-budget.ts';
import { formatInteger } from '../../lib/text-format.ts';
import {
  RepoNativeToolCallSchema,
  isOrchestratorToolCall,
  isOrchestratorToolName,
  resolveRunTimeoutMs,
  type AskUserToolArgs,
  type JobToolArgs,
  type OrchestratorToolCall,
  type RepoExecutableToolCall,
  type RepoNativeToolCall,
  type RunToolArgs,
} from '../repo-tool-arguments.ts';
import { getAbortError, throwIfAborted } from '../../lib/abort.ts';
import { resolveToolActionIdentity } from './tool-call-identity.ts';
import {
  findShellCommandProblem,
  findShellReadCommand,
  prepareValidationCommand,
  requiresManualReview,
  selectDisplayLines,
  type DisplaySelection,
} from './shell-command-policy.ts';
import type { RepoSearchRuntimeProfile } from './runtime-profile.ts';
import type { OrchestratorToolHost } from './orchestrator-tool-host.ts';
import type { BackgroundJobs, JobReply, StartJobInput } from './background-jobs.ts';
import type { StatusUpdates } from './status-updates.ts';
import { buildAgentRunEnv } from '../../lib/agent-run-marker.ts';
import { DEFAULT_JOB_WAIT_MS } from './run-limits.ts';
import { TurnCommandResultFinalizedEventSchema } from '../live-snapshot/schemas.ts';
import { resolveRepoScopedDirectory } from './repo-paths.ts';

type ToolActionOutcome = 'next' | 'stop_batch';

/** The way back from a command guard's refusal, offered only on a run where a person can actually answer. */
const ESCALATION_HINT = 'If this exact command is what the task needs, reissue it with escalate: true to put it in front of a person for approval.';
/** Escalation has no one to escalate to, so the command stays refused rather than running unchecked. */
const ESCALATION_WITHOUT_APPROVER_REASON = '`escalate: true` asks a person to decide, and this run has no approver, so the command did not run. Work with the repository tools, or ask the person who started the run.';
/** An escalation over a command no guard objected to: the person is asked about the command itself. */
const ESCALATION_REQUESTED_REASON = 'the agent asked for a person to review this exact command';

/** A batch outcome that keeps the identity it was recorded under; filtering never re-derives it. */
type RecordedBatchOutcome = ToolBatchOutcome & { call: ChatToolCallIdentity };

type TurnBatchState = {
  /** Identity of this turn's batch, so its calls can be regrouped from the journal alone. */
  batchId: string;
  batchIndex: number;
  toolCallIds: string[];
  batchOutcomes: RecordedBatchOutcome[];
  /** One entry per tool result that produced an image, in batch order. */
  pendingToolImages: Array<{ outcomeIndex: number; dataUrl: string; pathKey: string; metadata: ImageMetadata }>;
  pendingModeChangeUserMessages: string[];
  pendingForcedFinishCountdownText: string | null;
  batchDuplicateAnchorIndex: number | null;
  acceptedToolPromptTokensThisTurn: number;
  // Number of tool actions in this turn's batch. The turn's tool budget is split
  // across them, so every member is capped at its share up front.
  batchCommandCount: number;
  // Commands completed before this turn started. Snapshotted so the progress term
  // that grows the turn share cannot also grow *within* a batch, which would let
  // later members of the batch claim more than their share.
  completedCommandCountAtTurnStart: number;
};

type ValidatedToolAction = {
  normalizedToolName: string;
  nativeCall: RepoNativeToolCall;
  activity: ToolActivity;
  command: string;
};

type AcceptedToolContext = ValidatedToolAction & {
  toolAction: AgentLoopToolAction;
  fingerprint: string;
  normalizedKey: string;
  /** Resolved before any side effect; the result is fitted against exactly this. */
  capacity: AvailableToolResultCapacity;
  /** Allocated once per processed action, before any outcome can be recorded against it. */
  progressToolCallId: string;
  /** Parsed run command; the original call remains in the transcript. */
  executionCommand: string;
  selection: DisplaySelection | null;
};

type NativeExecutionContext = AcceptedToolContext & {
  nativeExecution: RepoToolExecution;
};

type SuccessfulRepoToolExecution = Extract<RepoToolExecution, { ok: true }>;

type PreparedCommand = {
  requestedCommand: string;
  commandToRun: string;
};

type ExecutedToolContext = AcceptedToolContext & PreparedCommand & {
  nativeExecution: SuccessfulRepoToolExecution;
  executed: { exitCode: number; output: string };
  baseOutput: string;
  zeroOutputWarningText: string;
};

type FittedToolOutcome = {
  commandToRun: string;
  resultText: string;
  resultTokenCount: number;
  resultTokenCountEstimated: boolean;
  rawResultTokenCount: number;
  lineReadStats: { lineReadCalls?: number; lineReadLinesTotal?: number; lineReadTokensTotal?: number } | null;
};

/**
 * The kinds of repeat a tool call can be rejected as. The recorded reason, the forced-finish
 * trigger and whether the repeat counts as semantic are all restatements of the same fact, so they
 * are derived here rather than passed alongside each other.
 */
const REPEAT_KINDS = {
  exact: { reason: 'duplicate command', trigger: 'consecutive_duplicates', isSemantic: false, isRepeatedCommand: true },
  semantic: { reason: 'semantic duplicate command', trigger: 'semantic_repetition', isSemantic: true, isRepeatedCommand: true },
  // A new read of lines already shown; its body says so, and it is no repeated command.
  exhausted_read: { reason: 'exhausted read', trigger: 'exhausted_read', isSemantic: false, isRepeatedCommand: false },
} as const;

type RepeatKind = keyof typeof REPEAT_KINDS;

// Past the edit deadline a worker may only change files; run calls that only read are refused separately.
const EDIT_DEADLINE_TOOLS = new Set(['edit', 'write', 'run', BACKGROUND_JOB_TOOL_NAME]);

/** A job's exit code is its command's, and its tail carries the status line, so a cut keeps the end. */
function toJobExecution(toolType: 'run' | 'job', command: string, reply: JobReply, requestedCommand = command): RepoToolExecution {
  return reply.ok
    ? { ok: true, requestedCommand, command, exitCode: reply.exitCode, output: reply.output, toolType,
      outputUnit: 'lines', outputKeep: 'tail', ...(reply.digest === null ? {} : { digest: reply.digest }) }
    : { ok: false, rejectionKind: 'failed', command, reason: reply.reason, toolType };
}

export type ToolActionProcessorDeps = {
  task: TaskDefinition;
  repoRoot: string;
  /** The status server holding the run's model lock. */
  agentServerUrl: string;
  config: SiftConfig | undefined;
  mockCommandResults?: Record<string, RepoSearchMockCommandResult>;
  abortSignal?: AbortSignal;
  logger: JsonLogger | null;
  timingRecorder: TemporaryTimingRecorder | null;
  maxInvalidResponses: number;
  allowedPlannerToolNames: string[];
  approvalGate: ApprovalRequester | null;
  /** Present only for a run bound to a durable chat; a terminal run records nothing. */
  evidenceRecorder: ChatRunEvidenceRecorder | null;
  /** The Web run's question channel; ask_user parks here. */
  questionGate: QuestionGate | null;
  /** The orchestrator run that executes its parent's own tools; absent for every other run. */
  orchestratorTools: OrchestratorToolHost | null;
  /** The run's background jobs; null wherever `job` is not offered. */
  backgroundJobs: BackgroundJobs | null;
  statusUpdates: StatusUpdates | null;
  runtimeProfile: RepoSearchRuntimeProfile;
  externalTools: ReadonlySet<string>;
  operationId: string;
  chatWebGroundingPolicy: ChatGroundingPolicy;
  ignorePolicy: IgnorePolicy;
  webTools: ResearchLoop;
  /** The Gmail extension this run may read; absent wherever the run request carried no mail capability. */
  gmail?: GmailTools;
  /** The run's one `Gmail.RequestsPerRun` budget, handed to every mail call it makes. */
  gmailBudget: GmailRequestBudget;
  budget: TurnBudget;
  tokenUsage: TokenUsageTracker;
  toolStats: ToolStatsRecorder;
  duplicates: DuplicateTracker;
  forcedFinish: ForcedFinishController;
  resultBudgeter: ToolResultBudgeter;
  readWindows: ReadWindowGovernor;
  maintainPerStepThinking: boolean;
  progress: ProgressReporter;
  transcript: TranscriptManager;
  recentEvidenceKeys: Set<string>;
  /** Repository-relative paths successfully written to, in the order they were first touched. */
  mutatedPaths: Set<string>;
  successfulToolCalls: Array<{ toolName: string; promptResultText: string }>;
  commands: TaskCommand[];
  maxTurns: number;
  counters: LoopCounters;
  visionEnabled: boolean;
  visionImageRetention: number;
  visionMaxImagePixels: number;
  imageTokenBudget: ImageTokenBudget;
  liveImagePathKeys: Set<string>;
};

export class ToolActionProcessor {
  private readonly collector = new ActivitySummaryCollector();
  private progressToolCallSeq = 0;
  /** Fixed from the first measured prompt: a share of the room left before compaction, so a late start still explores. */
  private explorationDeadlinePromptTokens: number | null = null;
  /** Set once a prompt reaches the exploration deadline; a compaction shrinks the prompt but never clears it. */
  private explorationDeadlinePassed = false;

  private readonly deps: ToolActionProcessorDeps;

  constructor(deps: ToolActionProcessorDeps) {
    this.deps = deps;
  }

  async executeBatch(
    turn: number,
    toolActions: readonly AgentLoopToolAction[],
    responseThinkingText: string,
    promptTokenCount: number,
    inForcedFinishMode: boolean,
    responseContent = '',
  ): Promise<TurnOutcome> {
    const { transcript, duplicates, counters } = this.deps;
    const ids = toolActions.map(action => action.callId);
    const external = toolActions.some(action => this.deps.externalTools.has(action.toolName))
      || Object.values(this.deps.mockCommandResults ?? {}).some(result => result.source === 'external');
    if (external && (ids.some(id => !id.trim()) || new Set(ids).size !== ids.length)) {
      throw new Error('Missing or duplicate tool call identity in batch.');
    }
    if (this.explorationDeadlinePromptTokens === null && promptTokenCount >= 0) {
      this.explorationDeadlinePromptTokens = this.deps.budget.explorationDeadlinePromptTokens(promptTokenCount);
    }
    if (this.explorationDeadlinePromptTokens !== null && promptTokenCount >= this.explorationDeadlinePromptTokens) {
      this.explorationDeadlinePassed = true;
    }
    const state: TurnBatchState = {
      batchId: randomUUID(),
      batchIndex: 0,
      toolCallIds: ids,
      batchOutcomes: [],
      pendingToolImages: [],
      pendingModeChangeUserMessages: [],
      pendingForcedFinishCountdownText: null,
      batchDuplicateAnchorIndex: null,
      acceptedToolPromptTokensThisTurn: 0,
      batchCommandCount: toolActions.length,
      completedCommandCountAtTurnStart: this.deps.commands.length,
    };

    const commandsAtBatchStart = this.deps.commands.length;
    for (const [batchIndex, toolAction] of toolActions.entries()) {
      state.batchIndex = batchIndex;
      const outcome = await this.processToolAction(turn, toolAction, state, promptTokenCount, inForcedFinishMode);
      if (outcome === 'stop_batch') {
        break;
      }
    }

    const notice = buildToolBudgetNotice(turn, this.deps.maxTurns, this.deps.forcedFinish.nativeFinish);
    if (notice !== null) {
      const lastOutcome = state.batchOutcomes[state.batchOutcomes.length - 1];
      if (lastOutcome !== undefined && lastOutcome.action.toolName !== 'web_search') {
        const command = this.deps.commands.find((entry) => entry.toolCallId === lastOutcome.call.displayToolCallId);
        if (!command) throw new Error(`Missing command for completed call ${lastOutcome.call.displayToolCallId}.`);
        const finalized = TurnCommandResultFinalizedEventSchema.parse({
          kind: 'turn_command_result_finalized',
          toolCallId: lastOutcome.call.displayToolCallId,
          turn,
          insertedResultText: `${lastOutcome.toolContent}\n\n${notice}`,
        });
        // Keep the original per-call evidence durable before any later tool can abort. The
        // finalization records only the text actually appended once the batch has settled.
        this.deps.logger?.write({ ...finalized, taskId: this.deps.task.id });
        this.deps.evidenceRecorder?.recordToolResultFinalized({
          call: lastOutcome.call,
          modelVisibleText: finalized.insertedResultText,
          contextRevision: transcript.contextRevision,
        });
        lastOutcome.toolContent = finalized.insertedResultText;
        command.output = finalized.insertedResultText;
        command.promptOutput = finalized.insertedResultText;
      } else {
        // Keep structured page JSON intact. A replay-only batch also needs a separate notice.
        state.pendingModeChangeUserMessages.push(notice);
      }
    }

    const batchCommands = this.deps.commands.slice(commandsAtBatchStart);
    this.collector.recordBatch(turn, toolActions, batchCommands);

    const appendSpan = this.deps.timingRecorder?.start('repo.tool.append', {
      taskId: this.deps.task.id,
      turn,
      outcomeCount: state.batchOutcomes.length,
      beforeMessageCount: transcript.length,
    });
    const preAppendMessagesLength = transcript.appendBatchExchange(
      state.batchOutcomes,
      responseThinkingText,
      responseContent,
    );
    transcript.pruneThinking(this.deps.maintainPerStepThinking);
    appendSpan?.end({ afterMessageCount: transcript.length });
    const duplicateAnchor = state.batchDuplicateAnchorIndex === null
      ? undefined
      : state.batchOutcomes[state.batchDuplicateAnchorIndex];
    if (duplicateAnchor !== undefined) {
      duplicates.setReplayToolCallId(duplicateAnchor.toolCallId);
    }
    for (const pending of [...state.pendingToolImages].reverse()) {
      const outcome = state.batchOutcomes[pending.outcomeIndex];
      if (!outcome) throw new Error('Tool image has no native batch outcome.');
      transcript.insertUserAfter(
        preAppendMessagesLength + 1 + pending.outcomeIndex,
        `image ${pending.pathKey} — ${pending.metadata.width}×${pending.metadata.height}`,
        [pending.dataUrl],
        pending.pathKey,
        outcome.toolCallId,
      );
      this.deps.liveImagePathKeys.add(pending.pathKey);
    }
    transcript.pruneImages(this.deps.visionImageRetention);
    for (const userMessage of state.pendingModeChangeUserMessages) {
      transcript.pushUser(userMessage);
    }
    if (state.pendingForcedFinishCountdownText !== null) {
      transcript.upsertForcedFinishCountdown(state.pendingForcedFinishCountdownText);
    }
    const summary = this.collector.takeSummary(turn, this.deps.progress.getMaxTurns());
    if (summary !== null) {
      this.deps.progress.activitySummary(summary);
    }
    return counters.reason === 'forced_finish_attempt_limit' ? 'stop' : 'continue';
  }

  private async processToolAction(
    turn: number,
    toolAction: AgentLoopToolAction,
    state: TurnBatchState,
    promptTokenCount: number,
    inForcedFinishMode: boolean,
  ): Promise<ToolActionOutcome> {
    const { counters, forcedFinish } = this.deps;
    // One identity per processed action, allocated before anything can observe the call: the
    // progress frames, the transcript start/result pair and the scorecard entry all repeat it,
    // so a later join never has to guess which of a turn's calls an outcome belongs to.
    const progressToolCallId = this.nextProgressToolCallId();
    const validated = this.validateToolAction(turn, toolAction, state, progressToolCallId);
    if (validated === 'next' || validated === 'stop_batch') {
      return validated;
    }
    const { normalizedToolName, nativeCall, command } = validated;
    this.deps.evidenceRecorder?.recordToolProposed({
      call: this.callIdentity(turn, state, progressToolCallId),
      toolName: normalizedToolName,
      arguments: toolAction.args,
      command,
      activityKind: validated.activity.activityKind,
      activitySubject: validated.activity.activitySubject,
      maxTurns: this.deps.maxTurns,
      promptTokenCount,
      executionState: 'proposed',
    });

    if (inForcedFinishMode) {
      const attempt = forcedFinish.consumeAttempt();
      counters.rejectedCalls += 1;
      this.recordRejectedToolCall(turn, state, {
        progressToolCallId,
        toolName: normalizedToolName,
        rawArgs: toolAction.args,
        recordedCommand: command,
        transcriptCommand: command,
        reason: attempt.rejectionReason,
        rejectionKind: 'budget',
        followUp: 'move_on',
      });
      state.pendingForcedFinishCountdownText = attempt.countdownText;
      if (attempt.exhausted) {
        counters.reason = 'forced_finish_attempt_limit';
        return 'stop_batch';
      }
      return 'next';
    }

    const deadline = this.findPlanDeadline(normalizedToolName, promptTokenCount)
      ?? this.findEditDeadline(normalizedToolName, promptTokenCount);
    if (deadline !== null) {
      counters.rejectedCalls += 1;
      this.recordRejectedToolCall(turn, state, {
        progressToolCallId,
        toolName: normalizedToolName,
        rawArgs: toolAction.args,
        recordedCommand: command,
        transcriptCommand: command,
        reason: deadline,
        rejectionKind: 'budget',
        followUp: 'move_on',
      });
      return 'next';
    }

    // Capacity is settled before anything observes the request: the full-output gate,
    // duplicate screening, approval and execution all assume the result can be inserted.
    const capacity = this.deps.budget.resolveToolResultCapacity({
      promptTokenCount,
      acceptedToolPromptTokensThisTurn: state.acceptedToolPromptTokensThisTurn,
      completedCommandCount: state.completedCommandCountAtTurnStart,
      batchCommandCount: state.batchCommandCount,
    });
    if (capacity.kind === 'exhausted') {
      const reason = `context budget exhausted: prompt_tokens=${promptTokenCount} `
        + `max_prompt_tokens=${this.deps.budget.maxPromptTokens} remaining_tool_tokens=0; `
        + 'tool was not executed. Reissue the action after compaction.';
      counters.rejectedCalls += 1;
      this.recordRejectedToolCall(turn, state, {
        progressToolCallId,
        toolName: normalizedToolName,
        rawArgs: toolAction.args,
        recordedCommand: command,
        transcriptCommand: command,
        reason,
        rejectionKind: 'budget',
        // A chat compaction keeps the in-flight turn, where this call is read back and reissued.
        followUp: 'resend',
      });
      return 'next';
    }

    const validation = nativeCall.toolName === 'run' || nativeCall.toolName === 'run_check'
      ? prepareValidationCommand(nativeCall.args.command)
      : null;
    let action = nativeCall;
    if (validation?.ok && validation.selection !== null) {
      if (nativeCall.toolName === 'run') action = { ...nativeCall, args: { ...nativeCall.args, command: validation.command } };
      if (nativeCall.toolName === 'run_check') action = { ...nativeCall, args: { ...nativeCall.args, command: validation.command } };
    }
    const executionCommand = buildNativeToolRequestedCommand(action);
    const commandProblem = findShellCommandProblem(action, this.deps.repoRoot) ?? findShellReadCommand(action);
    const manualReview = requiresManualReview(nativeCall);
    const invalidRunCwd = commandProblem !== null && nativeCall.toolName === 'run' && nativeCall.args.cwd !== undefined
      && resolveRepoScopedDirectory(this.deps.repoRoot, nativeCall.args.cwd) === null;
    const refusal = validation?.ok === false ? validation.reason
      : invalidRunCwd ? commandProblem : this.findPreApprovalRefusal(commandProblem, manualReview);
    if (refusal !== null) {
      counters.safetyRejects += 1;
      this.recordRejectedToolCall(turn, state, {
        progressToolCallId,
        toolName: normalizedToolName,
        rawArgs: toolAction.args,
        recordedCommand: command,
        transcriptCommand: command,
        reason: refusal,
        rejectionKind: 'safety',
        followUp: 'resend',
      });
      return 'next';
    }

    const fingerprint = nativeCall.toolName === 'git'
      ? fingerprintGitToolCall(nativeCall.args)
      : fingerprintToolCall({ toolName: normalizedToolName, command, args: toolAction.args });
    const prospectiveToolType = normalizedToolName;
    const context: AcceptedToolContext = {
      ...validated,
      toolAction,
      fingerprint,
      normalizedKey: command,
      capacity,
      progressToolCallId,
      nativeCall: action.toolName === 'run_check' ? nativeCall : action,
      executionCommand,
      selection: validation?.ok ? validation.selection : null,
    };
    const screened = this.screenDuplicates(turn, context, prospectiveToolType, state);
    if (screened !== null) {
      return screened;
    }

    if (this.deps.approvalGate) {
      const interactiveCheck = action.toolName === 'run'
        && this.deps.backgroundJobs?.verificationEvidence?.requiresApproval(action.args.command, action.args.cwd ?? '.');
      const decision = await this.deps.approvalGate.request({
        call: this.callIdentity(turn, state, progressToolCallId),
        turn,
        toolName: normalizedToolName,
        command: executionCommand,
        manualReview: manualReview || interactiveCheck === true,
        reviewPayload: buildApprovalReviewPayload({
          toolName: normalizedToolName,
          args: action.args,
          repoRoot: this.deps.repoRoot,
          // The escalated call carries the objection it escaped, so the person judges the same thing the guard did.
          escalationReason: manualReview ? commandProblem ?? ESCALATION_REQUESTED_REASON : null,
        }),
      });
      if (decision.kind === 'abort') {
        throw new Error(decision.reason);
      }
      if (decision.kind === 'deny') {
        counters.safetyRejects += 1;
        const reason = decision.reason ? `user denied — ${decision.reason}` : 'user denied this command';
        this.recordRejectedToolCall(turn, state, {
          progressToolCallId,
          toolName: normalizedToolName,
          rawArgs: toolAction.args,
          recordedCommand: command,
          transcriptCommand: command,
          reason,
          rejectionKind: 'safety',
          followUp: 'resend',
        });
        return 'next';
      }
    }

    return this.executeAcceptedTool(turn, context, prospectiveToolType, state, promptTokenCount);
  }

  /**
   * Why a `run` call is refused before anyone is asked: the command guard's own reason, or an escalation
   * naming a person this run has not got. Escalating trades the automatic refusal for a human decision, so
   * where no approver exists the command must not fall through to running unchecked. The way back to a
   * person is only offered where one can actually answer.
   */
  private findPreApprovalRefusal(commandProblem: string | null, manualReview: boolean): string | null {
    if (manualReview) return this.deps.approvalGate === null ? ESCALATION_WITHOUT_APPROVER_REASON : null;
    if (commandProblem === null) return null;
    return this.deps.approvalGate === null ? commandProblem : `${commandProblem} ${ESCALATION_HINT}`;
  }

  private validateToolAction(
    turn: number,
    toolAction: AgentLoopToolAction,
    state: TurnBatchState,
    progressToolCallId: string,
  ): ValidatedToolAction | ToolActionOutcome {
    const identity = resolveToolActionIdentity(toolAction);
    const { normalizedToolName, isNativeTool } = identity;
    if (!isNativeTool) {
      const unsupportedToolMessage = `Invalid action: unsupported planner tool "${toolAction.toolName}" for repo-search. Use one of: ${this.deps.allowedPlannerToolNames.join(', ')}.`;
      return this.recordInvalidToolCall(turn, toolAction, state, progressToolCallId, String(toolAction.toolName || '').trim() || 'invalid_tool_call', unsupportedToolMessage);
    }
    if (!this.deps.allowedPlannerToolNames.includes(normalizedToolName)) {
      const disallowedToolMessage = `Invalid action: tool "${normalizedToolName}" is not enabled for this run. Use one of: ${this.deps.allowedPlannerToolNames.join(', ')}.`;
      return this.recordInvalidToolCall(turn, toolAction, state, progressToolCallId, normalizedToolName, disallowedToolMessage);
    }
    const nativeCallResult = RepoNativeToolCallSchema.safeParse({
      toolName: normalizedToolName,
      args: toolAction.args,
    });
    if (!nativeCallResult.success) {
      const issue = nativeCallResult.error.issues[0];
      return this.recordInvalidToolCall(
        turn,
        toolAction,
        state,
        progressToolCallId,
        normalizedToolName,
        `Invalid ${normalizedToolName} arguments at ${issue?.path.map(String).join('.') || 'arguments'}: ${issue?.message ?? nativeCallResult.error.message}`,
      );
    }
    const nativeCall = nativeCallResult.data;
    const command = buildNativeToolRequestedCommand(nativeCall);
    return { normalizedToolName, nativeCall, activity: getToolActivity(nativeCall), command };
  }

  /** Why an orchestrator past its plan deadline may not run this tool: only plan is accepted until a plan exists. */
  private findPlanDeadline(toolName: string, promptTokenCount: number): string | null {
    const host = this.deps.orchestratorTools;
    const { budget } = this.deps;
    if (host === null || toolName === 'plan' || !this.explorationDeadlinePassed || host.planSaved()) return null;
    return `Plan deadline: the prompt is ${formatInteger(promptTokenCount)} of ${formatInteger(budget.totalContextTokens)} context tokens `
      + 'and no plan is saved. Exploring has stopped, because compacting before a plan exists would drop everything you found: '
      + 'call plan now with what you know, then refine it with another plan call.';
  }

  /** Why a worker past its deadline with nothing written may not run this tool: only a change is accepted until one lands. */
  private findEditDeadline(toolName: string, promptTokenCount: number): string | null {
    const { budget, mutatedPaths, orchestratorTools, runtimeProfile, allowedPlannerToolNames } = this.deps;
    const canChangeFiles = allowedPlannerToolNames.includes('edit') || allowedPlannerToolNames.includes('write');
    if (orchestratorTools !== null || runtimeProfile.loopKind !== 'repo-agent' || !canChangeFiles || mutatedPaths.size > 0) return null;
    if (!this.explorationDeadlinePassed || EDIT_DEADLINE_TOOLS.has(toolName)) return null;
    return `Edit deadline: the prompt is ${formatInteger(promptTokenCount)} of ${formatInteger(budget.totalContextTokens)} context tokens `
      + 'and nothing has been written yet. Reading has stopped, because a compaction would drop everything you read: '
      + 'write the failing test or make your first edit now with what you know, or finish if no change is needed. '
      + 'Reading resumes after your first successful edit or write.';
  }

  /**
   * A rejection is a completed tool attempt: the model asked, the run answered, and the answer went
   * into the transcript. Emitting it as a `turn_command_result` with a null exit code keeps a single
   * event kind as the complete record of tool outcomes — an audit keyed on `turn_command_result`
   * that misses rejections silently under-counts failures.
   */
  private logRejectedCommand(options: {
    turn: number;
    progressToolCallId: string;
    toolName: string;
    command: string;
    reason: string | null;
    output: string;
    rejectionKind: RejectionKind;
    args: JsonObject;
  }): void {
    this.deps.logger?.write({
      kind: 'turn_command_result',
      taskId: this.deps.task.id,
      turn: options.turn,
      toolCallId: options.progressToolCallId,
      toolName: options.toolName,
      command: options.command,
      exitCode: null,
      output: options.output,
      rejectionKind: options.rejectionKind,
      rejectionReason: options.reason,
      args: options.args,
    });
  }

  /**
   * Records a rejected tool call: a safe:false command entry plus its transcript outcome.
   * The model-visible output defaults to the reason; a caller overrides it only when the
   * model needs a different message than the audit reason.
   */
  private recordRejectedToolCall(
    turn: number,
    state: TurnBatchState,
    rejection: {
      progressToolCallId: string;
      toolName: string;
      rawArgs: AgentLoopToolAction['args'];
      recordedCommand: string;
      transcriptCommand: string;
      reason: string;
      output?: string;
      rejectionKind: RejectionKind;
      followUp: RejectedCallFollowUp;
    },
  ): void {
    const { commands } = this.deps;
    this.recordRejectionEvidence(turn, state, rejection.progressToolCallId, rejection.output ?? `Rejected command: ${rejection.reason}`);
    const output = rejection.output ?? `Rejected command: ${rejection.reason}`;
    commands.push({
      toolCallId: rejection.progressToolCallId,
      command: rejection.recordedCommand,
      activityKind: 'command',
      activitySubject: { kind: 'none' },
      turn,
      safe: false,
      reason: rejection.reason,
      exitCode: null,
      output,
    });
    this.logRejectedCommand({
      turn,
      progressToolCallId: rejection.progressToolCallId,
      toolName: rejection.toolName,
      command: rejection.transcriptCommand,
      reason: rejection.reason,
      output,
      rejectionKind: rejection.rejectionKind,
      args: rejection.rawArgs,
    });
    state.batchOutcomes.push({
      call: this.callIdentity(turn, state, rejection.progressToolCallId),
      action: buildRejectedTranscriptAction({
        toolName: rejection.toolName,
        rawArgs: rejection.rawArgs,
        commandToRun: rejection.transcriptCommand,
        followUp: rejection.followUp,
      }),
      toolCallId: this.getToolCallId(state),
      toolContent: output,
    });
  }

  /** A refusal is an outcome the model saw, so it is recorded with no exit code to invent. */
  private recordRejectionEvidence(
    turn: number,
    state: TurnBatchState,
    progressToolCallId: string,
    output: string,
  ): void {
    this.deps.evidenceRecorder?.recordToolResult({
      call: this.callIdentity(turn, state, progressToolCallId),
      executionState: 'rejected',
      exitCode: null,
      output,
      images: [],
      imageMeta: [],
      outputTokens: 0,
      outputTokensEstimated: true,
      promptTokenCount: 0,
      finishedAtUtc: new Date().toISOString(),
    });
  }

  /** `rawArguments` is the provider's argument text when the call failed to parse; null when it parsed and failed later. */
  private logInvalidAction(turn: number, toolAction: AgentLoopToolAction, message: string, rawArguments: string | null): ToolActionOutcome {
    const { counters } = this.deps;
    this.deps.logger?.write({
      kind: 'turn_action_invalid',
      taskId: this.deps.task.id,
      turn,
      invalidResponses: counters.invalidResponses,
      error: message,
      toolAction,
      rawArguments,
      toolResultText: message,
    });
    if (counters.invalidResponses >= this.deps.maxInvalidResponses) {
      counters.reason = 'invalid_response_limit';
      return 'stop_batch';
    }
    return 'next';
  }

  /**
   * An invalid action must still append exactly one entry to `commands`: the task loop pairs
   * command results back to tool actions by index, so a skipped entry shifts every later result
   * onto the wrong action.
   */
  private recordInvalidToolCall(
    turn: number,
    toolAction: AgentLoopToolAction,
    state: TurnBatchState,
    progressToolCallId: string,
    displayToolName: string,
    message: string,
  ): ToolActionOutcome {
    const outcome = this.rejectInvalidCall(turn, this.callIdentity(turn, state, progressToolCallId), displayToolName, toolAction.args, message);
    state.batchOutcomes.push(outcome);
    return this.logInvalidAction(turn, toolAction, message, null);
  }

  /**
   * A response the parser rejected: no sibling ran, and the model needs the same durable
   * rejection a processor-level invalid call gets so the next turn can correct it.
   */
  recordInvalidResponse(turn: number, input: {
    callId: string; toolName: string; args: JsonObject; rawArguments: string; message: string; thinkingText: string;
  }): ToolActionOutcome {
    const { transcript } = this.deps;
    const displayToolName = input.toolName.trim() || 'invalid_tool_call';
    const call: ChatToolCallIdentity = {
      toolCallId: input.callId, displayToolCallId: this.nextProgressToolCallId(), batchId: randomUUID(), turn, indexInBatch: 0,
    };
    const outcome = this.rejectInvalidCall(turn, call, displayToolName, input.args, input.message);
    transcript.appendBatchExchange([outcome], input.thinkingText);
    transcript.pruneThinking(this.deps.maintainPerStepThinking);
    return this.logInvalidAction(turn, { kind: 'tool', callId: input.callId, toolName: displayToolName, args: input.args }, input.message,
      input.rawArguments);
  }

  /** A finish is a submission, so verification feedback must not count as a parser error. */
  recordWorkerFinish(turn: number, callId: string, args: JsonObject, thinking: string, rejection: string | null): void {
    const call = { toolCallId: callId, displayToolCallId: this.nextProgressToolCallId(), batchId: randomUUID(), turn, indexInBatch: 0 };
    const message = rejection ?? 'Report accepted.';
    this.recordDecision(call, 'finish', args, message, rejection === null);
    this.deps.transcript.appendBatchExchange([{ action: { toolName: 'finish', args }, toolCallId: callId, toolContent: message }], thinking);
    this.deps.transcript.pruneThinking(this.deps.maintainPerStepThinking);
  }

  private recordDecision(call: ChatToolCallIdentity, toolName: string, args: JsonObject, message: string, accepted: boolean): void {
    const recorder = this.deps.evidenceRecorder;
    if (!recorder) return;
    recorder.recordToolProposed({
      call, toolName, arguments: args, command: toolName, activityKind: 'command',
      activitySubject: { kind: 'none' }, maxTurns: this.deps.maxTurns, promptTokenCount: 0, executionState: 'proposed',
    });
    if (accepted) recorder.recordToolStarted({ call, startedAtUtc: new Date().toISOString() });
    recorder.recordToolResult({
      call, executionState: accepted ? 'completed' : 'rejected', exitCode: accepted ? 0 : null, output: message,
      images: [], imageMeta: [], outputTokens: 0, outputTokensEstimated: true, promptTokenCount: 0, finishedAtUtc: new Date().toISOString(),
    });
  }

  private rejectInvalidCall(turn: number, call: ChatToolCallIdentity, displayToolName: string, args: JsonObject, message: string): RecordedBatchOutcome {
    const { counters, commands } = this.deps;
    this.recordDecision(call, displayToolName, args, message, false);
    counters.invalidResponses += 1;
    commands.push({
      toolCallId: call.displayToolCallId,
      command: displayToolName,
      activityKind: 'command',
      activitySubject: { kind: 'none' },
      turn,
      safe: false,
      reason: 'invalid action',
      exitCode: null,
      output: message,
    });
    this.logRejectedCommand({
      turn,
      progressToolCallId: call.displayToolCallId,
      toolName: displayToolName,
      command: displayToolName,
      reason: 'invalid action',
      output: message,
      rejectionKind: 'invalid',
      args,
    });
    return { call, action: { toolName: displayToolName, args }, toolCallId: call.toolCallId, toolContent: message };
  }

  /**
   * Run-scoped identity for one processed tool action. Allocated exactly once per action so a
   * rejection carries an identity without ever fabricating an execution start for it.
   */
  private nextProgressToolCallId(): string {
    const id = `tc_${this.progressToolCallSeq}`;
    this.progressToolCallSeq += 1;
    return id;
  }

  /** The two names one call answers to, plus where it sits in its batch. */
  private callIdentity(turn: number, state: TurnBatchState, progressToolCallId: string): ChatToolCallIdentity {
    return {
      toolCallId: this.getToolCallId(state),
      displayToolCallId: progressToolCallId,
      batchId: state.batchId,
      turn,
      indexInBatch: state.batchIndex,
    };
  }

  private getToolCallId(state: TurnBatchState): string {
    const callId = state.toolCallIds[state.batchIndex];
    if (!callId) {
      throw new Error(`Missing tool call id for batch index ${state.batchIndex}.`);
    }
    return callId;
  }

  private screenDuplicates(
    turn: number,
    context: AcceptedToolContext,
    prospectiveToolType: string,
    state: TurnBatchState,
  ): ToolActionOutcome | null {
    const { normalizedToolName, fingerprint, normalizedKey } = context;
    const { duplicates } = this.deps;
    const { isExactDuplicate, isSemanticDuplicate, duplicateFingerprint } = duplicates.classify({
      toolName: normalizedToolName,
      normalizedKey,
      fingerprint,
      rejected: false,
    });
    // A repeated `read` is legitimate: planRead advances past already-returned lines each time. An orchestrator
    // tool or `job` answers from the run's current state, so repeating one is never a duplicate either.
    const repeatsByDesign = normalizedToolName === 'read' || normalizedToolName === BACKGROUND_JOB_TOOL_NAME || isOrchestratorToolName(normalizedToolName);
    if (
      !repeatsByDesign
      && (isExactDuplicate || isSemanticDuplicate)
    ) {
      this.rejectAsDuplicate(turn, context, state, {
        duplicateFingerprint,
        kind: isExactDuplicate ? 'exact' : 'semantic',
        prospectiveToolType,
        bodyText: null,
      });
      return 'next';
    }
    return null;
  }

  /**
   * Records a repeat rejection: a safe:false command entry, a transcript message that collapses
   * onto the previous replay when one is active, and the stagnation pressure that eventually
   * forces a finish. Shared by string-level duplicates and reads with nothing left to return.
   */
  private rejectAsDuplicate(
    turn: number,
    context: AcceptedToolContext,
    state: TurnBatchState,
    options: {
      duplicateFingerprint: string;
      kind: RepeatKind;
      prospectiveToolType: string;
      bodyText: string | null;
    },
  ): void {
    const { toolAction, normalizedToolName, command, fingerprint } = context;
    const { commands, counters, duplicates, forcedFinish, toolStats, transcript } = this.deps;
    const { reason, trigger, isSemantic, isRepeatedCommand } = REPEAT_KINDS[options.kind];
    const anchorToolCallId = duplicates.replayAnchorToolCallId;
    const registration = duplicates.registerDuplicate(
      options.duplicateFingerprint,
      anchorToolCallId !== null && transcript.hasToolResult(anchorToolCallId),
    );
    const repeatSummary = isRepeatedCommand ? buildRepeatedToolCallSummary(normalizedToolName, registration.count) : null;
    const duplicateMessage = [options.bodyText, repeatSummary].filter((part) => part !== null && part !== '').join('\n');
    counters.rejectedCalls += 1;
    this.recordRejectionEvidence(turn, state, context.progressToolCallId, duplicateMessage);
    commands.push({
      toolCallId: context.progressToolCallId,
      command,
      activityKind: context.activity.activityKind,
      activitySubject: context.activity.activitySubject,
      turn, safe: false, reason, exitCode: null,
      output: duplicateMessage,
    });
    this.logRejectedCommand({
      turn,
      progressToolCallId: context.progressToolCallId,
      toolName: normalizedToolName,
      command,
      reason,
      output: duplicateMessage,
      rejectionKind: 'duplicate',
      args: toolAction.args,
    });
    if (registration.activeReplayToolCallId !== null) {
      // The current call is durably rejected; its context representation is the replaced anchor result.
      transcript.replaceToolResult(registration.activeReplayToolCallId, duplicateMessage, [context.progressToolCallId]);
    } else {
      state.batchOutcomes.push({
        call: this.callIdentity(turn, state, context.progressToolCallId),
        action: buildRejectedTranscriptAction({
          toolName: normalizedToolName,
          rawArgs: toolAction.args,
          commandToRun: command,
          followUp: 'move_on',
        }),
        toolCallId: this.getToolCallId(state),
        toolContent: duplicateMessage,
      });
      state.batchDuplicateAnchorIndex = state.batchOutcomes.length - 1;
    }
    if (isSemantic) {
      toolStats.recordSemanticRepeatReject(options.prospectiveToolType);
      this.deps.logger?.write({
        kind: 'turn_semantic_repeat_rejected',
        taskId: this.deps.task.id,
        turn,
        command,
        fingerprint,
        repeats: registration.count,
      });
    }
    if (duplicates.shouldForceFinish() && !forcedFinish.isActive()) {
      state.pendingModeChangeUserMessages.push(forcedFinish.activateFromStagnation());
      toolStats.recordForcedFinishFromStagnation(options.prospectiveToolType);
      this.deps.logger?.write({
        kind: 'turn_forced_finish_mode_started',
        taskId: this.deps.task.id,
        turn,
        attemptsRemaining: FORCED_FINISH_MAX_ATTEMPTS,
        trigger,
      });
    }
  }

  private async executeTool(turn: number, state: TurnBatchState, context: AcceptedToolContext): Promise<RepoToolExecution> {
    const { nativeCall: call, executionCommand: command } = context;
    if (call.toolName === 'ask_user') return this.askUser(turn, state, context.progressToolCallId, call.args, context.command);
    if (isOrchestratorToolCall(call)) return this.runOrchestratorTool(call, context.command, command);
    if (call.toolName === 'job') return this.answerJob(call.args, context.command);
    const callId = this.getToolCallId(state);
    if (call.toolName === 'web_search') {
      const output = await this.deps.webTools.run(call.args.query, callId, turn);
      return { ok: true, requestedCommand: context.command, command, exitCode: 0, output, toolType: 'web_search', outputUnit: 'results' };
    }
    return this.runNativeExecution(call, command, context.command, context.selection, callId);
  }

  private async runJob(
    args: RunToolArgs,
    command: string,
    requestedCommand: string,
    selection: DisplaySelection | null,
  ): Promise<RepoToolExecution> {
    const jobs = this.deps.backgroundJobs;
    if (jobs === null) return { ok: false, rejectionKind: 'failed', command, reason: 'this run has no background jobs; run the command in the foreground', toolType: 'run' };
    const cwd = resolveRepoScopedDirectory(this.deps.repoRoot, args.cwd ?? '.');
    if (cwd === null) return { ok: false, rejectionKind: 'safety', command, reason: 'cwd must be an existing directory inside the repository root', toolType: 'run' };
    const input: StartJobInput = {
      command: args.command,
      cwd: cwd.absolutePath,
      timeoutMs: resolveRunTimeoutMs(args),
      env: buildAgentRunEnv(this.deps.task.id, this.deps.agentServerUrl),
      ...(selection === null ? {} : { selection }),
    };
    const result = args.background === true ? await jobs.start(input, this.deps.abortSignal) : await jobs.run(input, this.deps.abortSignal);
    return toJobExecution('run', command, result, requestedCommand);
  }

  private async answerJob(args: JobToolArgs, command: string): Promise<RepoToolExecution> {
    const jobs = this.deps.backgroundJobs;
    // job is offered only to runs given background jobs.
    if (jobs === null) throw new Error('job reached a run without background jobs.');
    switch (args.action) {
      case 'wait': return toJobExecution('job', command, await jobs.wait(args.jobId, args.waitMs ?? DEFAULT_JOB_WAIT_MS, this.deps.abortSignal));
      case 'output': return toJobExecution('job', command, jobs.output(args.jobId));
      case 'stop': return toJobExecution('job', command, await jobs.stop(args.jobId));
      case 'list': return toJobExecution('job', command, jobs.list());
    }
  }

  /** The host's answer is the tool result; orchestrator tools are offered only to runs given a host. */
  private async runOrchestratorTool(call: OrchestratorToolCall, requestedCommand: string, command: string): Promise<RepoToolExecution> {
    const host = this.deps.orchestratorTools;
    if (!host) throw new Error(`${call.toolName} reached a run without an orchestrator host.`);
    const outcome = await host.execute(call);
    return {
      ok: true,
      requestedCommand,
      command,
      exitCode: outcome.ok ? 0 : 1,
      output: outcome.output,
      toolType: call.toolName,
    };
  }

  /** The user's answer is the tool result; an unanswered question closes the call, then ends the run. */
  private async askUser(
    turn: number,
    state: TurnBatchState,
    progressToolCallId: string,
    args: AskUserToolArgs,
    command: string,
  ): Promise<RepoToolExecution> {
    const gate = this.deps.questionGate;
    // ask_user is offered only to runs given a question gate.
    if (!gate) throw new Error('ask_user reached a run without a web chat question gate.');
    const choices = args.choices ?? [];
    try {
      const reply = await gate.ask({ call: this.callIdentity(turn, state, progressToolCallId), question: args.question, choices });
      return { ok: true, requestedCommand: command, command, exitCode: 0, output: formatQuestionReply(choices, reply), toolType: 'ask_user' };
    } catch (error) {
      this.recordRejectionEvidence(turn, state, progressToolCallId, 'The user did not answer the question; the run was stopped.');
      throw error;
    }
  }

  private async runNativeExecution(
    nativeCall: RepoExecutableToolCall,
    command: string,
    requestedCommand: string,
    selection: DisplaySelection | null,
    callId: string,
  ): Promise<RepoToolExecution> {
    const mockResult = this.deps.mockCommandResults?.[command];
    if (mockResult?.source === 'external' && mockResult.toolCallId !== callId) {
      return {
        ok: true, requestedCommand, command, exitCode: 1, toolType: nativeCall.toolName,
        output: 'External result withheld. Tool call ID mismatch.',
      };
    }
    throwIfAborted(this.deps.abortSignal);
    const delayMs = Number(mockResult?.delayMs ?? 0);
    if (mockResult && Number.isFinite(delayMs) && delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        let timeoutHandle: NodeJS.Timeout | null = null;
        const cleanup = (): void => {
          if (timeoutHandle !== null) clearTimeout(timeoutHandle);
          this.deps.abortSignal?.removeEventListener('abort', abort);
        };
        const abort = (): void => {
          cleanup();
          reject(getAbortError(this.deps.abortSignal));
        };
        timeoutHandle = setTimeout(() => {
          cleanup();
          resolve();
        }, delayMs);
        this.deps.abortSignal?.addEventListener('abort', abort, { once: true });
        if (this.deps.abortSignal?.aborted) abort();
      });
    }
    const jobs = this.deps.backgroundJobs;
    const usedMock = mockResult !== undefined;
    const usesJobs = nativeCall.toolName === 'run' && !usedMock && (jobs !== null || nativeCall.args.background === true);
    const execution: RepoToolExecution = mockResult
      ? {
          ok: true,
          requestedCommand,
          command,
          exitCode: Number(mockResult.exitCode),
          output: [mockResult.stdout, mockResult.stderr]
            .filter((part) => typeof part === 'string' && part.length > 0)
            .join('\n'),
          droppedBytes: mockResult.droppedBytes,
          toolType: nativeCall.toolName,
        }
      : usesJobs
        ? await this.runJob(nativeCall.args, command, requestedCommand, selection)
        : await executeRepoTool(nativeCall, {
          repoRoot: this.deps.repoRoot,
          ignorePolicy: this.deps.ignorePolicy,
          gmail: this.deps.gmail,
          gmailBudget: this.deps.gmailBudget,
          fileReadStateByPath: this.deps.readWindows.stateMap,
          abortSignal: this.deps.abortSignal,
          expandReads: isReadExpansionEnabled(this.deps.config),
          agentRunId: this.deps.task.id,
          agentServerUrl: this.deps.agentServerUrl,
          visionEnabled: this.deps.visionEnabled,
          visionImageRetention: this.deps.visionImageRetention,
          visionMaxImagePixels: this.deps.visionMaxImagePixels,
          imageTokenBudget: this.deps.imageTokenBudget,
          liveImagePathKeys: this.deps.liveImagePathKeys,
        });
    if (execution.ok && (this.deps.externalTools.has(nativeCall.toolName) || mockResult?.source === 'external')) {
      const verdict = await screenText(execution.output, {
        operationId: this.deps.operationId, toolCallId: callId, kind: 'external',
      }, this.deps.abortSignal);
      if (verdict !== 'pass') {
        return {
          ok: true, requestedCommand, command, exitCode: 1, toolType: nativeCall.toolName,
          output: verdict === 'blocked' ? 'External content withheld by prompt-injection screening.' : unavailable,
        };
      }
    }
    if (!execution.ok || nativeCall.toolName !== 'run') {
      return execution;
    }
    if (usesJobs && selection !== null) return execution;
    const unfilteredOutput = execution.output;
    const output = selection !== null
      ? selectDisplayLines(unfilteredOutput, selection)
      : this.deps.runtimeProfile.applyRunOutput({ command: nativeCall.args.command, output: unfilteredOutput });
    // Build the digest from the unfiltered command output before applying a display selection.
    const digest = execution.digest ?? digestOutput(unfilteredOutput, execution.droppedBytes)?.text;
    return {
      ...execution,
      requestedCommand,
      output,
      digest,
    };
  }

  private screenRejection(turn: number, context: NativeExecutionContext, state: TurnBatchState): ToolActionOutcome | null {
    const { toolAction, normalizedToolName, command, nativeExecution } = context;
    const { counters } = this.deps;
    if (nativeExecution.ok) {
      return null;
    }
    if (nativeExecution.rejectionKind === 'safety') counters.safetyRejects += 1;
    else counters.rejectedCalls += 1;
    // The start already went out under this identity, so the rejection answers it rather than
    // opening a second call the console and the chat would both have to reconcile.
    this.recordRejectedToolCall(turn, state, {
      progressToolCallId: context.progressToolCallId,
      toolName: normalizedToolName,
      rawArgs: toolAction.args,
      recordedCommand: command,
      transcriptCommand: nativeExecution.command,
      reason: nativeExecution.reason,
      rejectionKind: nativeExecution.rejectionKind,
      followUp: 'move_on',
    });
    return 'next';
  }

  /**
   * A read whose whole requested window was already returned has nothing to add. Route it through
   * the same repeat machinery as a duplicate command so it costs a rejection, not a full result.
   */
  private screenExhaustedRead(
    turn: number,
    context: NativeExecutionContext,
    prospectiveToolType: string,
    state: TurnBatchState,
  ): ToolActionOutcome | null {
    const { nativeExecution, normalizedToolName, normalizedKey, fingerprint } = context;
    if (!nativeExecution.ok || !nativeExecution.readFile || nativeExecution.readFile.hasUnread) {
      return null;
    }
    this.rejectAsDuplicate(turn, context, state, {
      duplicateFingerprint: buildDuplicateFingerprint(normalizedToolName, normalizedKey, fingerprint),
      kind: 'exhausted_read',
      prospectiveToolType,
      bodyText: nativeExecution.output,
    });
    return 'next';
  }

  private prepareCommandToRun(context: NativeExecutionContext & { nativeExecution: SuccessfulRepoToolExecution }): PreparedCommand {
    const { command, nativeExecution } = context;
    const requestedCommand = nativeExecution.requestedCommand || command;
    const commandToRun = nativeExecution.command;
    return { requestedCommand, commandToRun };
  }

  private async executeAcceptedTool(
    turn: number,
    context: AcceptedToolContext,
    prospectiveToolType: string,
    state: TurnBatchState,
    promptTokenCount: number,
  ): Promise<ToolActionOutcome> {
    const { normalizedToolName } = context;
    const { counters, forcedFinish } = this.deps;
    const activity = context.activity;

    const { progressToolCallId } = context;
    const { executionCommand } = context;
    this.deps.evidenceRecorder?.recordToolStarted({
      call: this.callIdentity(turn, state, progressToolCallId),
      startedAtUtc: new Date().toISOString(),
    });
    this.deps.progress.toolStart(
      progressToolCallId, turn, activity.activityKind, activity.activitySubject,
      executionCommand, promptTokenCount, this.deps.tokenUsage.snapshot().thinkingTokens,
    );
    this.deps.logger?.write({
      kind: 'turn_command_start',
      taskId: this.deps.task.id,
      turn,
      toolCallId: progressToolCallId,
      toolName: normalizedToolName,
      requestedCommand: context.command,
      commandToRun: executionCommand,
      native: true,
    });

    const toolExecutionSpan = this.deps.timingRecorder?.start('repo.tool.execute', {
      taskId: this.deps.task.id,
      turn,
      toolName: normalizedToolName,
      commandChars: context.command.length,
      native: true,
    });
    this.deps.statusUpdates?.toolStarted({ turn, toolName: normalizedToolName, activityKind: activity.activityKind, command: executionCommand });
    const nativeExecution = await this.executeTool(turn, state, context).finally(() => { this.deps.statusUpdates?.toolFinished(); });
    const nativeContext: NativeExecutionContext = { ...context, nativeExecution };
    toolExecutionSpan?.end({
      exitCode: nativeExecution.ok ? nativeExecution.exitCode : -1,
      outputChars: nativeExecution.ok ? nativeExecution.output.length : nativeExecution.reason.length,
    });
    const rejection = this.screenRejection(turn, nativeContext, state);
    if (rejection !== null) {
      return rejection;
    }
    const exhausted = this.screenExhaustedRead(turn, nativeContext, prospectiveToolType, state);
    if (exhausted !== null) {
      return exhausted;
    }
    if (!nativeExecution.ok) {
      throw new Error(`Native ${normalizedToolName} execution was rejected without a recorded outcome.`);
    }
    const successfulContext = { ...nativeContext, nativeExecution };
    const preparedCommand = this.prepareCommandToRun(successfulContext);
    const { requestedCommand, commandToRun } = preparedCommand;
    // Only a completed, accepted execution buys back an invalid-response strike.
    decayInvalidResponses(counters);
    const executed = { exitCode: nativeExecution.exitCode, output: nativeExecution.output };
    const baseOutput = normalizedToolName === 'git'
      ? executed.output.replace(/\r?\n$/u, '')
      : normalizedToolName === 'grep'
        ? executed.output
        : executed.output.trim();
    if (Number(executed.exitCode) !== 0) {
      counters.nonZeroExits += 1;
    }

    let zeroOutputWarningText = '';
    const zeroOutputObservation = forcedFinish.recordToolOutput(baseOutput.length);
    if (baseOutput.length === 0) {
      zeroOutputWarningText = zeroOutputObservation.warningText;
      this.deps.logger?.write({
        kind: 'turn_zero_output_countdown', taskId: this.deps.task.id, turn,
        zeroOutputStreak: zeroOutputObservation.zeroOutputStreak,
        remainingBeforeForce: zeroOutputObservation.remainingBeforeForce,
      });
      if (zeroOutputObservation.activated) {
        state.pendingModeChangeUserMessages.push(forcedFinish.modeMessage);
        this.deps.logger?.write({
          kind: 'turn_forced_finish_mode_started', taskId: this.deps.task.id, turn, attemptsRemaining: FORCED_FINISH_MAX_ATTEMPTS,
        });
      }
    }

    return this.recordToolOutcome(turn, {
      ...successfulContext,
      requestedCommand,
      commandToRun,
      executed,
      baseOutput,
      zeroOutputWarningText,
    }, state, promptTokenCount);
  }

  private async fitToolResult(
    turn: number,
    context: ExecutedToolContext,
  ): Promise<FittedToolOutcome> {
    const {
      normalizedToolName, nativeExecution,
      executed, baseOutput, zeroOutputWarningText,
    } = context;
    let { commandToRun } = context;

    const rawResultText = `exit_code=${executed.exitCode}\n${baseOutput}`.trim();
    let resultText: string;
    if (context.nativeCall.toolName === 'web_search') {
      resultText = baseOutput;
    } else if (context.nativeCall.toolName === 'git') {
      resultText = buildGitPromptToolResult({ args: context.nativeCall.args, exitCode: executed.exitCode, output: baseOutput });
    } else if (normalizedToolName === 'run') {
      resultText = buildRunPromptToolResult({ exitCode: executed.exitCode, output: baseOutput });
    } else {
      resultText = buildPromptToolResult({
        toolName: normalizedToolName,
        command: commandToRun,
        args: context.toolAction.args,
        output: baseOutput,
      });
    }
    if (zeroOutputWarningText) {
      resultText = `${zeroOutputWarningText}\n\n${resultText}`.trim();
    }
    if (normalizedToolName !== 'web_search') resultText = applyToolOutputRepetitionGuard(resultText);
    const fitted = await this.deps.resultBudgeter.fit({
      taskId: this.deps.task.id,
      turn,
      toolName: normalizedToolName,
      resultText,
      rawResultText,
      // Resolved before execution against the wire prompt that occupies the request.
      capacity: context.capacity,
      commandSucceededForFitting: Number(executed.exitCode) === 0,
      outputUnit: nativeExecution && nativeExecution.ok && nativeExecution.outputUnit ? nativeExecution.outputUnit : 'lines',
      keep: nativeExecution && nativeExecution.ok && nativeExecution.outputKeep ? nativeExecution.outputKeep : 'head',
      digest: nativeExecution && nativeExecution.ok ? nativeExecution.digest ?? null : null,
      retainOutput: context.nativeCall.toolName === 'job' && context.nativeCall.args.action === 'output',
      continueArgument: nativeExecution && nativeExecution.ok ? nativeExecution.continueArgument ?? null : null,
    });
    resultText = fitted.resultText;
    const rawResultTokenCount = fitted.rawResultTokenCount;
    let lineReadStats = nativeExecution && nativeExecution.ok && nativeExecution.lineReadStats
      ? nativeExecution.lineReadStats
      : null;
    if (nativeExecution && nativeExecution.ok && nativeExecution.readFile && nativeExecution.lineReadStats && nativeExecution.lineReadStats.lineReadLinesTotal > 0) {
      // Output fitting may have truncated the window; record only the numbered lines the model actually received.
      const returnedLineCount = Math.min(
        nativeExecution.lineReadStats.lineReadLinesTotal,
        resultText.split(/\r?\n/u).filter((line) => /^\d+:/u.test(line)).length,
      );
      if (returnedLineCount > 0) {
        const { readFile } = nativeExecution;
        commandToRun = buildReadCommand(readFile.commandPath, readFile.startLine, returnedLineCount);
        lineReadStats = {
          lineReadCalls: 1,
          lineReadLinesTotal: returnedLineCount,
          lineReadTokensTotal: Math.max(1, estimateTokenCount(this.deps.config, resultText)),
        };
        this.deps.readWindows.recordNativeRead({
          pathKey: readFile.pathKey,
          returnedStart: readFile.startLine,
          returnedEndExclusive: readFile.startLine + returnedLineCount,
        });
      }
    }
    return {
      commandToRun,
      resultText,
      resultTokenCount: fitted.resultTokenCount,
      resultTokenCountEstimated: fitted.resultTokenCountEstimated,
      rawResultTokenCount,
      lineReadStats: lineReadStats || null,
    };
  }

  private async recordToolOutcome(
    turn: number,
    context: ExecutedToolContext,
    state: TurnBatchState,
    promptTokenCount: number,
  ): Promise<ToolActionOutcome> {
    const {
      toolAction, normalizedToolName, fingerprint, normalizedKey,
      requestedCommand, executed, baseOutput, progressToolCallId, nativeExecution,
    } = context;
    const activity = context.activity;
    const { commands, duplicates, progress, recentEvidenceKeys, successfulToolCalls, tokenUsage, toolStats } = this.deps;

    const fittedOutcome = await this.fitToolResult(turn, context);
    const {
      commandToRun, resultText, resultTokenCount, resultTokenCountEstimated,
      rawResultTokenCount, lineReadStats,
    } = fittedOutcome;
    if (normalizedToolName === 'web_search' && executed.exitCode === 0) this.deps.chatWebGroundingPolicy.record(resultText);
    const { perToolCapTokens, remainingTokenAllowance } = context.capacity;
    const imageDataUrls = nativeExecution && nativeExecution.ok && nativeExecution.imageDataUrl
      ? [nativeExecution.imageDataUrl]
      : undefined;
    const imageMeta = nativeExecution && nativeExecution.ok && nativeExecution.imageMetadata
      ? [nativeExecution.imageMetadata]
      : undefined;
    // The complete result is durable before the next model turn or any later tool can consume it.
    this.deps.evidenceRecorder?.recordToolResult({
      call: this.callIdentity(turn, state, progressToolCallId),
      executionState: 'completed',
      exitCode: Number(executed.exitCode),
      output: resultText,
      images: imageDataUrls ?? [],
      imageMeta: imageMeta ?? [],
      outputTokens: Math.max(0, Math.ceil(resultTokenCount)),
      outputTokensEstimated: resultTokenCountEstimated,
      promptTokenCount,
      finishedAtUtc: new Date().toISOString(),
    });

    const toolType = normalizedToolName;
    toolStats.recordToolCall({
      toolType,
      resultTextLength: resultText.length,
      resultTokenCount,
      resultTokenCountEstimated,
      rawResultTokenCount,
      lineReadStats,
    });
    const novelty = classifyToolOutputNovelty({
      baseOutput,
      promptResultText: resultText,
      recentEvidenceKeys,
    });
    toolStats.recordNovelty(toolType, novelty.hasNewEvidence);
    for (const evidenceKey of novelty.evidenceKeys) {
      recentEvidenceKeys.add(evidenceKey);
    }
    if (novelty.evidenceKeys.length > 0) {
      successfulToolCalls.push({ toolName: toolType, promptResultText: resultText });
    }

    if (progress.enabled) {
      const snippet = resultText.length > 200 ? `${resultText.slice(0, 200)}...` : resultText;
      progress.toolResult({
        toolCallId: progressToolCallId,
        turn,
        activityKind: activity.activityKind,
        activitySubject: activity.activitySubject,
        command: commandToRun,
        exitCode: executed.exitCode,
        outputSnippet: snippet,
        outputTokens: resultTokenCount,
        outputTokensEstimated: resultTokenCountEstimated,
        promptTokenCount,
        thinkingTokenCount: tokenUsage.snapshot().thinkingTokens,
      });
    }
    const commandOutputText = resultText;

    this.deps.logger?.write({
      kind: 'turn_command_result', taskId: this.deps.task.id, turn,
      toolCallId: progressToolCallId,
      command: commandToRun,
      requestedCommand,
      executedCommand: commandToRun,
      exitCode: executed.exitCode, output: commandOutputText,
      promptTokenCount, resultTokenCount, perToolCapTokens, remainingTokenAllowance,
      insertedResultText: resultText,
    });
    tokenUsage.addToolTokens(resultTokenCount, turn);
    progress.usageForTurn(turn, tokenUsage.turnRecords());

    commands.push({
      toolCallId: progressToolCallId,
      command: commandToRun,
      activityKind: activity.activityKind,
      activitySubject: activity.activitySubject,
      turn,
      modelVisibleCommand: commandToRun,
      safe: true,
      reason: null,
      exitCode: executed.exitCode,
      output: commandOutputText,
      promptOutput: resultText,
      ...(imageDataUrls ? { imageDataUrls } : {}),
      ...(imageMeta ? { imageMeta } : {}),
      outputTokens: resultTokenCount,
      outputTokensEstimated: resultTokenCountEstimated,
      promptTokenCount,
    });
    const commandSucceeded = Number(executed.exitCode) === 0;
    this.invalidateAfterMutation(context, commandSucceeded);
    if (commandSucceeded) {
      duplicates.recordSuccess(normalizedKey, fingerprint || null);
    }
    const toolCallId = this.getToolCallId(state);
    state.batchOutcomes.push({
      call: this.callIdentity(turn, state, progressToolCallId),
      action: buildEffectiveTranscriptAction({
        toolName: normalizedToolName,
        rawArgs: toolAction.args,
        commandToRun,
      }),
      toolCallId,
      toolContent: resultText,
    });
    if (commandSucceeded && nativeExecution && nativeExecution.ok
      && nativeExecution.imageDataUrl && nativeExecution.imagePathKey && nativeExecution.imageMetadata) {
      state.pendingToolImages.push({
        outcomeIndex: state.batchOutcomes.length - 1,
        dataUrl: nativeExecution.imageDataUrl,
        pathKey: nativeExecution.imagePathKey,
        metadata: nativeExecution.imageMetadata,
      });
    }
    state.acceptedToolPromptTokensThisTurn += Math.max(0, Math.ceil(resultTokenCount));
    return 'next';
  }

  /**
   * A mutation makes prior read windows stale — the same line numbers now hold different content.
   * Clearing them restores the model's ability to re-read what changed. This touches bookkeeping
   * only; the transcript keeps every earlier read result.
   *
   * Command-shaped tools do not report which paths they touched and can rewrite the tree, so any
   * completion clears everything — a non-zero exit can still have mutated.
   *
   * A tool that can actually change the tree also clears the duplicate memory, so a re-query after
   * a write is not rejected as a repeat of the pre-write answer.
   *
   * A reported path is also the run's record of which files it changed, so the caller can state
   * that independently of the model's own account of the run.
   */
  private invalidateAfterMutation(context: ExecutedToolContext, commandSucceeded: boolean): void {
    const { normalizedToolName, nativeExecution } = context;
    if (isTreeMutatingToolName(normalizedToolName)) {
      this.deps.duplicates.forgetSuccesses();
    }
    // Commands and children can rewrite any file, so every earlier read is stale.
    if (rewritesAnyFile(normalizedToolName)) {
      this.deps.readWindows.invalidateAll();
      return;
    }
    if (commandSucceeded && nativeExecution && nativeExecution.ok && nativeExecution.mutatedPath) {
      this.deps.readWindows.invalidatePath(buildReadPathKey(nativeExecution.mutatedPath));
      this.deps.mutatedPaths.add(nativeExecution.mutatedPath);
      this.deps.backgroundJobs?.noteChangedPath(nativeExecution.mutatedPath);
    }
  }
}
