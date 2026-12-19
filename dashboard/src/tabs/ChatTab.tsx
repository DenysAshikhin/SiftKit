import { buildLiveTokenDisplays } from '../lib/chat-live-token-display.ts';
import { requireLiveTokenDisplay, runLogsHref, type TokenDisplay } from '../lib/format.ts';
import React from 'react';

import {
  formatCompactTokenCount,
  formatDate,
  formatLiveMessageTokenLabel,
  formatMessageTokenLabel,
  formatNumber,
  formatTokenLabel,
  getTurnTokenDisplay,
} from '../lib/format.ts';
import { getContextBarFillTone } from '../lib/context-bar-tone.ts';
import { formatLiveContextTokens, resolveLiveContextUsage, toLiveContextUsage, type LiveContextUsage } from '../lib/contextBar.ts';
import { deriveSessionIndicator, hasActiveRepoAgentRun, isSessionBusy } from '../lib/chat-session-state.ts';
import type { ChatSessionRuntime, SessionIndicator } from '../lib/chat-session-runtime-store.ts';
import type { ChatRuntimeHub } from '../lib/chat-runtime-hub.ts';
import { useChatRuntimeSelector } from '../hooks/useChatRuntimeSelector.ts';
import {
  NO_MESSAGES, selectActionableApproval, selectActionableQuestion, selectAwaitingResponse, selectCompactedEarlierHistory,
  selectLive, selectLiveOperationId, selectQuestionId, selectRuntime, selectStreamedCharsSinceBase,
} from '../lib/chat-runtime-selectors.ts';
import { ToolCallCard } from '../components/ToolCallCard.tsx';
import { ToolActivityRow } from '../components/ToolActivityRow.tsx';
import { PendingImageStrip } from '../components/PendingImageStrip.tsx';
import { SkillPalette, type SkillPaletteHandle } from '../components/SkillPalette.tsx';
import { ChatPendingQueue, type ChatPendingQueueActions } from '../components/ChatPendingQueue.tsx';
import { MessageImages } from '../components/MessageImages.tsx';
import { ChatStatsBar, type ChatSessionStats } from '../components/ChatStatsBar.tsx';
import { RepoAgentApprovalCard, RepoAgentApprovalRow } from '../components/RepoAgentApprovalCard.tsx';
import type { RepoAgentDecision } from '../api.ts';
import {
  DEFAULT_ORCHESTRATOR_BUDGET, OrchestratorBudgetSchema, REPO_AGENT_DEFAULT_MAX_TURNS, countMemoryNotes, isOrchestratorTerminalPhase, splitSkillInvocation, type ApprovalMode, type ChatQuestionReply, type OrchestratorParentActivity,
} from '@siftkit/contracts';
import { ChatQuestionCard } from '../components/ChatQuestionCard.tsx';
import { RepoAgentApprovalModeControl } from '../components/RepoAgentApprovalModeControl.tsx';
import { RepoAgentTurnsControl } from '../components/RepoAgentTurnsControl.tsx';
import { OrchestratorRunPanel } from '../components/OrchestratorRunPanel.tsx';
import { StatusUpdates } from '../components/StatusUpdates.tsx';
import { useOrchestratorRun } from '../hooks/useOrchestratorRun.ts';
import { lastTextPrompt, PlanMaxTurnsOverrideSchema, resolveRepoRoot } from '../lib/chat-composer-inputs.ts';
import type { LastTurnTelemetry } from '../../../src/lib/chat-telemetry.ts';
import { downscaleDataUrl, type PendingImage } from '../lib/downscale-image.ts';
import { extractClipboardImageFiles } from '../lib/clipboard-images.ts';
import { useChatScroll } from '../hooks/useChatScroll.ts';
import { useLatest } from '../lib/use-latest.ts';
import { LiveStreamedText } from '../components/LiveStreamedText.tsx';
import { chunkAtTurnStarts, groupMessagesIntoTurns, type ChatTurn } from '../lib/chatTurns.ts';
import { buildCompactionSegments, markEarlierRunsCompacted, splitAfterLastSummary, type CompactionSegment } from '../lib/compaction-segments.ts';
import { LIVE_USER_MESSAGE_ID } from '../lib/chat-live-messages.ts';
import { hasSamePresetExecutionContext } from '../dashboard-presets.ts';
import type {
  ChatSession,
  ChatSessionSummary,
  ContextUsage,
  DashboardPreset,
  DashboardPresetExecutionFamily,
} from '../types.ts';
import type { ChatMessage, ChatToolCallMessage, DashboardModelRuntimePreset } from '../types.ts';

const GROUNDING_STATUS_LABELS: Record<'ungrounded' | 'snippet_only' | 'fetched', string> = {
  ungrounded: 'No web evidence',
  snippet_only: 'Search snippet only',
  fetched: 'Fetched evidence',
};

function getGroundingStatusLabel(status: ChatMessage['groundingStatus']): string | null {
  if (status === 'ungrounded' || status === 'snippet_only' || status === 'fetched') {
    return GROUNDING_STATUS_LABELS[status];
  }
  return null;
}

export type ChatTabProps = ChatPendingQueueActions & {
  sessions: ChatSessionSummary[];
  selectedSessionId: string;
  selectedSession: ChatSession | null;
  selectedSessionLoading: boolean;
  sessionPreferencesSaving: boolean;
  runtimeHub: ChatRuntimeHub;
  sessionPromptCacheStats: ChatSessionStats;
  lastTurnTelemetry: LastTurnTelemetry;
  webPresets: DashboardPreset[];
  selectedChatPreset: DashboardPreset | null;
  modelPresets: DashboardModelRuntimePreset[];
  chatMode: DashboardPresetExecutionFamily | null;
  isDirectChatMode: boolean;
  isRepoToolMode: boolean;
  isThinkingEnabledForCurrentSession: boolean;
  webSearchEnabled: boolean;
  webHealth: boolean | null;
  webHealthPending: boolean;
  webHealthError: string | null;
  screenMessagesEnabled: boolean;
  showSettings: boolean;
  onSelectSession(sessionId: string): void;
  onToggleSettings(): void;
  onChangePlanRepoRoot(value: string): void;
  onChangePlanMaxTurns(value: string): void;
  onChangeDraft(value: string): void;
  onChangeSkill(skillName: string | null): void;
  onCreateSession(): Promise<void>;
  onDeleteSession(): Promise<void>;
  onUpdateSessionPreset(presetId: string): Promise<void>;
  onUpdateSessionModel(modelPresetId: string | null): Promise<void>;
  onToggleThinking(enabled: boolean): Promise<void>;
  onToggleProjection(enabled: boolean): Promise<void>;
  onChangeProjectionStrength(value: number | null): Promise<void>;
  onToggleWebSearchEnabled(enabled: boolean): Promise<void>;
  onRetryWebHealth(): Promise<void>;
  onToggleScreenMessages(enabled: boolean): Promise<void>;
  onSavePlanRepoRoot(): Promise<void>;
  onRefreshSelectedSession(): Promise<void>;
  onDeleteMessage(messageId: string): Promise<void>;
  onMovePromptToDraft(messageId: string): Promise<void>;
  onDeleteTurn(messageIds: string[]): Promise<void>;
  onDeleteMessageImage(messageId: string, imageIndex: number): Promise<void>;
  onCondense(): Promise<void>;
  onSendPlan(): Promise<void>;
  onSendRepoSearch(): Promise<void>;
  onSendRepoAgent(): Promise<void>;
  onSubmitRepoAgentDecision(decision: RepoAgentDecision): Promise<void>;
  onAnswerQuestion(reply: ChatQuestionReply): Promise<void>;
  onChangeRepoAgentApprovalMode(mode: ApprovalMode): Promise<void>;
  onStopOperation(): Promise<void>;
  onSendMessage(): Promise<void>;
  onPendingImagesChange(images: PendingImage[]): void;
  onPendingImagesAppend(sessionId: string, images: PendingImage[]): void;
  onPendingImageError(sessionId: string, message: string): void;
};

