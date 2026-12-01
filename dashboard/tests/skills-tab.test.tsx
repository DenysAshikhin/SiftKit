import './react-test-environment.ts';

import { beforeEach, expect, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import React from 'react';
import type { SkillDocument, SkillListResponse } from '@siftkit/contracts';
import { fireEvent, render, screen, waitFor } from './react-test-environment.ts';
import { SkillsTab } from '../src/tabs/SkillsTab.tsx';
import { useSkillsController } from '../src/hooks/useSkillsController.ts';
import { deleteSkill, getSkill, importSkill, listSkills, updateSkill } from '../src/skills-api.ts';

vi.mock('../src/skills-api.ts');

const REVIEW = { name: 'review', description: 'Review the diff.', body: 'Check it.', files: [{ path: 'checklist.md', content: '- tests' }] } satisfies SkillDocument;
const LIST = {
  root: 'C:/skills',
  skills: [
    { name: 'review', description: 'Review the diff.', files: [{ path: 'checklist.md', bytes: 7 }], error: null },
    { name: 'broken', description: '', files: [], error: 'Missing SKILL.md' },
  ],
} satisfies SkillListResponse;

function Harness() {
  return <SkillsTab {...useSkillsController(true)} />;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(listSkills).mockResolvedValue(LIST);
  vi.mocked(getSkill).mockResolvedValue(REVIEW);
});

test('lists skills, edits one, and saves it', async () => {
  vi.mocked(updateSkill).mockImplementation(async (_name, doc) => doc);
  render(<Harness />);
  await screen.findByText('/review');
  assert.ok(screen.getByText('Missing SKILL.md'));
  assert.ok(screen.getByText('C:/skills'));
  assert.ok(screen.getByText('Rescanned whenever this list opens.'));

  fireEvent.click(screen.getByText('/review'));
  const body = await screen.findByLabelText('Body (markdown)');
  assert.ok(screen.queryByText('● unsaved') === null);
  fireEvent.change(body, { target: { value: 'Check it twice.' } });
  assert.ok(screen.getByText('● unsaved'));

  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => assert.ok(screen.queryByText('● unsaved') === null));
  expect(updateSkill).toHaveBeenCalledWith('review', { ...REVIEW, body: 'Check it twice.' });

  assert.equal(screen.getByText('C:/skills/review/SKILL.md').className, 'path mono');

  fireEvent.change(screen.getByLabelText('Name (slash command)'), { target: { value: 'review-2' } });
  vi.mocked(getSkill).mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Revert' }));
  await waitFor(() => expect(getSkill).toHaveBeenCalledWith('review'));
  await waitFor(() => assert.equal(screen.getByLabelText<HTMLInputElement>('Name (slash command)').value, 'review'));
});

test('declining the discard prompt keeps unsaved edits and loads nothing else', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<Harness />);
  fireEvent.click(await screen.findByText('/review'));
  fireEvent.change(await screen.findByLabelText('Body (markdown)'), { target: { value: 'Half done.' } });
  vi.mocked(getSkill).mockClear();

  fireEvent.click(screen.getByText('/broken'));
  expect(confirm).toHaveBeenCalledWith('Discard unsaved changes to /review?');
  expect(getSkill).not.toHaveBeenCalled();
  assert.equal(screen.getByLabelText<HTMLTextAreaElement>('Body (markdown)').value, 'Half done.');
  assert.ok(screen.getByText('● unsaved'));
});

test('a Windows root joins the SKILL.md path with backslashes', async () => {
  vi.mocked(listSkills).mockResolvedValue({ ...LIST, root: 'C:\\skills' });
  render(<Harness />);
  fireEvent.click(await screen.findByText('/review'));
  await screen.findByText('C:\\skills\\review\\SKILL.md');
});

