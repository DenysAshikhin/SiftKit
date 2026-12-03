import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { TuiMainScreen } from '@earendil-works/pi-tui';
import { DurableChatApprovalSchema, DurableChatQuestionSchema } from '@siftkit/contracts';

import { ApprovalOverlay, DirectoryOverlay, DISMISSED, PickerOverlay, QuestionOverlay, SettingsOverlay } from '../src/cli/interactive/overlays.ts';
import { FakeTuiTerminal, KEYS } from './helpers/fake-tui-terminal.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

const TIMES = { requestedAtUtc: '2026-12-02T00:00:00.000Z', expiresAtUtc: '2026-12-02T01:00:00.000Z', outcome: null, decidedAtUtc: null };
const QUESTION = DurableChatQuestionSchema.parse({ questionId: '7d1f6c2e-0000-4000-8000-000000000001', toolCallId: 'call-q',
  question: 'Which file?', choices: ['a.ts', 'b.ts'], actionable: true, ...TIMES });
const APPROVAL = DurableChatApprovalSchema.parse({ runId: '7d1f6c2e-0000-4000-8000-000000000002',
  approvalId: '7d1f6c2e-0000-4000-8000-000000000003', toolName: 'write', command: 'write note.txt', reviewPayload: 'note body',
  toolCallId: 'call-a', mode: 'interactive', actionable: true, ...TIMES });

function openScreen(t: TestContext) {
  const terminal = new FakeTuiTerminal();
  const tui = new TuiMainScreen(terminal);
  tui.start();
  t.after(() => tui.stop());
  return { terminal, tui };
}

/** The overlay's result, or 'pending' while it is still open. */
async function settled<T>(result: Promise<T>): Promise<T | 'pending'> {
  return await Promise.race([result, delay(50, 'pending' as const)]);
}

test('question overlay resolves a picked choice, a written reply, keeps an empty reply open, backs out of the reply on Esc, and Esc aborts', async (t) => {
  const { terminal, tui } = openScreen(t);

  const picked = new QuestionOverlay(tui, QUESTION);
  await terminal.waitFor('Which file?');
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  assert.deepEqual(await picked.result(), { choiceIndex: 1, note: '' });
  assert.equal(tui.hasOverlay(), false);

  const written = new QuestionOverlay(tui, QUESTION);
  terminal.press(KEYS.down);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  terminal.press(KEYS.enter);
  assert.equal(await settled(written.result()), 'pending', 'an empty reply is not an answer');
  terminal.type('  use c.ts ');
  terminal.press(KEYS.enter);
  assert.deepEqual(await written.result(), { choiceIndex: null, note: 'use c.ts' });

  const escaped = new QuestionOverlay(tui, QUESTION);
  terminal.press(KEYS.down);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  terminal.press(KEYS.escape);
  assert.equal(await settled(escaped.result()), 'pending', 'Esc in the reply goes back to the choices');
  terminal.press(KEYS.up);
  terminal.press(KEYS.enter);
  assert.deepEqual(await escaped.result(), { choiceIndex: 1, note: '' }, 'the choice list has focus again');

  const aborted = new QuestionOverlay(tui, QUESTION);
  terminal.press(KEYS.escape);
  assert.equal(await aborted.result(), null);
  assert.equal(tui.hasOverlay(), false);
});

test('approval overlay shows the command, backs out of the reason on Esc, denies a blank reason with the default, and dismisses', async (t) => {
  const { terminal, tui } = openScreen(t);

  const denied = new ApprovalOverlay(tui, APPROVAL);
  await terminal.waitFor('write note.txt');
  await terminal.waitFor('note body');
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  terminal.press(KEYS.escape);
  assert.equal(await settled(denied.result()), 'pending', 'Esc in the reason goes back to the choices');
  terminal.press(KEYS.enter);
  terminal.press(KEYS.enter);
  assert.deepEqual(await denied.result(), { decision: 'deny', reason: 'Denied by the user.' });

  const dismissed = new ApprovalOverlay(tui, APPROVAL);
  dismissed.dismiss();
  assert.equal(await dismissed.result(), DISMISSED);
  assert.equal(tui.hasOverlay(), false);
});

