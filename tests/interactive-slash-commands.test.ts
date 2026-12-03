import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import test from 'node:test';

import { ChatSessionSummarySchema, type SkillSummary } from '@siftkit/contracts';

import { parentFolder, resolveDirectory } from '../src/cli/interactive/directories.ts';
import { SessionClient } from '../src/cli/interactive/session-client.ts';
import {
  dashboardOpener, dashboardUrl, modelItems, parseApprovalArgs, parseSettingChange, parseSlashCommand, resumeItems, samePath,
  slashCommandAutocomplete, statusText,
} from '../src/cli/interactive/slash-commands.ts';
import { DEAD_BASE_URL } from './helpers/dead-endpoints.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

function summary(id: string, planRepoRoot: string, updatedAtUtc: string) {
  return ChatSessionSummarySchema.parse({ id, title: `Session ${id}`, modelPresetId: 'default', modelPresetOverrideId: null, reasoningEffortOverride: null,
    planRepoRoot, orchestratorRunId: null, createdAtUtc: updatedAtUtc, updatedAtUtc, lastToolCallExitCode: null });
}

test('parseSlashCommand trims arguments, folds the name case and keeps unknown commands raw', () => {
  assert.deepEqual(parseSlashCommand('/rename  New name '), { name: 'rename', args: 'New name' });
  assert.deepEqual(parseSlashCommand('/AGENT'), { name: 'agent', args: '' });
  assert.deepEqual(parseSlashCommand('/resume all'), { name: 'resume', args: 'all' });
  assert.deepEqual(parseSlashCommand('/x'), { name: null, raw: '/x' });
  assert.deepEqual(parseSlashCommand('/'), { name: null, raw: '/' });
});

test('samePath resolves both paths and folds case only on win32', () => {
  assert.equal(samePath('/work/Repo', '/WORK/repo/', 'win32'), true);
  assert.equal(samePath('/work/Repo', '/WORK/repo/', 'linux'), false);
  assert.equal(samePath('/work/repo/./', '/work/repo', 'linux'), true);
  assert.equal(samePath('/work/repo', '/work/other', 'win32'), false);
});

test('resumeItems keeps this directory\'s other sessions newest first, or every directory with all', () => {
  const sessions = [
    summary('old', '/work/repo', '2026-12-01T00:00:00.000Z'),
    summary('current', '/work/repo', '2026-12-02T03:00:00.000Z'),
    summary('elsewhere', '/work/other', '2026-12-02T02:00:00.000Z'),
    summary('new', '/work/repo/', '2026-12-02T01:00:00.000Z'),
  ];
  const values = (all: boolean) => resumeItems(sessions, 'current', '/work/repo', all).map((item) => item.value);

  assert.deepEqual(values(false), ['new', 'old']);
  assert.deepEqual(values(true), ['elsewhere', 'new', 'old']);
  const [first] = resumeItems(sessions, 'current', '/work/repo', false);
  assert.equal(first?.label, `Session new · ${new Date('2026-12-02T01:00:00.000Z').toLocaleString()}`);
});

test('dashboardUrl reads the dashboard dev script host and port, and rejects a host that is not a plain name or address', () => {
  assert.equal(dashboardUrl(resolve(import.meta.dirname, '..'), {}), 'http://127.0.0.1:6876');
  const pkgRoot = createManagedTempDir('siftkit-dashboard-url-');
  mkdirSync(join(pkgRoot, 'dashboard'));
  const writeDevScript = (dev: string) => writeFileSync(join(pkgRoot, 'dashboard', 'package.json'), JSON.stringify({ scripts: { dev } }));
  writeDevScript('vite --host ::1 --port 7000');
  assert.equal(dashboardUrl(pkgRoot, {}), 'http://[::1]:7000');
  writeDevScript('vite --host a&calc');
  assert.throws(() => dashboardUrl(pkgRoot, {}), /Invalid dashboard host "a&calc"/u);
});

test('dashboardOpener starts the URL with cmd on win32, open on darwin and xdg-open elsewhere', () => {
  const url = 'http://127.0.0.1:6876';
  assert.deepEqual(dashboardOpener('win32', url), { command: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '""', url], windowsVerbatimArguments: true });
  assert.deepEqual(dashboardOpener('darwin', url), { command: 'open', args: [url], windowsVerbatimArguments: false });
  assert.deepEqual(dashboardOpener('linux', url), { command: 'xdg-open', args: [url], windowsVerbatimArguments: false });
});

test('parseApprovalArgs accepts an approval mode and rejects anything else', () => {
  assert.equal(parseApprovalArgs('interactive'), 'interactive');
  assert.equal(parseApprovalArgs('off'), 'off');
  assert.equal(parseApprovalArgs('bogus'), null);
  assert.equal(parseApprovalArgs(''), null);
});

