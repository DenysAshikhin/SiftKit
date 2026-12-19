import { useEffect, useState } from 'react';
import { getDefaultWebPresetId, getPresetById, getPresetFamily, getSurfacePresets } from '../dashboard-presets.ts';
import { getLastTurnTelemetry, getSessionTelemetryStats } from '../../../src/lib/chat-telemetry.ts';
import { getWebHealth } from '../api.ts';
import { readSearchParams } from '../lib/format.ts';
import { getErrorMessage } from '../../../src/lib/errors.ts';
import { useChatSessions } from './useChatSessions.ts';
import type { PendingImage } from '../lib/downscale-image.ts';
import type { ToastLevel } from './useToasts.ts';
import type { DashboardConfig } from '../types.ts';
import type { ChatTabProps } from '../tabs/ChatTab.tsx';
import { selectRuntime } from '../lib/chat-runtime-selectors.ts';
import type { ChatSessionRuntime } from '../lib/chat-session-runtime-store.ts';

export type ChatController = {
  tabProps: ChatTabProps;
  selectedSessionId: string;
};

export function useChatController(deps: {
  enqueueToast: (level: ToastLevel, text: string) => void;
  refreshToken: number;
  tab: string;
  dashboardConfig: DashboardConfig | null;
  requestDashboardDataRefresh: () => void;
  refreshSelectedRunDetail: () => Promise<void>;
}): ChatController {
  const params = readSearchParams();
  const [showSettings, setShowSettings] = useState(false);
  const [webHealth, setWebHealth] = useState<boolean | null>(null);
  const [webHealthPending, setWebHealthPending] = useState(true);
  const [webHealthError, setWebHealthError] = useState<string | null>(null);

  async function refreshWebHealth(): Promise<void> {
    setWebHealthPending(true);
    setWebHealthError(null);
    try {
      const response = await getWebHealth();
      setWebHealth(response.available);
    } catch (error) {
      setWebHealth(false);
      setWebHealthError(error instanceof Error ? error.message : String(error));
    } finally {
      setWebHealthPending(false);
    }
  }

  useEffect(() => {
    if (deps.tab !== 'chat') {
      return;
    }
    void refreshWebHealth();
    const onWindowFocus = () => { void refreshWebHealth(); };
    window.addEventListener('focus', onWindowFocus);
    return () => { window.removeEventListener('focus', onWindowFocus); };
  }, [deps.tab]);

  const chatSessionsHook = useChatSessions({
    initialSelectedSessionId: params.get('session') || '',
    refreshToken: deps.refreshToken,
    buildCreateSessionRequest: () => {
      const presetId = getDefaultWebPresetId(deps.dashboardConfig);
      return presetId
        ? { title: `Session ${new Date().toLocaleTimeString()}`, presetId }
        : null;
    },
    confirmDeleteSession: () => window.confirm('Delete this chat session permanently?'),
    enqueueToast: deps.enqueueToast,
  });

  const selectedSession = chatSessionsHook.selectedSession;
  const isThinkingEnabledForCurrentSession = selectedSession?.thinkingEnabled !== false;
  const webPresets = getSurfacePresets(deps.dashboardConfig, 'web');
  const selectedChatPreset = getPresetById(deps.dashboardConfig, selectedSession?.presetId);
  const chatMode = getPresetFamily(deps.dashboardConfig, selectedSession);
  const isDirectChatMode = chatMode === 'chat' || chatMode === 'summary';
  const isRepoToolMode = chatMode === 'plan' || chatMode === 'repo-search' || chatMode === 'repo-agent' || chatMode === 'orchestrator';
  const sessionPromptCacheStats = getSessionTelemetryStats(selectedSession);
  const lastTurnTelemetry = getLastTurnTelemetry(selectedSession);

  const runtimeHub = chatSessionsHook.runtimeHub;
  /** Read at call time: the controller no longer re-renders per runtime change, so a captured runtime would be stale. */
  function readSelectedRuntime(): ChatSessionRuntime | null {
    return selectRuntime(runtimeHub.getStore(), chatSessionsHook.selectedSessionId);
  }

  async function refreshAfterChatMessageMutation(): Promise<void> {
    deps.requestDashboardDataRefresh();
    try {
      await deps.refreshSelectedRunDetail();
    } catch (error) {
      if (chatSessionsHook.selectedSessionId) {
        chatSessionsHook.failSessionOperation(chatSessionsHook.selectedSessionId, getErrorMessage(error));
      }
    }
  }

  async function onDeleteChatMessage(messageId: string): Promise<void> {
    const response = await chatSessionsHook.deleteMessage(messageId);
    if (!response) {
      return;
    }
    await refreshAfterChatMessageMutation();
  }

  async function onDeleteChatTurn(messageIds: string[]): Promise<void> {
    const response = await chatSessionsHook.deleteMessages(messageIds);
    if (!response) {
      return;
    }
    await refreshAfterChatMessageMutation();
  }

  async function onDeleteChatMessageImage(messageId: string, imageIndex: number): Promise<void> {
    const response = await chatSessionsHook.deleteMessageImage(messageId, imageIndex);
    if (!response) {
      return;
    }
    await refreshAfterChatMessageMutation();
  }

  const tabProps: ChatTabProps = {
    sessions: chatSessionsHook.sessions,
    selectedSessionId: chatSessionsHook.selectedSessionId,
    selectedSession,
    selectedSessionLoading: chatSessionsHook.selectedSessionLoading,
    sessionPreferencesSaving: chatSessionsHook.sessionPreferencesSaving,
    runtimeHub,
    sessionPromptCacheStats,
    lastTurnTelemetry,
    webPresets,
    selectedChatPreset,
    modelPresets: deps.dashboardConfig?.Server.ModelPresets.Presets ?? [],
    chatMode,
    isDirectChatMode,
    isRepoToolMode,
    isThinkingEnabledForCurrentSession,
    webSearchEnabled: selectedSession?.webSearchEnabled === true,
    webHealth,
    webHealthPending,
    webHealthError,
    screenMessagesEnabled: selectedSession?.screenMessages === true,
    showSettings,
    onSelectSession: chatSessionsHook.selectSession,
    onToggleSettings: () => setShowSettings((prev) => !prev),
    onChangePlanRepoRoot: (value: string) => {
      const runtime = readSelectedRuntime();
      if (!chatSessionsHook.selectedSessionId || !runtime) {
        return;
      }
      chatSessionsHook.setSessionPlanInputs(chatSessionsHook.selectedSessionId, value, runtime.planMaxTurnsInput);
    },
    onChangePlanMaxTurns: (value: string) => {
      const runtime = readSelectedRuntime();
      if (!chatSessionsHook.selectedSessionId || !runtime) {
        return;
      }
      chatSessionsHook.setSessionPlanInputs(chatSessionsHook.selectedSessionId, runtime.planRepoRootInput, value);
    },
    onCreateSession: chatSessionsHook.createSession,
    onDeleteSession: chatSessionsHook.deleteSession,
    onUpdateSessionPreset: presetId => chatSessionsHook.updateSessionPreferences({ presetId }),
    onUpdateSessionModel: modelPresetOverrideId => chatSessionsHook.updateSessionPreferences({ modelPresetOverrideId }),
    onToggleThinking: thinkingEnabled => chatSessionsHook.updateSessionPreferences({ thinkingEnabled }),
    onToggleProjection: projectionEnabled => chatSessionsHook.updateSessionPreferences({ projectionEnabled }),
    onChangeProjectionStrength: projectionStrengthOverride => chatSessionsHook.updateSessionPreferences({ projectionStrengthOverride }),
    onToggleWebSearchEnabled: webSearchEnabled => chatSessionsHook.updateSessionPreferences({ webSearchEnabled }),
    onRetryWebHealth: refreshWebHealth,
    onToggleScreenMessages: screenMessages => chatSessionsHook.updateSessionPreferences({ screenMessages }),
    onSavePlanRepoRoot: () => chatSessionsHook.savePlanRepoRoot(readSelectedRuntime()?.planRepoRootInput ?? '', selectedChatPreset?.id),
    onRefreshSelectedSession: () => chatSessionsHook.refreshSelectedSession(),
    onDeleteMessage: onDeleteChatMessage,
    onMovePromptToDraft: async id => {
      if (await chatSessionsHook.movePromptToDraft(id)) await refreshAfterChatMessageMutation();
    },
    onDeleteTurn: onDeleteChatTurn,
    onDeleteMessageImage: onDeleteChatMessageImage,
    onCondense: chatSessionsHook.condense,
    onSendPlan: chatSessionsHook.sendPlan,
    onSendRepoSearch: chatSessionsHook.sendRepoSearch,
    onSendRepoAgent: chatSessionsHook.sendRepoAgent,
    onSubmitRepoAgentDecision: chatSessionsHook.submitRepoAgentDecision,
    onAnswerQuestion: chatSessionsHook.answerQuestion,
    onChangeRepoAgentApprovalMode: chatSessionsHook.setRepoAgentApprovalMode,
    onStopOperation: chatSessionsHook.stopOperation,
    onSendMessage: chatSessionsHook.sendMessage,
    onForceQueue: chatSessionsHook.forceQueue,
    onLoadQueueMessage: chatSessionsHook.loadQueueMessage,
    onEditQueueMessage: chatSessionsHook.editQueueMessage,
    onRemoveQueueMessage: chatSessionsHook.removeQueueMessage,
    onPendingImagesChange: (images: PendingImage[]) => {
      if (chatSessionsHook.selectedSessionId) {
        chatSessionsHook.setSessionImages(chatSessionsHook.selectedSessionId, images);
      }
    },
    onPendingImagesAppend: (sessionId: string, images: PendingImage[]) => {
      chatSessionsHook.appendSessionImages(sessionId, images);
    },
    onPendingImageError: (sessionId: string, message: string) => {
      chatSessionsHook.failSessionOperation(sessionId, message);
    },
    onChangeDraft: (value: string) => {
      if (chatSessionsHook.selectedSessionId) {
        chatSessionsHook.setSessionDraft(chatSessionsHook.selectedSessionId, value);
      }
    },
    onChangeSkill: (skillName: string | null) => {
      if (chatSessionsHook.selectedSessionId) {
        chatSessionsHook.setSessionSkill(chatSessionsHook.selectedSessionId, skillName);
      }
    },
  };

  return { tabProps, selectedSessionId: chatSessionsHook.selectedSessionId };
}
