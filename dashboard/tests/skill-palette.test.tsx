import './react-test-environment.ts';

import { onTestFinished, test } from 'vitest';
import assert from 'node:assert/strict';
import React from 'react';
import type { SkillListResponse } from '@siftkit/contracts';
import { fireEvent, render, screen } from './react-test-environment.ts';
import { SkillPalette, type SkillPaletteHandle } from '../src/components/SkillPalette.tsx';

const SKILLS = {
  root: 'C:/skills',
  skills: [
    { name: 'review', description: 'Review the diff.', files: [], error: null },
    { name: 'read-logs', description: 'Read run logs.', files: [], error: null },
    { name: 'retired', description: 'Broken.', files: [], error: 'Description must be one line.' },
    { name: 'deploy', description: 'Ship it.', files: [], error: null },
  ],
} satisfies SkillListResponse;

/** Serves the skill list (or a failure) and counts list requests. */
function serveSkills(respond: () => Response): { requests: number } {
  const originalFetch = globalThis.fetch;
  const counter = { requests: 0 };
  globalThis.fetch = async (input) => {
    if (String(input) !== '/dashboard/skills') throw new Error(`Unexpected fetch ${String(input)}`);
    counter.requests += 1;
    return respond();
  };
  onTestFinished(() => { globalThis.fetch = originalFetch; });
  return counter;
}

type Events = { picks: Array<[string, string]>; clears: number };

/** A composer textarea wired to the palette the way ChatTab wires it. */
function Composer({ initialSkill, events }: { initialSkill: string | null; events: Events }) {
  const [draft, setDraft] = React.useState('');
  const [caret, setCaret] = React.useState<number | null>(null);
  const palette = React.useRef<SkillPaletteHandle>(null);
  return (
    <>
      <SkillPalette ref={palette} draft={draft} caret={caret} skillName={initialSkill}
        onPick={(name, nextDraft) => { events.picks.push([name, nextDraft]); setDraft(nextDraft); setCaret(null); }}
        onClear={() => { events.clears += 1; }}
        onClose={() => setCaret(null)} />
      <textarea aria-label="Message" value={draft}
        onChange={(event) => { setDraft(event.target.value); setCaret(event.target.selectionStart); }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={(event) => { if (palette.current?.handleKey(event.key)) event.preventDefault(); }} />
    </>
  );
}

function optionOf(skill: string): HTMLElement {
  const option = screen.getAllByRole('option').find((entry) => entry.querySelector('.n')?.textContent === `/${skill}`);
  if (option === undefined) throw new Error(`No palette option for /${skill}`);
  return option;
}

function renderComposer(initialSkill: string | null = null): Events {
  const events: Events = { picks: [], clears: 0 };
  render(<Composer initialSkill={initialSkill} events={events} />);
  return events;
}

test('typing a slash query lists matching valid skills and the keyboard picks one', async () => {
  const counter = serveSkills(() => new Response(JSON.stringify(SKILLS)));
  const events = renderComposer();
  const input = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(input, { target: { value: '/re' } });
  await screen.findByText('/review');
  const shown = screen.getAllByRole('option').map((option) => option.querySelector('.n')?.textContent);
  assert.deepEqual(shown, ['/read-logs', '/review'], 'the broken and non-matching skills are hidden');
  assert.equal(screen.getByRole('option', { selected: true }).textContent?.startsWith('/read-logs'), true);

  fireEvent.keyDown(input, { key: 'ArrowDown' });
  assert.equal(screen.getByRole('option', { selected: true }).textContent?.startsWith('/review'), true);
  const enter = fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(enter, false, 'the pick consumes Enter');
  assert.deepEqual(events.picks, [['review', '']]);
  assert.equal(screen.queryByRole('listbox', { name: 'Skills' }), null);

  fireEvent.change(input, { target: { value: 'again /' } });
  await screen.findByText('/deploy');
  assert.equal(counter.requests, 2, 'each opening re-reads the folder');
});

test('Tab picks without moving focus out of the composer', async () => {
  serveSkills(() => new Response(JSON.stringify(SKILLS)));
  const events = renderComposer();
  const input = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(input, { target: { value: 'use /re' } });
  await screen.findByText('/review');
  const tab = fireEvent.keyDown(input, { key: 'Tab' });
  assert.equal(tab, false, 'the pick consumes Tab so focus stays in the composer');
  assert.deepEqual(events.picks, [['read-logs', 'use ']]);
});

test('pressing a mouse button on an option picks it', async () => {
  serveSkills(() => new Response(JSON.stringify(SKILLS)));
  const events = renderComposer();
  const input = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(input, { target: { value: '/re' } });
  await screen.findByText('/review');
  fireEvent.mouseDown(screen.getByRole('option', { selected: true }));
  assert.deepEqual(events.picks, [['read-logs', '']], 'mouse-down picks the highlighted option');

  fireEvent.change(input, { target: { value: 'see /re' } });
  await screen.findByText('/review');
  fireEvent.mouseDown(optionOf('review'));
  assert.deepEqual(events.picks.slice(1), [['review', 'see ']], 'mouse-down picks the option under the pointer, not the highlighted one');
});

test('Esc closes the palette, and typing reopens it', async () => {
  serveSkills(() => new Response(JSON.stringify(SKILLS)));
  renderComposer();
  const input = screen.getByRole('textbox', { name: 'Message' });
  fireEvent.change(input, { target: { value: '/' } });
  await screen.findByRole('listbox', { name: 'Skills' });
  fireEvent.keyDown(input, { key: 'Escape' });
  assert.equal(screen.queryByRole('listbox', { name: 'Skills' }), null);
  assert.equal(fireEvent.keyDown(input, { key: 'Enter' }), true, 'a closed palette leaves keys alone');
  fireEvent.change(input, { target: { value: '/d' } });
  await screen.findByText('/deploy');
});

test('a slash inside a word does not open the palette', () => {
  const counter = serveSkills(() => new Response(JSON.stringify(SKILLS)));
  renderComposer();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'a/re' } });
  assert.equal(screen.queryByRole('listbox', { name: 'Skills' }), null);
  assert.equal(counter.requests, 0);
});

test('a failed skill list shows its error inside the palette', async () => {
  serveSkills(() => new Response(JSON.stringify({ error: 'Skills folder unreadable.' }), { status: 500 }));
  renderComposer();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: '/' } });
  const alert = await screen.findByRole('alert');
  assert.equal(alert.textContent, 'Skills folder unreadable.');
  assert.ok(alert.closest('[role="listbox"]'));
});

test('the chip names the picked skill and × clears it', () => {
  serveSkills(() => new Response(JSON.stringify(SKILLS)));
  const events = renderComposer('review');
  assert.ok(screen.getByText('skill · /review'));
  fireEvent.click(screen.getByRole('button', { name: 'Remove skill' }));
  assert.equal(events.clears, 1);
});