test('picker overlay resolves the picked value and null on Esc', async (t) => {
  const { terminal, tui } = openScreen(t);
  const items = [{ label: 'one', value: 1 }, { label: 'two', value: 2 }];

  const picked = new PickerOverlay(tui, 'Pick a number', items);
  await terminal.waitFor('Pick a number');
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  assert.equal(await picked.result(), 2);

  const escaped = new PickerOverlay(tui, 'Pick a number', items);
  terminal.press(KEYS.escape);
  assert.equal(await escaped.result(), null);
  assert.equal(tui.hasOverlay(), false);
});

test('settings overlay opens each setting\'s values, goes back one level on Esc, applies a pick and closes on Esc', async (t) => {
  const { terminal, tui } = openScreen(t);
  const applied: [string, string][] = [];
  const settings = [
    { id: 'thinking', label: 'Thinking', currentValue: 'on', choices: [{ label: 'on', value: 'on' }, { label: 'off', value: 'off' }] },
    { id: 'model', label: 'Model preset', currentValue: 'Default',
      choices: [{ label: 'Default', value: 'Default' }, { label: 'Big Model', value: 'big' }] },
  ];
  new SettingsOverlay(tui, settings, async (id, value) => {
    applied.push([id, value]);
    return value;
  });
  await terminal.waitFor('Thinking');

  terminal.press(KEYS.enter);
  terminal.press(KEYS.escape);
  assert.equal(tui.hasOverlay(), true, 'Esc in a value list goes back to the settings list');
  terminal.press(KEYS.enter);
  terminal.press(KEYS.enter);
  assert.deepEqual(applied, [], 'backing out and picking the current value change nothing');

  terminal.press(KEYS.enter);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  terminal.press(KEYS.down);
  const modelList = terminal.text().length;
  terminal.press(KEYS.enter);
  await terminal.waitFor('Big Model', modelList);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  await delay(10);
  assert.deepEqual(applied, [['thinking', 'off'], ['model', 'big']]);

  terminal.press(KEYS.escape);
  assert.equal(tui.hasOverlay(), false, 'Esc on the settings list closes it');
});

test('directory overlay lists folders, filters as you type, opens, leaves and goes back through folders, and resolves the folder picked', async (t) => {
  const { terminal, tui } = openScreen(t);
  const root = createManagedTempDir('siftkit-interactive-dirs-');
  mkdirSync(join(root, 'alpha', 'inner'), { recursive: true });
  mkdirSync(join(root, 'beta', 'gamma'), { recursive: true });
  mkdirSync(join(root, 'gone'));
  writeFileSync(join(root, 'notes.txt'), '');
  /** Presses `key`, then waits for `expected` in the output it causes. */
  async function step(key: string, expected: string): Promise<void> {
    const from = terminal.text().length;
    terminal.press(key);
    await terminal.waitFor(expected, from);
  }

  const picked = new DirectoryOverlay(tui, root);
  await terminal.waitFor('beta/');
  assert.ok(!terminal.text().includes('notes.txt'), 'files are not listed');
  terminal.type('be');
  await step(KEYS.enter, 'gamma/');
  await step(KEYS.backspace, 'alpha/');
  terminal.type('AL');
  await step(KEYS.enter, 'inner/');
  terminal.press(KEYS.down);
  await step(KEYS.enter, 'beta/');
  terminal.type('zz');
  terminal.press(KEYS.escape);
  assert.equal(await settled(picked.result()), 'pending', 'Esc clears the filter first');
  await step(KEYS.escape, 'inner/');
  terminal.press(KEYS.enter);
  assert.equal(await picked.result(), join(root, 'alpha'), 'Esc went back one folder, to the one left by ../');
  assert.equal(tui.hasOverlay(), false);

  const unlistable = new DirectoryOverlay(tui, root);
  rmSync(join(root, 'gone'), { recursive: true });
  terminal.type('go');
  await step(KEYS.enter, 'Cannot open gone: ENOENT');
  terminal.press(KEYS.escape);
  terminal.press(KEYS.escape);
  assert.equal(await unlistable.result(), null, 'a folder that failed to open adds no level to go back to');
  assert.equal(tui.hasOverlay(), false);
});
