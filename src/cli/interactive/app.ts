import { spawn } from 'node:child_process';

import { Container, Editor, Loader, matchesKey, Text, TuiMainScreen, type Terminal, type TuiInputListenerResult } from '@earendil-works/pi-tui';
import { ReasoningEffortSchema, type ApprovalMode, type ChatProjectionDelivery, type ChatSessionResponse } from '@siftkit/contracts';

import { getLastTurnTelemetry, getSessionTelemetryStats } from '../../lib/chat-telemetry.ts';
import { getErrorMessage } from '../../lib/errors.ts';
import { FooterView } from './footer-view.ts';
import { resolveDirectory } from './directories.ts';
import { DirectoryOverlay, DISMISSED, PickerOverlay, SettingsOverlay } from './overlays.ts';
import { PromptOverlays } from './prompt-overlays.ts';
import { PACKAGE_ROOT, type ServerOwnership } from './server-launcher.ts';
import { ChatSessionBusyError, modeForSession, presetIdForMode, type InteractiveMode, type SessionClient } from './session-client.ts';
import {
  dashboardOpener, dashboardUrl, modelItems, parseApprovalArgs, parseSettingChange, parseSkillArgs, parseSlashCommand, resumeItems,
  settingsItems, slashCommandAutocomplete, slashCommandHelp, statusText, type SettingChange, type SlashCommandName,
} from './slash-commands.ts';
import { selectListTheme, theme, TranscriptView } from './transcript-view.ts';

/** CLI sessions think at this level whatever their model preset says; `/settings` changes it per session. */
export const CLI_REASONING_EFFORT = ReasoningEffortSchema.enum.xhigh;
const EXIT_CONFIRM_MS = 1_000;
const RUN_SAFE_COMMANDS: ReadonlySet<SlashCommandName> = new Set(['settings', 'approval', 'status', 'dashboard', 'stop', 'help', 'quit']);
const STOP_KEYS = 'Esc or Ctrl-C';
const RUN_ACTIVE = `A run is active — wait or press ${STOP_KEYS} to stop.`;
const BUSY_NOTICE = 'This session is busy in another client — following its run…';

export type InteractiveAppOptions = {
  terminal: Terminal; client: SessionClient; cwd: string;
  ownership: ServerOwnership; logPath: string | null; session: ChatSessionResponse;
  /** Shown under the session's history when the app opens. */
  notice?: string;
  /** Attach to the session's running operation when the app opens, as `-c` does. */
  followActiveRun?: boolean;
};

/** The interactive session: header, transcript, run loader, editor and footer over one chat session. */
export class InteractiveApp {
  private readonly tui: TuiMainScreen;
  private readonly client: SessionClient;
  /** Changed only by `/cd`, which also starts a new session there. */
  private cwd: string;
  private readonly ownership: ServerOwnership;
  private readonly logPath: string | null;
  private readonly followActiveRun: boolean;
  private readonly header = new Text();
  private readonly transcript = new TranscriptView();
  private readonly loaderSlot = new Container();
  private readonly editor: Editor;
  private readonly footer = new FooterView();
  private readonly prompts: PromptOverlays;
  private readonly abort = new AbortController();
  private readonly exited: Promise<void>;
  private resolveExit: () => void = () => {};
  private session: ChatSessionResponse;
  private approval: ApprovalMode = 'auto';
  private maxTurns: number | undefined;
  /** Present exactly while a run is active. */
  private loader: Loader | null = null;
  private serverDown = false;
  /** Set when `/delete` removed the session but no replacement could be created. */
  private sessionDeleted = false;
  private lastCtrlC = 0;

  constructor(options: InteractiveAppOptions) {
    this.client = options.client;
    this.cwd = options.cwd;
    this.ownership = options.ownership;
    this.logPath = options.logPath;
    this.followActiveRun = options.followActiveRun === true;
    this.session = options.session;
    this.tui = new TuiMainScreen(options.terminal);
    this.prompts = new PromptOverlays(this.tui, this.client, this.transcript);
    this.editor = new Editor(this.tui, { borderColor: theme.dim, selectList: selectListTheme });
    this.editor.onSubmit = (text) => this.submit(text);
    for (const child of [this.header, this.transcript, this.loaderSlot, this.editor, this.footer]) this.tui.addChild(child);
    this.tui.setFocus(this.editor);
    this.tui.addInputListener((data) => this.handleKey(data));
    this.editor.setAutocompleteProvider(slashCommandAutocomplete(this.cwd, this.client));
    this.applySession(options.session);
    if (options.notice !== undefined) this.transcript.addNotice('info', options.notice);
    this.exited = new Promise((resolve) => { this.resolveExit = resolve; });
  }

