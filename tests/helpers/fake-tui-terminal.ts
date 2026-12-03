import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

import type { Terminal } from '@earendil-works/pi-tui';

const POLL_MS = 10;

/** The sequences a terminal sends for the keys the interactive tests press. */
export const KEYS = {
  up: '\x1b[A', down: '\x1b[B', escape: '\x1b', enter: '\r', tab: '\t', space: ' ', backspace: '\x7f', ctrlC: '\x03', ctrlD: '\x04',
} as const;

/** A 100x40 pi-tui terminal that records every write and injects keys into the started TUI. */
export class FakeTuiTerminal implements Terminal {
  readonly columns = 100;
  readonly rows = 40;
  readonly kittyProtocolActive = false;
  private onInput: ((data: string) => void) | null = null;
  private output = '';
  private everStarted = false;

  /** Whether a TUI ever started on this terminal. */
  get started(): boolean {
    return this.everStarted;
  }

  start(onInput: (data: string) => void): void {
    this.onInput = onInput;
    this.everStarted = true;
  }

  stop(): void {
    this.onInput = null;
  }

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.output += data;
  }

  /** Feeds each character as its own key, as a typing user would. */
  type(text: string): void {
    for (const char of text) this.press(char);
  }

  press(sequence: string): void {
    if (this.onInput === null) throw new Error('The fake terminal has not been started.');
    this.onInput(sequence);
  }

  text(): string {
    return stripVTControlCharacters(this.output);
  }

  /** `from` is an earlier `text().length`, to wait for output written after it. */
  async waitFor(substring: string, from = 0, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.text().slice(from).includes(substring)) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for "${substring}" in the terminal output.`);
      await delay(POLL_MS);
    }
  }

  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
}