test('parseSettingChange maps settings values to app state or a session update, and rejects unknown ones', () => {
  assert.deepEqual(parseSettingChange('approval', 'off'), { kind: 'approval', approval: 'off' });
  assert.deepEqual(parseSettingChange('thinking', 'off'), { kind: 'session', update: { thinkingEnabled: false } });
  assert.deepEqual(parseSettingChange('webSearch', 'on'), { kind: 'session', update: { webSearchEnabled: true } });
  assert.deepEqual(parseSettingChange('model', 'Default'), { kind: 'session', update: { modelPresetOverrideId: null } });
  assert.deepEqual(parseSettingChange('model', 'qwen-27b'), { kind: 'session', update: { modelPresetOverrideId: 'qwen-27b' } });
  assert.deepEqual(parseSettingChange('maxTurns', '50'), { kind: 'maxTurns', maxTurns: 50 });
  assert.deepEqual(parseSettingChange('maxTurns', 'default'), { kind: 'maxTurns', maxTurns: undefined });
  assert.deepEqual(parseSettingChange('reasoningEffort', 'max'), { kind: 'session', update: { reasoningEffortOverride: 'max' } });
  assert.deepEqual(parseSettingChange('reasoningEffort', 'preset'), { kind: 'session', update: { reasoningEffortOverride: null } });
  assert.throws(() => parseSettingChange('reasoningEffort', 'extreme'));
  assert.throws(() => parseSettingChange('approval', 'bogus'));
  assert.throws(() => parseSettingChange('colour', 'red'));
});

test('modelItems puts Default first, then each preset by label', () => {
  assert.deepEqual(modelItems([{ id: 'qwen-27b', label: 'Qwen 27B' }]), [
    { label: 'Default', value: 'Default' },
    { label: 'Qwen 27B', value: 'qwen-27b' },
  ]);
});

test('statusText reports ownership, the owned log path and the server status', () => {
  const status = { running: true, status: 'idle', activeRuns: [], inference: null };
  assert.equal(statusText('attached', null, status), 'server: attached\nstatus: idle · running · 0 active runs\ninference: unavailable');
  const inference = { activePresetLabel: 'Qwen', backend: 'exl3', processState: 'ready', modelState: 'failed', model: null, error: 'OOM' } as const;
  assert.equal(statusText('owned', 'C:/logs/cli.log', { ...status, running: false, inference }),
    'server: owned · log: C:/logs/cli.log\nstatus: idle · stopped · 0 active runs\ninference: Qwen · exl3 · ready/failed · no model · error: OOM');
});

/** Serves a fixed skill list, or fails the listing with the given error. */
class SkillListClient extends SessionClient {
  private readonly skills: SkillSummary[] | Error;

  constructor(skills: SkillSummary[] | Error) {
    super(DEAD_BASE_URL);
    this.skills = skills;
  }

  override async listSkills(): Promise<SkillSummary[]> {
    if (this.skills instanceof Error) throw this.skills;
    return this.skills;
  }
}

function skillSummary(name: string, description: string, error: string | null): SkillSummary {
  return { name, description, files: [], error };
}

test('slash autocomplete completes skill names after /skill and directories after /cd', async () => {
  const root = createManagedTempDir('siftkit-interactive-complete-');
  mkdirSync(join(root, 'src', 'cli'), { recursive: true });
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'setup.txt'), '');
  const skills = [skillSummary('review', 'Review the diff.', null), skillSummary('release', 'Cut a release.', null),
    skillSummary('broken', '', 'Missing description.')];
  const suggest = (client: SessionClient, line: string) => slashCommandAutocomplete(root, client)
    .getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
  const client = new SkillListClient(skills);

  assert.deepEqual(await suggest(client, '/skill re'), { prefix: 're', items: [
    { value: 'review ', label: 'review', description: 'Review the diff.' },
    { value: 'release ', label: 'release', description: 'Cut a release.' },
  ] });
  const tabbed = await slashCommandAutocomplete(root, client).getSuggestions(['/skill rev'], 0, 10, { signal: new AbortController().signal, force: true });
  assert.deepEqual(tabbed?.items.map((item) => item.value), ['review '], 'Tab, a forced completion, completes the argument too');
  assert.equal(await suggest(client, '/skill br'), null, 'a skill that failed to load is not offered');
  assert.equal(await suggest(client, '/skill review do'), null, 'the prompt after the name is free text');
  assert.equal(await suggest(new SessionClient(DEAD_BASE_URL), '/skill r'), null, 'an unreachable server offers nothing');
  await assert.rejects(suggest(new SkillListClient(new Error('Invalid skill list reply')), '/skill r'), /Invalid skill list reply/u,
    'any other failure stays loud');

  assert.deepEqual(await suggest(client, '/cd s'), { prefix: 's', items: [
    { value: 'scripts/', label: 'scripts/' }, { value: 'src/', label: 'src/' },
  ] });
  assert.deepEqual(await suggest(client, '/cd src/C'), { prefix: 'src/C', items: [{ value: 'src/cli/', label: 'cli/' }] });
  assert.equal(await suggest(client, '/cd missing/'), null, 'a missing parent offers nothing');
  assert.equal(await suggest(client, '/cd setup.txt/'), null, 'a file parent offers nothing');
});

test('resolveDirectory resolves against the cwd, strips quotes, and rejects files and missing paths; parentFolder stops at a root', () => {
  const root = createManagedTempDir('siftkit-interactive-cd-');
  mkdirSync(join(root, 'src', 'cli'), { recursive: true });
  writeFileSync(join(root, 'setup.txt'), '');
  assert.equal(resolveDirectory(root, 'src'), join(root, 'src'));
  assert.equal(resolveDirectory(join(root, 'src'), '"cli"'), join(root, 'src', 'cli'));
  assert.equal(resolveDirectory(join(root, 'src'), '..'), root);
  assert.throws(() => resolveDirectory(root, 'setup.txt'), /Not a directory: .*setup\.txt/u);
  assert.throws(() => resolveDirectory(root, 'missing'), /Not a directory: .*missing/u);
  assert.equal(parentFolder(join(root, 'src')), root);
  assert.equal(parentFolder(parse(root).root), null);
});
