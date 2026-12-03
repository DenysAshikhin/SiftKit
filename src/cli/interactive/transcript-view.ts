import { Markdown, truncateToWidth, wrapTextWithAnsi, type Component, type MarkdownTheme, type SelectListTheme } from '@earendil-works/pi-tui';
import type { ChatOperationSnapshot, ChatTranscriptMessage, PersistedChatTranscriptMessage } from '@siftkit/contracts';

function sgr(open: number, close: number): (text: string) => string {
  return (text) => `\x1b[${open}m${text}\x1b[${close}m`;
}

/** Raw SGR styling shared by every interactive view. */
export const theme = {
  bold: sgr(1, 22), dim: sgr(2, 22), italic: sgr(3, 23), underline: sgr(4, 24), strikethrough: sgr(9, 29),
  red: sgr(31, 39), green: sgr(32, 39), yellow: sgr(33, 39), cyan: sgr(36, 39),
} as const;

export const selectListTheme: SelectListTheme = {
  selectedPrefix: theme.cyan, selectedText: theme.cyan, description: theme.dim, scrollInfo: theme.dim, noMatch: theme.dim,
};

const markdownTheme: MarkdownTheme = {
  heading: theme.bold, link: theme.cyan, linkUrl: theme.dim, code: theme.yellow, codeBlock: theme.yellow,
  codeBlockBorder: theme.dim, quote: theme.italic, quoteBorder: theme.dim, hr: theme.dim, listBullet: theme.cyan,
  bold: theme.bold, italic: theme.italic, strikethrough: theme.strikethrough, underline: theme.underline,
};

export function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

type Notice = { kind: 'info' | 'error'; text: string; at: number };

function renderToolCall(message: ChatTranscriptMessage & { kind: 'assistant_tool_call' }): string {
  if (message.toolCallStatus !== 'done') return `⚙ ${message.toolCallCommand} → ${theme.yellow(message.toolCallStatus)}`;
  const exit = message.toolCallExitCode === 0 ? theme.green('exit 0') : theme.red(`exit ${message.toolCallExitCode ?? '?'}`);
  return `⚙ ${message.toolCallCommand} → ${exit} · ${formatTokens(message.outputTokensEstimate)} tok`;
}

function renderApproval(message: ChatTranscriptMessage & { kind: 'repo_agent_approval' }): string {
  if (message.approvalDecision === 'approve') return theme.green('✔ approved');
  const verdict = message.approvalDecision === 'deny' ? '✖ denied' : '✖ aborted';
  return theme.red(message.approvalReason ? `${verdict}: ${message.approvalReason}` : verdict);
}

function renderMessage(message: ChatTranscriptMessage, width: number): readonly string[] {
  switch (message.kind) {
    case 'user_text': return wrapTextWithAnsi(`${theme.bold('you')}  ${message.content}`, width);
    case 'assistant_answer': return new Markdown(message.content, 0, 0, markdownTheme).render(width);
    case 'assistant_thinking': {
      const [first = '', ...rest] = message.content.trim().split('\n');
      return [theme.dim(rest.length > 0 ? `${first}…` : first)];
    }
    case 'assistant_tool_call': return [renderToolCall(message)];
    case 'assistant_narration':
    case 'assistant_status_update': return wrapTextWithAnsi(theme.dim(message.content), width);
    case 'repo_agent_approval': return [renderApproval(message)];
    case 'compaction_summary': return [theme.dim('[condensed history]')];
    case 'memory_context':
    case 'tool_image': return [];
  }
}

/** A session's persisted messages, the live run's snapshot after them, and inline notices. */
export class TranscriptView implements Component {
  private history: PersistedChatTranscriptMessage[] = [];
  private live: ChatOperationSnapshot | null = null;
  private notices: Notice[] = [];

  setHistory(messages: PersistedChatTranscriptMessage[]): void {
    this.history = messages;
  }

  setLive(snapshot: ChatOperationSnapshot | null): void {
    this.live = snapshot;
  }

  /** Anchored after the messages shown now, so a settled run's reloaded history keeps it in place. */
  addNotice(kind: 'info' | 'error', text: string): void {
    this.notices.push({ kind, text, at: this.history.length + (this.live?.messages.length ?? 0) });
  }

  clear(): void {
    this.history = [];
    this.live = null;
    this.notices = [];
  }

  invalidate(): void {}

  render(width: number): string[] {
    const messages = [...this.history, ...(this.live?.messages ?? [])];
    const lines: string[] = [];
    for (let index = 0; index <= messages.length; index += 1) {
      for (const notice of this.notices) {
        if (Math.min(notice.at, messages.length) !== index) continue;
        lines.push(...wrapTextWithAnsi(notice.kind === 'error' ? theme.red(notice.text) : theme.cyan(notice.text), width));
      }
      const message = messages[index];
      if (message?.kind === 'user_text' && lines.length > 0) lines.push('');
      if (message) lines.push(...renderMessage(message, width));
    }
    return lines.map((line) => truncateToWidth(line, width));
  }
}