  /** Resolves when the user exits; the TUI is stopped by then. */
  run(): Promise<void> {
    this.tui.start();
    if (this.followActiveRun) void this.followRunning();
    return this.exited;
  }

  /** True once any exit trigger ran, so the next exit signal escalates. */
  get quitting(): boolean {
    return this.abort.signal.aborted;
  }

  /** Idempotent: signal wiring may call it again after /quit or a key. */
  quit(): void {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    // A closing console can make terminal teardown throw; run() must still resolve so the server is stopped.
    try {
      this.loader?.stop();
      this.tui.stop();
    } finally {
      this.resolveExit();
    }
  }

  serverExited(code: number | null): void {
    this.serverDown = true;
    this.notice('error', `SiftKit server exited (code ${code ?? 'none'}).${this.logPath === null ? '' : ` Log: ${this.logPath}`}`);
  }

  /** The mode follows the session's preset, so a preset update is the mode switch. */
  private get mode(): InteractiveMode {
    return modeForSession(this.session.session);
  }

  /** An open overlay owns every key, Esc and Ctrl-C included; an open autocomplete menu owns Esc. */
  private handleKey(data: string): TuiInputListenerResult {
    if (this.tui.hasOverlay()) return undefined;
    if (matchesKey(data, 'escape') && this.loader !== null && !this.editor.isShowingAutocomplete()) {
      void this.stopRun();
    } else if (matchesKey(data, 'ctrl+c')) {
      this.interrupt();
    } else if (matchesKey(data, 'ctrl+d') && this.editor.getText() === '') {
      this.quit();
    } else {
      return undefined;
    }
    return { consume: true };
  }

  /** Clears a non-empty editor, else stops an active run (both restart the exit window); else a second press within a second exits. */
  private interrupt(): void {
    if (this.editor.getText() !== '') {
      this.lastCtrlC = 0;
      this.editor.setText('');
      this.tui.requestRender();
    } else if (this.loader !== null) {
      this.lastCtrlC = 0;
      void this.stopRun();
    } else if (Date.now() - this.lastCtrlC <= EXIT_CONFIRM_MS) {
      this.quit();
    } else {
      this.lastCtrlC = Date.now();
      this.notice('info', 'Press Ctrl-C again to exit');
    }
  }

  private submit(text: string): void {
    if (text.startsWith('/')) this.runCommand(text);
    else if (text !== '') this.send(text);
  }

  /** A refused send goes back to the editor; an accepted one joins its history, a skill send as its `/skill` line. */
  private send(content: string, skill?: string): void {
    const line = skill === undefined ? content : `/skill ${skill} ${content}`;
    if (this.loader !== null) {
      this.editor.setText(line);
      this.notice('info', RUN_ACTIVE);
    } else if (this.serverDown || this.sessionDeleted) {
      this.editor.setText(line);
      this.notice('error', this.serverDown ? 'The SiftKit server is not running.' : 'This session was deleted — run /new or /resume.');
    } else {
      this.editor.addToHistory(line);
      void this.runTurn(content, skill);
    }
  }

  /** Only run-safe commands work during a run, so a session switch never strands its stream. */
  private runCommand(text: string): void {
    const command = parseSlashCommand(text);
    if (command.name === null) {
      this.notice('error', `Unknown command ${command.raw.split(/\s/u)[0] ?? ''}. Type /help.`);
    } else if (this.loader !== null && !RUN_SAFE_COMMANDS.has(command.name)) {
      this.notice('info', RUN_ACTIVE);
    } else {
      void this.execute(command.name, command.args);
    }
  }

  private async execute(name: SlashCommandName, args: string): Promise<void> {
    const id = this.session.session.id;
    try {
      switch (name) {
        case 'agent': case 'chat': case 'plan': case 'search':
          this.applySession(await this.client.updateSession(id, { presetId: presetIdForMode(name) }));
          this.notice('info', `Mode: ${this.mode}`);
          break;
        case 'new': await this.newSession(); break;
        case 'cd': await this.changeDirectory(args); break;
        case 'resume': await this.resumePicked(args === 'all'); break;
        case 'rename':
          if (args === '') this.notice('error', 'Usage: /rename <title>');
          else this.applySession(await this.client.updateSession(id, { title: args }));
          break;
        case 'delete': await this.deleteSession(); break;
        case 'condense': this.applySession(await this.client.condense(id)); break;
        case 'settings': await this.openSettings(); break;
        case 'approval': {
          const approval = parseApprovalArgs(args);
          if (approval === null) this.notice('error', 'Usage: /approval interactive|auto|off');
          else await this.setApproval(approval);
          break;
        }
        case 'model': await this.pickModel(); break;
        case 'skill': {
          const skill = parseSkillArgs(args);
          if (skill === null) this.notice('error', 'Usage: /skill <name> <prompt>');
          else this.send(skill.prompt, skill.skill);
          break;
        }
        case 'status': this.notice('info', statusText(this.ownership, this.logPath, await this.client.readStatus())); break;
        case 'dashboard': this.openDashboard(); break;
        case 'stop': await this.stopRun(); break;
        case 'help': this.notice('info', slashCommandHelp()); break;
        case 'quit': this.quit(); return;
        default: {
          const unhandled: never = name;
          throw new Error(`Unhandled command /${String(unhandled)}`);
        }
      }
    } catch (error) {
      this.notice('error', getErrorMessage(error));
    }
    this.tui.requestRender();
  }