const SESSION_INDICATOR_LABELS: Record<SessionIndicator, string> = {
  streaming: 'streaming',
  tool: 'tool running',
  failed: 'failed',
  completed: 'idle',
};

function SessionIndicatorMark({ indicator }: { indicator: SessionIndicator }) {
  if (indicator === 'streaming') {
    return <span className="live-dot" />;
  }
  if (indicator === 'tool') {
    return <span className="sp" />;
  }
  return <span className={indicator === 'failed' ? 'dot bad' : 'dot ok'} />;
}

function getSendLabel(chatMode: DashboardPresetExecutionFamily | null): string {
  if (chatMode === 'plan') { return 'Generate Plan'; }
  if (chatMode === 'repo-search') { return 'Search'; }
  if (chatMode === 'repo-agent') { return 'Run Agent'; }
  if (chatMode === 'orchestrator') { return 'Run orchestrator'; }
  if (chatMode === 'summary') { return 'Summarize'; }
  return 'Send';
}

export async function readImageFile(file: File, maxPixels: number): Promise<PendingImage> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`cannot read ${file.name}`));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(file);
  });
  return downscaleDataUrl(dataUrl, maxPixels);
}

export async function readImageFiles(files: File[], maxPixels: number): Promise<PendingImage[]> {
  const results: PendingImage[] = [];
  for (const file of files) {
    results.push(await readImageFile(file, maxPixels));
  }
  return results;
}

const NO_IDS: ReadonlySet<string> = new Set();
const NO_TOKEN_DISPLAYS: ReadonlyMap<string, TokenDisplay> = new Map();

