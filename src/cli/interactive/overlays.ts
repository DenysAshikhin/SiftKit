import { basename, join } from 'node:path';

import {
  Box, Container, getKeybindings, Input, SelectList, SettingsList, Text, type OverlayHandle, type SettingsListTheme, type TUI,
} from '@earendil-works/pi-tui';
import type { ChatQuestionReply, DurableChatApproval, DurableChatQuestion, RepoAgentDecision } from '@siftkit/contracts';

import { parentFolder, subdirectories, UnlistablePathErrorSchema } from './directories.ts';
import { selectListTheme, theme } from './transcript-view.ts';

const MAX_VISIBLE = 10;
const PAYLOAD_PREVIEW_LINES = 12;
/** The decide contract needs a deny reason; a blank or Esc denial sends this one. */
const DEFAULT_DENY_REASON = 'Denied by the user.';
const APPROVAL_CHOICES = ['Approve', 'Deny', 'Abort'] as const;
const WRITE_REPLY = 'Write a reply…';
/** What `result()` resolves to when the app closes an overlay the user never answered. */
export const DISMISSED = Symbol('dismissed');
const settingsListTheme: SettingsListTheme = {
  label: (text, selected) => selected ? theme.cyan(text) : text,
  value: (text, selected) => selected ? theme.cyan(text) : theme.dim(text),
  description: theme.dim, cursor: '› ', hint: theme.dim,
};

/** The choice a list index names; each list mirrors its choices, so a miss is a bug. */
function choiceAt<C>(choices: readonly C[], index: number): C {
  const choice = choices[index];
  if (choice === undefined) throw new Error(`No choice at index ${index}.`);
  return choice;
}

/** A focused overlay: a header over a SelectList; it settles once, hiding itself. */
abstract class Overlay<T> extends Box {
  protected readonly header: Text;
  protected list: SelectList;
  protected control: SelectList | Input;
  /** Holds `control`, so swapping it keeps its place among the children. */
  private readonly slot = new Container();
  private readonly settled: Promise<T | typeof DISMISSED>;
  private resolve: (value: T | typeof DISMISSED) => void = () => {};
  private readonly handle: OverlayHandle;

  constructor(tui: TUI, header: string, labels: readonly string[]) {
    super(1, 0);
    this.settled = new Promise((resolve) => { this.resolve = resolve; });
    this.header = new Text(header);
    this.list = this.createList(labels);
    this.control = this.list;
    this.slot.addChild(this.list);
    this.addChild(this.header);
    this.addChild(this.slot);
    this.handle = tui.showOverlay(this, { width: '80%' });
  }

  private createList(labels: readonly string[]): SelectList {
    const items = labels.map((label) => ({ value: label, label }));
    const list = new SelectList(items, MAX_VISIBLE, selectListTheme);
    // SelectList hands back the item objects it was given, so identity yields the index.
    list.onSelect = (item) => this.picked(items.indexOf(item));
    list.onCancel = () => this.cancelled();
    return list;
  }

  protected show(control: SelectList | Input): void {
    this.slot.clear();
    this.slot.addChild(control);
    this.control = control;
  }

  /** New choices in place of the current ones, e.g. another directory's entries. */
  protected replaceList(labels: readonly string[]): void {
    this.list = this.createList(labels);
    this.show(this.list);
  }

  result(): Promise<T | typeof DISMISSED> {
    return this.settled;
  }

  /** Closes without an answer, e.g. once the run no longer waits on it. */
  dismiss(): void {
    this.settle(DISMISSED);
  }

  handleInput(data: string): void {
    this.control.handleInput(data);
  }

  protected abstract picked(index: number): void;
  protected abstract cancelled(): void;

  protected settle(value: T | typeof DISMISSED): void {
    this.handle.hide();
    this.resolve(value);
  }
}

/** An overlay whose list can give way to a one-line reply; Esc in the reply goes back to the list. */
abstract class ReplyOverlay<T> extends Overlay<T> {
  protected prompt(label: string): void {
    const input = new Input({ prompt: label });
    input.focused = true;
    input.onSubmit = (text) => this.written(text.trim());
    input.onEscape = () => this.show(this.list);
    this.show(input);
  }

  protected abstract written(text: string): void;
}