  /** A new session in `root`, which becomes the working directory; `/cd` passes its target. */
  private async newSession(root = this.cwd): Promise<void> {
    const created = await this.client.createSession(root, this.mode, CLI_REASONING_EFFORT);
    this.cwd = root;
    this.editor.setAutocompleteProvider(slashCommandAutocomplete(root, this.client));
    this.transcript.clear();
    this.applySession(created);
  }

  /** Without a path the user browses to one; the previous session stays resumable from its own directory. */
  private async changeDirectory(args: string): Promise<void> {
    const target = args === '' ? await new DirectoryOverlay(this.tui, this.cwd).result() : resolveDirectory(this.cwd, args);
    if (target !== null && target !== DISMISSED) await this.newSession(target);
  }

  private async resumePicked(all: boolean): Promise<void> {
    const items = resumeItems(await this.client.listSessions(), this.session.session.id, this.cwd, all);
    // A run may have started while the sessions were listed; switching away would strand its stream.
    if (this.loader !== null) {
      this.notice('info', RUN_ACTIVE);
      return;
    }
    if (items.length === 0) {
      this.notice('info', 'No other sessions to resume.');
      return;
    }
    const id = await new PickerOverlay(this.tui, 'Resume session', items).result();
    if (id === null || id === DISMISSED) return;
    this.transcript.clear();
    const resumed = await this.client.getSession(id);
    this.applySession(resumed);
    await this.followRunning();
    this.notice('info', `Resumed "${resumed.session.title}".`);
  }

  /** A failed replacement leaves no usable session, so sends are refused until `/new` or `/resume`. */
  private async deleteSession(): Promise<void> {
    const choices = [{ label: 'Yes', value: true }, { label: 'No', value: false }];
    const confirmed = await new PickerOverlay(this.tui, `Delete "${this.session.session.title}"?`, choices).result();
    if (confirmed !== true) return;
    await this.client.deleteSession(this.session.session.id);
    this.sessionDeleted = true;
    try {
      await this.newSession();
    } catch (error) {
      this.notice('error', `Session deleted, but a new one could not be created: ${getErrorMessage(error)}. Run /new to start one.`);
    }
  }

  private async openSettings(): Promise<void> {
    const presets = await this.client.listModelPresets();
    const state = { approval: this.approval, maxTurns: this.maxTurns, session: this.session.session };
    new SettingsOverlay(this.tui, settingsItems(state, presets), (id, value) => this.changeSetting(id, value));
  }

  /** A failure is reported and resolves null, so the overlay reverts the item. */
  private async changeSetting(id: string, value: string): Promise<string | null> {
    try {
      await this.applySetting(parseSettingChange(id, value));
      return value;
    } catch (error) {
      this.notice('error', getErrorMessage(error));
      return null;
    }
  }

  private async pickModel(): Promise<void> {
    const value = await new PickerOverlay(this.tui, 'Model preset', modelItems(await this.client.listModelPresets())).result();
    if (value !== null && value !== DISMISSED) await this.applySetting(parseSettingChange('model', value));
  }

  /** A settings update changes no messages, so its reply never replaces a streaming run's transcript. */
  private async applySetting(change: SettingChange): Promise<void> {
    if (change.kind === 'approval') await this.setApproval(change.approval);
    else if (change.kind === 'maxTurns') this.maxTurns = change.maxTurns;
    else this.session = await this.client.updateSession(this.session.session.id, change.update);
    this.updateFooter();
  }

  /** The approval-mode endpoint needs an active agent run; otherwise the mode rides on the next agent request. */
  private async setApproval(approval: ApprovalMode): Promise<void> {
    if (this.loader !== null && this.mode === 'agent') await this.client.setApprovalMode(this.session.session.id, approval);
    this.approval = approval;
    this.updateFooter();
  }