export function ChatTab({
  sessions,
  selectedSessionId,
  selectedSession,
  selectedSessionLoading,
  sessionPreferencesSaving,
  runtimeHub,
  sessionPromptCacheStats,
  lastTurnTelemetry,
  webPresets,
  selectedChatPreset,
  modelPresets,
  chatMode,
  isDirectChatMode,
  isRepoToolMode,
  isThinkingEnabledForCurrentSession,
  webSearchEnabled,
  webHealth,
  webHealthPending,
  webHealthError,
  screenMessagesEnabled,
  showSettings,
  onSelectSession,
  onToggleSettings,
  onChangePlanRepoRoot,
  onChangePlanMaxTurns,
  onChangeDraft,
  onChangeSkill,
  onCreateSession,
  onDeleteSession,
  onUpdateSessionPreset,
  onUpdateSessionModel,
  onToggleThinking,
  onToggleProjection,
  onChangeProjectionStrength,
  onToggleWebSearchEnabled,
  onRetryWebHealth,
  onToggleScreenMessages,
  onSavePlanRepoRoot,
  onRefreshSelectedSession,
  onDeleteMessage,
  onMovePromptToDraft,
  onDeleteTurn,
  onDeleteMessageImage,
  onCondense,
  onSendPlan,
  onSendRepoSearch,
  onSendRepoAgent,
  onSubmitRepoAgentDecision,
  onAnswerQuestion,
  onChangeRepoAgentApprovalMode,
  onStopOperation,
  onSendMessage,
  onPendingImagesChange,
  onPendingImagesAppend,
  onPendingImageError,
  onForceQueue, onLoadQueueMessage, onEditQueueMessage, onRemoveQueueMessage,
}: ChatTabProps) {
  const pendingImageReadState = React.useRef({ generation: 0, tail: Promise.resolve() });
  const [pendingImageReadCount, setPendingImageReadCount] = React.useState(0);
  const runtime = useChatRuntimeSelector(runtimeHub, (store) => selectRuntime(store, selectedSessionId));
  const liveOperationId = useChatRuntimeSelector(runtimeHub, (store) => selectLiveOperationId(store, selectedSessionId));
  const compactedEarlierHistory = useChatRuntimeSelector(runtimeHub, (store) => selectCompactedEarlierHistory(store, selectedSessionId));
  const actionableApproval = useChatRuntimeSelector(runtimeHub, (store) => selectActionableApproval(store, selectedSessionId));
  const actionableQuestion = useChatRuntimeSelector(runtimeHub, (store) => selectActionableQuestion(store, selectedSessionId));
  const questionId = useChatRuntimeSelector(runtimeHub, (store) => selectQuestionId(store, selectedSessionId));
  const planRepoRootInput = runtime?.planRepoRootInput ?? '';
  const planMaxTurnsInput = runtime?.planMaxTurnsInput ?? '';
  const contextUsage = runtime?.contextUsage ?? null;
  const liveTokenBase = runtime?.liveTokenBase ?? null;
  const recoveryBlocked = runtime?.recoveryStatus === 'recovery_failed';
  const chatError = runtime?.error ?? (recoveryBlocked ? 'Conversation recovery needs repair before you can continue. Saved messages remain available.' : null);
  const warnings = runtime?.warnings ?? [];
  const draft = runtime?.draft ?? '';
  const skillName = runtime?.skillName ?? null;
  const [caret, setCaret] = React.useState<number | null>(null);
  const skillPalette = React.useRef<SkillPaletteHandle>(null);
  const pendingImages = runtime?.pendingImages ?? [];
  const effectiveImagePixelCeiling = contextUsage?.effectiveImagePixelCeiling ?? null;
  const savedMessages = selectedSession ? selectedSession.messages : NO_MESSAGES;
  const persistedMessages = React.useMemo(() => markEarlierRunsCompacted(
    liveOperationId ? savedMessages.filter((message) => message.sourceRunId !== liveOperationId) : savedMessages,
    compactedEarlierHistory,
  ), [savedMessages, liveOperationId, compactedEarlierHistory]);
  const retainedIds = React.useMemo(() => new Set(persistedMessages.map((message) => message.id)), [persistedMessages]);
  const liveClosesFold = runtime?.liveClosesFold ?? false;
  // A streamed summary re-segments the stored rows after the last stored one, so only those join the live rows.
  const { settled, open } = React.useMemo(() => splitAfterLastSummary(persistedMessages), [persistedMessages]);
  const persistedSegments = React.useMemo(
    () => buildCompactionSegments(liveClosesFold ? settled : persistedMessages), [liveClosesFold, settled, persistedMessages]);
  const promptContext = selectedSession?.promptContext ?? null;
  const { chatLogRef, onChatLogScroll, jumpToBottom, showJumpToBottom } = useChatScroll(
    selectedSessionId,
    runtime?.pendingApproval?.approvalId ?? questionId,
  );
  const runtimes = useChatRuntimeSelector(runtimeHub, (store) => store.runtimes);
  const selectedSessionBusy = isSessionBusy(runtime);
  const sessionControlsBusy = selectedSessionBusy || sessionPreferencesSaving;
  const projectionEnabled = selectedSession?.projectionEnabled === true;
  const projectionModelId = chatMode === 'orchestrator' ? selectedSession?.defaultModelPreset.id
    : selectedSession?.modelPresetOverrideId ?? selectedSession?.defaultModelPreset.id;
  const presetStrength = modelPresets.find(preset => preset.id === projectionModelId)?.ProjectionStrength;
  const queueMode = selectedSessionBusy || Boolean(runtime?.queue?.messages.some((message) => message.state === 'pending'));
  const ownsActiveOperation = runtime?.activity.kind === 'local';
  const invalidRepoAgentTurns = chatMode === 'repo-agent'
    && !PlanMaxTurnsOverrideSchema.safeParse(planMaxTurnsInput).success;
  const repoRoot = resolveRepoRoot(planRepoRootInput, selectedSession?.planRepoRoot.trim() ?? '');
  // The board shows the run this session records, never whichever run the folder happens to have.
  const orchestrator = useOrchestratorRun(chatMode === 'orchestrator' ? selectedSession?.orchestratorRunId ?? null : null);
  const [orchestratorApproval, setOrchestratorApproval] = React.useState<ApprovalMode>('auto');
  const [orchestratorPlanPath, setOrchestratorPlanPath] = React.useState('');
  const [orchestratorMinutes, setOrchestratorMinutes] = React.useState(String(DEFAULT_ORCHESTRATOR_BUDGET.minutes));
  const [orchestratorDispatches, setOrchestratorDispatches] = React.useState(String(DEFAULT_ORCHESTRATOR_BUDGET.dispatches));
  // An empty or out-of-range field fails the schema, and that blocks the start.
  const orchestratorBudget = OrchestratorBudgetSchema.safeParse(
    { minutes: Number(orchestratorMinutes), dispatches: Number(orchestratorDispatches) });
  const orchestratorLive = orchestrator.state !== null && !isOrchestratorTerminalPhase(orchestrator.state.phase);
  const liveContext: LiveContextProps = { runtimeHub, sessionId: selectedSessionId, runtime, busy: selectedSessionBusy,
    orchestratorParent: chatMode === 'orchestrator' ? orchestrator.activity?.parent ?? null : null };
  // Each committed revision may link a new run or finish a phase or child whose rates the session folds.
  const orchestratorRevision = orchestrator.state === null ? null : `${orchestrator.state.runId}:${orchestrator.state.revision}`;
  React.useEffect(() => {
    if (orchestratorRevision !== null) void onRefreshSelectedSession();
  }, [orchestratorRevision]);
  // A skill alone is a message; the repo modes require typed content.
  const skillOnlySendable = skillName !== null && chatMode !== 'plan' && chatMode !== 'repo-search' && chatMode !== 'repo-agent';
  const composerEmpty = !draft.trim() && pendingImages.length === 0 && !skillOnlySendable;
  const retryPrompt = !queueMode && !draft && !pendingImages.length && !pendingImageReadCount && skillName === null
    && chatMode !== 'orchestrator' ? lastTextPrompt(selectedSession) : null;
  // The orchestrator needs a folder and accepts a task, a plan path, or both; a skill expands the task, so it needs one.
  const sendBlocked = sessionPreferencesSaving || (chatMode === 'orchestrator'
    ? repoRoot === '' || orchestratorLive || selectedChatPreset === null || !orchestratorBudget.success
      || (!draft.trim() && !orchestratorPlanPath.trim()) || (skillName !== null && !draft.trim())
    : recoveryBlocked || invalidRepoAgentTurns || composerEmpty);

  const [compactingSessionId, setCompactingSessionId] = React.useState<string | null>(null);
  const compacting = compactingSessionId === selectedSessionId;
  const hasCompactableHistory = persistedMessages.some((message) => message.kind !== 'compaction_summary' && message.compressedIntoSummary !== true);

  async function compactNow(): Promise<void> {
    const sessionId = selectedSessionId;
    setCompactingSessionId(sessionId);
    try { await onCondense(); }
    finally { setCompactingSessionId((current) => (current === sessionId ? null : current)); }
  }

  React.useEffect(() => {
    pendingImageReadState.current.generation += 1;
    pendingImageReadState.current.tail = Promise.resolve();
    setPendingImageReadCount(0);
    setCaret(null);
  }, [selectedSessionId]);

  function enqueuePendingImageRead(files: File[], maxPixels: number): void {
    if (files.length === 0) {
      return;
    }
    const generation = pendingImageReadState.current.generation;
    const sessionId = selectedSessionId;
    const fileCount = files.length;
    setPendingImageReadCount((previous) => previous + fileCount);
    const batch = readImageFiles(files, maxPixels);
    pendingImageReadState.current.tail = pendingImageReadState.current.tail.then(async () => {
      try {
        const images = await batch;
        if (generation === pendingImageReadState.current.generation) {
          onPendingImagesAppend(sessionId, images);
        }
      } catch (error) {
        if (generation === pendingImageReadState.current.generation) {
          onPendingImageError(sessionId, error instanceof Error ? error.message : String(error));
        }
      } finally {
        setPendingImageReadCount((previous) => Math.max(0, previous - fileCount));
      }
    });
  }

  function handleComposerPaste(event: React.ClipboardEvent<HTMLTextAreaElement>): void {
    if (effectiveImagePixelCeiling === null) {
      return;
    }
    const files = extractClipboardImageFiles(event.clipboardData);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    enqueuePendingImageRead(files, effectiveImagePixelCeiling);
  }

  function startOrchestratorRun(): void {
    if (sendBlocked || !orchestratorBudget.success || selectedChatPreset === null || selectedSession === null || repoRoot === '') return;
    const task = draft.trim();
    const planPath = orchestratorPlanPath.trim();
    void orchestrator.start({
      sessionId: selectedSession.id,
      repoRoot,
      presetId: selectedChatPreset.id,
      approval: orchestratorApproval,
      budget: orchestratorBudget.data,
      task: task || null,
      planPath: planPath || null,
      ...(skillName === null ? {} : { skill: skillName }),
    }).then(() => {
      onChangeDraft('');
      onChangeSkill(null);
    });
  }

  function dispatchSend(): void {
    if (sessionPreferencesSaving) return;
    if (chatMode === 'orchestrator') { startOrchestratorRun(); return; }
    if (invalidRepoAgentTurns || recoveryBlocked) {
      return;
    }
    if (chatMode === 'plan') { void onSendPlan(); return; }
    if (chatMode === 'repo-search') { void onSendRepoSearch(); return; }
    if (chatMode === 'repo-agent') { void onSendRepoAgent(); return; }
    void onSendMessage();
  }

  function changePreset(presetId: string): void {
    const nextPreset = webPresets.find((preset) => preset.id === presetId) ?? null;
    if (
      selectedChatPreset
      && nextPreset
      && !hasSamePresetExecutionContext(selectedChatPreset, nextPreset)
      && !window.confirm(
        `Switching from “${selectedChatPreset.label}” to “${nextPreset.label}” keeps the conversation history, but invalidates the current model context/prompt cache. Continue?`,
      )
    ) {
      return;
    }
    void onUpdateSessionPreset(presetId);
  }

  const latestRowActions = useLatest({ onDeleteMessage, onDeleteMessageImage, onDeleteTurn });
  // Stable handlers: a controller re-render hands over new identities, which would re-render the memoized transcripts.
  const rowActions = React.useMemo(() => ({
    onDeleteMessage: (messageId: string) => latestRowActions.current.onDeleteMessage(messageId),
    onDeleteMessageImage: (messageId: string, imageIndex: number) => latestRowActions.current.onDeleteMessageImage(messageId, imageIndex),
    onDeleteTurn: (messageIds: string[]) => latestRowActions.current.onDeleteTurn(messageIds),
  }), [latestRowActions]);
  const transcriptRows = { sessionId: selectedSessionId, isDirectChatMode, chatBusy: sessionControlsBusy, ...rowActions };

  return (
    <>
      <div className="chat-lane">
        <button type="button" className="ghost-btn acc new" onClick={() => { void onCreateSession(); }}>
          + New session
        </button>
        <div className="runs">
          {sessions.map((session) => {
            const indicator = deriveSessionIndicator(session, runtimes.get(session.id) ?? null);
            return (
              <div
                key={session.id}
                className={selectedSessionId === session.id ? 'run sel' : 'run'}
                role="button"
                tabIndex={0}
                onClick={() => onSelectSession(session.id)}
              >
                <span className="t">{session.title}</span>
                <span className="m">
                  <SessionIndicatorMark indicator={indicator} /> {SESSION_INDICATOR_LABELS[indicator]} · {formatDate(session.updatedAtUtc)}
                </span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="chat-main">
        {selectedSession ? (
          <>
            <div className="chat-head">
              <label htmlFor="chat-operation-preset">Preset</label>
              <select
                id="chat-operation-preset"
                value={selectedChatPreset?.id || ''}
                onChange={(event) => changePreset(event.target.value)}
                disabled={sessionControlsBusy || webPresets.length === 0}
              >
                {webPresets.length === 0 ? <option value="">No presets</option> : null}
                {webPresets.map((preset) => (
                  <option key={preset.id} value={preset.id}>{preset.label}</option>
                ))}
              </select>
              {chatMode !== 'orchestrator' ? <>
              <label htmlFor="chat-model-preset">Model</label>
              <select
                id="chat-model-preset"
                aria-label="Model"
                className="chat-model-select"
                value={selectedSession.modelPresetOverrideId === null ? '' : selectedSession.modelPresetOverrideId}
                onChange={(event) => { void onUpdateSessionModel(event.target.value || null); }}
                disabled={sessionControlsBusy || modelPresets.length === 0}
                title="Choose a model for this chat, or follow the operation preset's default."
              >
                <option value="">Use preset default · {selectedSession.defaultModelPreset.label}</option>
                {modelPresets.map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
              </select>
              </> : null}
              <button
                type="button"
                className={webSearchEnabled && webHealth && !webHealthPending ? 'hchip on' : 'hchip'}
                aria-pressed={webSearchEnabled && webHealth === true && !webHealthPending}
                onClick={() => { void onToggleWebSearchEnabled(!webSearchEnabled); }}
                disabled={sessionControlsBusy || webHealthPending || webHealth !== true}
                aria-label="web search"
                title="Web research uses public sources through your home gateway."
              >
                web search
              </button>
              <button
                type="button"
                className={screenMessagesEnabled ? 'hchip on' : 'hchip'}
                aria-pressed={screenMessagesEnabled}
                onClick={() => { void onToggleScreenMessages(!screenMessagesEnabled); }}
                disabled={sessionControlsBusy}
                aria-label="Screen messages"
                title="Message screening sends prompt text to your home gateway before a run."
              >
                screen messages
              </button>
              <span className="chat-privacy-note" role="status">
                {webHealthPending ? 'Checking web gateway…' : webHealth === true ? 'Web gateway ready.' : 'Web research is unavailable. You can still use chat.'}
                {webHealthError ? ` ${webHealthError} ` : ' '}
                {!webHealthPending && webHealth !== true ? (
                  <button type="button" className="link-btn" onClick={() => { void onRetryWebHealth(); }}>
                    Retry
                  </button>
                ) : null}
                {' Message screening sends prompt text to your home gateway.'}
              </span>
              <div className="chat-projection">
                <button type="button" className={projectionEnabled ? 'hchip on' : 'hchip'}
                  aria-pressed={projectionEnabled} disabled={sessionControlsBusy || orchestratorLive}
                  title={projectionEnabled ? 'Turn off projection for this chat' : 'Enable projection for this chat'}
                  onClick={() => { void onToggleProjection(!projectionEnabled); }}>
                  Projection
                </button>
                {projectionEnabled && <ProjectionStrength preset={presetStrength}
                  override={selectedSession.projectionStrengthOverride ?? null}
                  disabled={sessionControlsBusy || orchestratorLive} onChange={onChangeProjectionStrength} />}
              </div>
              {isDirectChatMode ? (
                <button
                  type="button"
                  className={isThinkingEnabledForCurrentSession ? 'hchip on' : 'hchip'}
                  onClick={() => { void onToggleThinking(!isThinkingEnabledForCurrentSession); }}
                  disabled={sessionControlsBusy}
                >
                  per-step thinking
                </button>
              ) : null}
              <button
                type="button"
                className="ghost-btn"
                onClick={() => { void compactNow(); }}
                disabled={sessionControlsBusy || compacting || !hasCompactableHistory}
                title="Summarize the conversation so far to free context"
              >
                {compacting ? 'Compacting…' : 'Compact'}
              </button>
              <button type="button" className="ghost-btn" onClick={() => { void onDeleteSession(); }} disabled={sessionControlsBusy || !selectedSessionId}>
                Delete
              </button>
            </div>

            <div className="message-pane">
              {selectedSessionLoading ? (
                <div className="session-loading" role="status" aria-live="polite">
                  <span className="spinner" aria-hidden="true" />
                  Loading session…
                </div>
              ) : null}
              <div className="msgs" ref={chatLogRef} onScroll={onChatLogScroll} hidden={selectedSessionLoading}>
              <div className="msgs-content">
              {promptContext && promptContext.content.trim() ? (
                <article className="msg ai system_context">
                  <div className="who">system · first message</div>
                  <details className="system-context-bubble">
                    <summary>{promptContext.label}</summary>
                    <pre className="mono">{promptContext.content}</pre>
                  </details>
                </article>
              ) : null}
              <PersistedTranscript segments={persistedSegments} {...transcriptRows} />
              <LiveTranscript runtimeHub={runtimeHub} leadingMessages={liveClosesFold ? open : NO_MESSAGES}
                retainedIds={retainedIds} {...transcriptRows} />
              {chatMode === 'orchestrator' && orchestrator.state ? (
                <OrchestratorRunPanel
                  key={orchestrator.state.runId}
                  state={orchestrator.state}
                  activity={orchestrator.activity}
                  workPhase={orchestrator.workPhase}
                  lastMessage={orchestrator.lastMessage}
                  onDecide={(decision) => { void orchestrator.decide(decision); }}
                  onAbort={() => { void orchestrator.abort(); }}
                />
              ) : null}
              {actionableApproval ? (
                <RepoAgentApprovalCard
                  key={actionableApproval.approvalId}
                  approval={actionableApproval}
                  onDecide={(decision) => { void onSubmitRepoAgentDecision(decision); }}
                />
              ) : null}
              {actionableQuestion ? (
                <ChatQuestionCard
                  key={actionableQuestion.questionId}
                  question={actionableQuestion}
                  onAnswer={(reply) => { void onAnswerQuestion(reply); }}
                  onCancel={() => { void onStopOperation(); }}
                />
              ) : null}
              {runtime?.awaitingResponse || runtime?.submissionPhase === 'reconnecting' ? (
                <section className="recent-activity" aria-label="Recent activity">
                  <div className="recent-activity-header">
                    <span>{runtime?.submissionPhase === 'reconnecting' ? 'Reconnecting…' : 'Recent activity'}</span>
                  </div>
                  <div className="recent-activity-list" />
                </section>
              ) : null}
              </div>
              </div>
              {showJumpToBottom ? (
                <button type="button" className="jump-to-bottom" onClick={jumpToBottom}>
                  Jump to bottom
                </button>
              ) : null}
            </div>

            {chatMode === 'orchestrator' && orchestrator.error ? (
              <div className="err-banner"><span>{orchestrator.error}</span></div>
            ) : null}

            {chatError ? (
              <div className="err-banner">
                <span>{chatError}</span>
                <button type="button" className="mini-btn" onClick={dispatchSend} disabled={recoveryBlocked || sessionControlsBusy || invalidRepoAgentTurns || composerEmpty}>Retry</button>
                <a className="mini-btn" href={runLogsHref(null)}>Open logs</a>
              </div>
            ) : null}

            {warnings.length > 0 ? (
              <div className="warning-banner" role="status">
                {warnings.map((warning, index) => (
                  <span key={`${warning}:${index}`}>{warning}</span>
                ))}
              </div>
            ) : null}

            <ChatPendingQueue key={selectedSessionId} queue={runtime?.queue ?? null} disabled={sessionPreferencesSaving}
              onForceQueue={onForceQueue} onLoadQueueMessage={onLoadQueueMessage}
              onEditQueueMessage={onEditQueueMessage} onRemoveQueueMessage={onRemoveQueueMessage} />
            <div className="composer">
              {showSettings ? (
                <SettingsPopover
                  contextUsage={contextUsage}
                  liveToolPromptTokenCount={liveTokenBase?.promptTokens ?? null}
                  isRepoToolMode={isRepoToolMode}
                />
              ) : null}
              {isRepoToolMode ? (
                <div className="composer-plan-row">
                  <input
                    className="composer-plan-root"
                    placeholder="Repo folder path…"
                    value={planRepoRootInput}
                    onChange={(event) => onChangePlanRepoRoot(event.target.value)}
                    disabled={sessionControlsBusy}
                  />
                  <button type="button" className="ghost-btn" onClick={() => { void onSavePlanRepoRoot(); }} disabled={sessionControlsBusy || !planRepoRootInput.trim()}>
                    Directory
                  </button>
                  {chatMode === 'repo-agent' && runtime ? (
                    <>
                      <RepoAgentApprovalModeControl
                        value={runtime.repoAgentApprovalMode}
                        disabled={runtime.activity.kind !== 'idle' && !hasActiveRepoAgentRun(runtime)}
                        onChange={(mode) => { void onChangeRepoAgentApprovalMode(mode); }}
                      />
                      <RepoAgentTurnsControl
                        key={selectedSessionId}
                        value={planMaxTurnsInput}
                        defaultMaxTurns={selectedChatPreset?.maxTurns ?? REPO_AGENT_DEFAULT_MAX_TURNS}
                        disabled={sessionControlsBusy}
                        onChange={onChangePlanMaxTurns}
                      />
                    </>
                  ) : null}
                  {chatMode === 'orchestrator' ? (
                    <>
                      <RepoAgentApprovalModeControl value={orchestratorApproval} disabled={orchestratorLive} onChange={setOrchestratorApproval} />
                      <input
                        aria-label="Orchestrator plan path"
                        placeholder="Optional plan path…"
                        value={orchestratorPlanPath}
                        onChange={(event) => setOrchestratorPlanPath(event.target.value)}
                        disabled={orchestratorLive}
                      />
                      <label className="orch-budget" title="The run is stopped after this many minutes, waits included">
                        minutes
                        <input aria-label="Budget minutes" type="number" value={orchestratorMinutes}
                          onChange={(event) => setOrchestratorMinutes(event.target.value)} disabled={orchestratorLive} />
                      </label>
                      <label className="orch-budget" title="The most subagent dispatches the run can do, across all tasks">
                        max subagent dispatches
                        <input aria-label="Budget dispatches" type="number" value={orchestratorDispatches}
                          onChange={(event) => setOrchestratorDispatches(event.target.value)} disabled={orchestratorLive} />
                      </label>
                    </>
                  ) : null}
                </div>
              ) : null}
              <LiveContextBar {...liveContext} />
              <PendingImageStrip
                images={pendingImages}
                pendingCount={pendingImageReadCount}
                onChange={onPendingImagesChange}
              />
              <SkillPalette ref={skillPalette} draft={draft} caret={caret} skillName={skillName}
                onPick={(name, nextDraft) => { onChangeSkill(name); onChangeDraft(nextDraft); setCaret(null); }}
                onClear={() => onChangeSkill(null)}
                onClose={() => setCaret(null)} />
              <div className="row">
                <button
                  type="button"
                  className={showSettings ? 'settings-toggle active' : 'settings-toggle'}
                  onClick={onToggleSettings}
                  aria-label="Toggle settings"
                  title="Toggle settings"
                >
                  &#9881;
                </button>
                <textarea
                  className="input"
                  placeholder={chatMode === 'plan' ? 'Describe the feature to plan…' : chatMode === 'repo-search' ? 'Enter a repo search query…' : chatMode === 'repo-agent' ? 'Describe the task for the repo agent…' : chatMode === 'orchestrator' ? 'Describe the work to orchestrate, or give a plan path…' : chatMode === 'summary' ? 'Enter a summary request…' : 'Message SiftKit…'}
                  value={draft}
                  onChange={(event) => { onChangeDraft(event.target.value); setCaret(event.target.selectionStart); }}
                  onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
                  onKeyDown={(event) => { if (skillPalette.current?.handleKey(event.key)) event.preventDefault(); }}
                  onPaste={handleComposerPaste}
                  rows={2}
                />
                <LiveContextLabel {...liveContext} />
                {retryPrompt && <button type="button" className="mini-btn"
                  title="Remove the last prompt from history and edit it before resending"
                  disabled={sessionControlsBusy || recoveryBlocked}
                  onClick={() => { void onMovePromptToDraft(retryPrompt.id); }}>
                  Move prompt to draft
                </button>}
                <label className="mini-btn attach" title="Attach images">
                  Attach
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    disabled={effectiveImagePixelCeiling === null}
                    onChange={(event) => {
                      if (effectiveImagePixelCeiling === null) {
                        return;
                      }
                      enqueuePendingImageRead(
                        Array.from(event.currentTarget.files ?? []),
                        effectiveImagePixelCeiling,
                      );
                    }}
                  />
                </label>
                {ownsActiveOperation ? (
                  <button
                    type="button"
                    className="send stop"
                    onClick={() => { void onStopOperation(); }}
                  >
                    Stop
                  </button>
                ) : null}
                  <button
                    type="button"
                    className="send"
                    onClick={dispatchSend}
                    disabled={sendBlocked}
                  >
                    {queueMode && chatMode !== 'orchestrator' ? 'Queue' : getSendLabel(chatMode)}
                  </button>
              </div>
              <LiveChatStatsBar {...liveContext} lastTurn={lastTurnTelemetry} sessionStats={sessionPromptCacheStats} />
            </div>
          </>
        ) : (
          <p className="hint">Create or pick a session.</p>
        )}
      </div>
    </>
  );
}

function ProjectionStrength({ preset, override, disabled, onChange }: {
  preset: number | undefined;
  override: number | null;
  disabled: boolean;
  onChange: ChatTabProps['onChangeProjectionStrength'];
}) {
  const strength = override ?? preset;
  if (strength === undefined) return <span role="alert">Model preset unavailable</span>;
  // Keep the preset's exact value until the user steps to the adjacent 0.05 mark.
  const steps = 20;
  const down = Math.max(0.01, (Math.ceil(strength * steps) - 1) / steps);
  const up = Math.min(1, (Math.floor(strength * steps) + 1) / steps);
  return <>
    <button type="button" className="hchip" aria-label="Decrease projection strength"
      disabled={disabled || strength <= down} onClick={() => { void onChange(down); }}>−</button>
    <output aria-label="Projection strength" title={override === null ? 'Model preset strength' : 'Strength for this chat'}>
      {Number(strength.toFixed(2)) === strength ? strength.toFixed(2) : strength}
    </output>
    <button type="button" className="hchip" aria-label="Increase projection strength"
      disabled={disabled || strength >= up} onClick={() => { void onChange(up); }}>+</button>
    {override !== null && <button type="button" className="hchip" aria-label="Use preset strength"
      title="Use preset strength" disabled={disabled || !preset} onClick={() => { void onChange(null); }}>↺</button>}
  </>;
}

function TurnList({ messages, liveMessageIds, liveTokenDisplays, sessionId, pendingUserMessageId, isDirectChatMode, chatBusy, onDeleteMessage, onDeleteMessageImage, onDeleteTurn }: {
  messages: ChatMessage[];
  liveMessageIds: ReadonlySet<string>;
  liveTokenDisplays: ReadonlyMap<string, TokenDisplay>;
  sessionId: string;
  pendingUserMessageId: string | null;
  isDirectChatMode: boolean;
  chatBusy: boolean;
  onDeleteMessage(messageId: string): Promise<void>;
  onDeleteMessageImage(messageId: string, imageIndex: number): Promise<void>;
  onDeleteTurn(messageIds: string[]): Promise<void>;
}) {
  return (
    <>
      {groupMessagesIntoTurns(messages, new Set(liveMessageIds)).map((turn) => {
        if (turn.steps.length === 0
          && turn.shownImages.length === 0
          && turn.liveThinking.length === 0
          && turn.recentActivities.length === 0
          && !turn.showRecentActivity
          && turn.memory === null
          && turn.updates.length === 0) {
          const message = turn.main;
          if (!message) { return null; }
          if (message.kind === 'repo_agent_approval') {
            return (
              <React.Fragment key={message.id}>
              <RepoAgentApprovalRow
                decision={message.approvalDecision}
                command={message.approvalCommand}
                reason={message.approvalReason}
                decidedAtUtc={message.createdAtUtc}
              />
              <RunOutcomeNotice cause={message.runTerminalCause} detail={message.runTerminalDetail} />
              </React.Fragment>
            );
          }
          return (
            <MessageBubble
              key={message.id}
              message={message}
              tokenDisplay={turn.isLive ? requireLiveTokenDisplay(liveTokenDisplays, message.id) : null}
              sessionId={sessionId}
              isLive={turn.isLive}
              isPending={message.id === pendingUserMessageId}
              isDirectChatMode={isDirectChatMode}
              chatBusy={chatBusy}
              onDeleteMessage={onDeleteMessage}
              onDeleteMessageImage={onDeleteMessageImage}
            />
          );
        }
        return (
          <ChatTurnBubble
            key={turn.key}
            turn={turn}
            tokenDisplays={turn.isLive ? liveTokenDisplays : new Map()}
            sessionId={sessionId}
            isDirectChatMode={isDirectChatMode}
            chatBusy={chatBusy}
            onDeleteMessage={onDeleteMessage}
            onDeleteMessageImage={onDeleteMessageImage}
            onDeleteTurn={onDeleteTurn}
          />
        );
      })}
    </>
  );
}

/** The memory injected into one turn's system prompt. */
function MemoryContextRow({ content }: { content: string }) {
  const notes = countMemoryNotes(content);
  return (
    <details className="memory-bubble">
      <summary>Memory · {notes} {notes === 1 ? 'note' : 'notes'}</summary>
      <pre className="mono">{content}</pre>
    </details>
  );
}

type TranscriptRowProps = {
  sessionId: string;
  isDirectChatMode: boolean;
  chatBusy: boolean;
  onDeleteMessage(messageId: string): Promise<void>;
  onDeleteMessageImage(messageId: string, imageIndex: number): Promise<void>;
  onDeleteTurn(messageIds: string[]): Promise<void>;
};

/** Settled rows per chunk: each chunk is one box the browser can skip, so per-frame work follows chunks, not rows. */
const HISTORY_CHUNK_MESSAGES = 25;
/** The chunk's placeholder height is the CSS row estimate times this, so the estimate follows the chunk size. */
const HISTORY_CHUNK_STYLE: React.CSSProperties & { '--chunk-rows': number } = { '--chunk-rows': HISTORY_CHUNK_MESSAGES };

/** Stored history; memoized so composer edits and stream frames never reconcile it. */
const PersistedTranscript = React.memo(function PersistedTranscript({ segments, ...rows }: TranscriptRowProps & { segments: CompactionSegment[] }) {
  return segments.flatMap((segment) => segment.kind === 'compaction'
    ? <CompactedHistoryPanel key={segment.key} compactedMessages={segment.originals} summary={segment.summary} {...rows} />
    : chunkAtTurnStarts(segment.messages, HISTORY_CHUNK_MESSAGES).map((chunk) => (
      <div key={chunk.key} className="msgs-chunk" style={HISTORY_CHUNK_STYLE}>
        <TurnList messages={chunk.messages} liveMessageIds={NO_IDS} liveTokenDisplays={NO_TOKEN_DISPLAYS} pendingUserMessageId={null} {...rows} />
      </div>)));
});

/** The running operation's rows: the only transcript part that subscribes to per-token runtime changes. */
const LiveTranscript = React.memo(function LiveTranscript({ runtimeHub, leadingMessages, retainedIds, ...rows }: TranscriptRowProps & {
  runtimeHub: ChatRuntimeHub;
  leadingMessages: readonly ChatMessage[];
  retainedIds: ReadonlySet<string>;
}) {
  const live = useChatRuntimeSelector(runtimeHub, (store) => selectLive(store, rows.sessionId));
  const awaitingResponse = useChatRuntimeSelector(runtimeHub, (store) => selectAwaitingResponse(store, rows.sessionId));
  const liveMessages = React.useMemo(
    () => (live?.liveMessages ?? NO_MESSAGES).filter((message) => !retainedIds.has(message.id)), [live, retainedIds]);
  const liveMessageIds = React.useMemo(() => new Set(liveMessages.map((message) => message.id)), [liveMessages]);
  const liveTokenDisplays = React.useMemo(() => live ? buildLiveTokenDisplays(live) : NO_TOKEN_DISPLAYS, [live]);
  const pendingUserMessageId = awaitingResponse ? LIVE_USER_MESSAGE_ID : null;
  return buildCompactionSegments([...leadingMessages, ...liveMessages]).map((segment) => segment.kind === 'compaction'
    ? <CompactedHistoryPanel key={`live:${segment.key}`} compactedMessages={segment.originals} summary={segment.summary} {...rows} />
    : <TurnList key={`live:${segment.key}`} messages={segment.messages} liveMessageIds={liveMessageIds}
      liveTokenDisplays={liveTokenDisplays} pendingUserMessageId={pendingUserMessageId} {...rows} />);
});

function CompactedHistoryPanel(props: {
  compactedMessages: ChatMessage[];
  /** Null when the rows were flagged but their summary row is no longer in the session. */
  summary: ChatMessage | null;
  sessionId: string;
  isDirectChatMode: boolean;
  chatBusy: boolean;
  onDeleteMessage(messageId: string): Promise<void>;
  onDeleteMessageImage(messageId: string, imageIndex: number): Promise<void>;
  onDeleteTurn(messageIds: string[]): Promise<void>;
}) {
  const { compactedMessages, summary, sessionId, isDirectChatMode, chatBusy, onDeleteMessage, onDeleteMessageImage, onDeleteTurn } = props;
  const messageCount = compactedMessages.length;
  const [expanded, setExpanded] = React.useState(false);
  return (
    <section className="compaction">
      {messageCount > 0 ? (
        <details className="compaction-history" onToggle={(event) => setExpanded(event.currentTarget.open)}>
          <summary className="compaction-divider">
            — Context compacted ({messageCount} {messageCount === 1 ? 'message' : 'messages'} summarized) —
          </summary>
          {expanded ? <div className="compaction-originals">
            <TurnList messages={compactedMessages} liveMessageIds={new Set()} liveTokenDisplays={new Map()} sessionId={sessionId}
              pendingUserMessageId={null} isDirectChatMode={isDirectChatMode} chatBusy={chatBusy}
              onDeleteMessage={onDeleteMessage} onDeleteMessageImage={onDeleteMessageImage} onDeleteTurn={onDeleteTurn} />
          </div> : null}
        </details>
      ) : null}
      {summary ? (
        <article className="msg ai compaction-summary">
          <div className="who">assistant · Compacted summary</div>
          <div className="compaction-summary-body">{summary.content}</div>
        </article>
      ) : null}
    </section>
  );
}

/** An orchestrator session fills the orchestrator's own context, not the chat's, so its parent's prompt is the usage. */
function useLiveContextUsage({ runtimeHub, sessionId, runtime, busy, orchestratorParent }: LiveContextProps): LiveContextUsage | null {
  const streamedCharsSinceBase = useChatRuntimeSelector(runtimeHub, (store) => selectStreamedCharsSinceBase(store, sessionId));
  if (orchestratorParent !== null) return toLiveContextUsage(orchestratorParent.promptTokens, orchestratorParent.contextTokens, true);
  return resolveLiveContextUsage({ contextUsage: runtime?.contextUsage ?? null, liveTokenBase: runtime?.liveTokenBase ?? null, streamedCharsSinceBase, busy });
}

type LiveContextProps = {
  runtimeHub: ChatRuntimeHub; sessionId: string; runtime: ChatSessionRuntime | null; busy: boolean;
  orchestratorParent: OrchestratorParentActivity | null;
};

function LiveContextBar(props: LiveContextProps) {
  const usage = useLiveContextUsage(props);
  if (!usage) return null;
  return (
    <div className={getContextBarFillTone(usage.ratio) === 'warn' ? 'ctx warn' : 'ctx'} title={`context ${formatNumber(usage.usedTokens)} / ${formatNumber(usage.contextWindowTokens)}`}>
      <i style={{ width: `${usage.ratio * 100}%` }} />
    </div>
  );
}

function LiveContextLabel(props: LiveContextProps) {
  const usage = useLiveContextUsage(props);
  return usage ? <span className="ctx-label">{formatLiveContextTokens(usage, formatCompactTokenCount)} / {formatCompactTokenCount(usage.contextWindowTokens)}</span> : null;
}

function LiveChatStatsBar({ lastTurn, sessionStats, ...context }: LiveContextProps & { lastTurn: LastTurnTelemetry; sessionStats: ChatSessionStats }) {
  const usage = useLiveContextUsage(context);
  return <ChatStatsBar lastTurn={lastTurn} sessionStats={sessionStats} liveContextUsage={usage} streaming={context.busy} />;
}

function SettingsPopover(props: {
  contextUsage: ContextUsage | null;
  liveToolPromptTokenCount: number | null;
  isRepoToolMode: boolean;
}) {
  const { contextUsage, liveToolPromptTokenCount, isRepoToolMode } = props;
  if (!contextUsage) { return null; }
  const measured = contextUsage.usedTokensMeasured;
  // A measured total does not depend on the row estimates, so their fallbacks cannot hide it.
  const hasEstimatedUsage = !measured && Number(contextUsage.estimatedTokenFallbackTokens || 0) > 0;
  return (
    <div className={contextUsage.shouldCondense ? 'composer-settings-popover usage warning' : 'composer-settings-popover usage'}>
      <strong>
        {measured ? (
          <span title="Backend-measured prompt the next request re-sends.">
            Context: {formatNumber(contextUsage.totalUsedTokens)} / {formatNumber(contextUsage.contextWindowTokens)} tokens (measured)
          </span>
        ) : hasEstimatedUsage ? (
          <span title="Replayable chat context token count is unavailable because this session contains fallback estimates.">
            Context: token count unavailable
          </span>
        ) : (
          <span title="Replayable chat context tokens in this session.">
            Context: {formatNumber(contextUsage.chatUsedTokens)} / {formatNumber(contextUsage.contextWindowTokens)} tokens
          </span>
        )}
      </strong>
      {hasEstimatedUsage ? (
        <span title="Backend tokenization was unavailable for at least one persisted context component.">
          Token counts unavailable
        </span>
      ) : (
        <>
          <span title={measured ? undefined : 'Format: chat_tokens (total_tokens_including_tool_outputs).'}>
            Remaining: {formatNumber(contextUsage.remainingTokens)}
            {' | '}
            {measured ? null : <>{formatNumber(contextUsage.chatUsedTokens)} ({formatNumber(contextUsage.totalUsedTokens)} with tools){' | '}</>}
            Warn at: {formatNumber(contextUsage.warnThresholdTokens)}
          </span>
          <span title="Tokens from preserved assistant thinking/reasoning text that can be replayed into the next request.">
            Thinking/reasoning: {formatNumber(contextUsage.thinkingUsedTokens || 0)}
          </span>
          <span title="Estimated tokens consumed by images attached in this session.">
            Images: {formatNumber(contextUsage.imageUsedTokens)}
          </span>
        </>
      )}
      {isRepoToolMode && Number.isFinite(liveToolPromptTokenCount) ? (
        <span title="Latest backend prompt_tokens for an active plan/repo-search tool step.">
          Live Step Prompt Tokens (backend): {formatNumber(liveToolPromptTokenCount)}
        </span>
      ) : null}
    </div>
  );
}

function MessageHeader({ message, tokenDisplay, isLive, isPending, chatBusy, onDeleteMessage }: {
  message: ChatMessage;
  tokenDisplay: TokenDisplay | null;
  isLive: boolean;
  isPending: boolean;
  chatBusy: boolean;
  onDeleteMessage(messageId: string): Promise<void>;
}) {
  const messageKind = message.kind;
  const messageLabel = messageKind === 'assistant_thinking'
    ? 'assistant thinking'
    : messageKind === 'assistant_tool_call'
      ? 'assistant tool'
      : message.role === 'user' ? 'You' : 'SiftKit';
  return (
    <div className="who">
      <span>{messageLabel} · {isPending ? 'sending…' : isLive ? 'live' : formatDate(message.createdAtUtc)}</span>
      <span className="msg-meta">
        {isPending ? <span className="sp" /> : null}
        <span className="msg-tokens" title="Text tokens, plus the estimated image tokens this message keeps in context.">
          {tokenDisplay ? formatLiveMessageTokenLabel(tokenDisplay) : formatMessageTokenLabel(message)}
        </span>
        {!isLive ? (
          <button
            type="button"
            className="msg-icon-button danger"
            onClick={() => { void onDeleteMessage(message.id); }}
            disabled={chatBusy}
            aria-label="Delete message"
            title="Delete message"
          >
            &#128465;
          </button>
        ) : null}
      </span>
    </div>
  );
}

function ThinkingBody({ message, isLive }: { message: ChatMessage; isLive: boolean }) {
  return <div className="think"><LiveStreamedText text={message.content} live={isLive} format="plain" /></div>;
}

function AssistantAnswerBody({ message, isLive, isDirectChatMode }: {
  message: ChatMessage;
  isLive: boolean;
  isDirectChatMode: boolean;
}) {
  const [expandedThinking, setExpandedThinking] = React.useState(false);
  const messageKind = message.kind;
  const groundingStatusLabel = messageKind === 'assistant_answer'
    ? getGroundingStatusLabel(message.groundingStatus)
    : null;
  return (
    <div className={isLive ? 'markdown-body caret' : 'markdown-body'}>
      {groundingStatusLabel ? <span className="chat-grounding-badge">{groundingStatusLabel}</span> : null}
      {isDirectChatMode && message.thinkingContent ? (
        <details className="thinking-box" onToggle={(event) => setExpandedThinking(event.currentTarget.open)}>
          <summary>Thinking</summary>
          {expandedThinking ? <pre className="mono">{message.thinkingContent}</pre> : null}
        </details>
      ) : null}
      <LiveStreamedText text={message.content} live={isLive} format="markdown" />
    </div>
  );
}

function renderMessageBody(
  message: ChatMessage,
  sessionId: string,
  isDirectChatMode: boolean,
  isLive: boolean,
  chatBusy: boolean,
  onDeleteMessageImage: (messageId: string, imageIndex: number) => Promise<void>,
) {
  const images = (
    <MessageImages
      key={`${sessionId}:${message.id}`}
      sessionId={sessionId}
      messageId={message.id}
      images={message.images ?? []}
      imageMeta={message.imageMeta ?? []}
      removedImageCount={message.removedImageCount ?? 0}
      chatBusy={chatBusy || isLive}
      onDeleteImage={(imageIndex: number) => onDeleteMessageImage(message.id, imageIndex)}
    />
  );
  if (message.kind === 'tool_image') {
    return images;
  }
  if (message.kind === 'assistant_tool_call') {
    return <><ToolCallCard message={message} />{images}</>;
  }
  if (message.kind === 'assistant_thinking') {
    return <ThinkingBody message={message} isLive={isLive} />;
  }
  if (message.role === 'assistant') {
    return <AssistantAnswerBody message={message} isLive={isLive} isDirectChatMode={isDirectChatMode} />;
  }
  const { skill, text } = splitSkillInvocation(message.content);
  return (
    <>
      {skill ? (
        <details className="skill-invocation">
          <summary>skill · /{skill.name}</summary>
          <pre className="mono">{skill.content}</pre>
        </details>
      ) : null}
      <p className="user-message">{text}</p>
      {images}
    </>
  );
}

function RunOutcomeNotice({ cause, detail }: { cause: ChatMessage['runTerminalCause']; detail: ChatMessage['runTerminalDetail'] }) {
  if (cause === undefined || cause === 'completed') return null;
  const labels = {
    user_stop: 'Stopped by user.', approval_timeout: 'Approval expired before this run could continue.',
    provider_failure: 'The model provider failed.', execution_failure: 'The run failed.',
    storage_failure: 'The run stopped because its evidence could not be saved.', server_restart: 'Interrupted by server restart.',
  };
  return <p className="muted" role="status" aria-label="Run outcome">{labels[cause]}{detail ? ` ${detail}` : ''}</p>;
}

function MessageBubble({ message, tokenDisplay, sessionId, isLive, isPending, isDirectChatMode, chatBusy, onDeleteMessage, onDeleteMessageImage, extraClass, showRunOutcome = true }: {
  message: ChatMessage;
  tokenDisplay: TokenDisplay | null;
  sessionId: string;
  isLive: boolean;
  isPending: boolean;
  isDirectChatMode: boolean;
  chatBusy: boolean;
  onDeleteMessage(messageId: string): Promise<void>;
  onDeleteMessageImage(messageId: string, imageIndex: number): Promise<void>;
  extraClass?: string | undefined;
  showRunOutcome?: boolean;
}) {
  const messageKind = message.kind;
  const tone = message.role === 'user' ? 'user' : 'ai';
  return (
    <article className={`msg ${tone} ${messageKind}${extraClass ? ` ${extraClass}` : ''}${isLive ? ' live' : ''}${isPending ? ' pending' : ''}`}>
      <MessageHeader message={message} tokenDisplay={tokenDisplay} isLive={isLive} isPending={isPending} chatBusy={chatBusy} onDeleteMessage={onDeleteMessage} />
      {renderMessageBody(message, sessionId, isDirectChatMode, isLive, chatBusy, onDeleteMessageImage)}
      {showRunOutcome ? <RunOutcomeNotice cause={message.runTerminalCause} detail={message.runTerminalDetail} /> : null}
    </article>
  );
}

function ChatTurnBubble({ turn, tokenDisplays, sessionId, isDirectChatMode, chatBusy, onDeleteMessage, onDeleteMessageImage, onDeleteTurn }: {
  turn: ChatTurn;
  tokenDisplays: ReadonlyMap<string, TokenDisplay>;
  sessionId: string;
  isDirectChatMode: boolean;
  chatBusy: boolean;
  onDeleteMessage(messageId: string): Promise<void>;
  onDeleteMessageImage(messageId: string, imageIndex: number): Promise<void>;
  onDeleteTurn(messageIds: string[]): Promise<void>;
}) {
  const aggregateTokens = getTurnTokenDisplay(turn, tokenDisplays);
  const terminalMessage = turn.messages.find(message => message.runTerminalCause !== undefined);
  const [expandedLogic, setExpandedLogic] = React.useState(false);
  const headerTimestamp = turn.main ? turn.main.createdAtUtc : turn.messages[0]?.createdAtUtc ?? null;
  const tokenLabel = aggregateTokens.tokenCount === null || aggregateTokens.exact
    ? formatTokenLabel(aggregateTokens.tokenCount, 'run tokens')
    : `~${formatNumber(aggregateTokens.tokenCount)} run tokens`;
  const tokenTitle = turn.isLive
    ? 'Provisional unique token total across the bubbles currently streaming in this turn.'
    : 'Unique run tokens: aggregate model generation plus tool output and retained images; internal bubbles are not added twice.';
  const toolMessages = turn.messages.filter((message): message is ChatToolCallMessage => message.kind === 'assistant_tool_call');
  const latestTool = toolMessages[toolMessages.length - 1] ?? null;
  const toolProgress = latestTool ? `${toolMessages.length}/${latestTool.toolCallMaxTurns}` : null;
  const renderTurnMessage = (message: ChatMessage, extraClass?: string) => (
    <MessageBubble
      key={message.id}
      message={message}
      tokenDisplay={turn.isLive ? requireLiveTokenDisplay(tokenDisplays, message.id) : null}
      sessionId={sessionId}
      isLive={turn.isLive}
      isPending={false}
      isDirectChatMode={isDirectChatMode}
      chatBusy={chatBusy}
      onDeleteMessage={onDeleteMessage}
      onDeleteMessageImage={onDeleteMessageImage}
      extraClass={extraClass}
      showRunOutcome={false}
    />
  );
  return (
    <article className={`msg ai turn${turn.isLive ? ' live' : ''}`}>
      <div className="who">
        <span>SiftKit · {turn.isLive ? 'live' : formatDate(headerTimestamp)}</span>
        <span className="msg-meta">
          <span className="msg-tokens" title={tokenTitle}>{tokenLabel}</span>
          {!turn.isLive ? (
            <button
              type="button"
              className="msg-icon-button danger"
              onClick={() => { void onDeleteTurn(turn.messages.map((message) => message.id)); }}
              disabled={chatBusy}
              aria-label="Delete turn"
              title="Delete entire turn"
            >
              &#128465;
            </button>
          ) : null}
        </span>
      </div>
      {turn.memory ? <MemoryContextRow content={turn.memory.content} /> : null}
      <StatusUpdates updates={turn.updates} live={turn.showRecentActivity} />
      {turn.steps.length > 0 ? (
        <details className="internal-logic" onToggle={(event) => setExpandedLogic(event.currentTarget.open)}>
          <summary>Internal Logic ({turn.steps.length})</summary>
          {expandedLogic ? <div className="internal-logic-steps">
            {turn.steps.map((step) => renderTurnMessage(step))}
          </div> : null}
        </details>
      ) : null}
      {turn.liveThinking.length > 0 ? (
        <div className="live-thinking-stack">
          {turn.liveThinking.map((thinking) => renderTurnMessage(thinking))}
        </div>
      ) : null}
      {turn.showRecentActivity ? (
        <section className="recent-activity" aria-label="Recent activity">
          <div className="recent-activity-header">
            <span>Recent activity</span>
            {toolProgress ? <span className="recent-activity-meta">{toolProgress}</span> : null}
          </div>
          <div className="recent-activity-list">
            {turn.recentActivities.map((activity) => <ToolActivityRow key={activity.key} group={activity} />)}
          </div>
        </section>
      ) : null}
      {turn.shownImages.length > 0 ? (
        <div className="shown-images">
          {turn.shownImages.map((message) => (
            <MessageImages
              key={`${sessionId}:${message.id}`}
              sessionId={sessionId}
              messageId={message.id}
              images={message.images ?? []}
              imageMeta={message.imageMeta ?? []}
              removedImageCount={message.removedImageCount ?? 0}
              chatBusy={chatBusy || turn.isLive}
              onDeleteImage={(imageIndex: number) => onDeleteMessageImage(message.id, imageIndex)}
            />
          ))}
        </div>
      ) : null}
      {turn.main ? renderTurnMessage(turn.main, 'turn-main') : null}
      <RunOutcomeNotice cause={terminalMessage?.runTerminalCause} detail={terminalMessage?.runTerminalDetail} />
    </article>
  );
}