function approvalHeader(approval: DurableChatApproval): string {
  const lines = [theme.bold(`Approve ${approval.toolName}?`), approval.command];
  const payload = approval.reviewPayload?.split('\n') ?? [];
  if (payload.length > 0) lines.push(theme.dim(payload.slice(0, PAYLOAD_PREVIEW_LINES).join('\n')));
  if (payload.length > PAYLOAD_PREVIEW_LINES) lines.push(theme.dim('…'));
  return lines.join('\n');
}

function deny(reason: string): RepoAgentDecision {
  return { decision: 'deny', reason: reason === '' ? DEFAULT_DENY_REASON : reason };
}

/** Approve / Deny / Abort a pending repo-agent action; Deny asks for an optional reason, Esc on the list denies. */
export class ApprovalOverlay extends ReplyOverlay<RepoAgentDecision> {
  constructor(tui: TUI, approval: DurableChatApproval) {
    super(tui, approvalHeader(approval), APPROVAL_CHOICES);
  }

  protected picked(index: number): void {
    if (index === 0) this.settle({ decision: 'approve' });
    else if (index === 1) this.prompt('Reason (optional): ');
    else this.settle({ decision: 'abort' });
  }

  protected cancelled(): void {
    this.settle(deny(''));
  }

  protected written(text: string): void {
    this.settle(deny(text));
  }
}

/** A question's choices plus a free reply; resolves null when the user aborts with Esc on the list. */
export class QuestionOverlay extends ReplyOverlay<ChatQuestionReply | null> {
  private readonly choices: number;

  constructor(tui: TUI, question: DurableChatQuestion) {
    super(tui, theme.bold(question.question), [...question.choices, WRITE_REPLY]);
    this.choices = question.choices.length;
  }

  protected picked(index: number): void {
    if (index < this.choices) this.settle({ choiceIndex: index, note: '' });
    else this.prompt('Reply: ');
  }

  protected cancelled(): void {
    this.settle(null);
  }

  /** An empty reply is not an answer, so it keeps the input open. */
  protected written(text: string): void {
    if (text !== '') this.settle({ choiceIndex: null, note: text });
  }
}

export type PickerItem<T> = { label: string; value: T };

/** Picks one labelled value; resolves null on Esc. */
export class PickerOverlay<T> extends Overlay<T | null> {
  private readonly items: readonly PickerItem<T>[];

  constructor(tui: TUI, title: string, items: readonly PickerItem<T>[]) {
    super(tui, theme.bold(title), items.map((item) => item.label));
    this.items = items;
  }

  protected picked(index: number): void {
    this.settle(choiceAt(this.items, index).value);
  }

  protected cancelled(): void {
    this.settle(null);
  }
}

const USE_FOLDER = '✓ Use this folder';
const PARENT_FOLDER = '../';
const LIST_KEYS = ['tui.select.up', 'tui.select.down', 'tui.select.pageUp', 'tui.select.pageDown', 'tui.select.confirm', 'tui.select.cancel'] as const;

type FolderChoice = { label: string; folder: string };

/** Use `dir`, go to its parent unless it is a root, or open a subfolder. */
function folderChoices(dir: string): FolderChoice[] {
  const parent = parentFolder(dir);
  return [
    { label: USE_FOLDER, folder: dir },
    ...parent === null ? [] : [{ label: PARENT_FOLDER, folder: parent }],
    ...subdirectories(dir).map((name) => ({ label: `${name}/`, folder: join(dir, name) })),
  ];
}

function folderHeader(dir: string, problem?: string): string {
  return [theme.bold('Change directory'), theme.dim(dir), ...problem === undefined ? [] : [theme.red(problem)]].join('\n');
}

/**
 * Browses folders from `start`: typing filters the list, Enter opens a folder or uses the current one, Backspace on an
 * empty filter goes up; Esc clears the filter, else goes back to the previous folder, else closes. Resolves the folder or null.
 */
export class DirectoryOverlay extends Overlay<string | null> {
  private readonly filter = new Input({ prompt: 'Filter: ' });
  /** The folders opened before the current one, for Esc to go back through. */
  private readonly previous: string[] = [];
  private dir: string;
  private choices: FolderChoice[];

  constructor(tui: TUI, start: string) {
    const choices = folderChoices(start);
    super(tui, folderHeader(start), choices.map((choice) => choice.label));
    this.dir = start;
    this.choices = choices;
    this.filter.focused = true;
    this.addChild(this.filter);
  }

