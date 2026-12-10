import { WEB_RESEARCH_PRESET_TOOLS } from '@siftkit/contracts';

import type { SiftConfig } from '../config/types.ts';
import {
  normalizeOperationModeAllowedTools,
  resolvePresetAllowedTools,
  type PresetKind,
  type SiftPreset,
} from '../presets.ts';
import { PresetCatalog } from '../preset-catalog.ts';
import type { ChatSession } from '../state/chat-sessions.ts';
import { resolveGmailToolPolicy } from '../gmail/tool-policy.ts';
import type { GmailService } from '../gmail/service.ts';
import { readConfig } from './config-store.ts';
import type { ServerContext } from './server-types.ts';
import { GMAIL_TOOL_NAMES, INTERACTIVE_REPO_TOOL_NAMES } from '../planner-protocol/repo-search.ts';

export type ChatPresetOperation = 'chat' | 'plan' | 'repo-search' | 'repo-agent';

export type SelectedChatOperationPreset = {
  preset: SiftPreset;
  session: ChatSession;
};

function isCompatible(presetKind: PresetKind, operation: ChatPresetOperation): boolean {
  if (operation === 'chat') {
    return presetKind === 'chat' || presetKind === 'summary';
  }
  return presetKind === operation;
}

export class ChatOperationPresetSelector {
  private readonly catalog: PresetCatalog;

  constructor(presets: readonly SiftPreset[]) {
    this.catalog = PresetCatalog.fromPresets(presets);
  }

  select(session: ChatSession, operation: ChatPresetOperation): SelectedChatOperationPreset {
    if (!session.presetId) {
      throw new Error('Chat session presetId is required.');
    }
    const selected = this.catalog.requireById(session.presetId);
    if (isCompatible(selected.presetKind, operation)) {
      return {
        preset: selected,
        session: {
          ...session,
          mode: this.catalog.deriveChatSessionMode(selected.id),
        },
      };
    }
    const preset = this.catalog.requireKind(operation, [operation]);
    return {
      preset,
      session: {
        ...session,
        presetId: preset.id,
        mode: this.catalog.deriveChatSessionMode(preset.id),
      },
    };
  }
}

export type ChatRunToolSurface =
  | { operation: 'repo-agent' }
  | { operation: 'chat'; webEnabled: boolean; gmailEnabled: boolean }
  | { operation: 'plan' | 'repo-search'; config: SiftConfig; preset: SiftPreset };

/**
 * The mail half of one chat surface, as the surface sees it: whether the mail tools are OFFERED, and the
 * mailboxes its tool descriptions may name. `gmailAccounts` is exactly what the run's own policy derives
 * from its `GmailTools` (`src/gmail/tool-policy.ts`), so a prompt preview lists and names what the next
 * run will really carry. A surface with no mail at all is `NO_CHAT_GMAIL`.
 */
export type ChatGmailSurface = {
  gmailEnabled: boolean;
  gmailAccounts: readonly string[] | undefined;
};

export const NO_CHAT_GMAIL: ChatGmailSurface = { gmailEnabled: false, gmailAccounts: undefined };

/**
 * The mail capability one chat request has. The view is the service as this request's live config sees it
 * — the same per-request `withConfig` view the Gmail routes take (`routes/gmail.ts`), over the SAME sealed
 * store and access-token cache — and the offer is that view plus the switch belonging to chat alone:
 * `Gmail.AllowInChat`, which the capability itself knows nothing about. Both answers come from the one
 * config read here, so a run and its prompt preview cannot disagree about which mailboxes exist.
 */
export function chatGmailFor(ctx: ServerContext): { view: GmailService; surface: ChatGmailSurface } {
  const config = readConfig(ctx.configPath);
  const view = ctx.gmail.withConfig(config.Gmail, config.Assistant.PrivateMode.Active);
  return {
    view,
    surface: {
      gmailEnabled: config.Gmail.AllowInChat && view.offersTools(),
      gmailAccounts: resolveGmailToolPolicy(view),
    },
  };
}

/**
 * The tools each web chat launch path offers; the runs and the prompt preview all read it here.
 * A plan/repo-search surface always lists the web tools; the web tool policy decides whether they are offered.
 */
export function resolveChatRunAllowedTools(surface: ChatRunToolSurface): string[] {
  if (surface.operation === 'repo-agent') return [...INTERACTIVE_REPO_TOOL_NAMES];
  if (surface.operation === 'chat') {
    // Plain chat owns no tool list of its own: the web tools come from the session's toggle, the mail
    // tools from the surface's mail capability, and everything else stays out — no shell, no preset
    // surgery, and no approval card, which is what makes a mail question answerable in a chat.
    return [
      ...(surface.webEnabled ? WEB_RESEARCH_PRESET_TOOLS : []),
      ...(surface.gmailEnabled ? GMAIL_TOOL_NAMES : []),
    ];
  }
  const allowedTools = resolvePresetAllowedTools(
    surface.preset,
    normalizeOperationModeAllowedTools(surface.config.OperationModeAllowedTools),
  );
  return [...new Set([...allowedTools, ...WEB_RESEARCH_PRESET_TOOLS])];
}