  /** Prints the URL, then opens it; a missing opener is reported rather than crashing. */
  private openDashboard(): void {
    const url = dashboardUrl(PACKAGE_ROOT, process.env);
    this.notice('info', `Dashboard: ${url}`);
    const { command, args, windowsVerbatimArguments } = dashboardOpener(process.platform, url);
    const opener = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments });
    opener.once('error', (error) => this.notice('error', `Could not open the dashboard: ${error.message}`));
    opener.unref();
  }

  private async runTurn(content: string, skill?: string): Promise<void> {
    const request = { mode: this.mode, content, skill, approval: this.approval, maxTurns: this.maxTurns, repoRoot: this.cwd };
    this.setRunning(true);
    await this.track(this.follow(this.client.send(this.session.session.id, request, this.abort.signal)));
  }

  /** Reports a failed stream; when it ends, prompts it left open are dismissed and the loader stops. */
  private async track(operation: Promise<void>): Promise<void> {
    try {
      await operation;
    } catch (error) {
      if (!this.abort.signal.aborted) this.notice('error', getErrorMessage(error));
    } finally {
      this.prompts.dismissAll();
      this.setRunning(false);
    }
  }

  /** An idle session (404) ends at once without the loader; a live run streams to its terminal. */
  private followRunning(): Promise<void> {
    return this.track(this.follow(this.client.attach(this.session.session.id, this.abort.signal)));
  }

  /**
   * A network drop (fetch surfaces it as a `TypeError`) reattaches once, and a busy session follows the other client's run.
   * Other HTTP errors, parser errors and a second drop are final.
   */
  private async follow(deliveries: AsyncGenerator<ChatProjectionDelivery>): Promise<void> {
    try {
      await this.consume(deliveries);
    } catch (error) {
      if (this.abort.signal.aborted || !(error instanceof ChatSessionBusyError || error instanceof TypeError)) throw error;
      this.notice('info', error instanceof ChatSessionBusyError ? BUSY_NOTICE : 'Connection lost — reattaching…');
      // An idle session (404) or a stream ending without its terminal still leaves a stale live view.
      if (!await this.consume(this.client.attach(this.session.session.id, this.abort.signal))) await this.refresh();
    }
  }

  /** Resolves whether the run's terminal delivery arrived; the first delivery turns the loader on. */
  private async consume(deliveries: AsyncGenerator<ChatProjectionDelivery>): Promise<boolean> {
    let settled = false;
    for await (const delivery of deliveries) {
      if (this.loader === null) this.setRunning(true);
      if (delivery.kind === 'view') {
        this.transcript.setLive(delivery.snapshot);
        this.prompts.open(delivery.snapshot, this.session.session.id);
      } else if (delivery.kind === 'failure') {
        this.transcript.addNotice('error', delivery.failure.error);
      } else {
        await this.refresh();
        const cause = delivery.terminal.terminalCause;
        if (cause !== 'completed') this.transcript.addNotice('info', `Run ended: ${cause}`);
        settled = true;
      }
      this.tui.requestRender();
    }
    return settled;
  }

  /** The caller renders: `consume` after each delivery, `track` when the loader stops. */
  private async refresh(): Promise<void> {
    this.applySession(await this.client.getSession(this.session.session.id));
    this.transcript.setLive(null);
  }

  private async stopRun(): Promise<void> {
    try {
      await this.client.stopActive(this.session.session.id);
    } catch (error) {
      this.notice('error', getErrorMessage(error));
    }
  }

  private setRunning(active: boolean): void {
    this.loader?.stop();
    this.loaderSlot.clear();
    this.loader = active ? new Loader(this.tui, theme.cyan, theme.dim, `Working… (${STOP_KEYS} to stop)`) : null;
    if (this.loader !== null) this.loaderSlot.addChild(this.loader);
    this.tui.requestRender();
  }

  private applySession(response: ChatSessionResponse): void {
    this.session = response;
    this.sessionDeleted = false;
    this.header.setText(theme.bold(`SiftKit · ${response.session.title} · ${this.cwd}`));
    this.transcript.setHistory(response.session.messages);
    this.updateFooter();
  }

  /** Speeds are the last measured turn's; the cache hit rate covers the whole session. */
  private updateFooter(): void {
    const { session, contextUsage } = this.session;
    const { promptTokensPerSecond, generationTokensPerSecond } = getLastTurnTelemetry(session);
    this.footer.set({ mode: this.mode, approval: this.approval, model: session.model,
      thinkingEnabled: session.thinkingEnabled !== false, reasoningEffort: session.reasoningEffort,
      usedTokens: contextUsage.totalUsedTokens, windowTokens: contextUsage.contextWindowTokens,
      promptTokensPerSecond, generationTokensPerSecond, cacheHitRate: getSessionTelemetryStats(session).cacheHitRate,
      cwd: this.cwd, ownership: this.ownership });
  }

  private notice(kind: 'info' | 'error', text: string): void {
    this.transcript.addNotice(kind, text);
    this.tui.requestRender();
  }
}