  override handleInput(data: string): void {
    const keys = getKeybindings();
    const filter = this.filter.getValue();
    if (keys.matches(data, 'tui.select.cancel') && filter !== '') this.setFilter('');
    else if (keys.matches(data, 'tui.select.cancel') && this.previous.length > 0) this.goBack();
    else if (keys.matches(data, 'tui.editor.deleteCharBackward') && filter === '') this.goUp();
    else if (LIST_KEYS.some((key) => keys.matches(data, key))) this.list.handleInput(data);
    else {
      this.filter.handleInput(data);
      this.list.setFilter(this.filter.getValue());
    }
  }

  protected picked(index: number): void {
    const { folder } = choiceAt(this.choices, index);
    if (folder === this.dir) this.settle(folder);
    else this.navigate(folder);
  }

  protected cancelled(): void {
    this.settle(null);
  }

  private goUp(): void {
    const parent = parentFolder(this.dir);
    if (parent !== null) this.navigate(parent);
  }

  private goBack(): void {
    const folder = this.previous.pop();
    if (folder !== undefined) this.open(folder);
  }

  /** Opens `dir`, remembering the folder it leaves for Esc. */
  private navigate(dir: string): void {
    const left = this.dir;
    if (this.open(dir)) this.previous.push(left);
  }

  /** Shows `dir`'s choices; a folder that cannot be listed keeps the current one open, says why and returns false. */
  private open(dir: string): boolean {
    let choices: FolderChoice[];
    try {
      choices = folderChoices(dir);
    } catch (error) {
      const unlistable = UnlistablePathErrorSchema.safeParse(error);
      if (!unlistable.success) throw error;
      this.header.setText(folderHeader(this.dir, `Cannot open ${basename(dir)}: ${unlistable.data.code}`));
      return false;
    }
    this.dir = dir;
    this.choices = choices;
    this.header.setText(folderHeader(dir));
    this.replaceList(choices.map((choice) => choice.label));
    this.setFilter('');
    return true;
  }

  private setFilter(value: string): void {
    this.filter.setValue(value);
    this.list.setFilter(value);
  }
}

/** What a settings change leaves in effect; null reverts the item to its last applied value. */
export type ApplySetting = (id: string, value: string) => Promise<string | null>;
export type SettingEntry = { id: string; label: string; currentValue: string; choices: readonly PickerItem<string>[]; description?: string };

/** A setting's values with the current one selected; picking the current value changes nothing, Esc goes back. */
function choiceList(choices: readonly PickerItem<string>[], current: string, done: (value?: string) => void): SelectList {
  const items = choices.map((choice) => ({ value: choice.value, label: choice.label }));
  const list = new SelectList(items, MAX_VISIBLE, selectListTheme);
  list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === current)));
  list.onSelect = (item) => done(item.value === current ? undefined : item.value);
  list.onCancel = () => done();
  return list;
}

/** pi-tui's SettingsList in an overlay: Enter opens a setting's values, Esc goes back one level, then closes. */
export class SettingsOverlay extends Box {
  private readonly tui: TUI;
  private readonly list: SettingsList;
  private readonly apply: ApplySetting;
  /** The last value each item applied, to revert a failed change to. */
  private readonly applied: Map<string, string>;
  private readonly handle: OverlayHandle;

  constructor(tui: TUI, settings: readonly SettingEntry[], apply: ApplySetting) {
    super(1, 0);
    this.tui = tui;
    this.apply = apply;
    this.applied = new Map(settings.map((setting) => [setting.id, setting.currentValue]));
    const items = settings.map(({ choices, ...setting }) => ({ ...setting, submenu: (current: string, done: (value?: string) => void) => choiceList(choices, current, done) }));
    this.list = new SettingsList(items, MAX_VISIBLE, settingsListTheme, (id, value) => void this.change(id, value), () => this.handle.hide());
    this.addChild(new Text(theme.bold('Settings')));
    this.addChild(this.list);
    this.handle = tui.showOverlay(this, { width: '80%' });
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }

  private async change(id: string, value: string): Promise<void> {
    const applied = await this.apply(id, value) ?? this.applied.get(id) ?? value;
    this.applied.set(id, applied);
    this.list.updateValue(id, applied);
    this.tui.requestRender();
  }
}