test('a created new skill opens from the import result and an existing one is loaded', async () => {
  const fresh = { name: 'new-skill', description: 'Describe when to use this skill.', body: '# New skill\n', files: [] } satisfies SkillDocument;
  vi.mocked(importSkill).mockResolvedValueOnce({ kind: 'created', skill: fresh }).mockResolvedValueOnce({ kind: 'exists', message: 'taken' });
  render(<Harness />);
  await screen.findByText('/review');
  fireEvent.click(screen.getByRole('button', { name: '+ New skill' }));
  await waitFor(() => assert.equal(screen.getByLabelText<HTMLInputElement>('Name (slash command)').value, 'new-skill'));
  expect(getSkill).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '+ New skill' }));
  await waitFor(() => expect(getSkill).toHaveBeenCalledWith('new-skill'));
});

test('a binary file is rejected loudly and never imported', async () => {
  render(<Harness />);
  await screen.findByText('/review');
  const binary = new File([new Uint8Array([0xff, 0xfe])], 'SKILL.md');
  fireEvent.change(screen.getByLabelText('Choose skill files'), { target: { files: [binary] } });
  await screen.findByRole('alert');
  expect(importSkill).not.toHaveBeenCalled();
});

test('dropping a markdown file asks before replacing an existing skill', async () => {
  const created = { kind: 'created', skill: REVIEW } as const;
  vi.mocked(importSkill).mockResolvedValueOnce({ kind: 'exists', message: 'Skill /review already exists' }).mockResolvedValueOnce(created);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<Harness />);
  await screen.findByText('/review');

  const content = '---\nname: review\ndescription: Review the diff.\n---\n';
  const file = new File([content], 'review.md', { type: 'text/markdown' });
  fireEvent.drop(screen.getByText('Drop skill files here'), { dataTransfer: { files: [file], items: [] } });

  await waitFor(() => expect(importSkill).toHaveBeenCalledTimes(2));
  expect(confirm).toHaveBeenCalledWith('Skill /review already exists. Replace it?');
  const files = [{ path: 'SKILL.md', content }];
  expect(importSkill).toHaveBeenNthCalledWith(1, { files, overwrite: false });
  expect(importSkill).toHaveBeenNthCalledWith(2, { files, overwrite: true });
});

test('declining the replace prompt leaves the existing skill alone', async () => {
  vi.mocked(importSkill).mockResolvedValue({ kind: 'exists', message: 'Skill /review already exists' });
  vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<Harness />);
  await screen.findByText('/review');
  const file = new File(['---\nname: review\n---\n'], 'SKILL.md');
  fireEvent.drop(screen.getByText('Drop skill files here'), { dataTransfer: { files: [file], items: [] } });
  await waitFor(() => expect(importSkill).toHaveBeenCalledTimes(1));
  expect(window.confirm).toHaveBeenCalledTimes(1);
});

test('delete confirms, removes the skill and reloads the list', async () => {
  vi.mocked(deleteSkill).mockResolvedValue();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<Harness />);
  fireEvent.click(await screen.findByText('/review'));
  await screen.findByLabelText('Body (markdown)');
  vi.mocked(listSkills).mockClear();

  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(deleteSkill).toHaveBeenCalledWith('review'));
  expect(window.confirm).toHaveBeenCalledWith('Delete /review?');
  await waitFor(() => expect(listSkills).toHaveBeenCalledTimes(1));
  await waitFor(() => assert.ok(screen.queryByLabelText('Body (markdown)') === null));
});

test('an invalid skill shows its error and can be deleted without loading it', async () => {
  vi.mocked(deleteSkill).mockResolvedValue();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  render(<Harness />);
  fireEvent.click(await screen.findByText('/broken'));
  await waitFor(() => assert.equal(screen.getAllByText('Missing SKILL.md').length, 2));
  expect(getSkill).not.toHaveBeenCalled();
  assert.ok(screen.queryByLabelText('Body (markdown)') === null);
  assert.ok(screen.queryByRole('button', { name: 'Save' }) === null);
  assert.ok(screen.queryByRole('button', { name: 'Revert' }) === null);

  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(deleteSkill).toHaveBeenCalledWith('broken'));
  expect(window.confirm).toHaveBeenCalledWith('Delete /broken?');
});

test('a failed request shows its message', async () => {
  vi.mocked(listSkills).mockRejectedValue(new Error('Skills folder unreadable.'));
  render(<Harness />);
  assert.equal((await screen.findByRole('alert')).textContent, 'Skills folder unreadable.');
});
