import { isIPv6 } from 'node:net';
import { join, resolve } from 'node:path';

import { CombinedAutocompleteProvider, type AutocompleteItem } from '@earendil-works/pi-tui';
import {
  ApprovalModeSchema, ReasoningEffortSchema, SkillNameSchema, type ApprovalMode, type ChatSession, type ChatSessionSummary, type ChatSessionUpdateRequest, type ModelRuntimePreset,
  type SkillSummary,
} from '@siftkit/contracts';

import { buildStartupPortChecks } from '../../lib/dev-ports.ts';
import { z } from '../../lib/zod.ts';
import { subdirectories, UnlistablePathErrorSchema } from './directories.ts';
import type { PickerItem, SettingEntry } from './overlays.ts';
import type { ServerOwnership } from './server-launcher.ts';
import type { InteractiveServerStatus, SessionClient } from './session-client.ts';

type SlashCommandSpec = { name: string; usage: string; description: string };

export const SLASH_COMMANDS = [
  { name: 'agent', usage: '/agent', description: 'Repo-agent mode' },
  { name: 'chat', usage: '/chat', description: 'Chat mode' },
  { name: 'plan', usage: '/plan', description: 'Plan mode' },
  { name: 'search', usage: '/search', description: 'Repo-search mode' },
  { name: 'new', usage: '/new', description: 'Start a new session' },
  { name: 'cd', usage: '/cd [path]', description: 'Change directory (no path: browse) and start a new session there' },
  { name: 'resume', usage: '/resume [all]', description: 'Resume a session for this directory (all: any directory)' },
  { name: 'rename', usage: '/rename <title>', description: 'Rename the session' },
  { name: 'delete', usage: '/delete', description: 'Delete the session and start a new one' },
  { name: 'condense', usage: '/condense', description: 'Condense the session history' },
  { name: 'settings', usage: '/settings', description: 'Session settings' },
  { name: 'approval', usage: '/approval <mode>', description: 'Repo-agent approval: interactive, auto or off' },
  { name: 'model', usage: '/model', description: 'Pick the model preset' },
  { name: 'skill', usage: '/skill <name> <prompt>', description: 'Send a prompt with a skill' },
  { name: 'status', usage: '/status', description: 'Server status' },
  { name: 'dashboard', usage: '/dashboard', description: 'Open the web dashboard' },
  { name: 'stop', usage: '/stop', description: 'Stop the active run' },
  { name: 'help', usage: '/help', description: 'Show commands and keys' },
  { name: 'quit', usage: '/quit', description: 'Exit' },
] as const satisfies readonly SlashCommandSpec[];

export type SlashCommandName = (typeof SLASH_COMMANDS)[number]['name'];
export type ParsedSlashCommand = { name: SlashCommandName; args: string } | { name: null; raw: string };

const KEY_BINDINGS = [
  ['Enter', 'Send'], ['Tab', 'Complete'], ['Esc', 'Stop the active run; in a menu, go back'],
  ['Ctrl-C', 'Clear the editor, else stop the active run; twice to exit'], ['Ctrl-D', 'Exit on an empty editor'],
] as const;
const HELP_COLUMN = 24;

/** Names match case-insensitively; arguments are trimmed. */
export function parseSlashCommand(text: string): ParsedSlashCommand {
  const match = /^\/(\S*)\s*(.*)$/su.exec(text.trim());
  const name = match?.[1]?.toLowerCase() ?? '';
  const command = SLASH_COMMANDS.find((candidate) => candidate.name === name);
  return command === undefined ? { name: null, raw: text } : { name: command.name, args: match?.[2]?.trim() ?? '' };
}

/** pi-tui sends Tab as a forced file completion, which skips argument completions; here a command argument completes the same on Tab. */
class SlashAutocompleteProvider extends CombinedAutocompleteProvider {
  override async getSuggestions(lines: string[], cursorLine: number, cursorCol: number, options: { signal: AbortSignal; force?: boolean }) {
    const before = (lines[cursorLine] ?? '').slice(0, cursorCol).trimStart();
    const inArgument = before.startsWith('/') && before.includes(' ');
    return await super.getSuggestions(lines, cursorLine, cursorCol, inArgument ? { ...options, force: false } : options);
  }
}

/** `/skill` completes the server's loadable skills; `/cd` completes directories under `basePath`. */
export function slashCommandAutocomplete(basePath: string, client: SessionClient): CombinedAutocompleteProvider {
  return new SlashAutocompleteProvider(SLASH_COMMANDS.map(({ name, description }) => {
    if (name === 'skill') return { name, description, getArgumentCompletions: (prefix: string) => skillCompletions(client, prefix) };
    if (name === 'cd') return { name, description, getArgumentCompletions: (prefix: string) => directoryCompletions(basePath, prefix) };
    return { name, description };
  }), basePath);
}

/** Connection failures; any other listing failure is a broken reply and stays loud. */
const UnreachableErrorSchema = z.object({ code: z.enum(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ETIMEDOUT']) });

/** Only the skill name completes; the prompt after it is free text. An unreachable server offers nothing, as `/skill` itself reports it. */
async function skillCompletions(client: SessionClient, prefix: string): Promise<AutocompleteItem[] | null> {
  if (/\s/u.test(prefix)) return null;
  let skills: SkillSummary[];
  try {
    skills = await client.listSkills();
  } catch (error) {
    if (UnreachableErrorSchema.safeParse(error).success) return null;
    throw error;
  }
  return skills.filter((skill) => skill.error === null && skill.name.startsWith(prefix))
    .map((skill) => ({ value: `${skill.name} `, label: skill.name, description: skill.description }));
}

/** Subdirectories matching the typed path's last segment, case-insensitively; an unlistable parent offers nothing. */
function directoryCompletions(basePath: string, prefix: string): AutocompleteItem[] | null {
  const head = prefix.slice(0, Math.max(prefix.lastIndexOf('/'), prefix.lastIndexOf('\\')) + 1);
  const stem = prefix.slice(head.length).toLowerCase();
  let names: string[];
  try {
    names = subdirectories(resolve(basePath, head));
  } catch (error) {
    if (UnlistablePathErrorSchema.safeParse(error).success) return null;
    throw error;
  }
  return names.filter((name) => name.toLowerCase().startsWith(stem)).map((name) => ({ value: `${head}${name}/`, label: `${name}/` }));
}

export function slashCommandHelp(): string {
  const commands = SLASH_COMMANDS.map((command) => `${command.usage.padEnd(HELP_COLUMN)}${command.description}`);
  const keys = KEY_BINDINGS.map(([key, action]) => `${key.padEnd(HELP_COLUMN)}${action}`);
  return ['Commands:', ...commands, '', 'Keys:', ...keys].join('\n');
}

/** Windows paths compare case-insensitively. */
export function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const [a, b] = [resolve(left), resolve(right)];
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Sessions of `cwd` (any directory with `all`), newest first. */
export function sessionsNewestFirst(sessions: ChatSessionSummary[], cwd: string, all: boolean): ChatSessionSummary[] {
  return sessions
    .filter((session) => all || samePath(session.planRepoRoot, cwd, process.platform))
    .sort((left, right) => right.updatedAtUtc.localeCompare(left.updatedAtUtc));
}

/** The `/resume` picker: other sessions of `cwd` (any directory with `all`), newest first. */
export function resumeItems(sessions: ChatSessionSummary[], currentId: string, cwd: string, all: boolean): PickerItem<string>[] {
  return sessionsNewestFirst(sessions, cwd, all)
    .filter((session) => session.id !== currentId)
    .map((session) => ({ label: `${session.title} · ${new Date(session.updatedAtUtc).toLocaleString()}`, value: session.id }));
}

/** Preset ids are lowercase, so "Default" can only mean no override. */
const DEFAULT_MODEL = 'Default';
/** The max-turns value that leaves the server's own limit in place. */
const DEFAULT_MAX_TURNS = 'default';
const MAX_TURNS_CHOICES = [DEFAULT_MAX_TURNS, '25', '50', '100', '200', '500'];
/** The thinking-level value that leaves the model preset's own reasoning effort in place. */
const PRESET_EFFORT = 'preset';
const SettingIdSchema = z.enum(['approval', 'thinking', 'reasoningEffort', 'webSearch', 'model', 'maxTurns']);
const OnOffSchema = z.enum(['on', 'off']);
const MaxTurnsSchema = z.coerce.number().int().positive();
const DashboardHostSchema = z.union([z.hostname(), z.ipv6()]);
const PortSchema = z.int().min(1).max(65_535);

export type SettingChange =
  | { kind: 'approval'; approval: ApprovalMode }
  | { kind: 'maxTurns'; maxTurns: number | undefined }
  | { kind: 'session'; update: ChatSessionUpdateRequest };
export type SettingsState = { approval: ApprovalMode; maxTurns: number | undefined; session: ChatSession };

function onOff(enabled: boolean): z.infer<typeof OnOffSchema> {
  return enabled ? OnOffSchema.enum.on : OnOffSchema.enum.off;
}

/** The `/model` picker: Default (no override) first, then each preset. */
export function modelItems(presets: readonly Pick<ModelRuntimePreset, 'id' | 'label'>[]): PickerItem<string>[] {
  return [{ label: DEFAULT_MODEL, value: DEFAULT_MODEL }, ...presets.map((preset) => ({ label: preset.label, value: preset.id }))];
}

/** The settings value of the session's model preset override. */
function modelValue(session: ChatSession): string {
  return session.modelPresetOverrideId ?? DEFAULT_MODEL;
}

function plainChoices(values: readonly string[]): PickerItem<string>[] {
  return values.map((value) => ({ label: value, value }));
}

/** Thinking and web search defaults mirror the server's: thinking on, web search off. */
export function settingsItems(state: SettingsState, presets: readonly Pick<ModelRuntimePreset, 'id' | 'label'>[]): SettingEntry[] {
  const { approval, maxTurns, session } = state;
  return [
    { id: 'approval', label: 'Approval', currentValue: approval, choices: plainChoices(ApprovalModeSchema.options) },
    { id: 'thinking', label: 'Thinking', currentValue: onOff(session.thinkingEnabled !== false), choices: plainChoices(OnOffSchema.options) },
    { id: 'reasoningEffort', label: 'Thinking level', currentValue: session.reasoningEffortOverride ?? PRESET_EFFORT,
      choices: plainChoices([PRESET_EFFORT, ...ReasoningEffortSchema.options]) },
    { id: 'webSearch', label: 'Web search', currentValue: onOff(session.webSearchEnabled === true), choices: plainChoices(OnOffSchema.options) },
    { id: 'model', label: 'Model preset', currentValue: modelValue(session), choices: modelItems(presets) },
    { id: 'maxTurns', label: 'Max turns', currentValue: String(maxTurns ?? DEFAULT_MAX_TURNS), choices: plainChoices(MAX_TURNS_CHOICES) },
  ];
}

/** Throws on an unknown setting or value. */
export function parseSettingChange(id: string, value: string): SettingChange {
  switch (SettingIdSchema.parse(id)) {
    case 'approval': return { kind: 'approval', approval: ApprovalModeSchema.parse(value) };
    case 'thinking': return { kind: 'session', update: { thinkingEnabled: OnOffSchema.parse(value) === OnOffSchema.enum.on } };
    case 'reasoningEffort':
      return { kind: 'session', update: { reasoningEffortOverride: value === PRESET_EFFORT ? null : ReasoningEffortSchema.parse(value) } };
    case 'webSearch': return { kind: 'session', update: { webSearchEnabled: OnOffSchema.parse(value) === OnOffSchema.enum.on } };
    case 'model': return { kind: 'session', update: { modelPresetOverrideId: value === DEFAULT_MODEL ? null : value } };
    case 'maxTurns': return { kind: 'maxTurns', maxTurns: value === DEFAULT_MAX_TURNS ? undefined : MaxTurnsSchema.parse(value) };
  }
}

export function parseApprovalArgs(args: string): ApprovalMode | null {
  const approval = ApprovalModeSchema.safeParse(args);
  return approval.success ? approval.data : null;
}

/** `/skill <name> <prompt>`: null without a prompt; throws on an invalid name. */
export function parseSkillArgs(args: string): { skill: string; prompt: string } | null {
  const match = /^(\S+)\s+(.+)$/su.exec(args);
  if (match === null) return null;
  const skill = SkillNameSchema.safeParse(match[1]);
  if (!skill.success) throw new Error(z.prettifyError(skill.error));
  return { skill: skill.data, prompt: match[2] };
}

export function statusText(ownership: ServerOwnership, logPath: string | null, status: InteractiveServerStatus): string {
  const { inference } = status;
  const engine = inference === null ? ['unavailable'] : [inference.activePresetLabel, inference.backend,
    `${inference.processState}/${inference.modelState}`, inference.model ?? 'no model', ...(inference.error === null ? [] : [`error: ${inference.error}`])];
  return [
    `server: ${ownership}${logPath === null ? '' : ` · log: ${logPath}`}`,
    `status: ${status.status} · ${status.running ? 'running' : 'stopped'} · ${status.activeRuns.length} active runs`,
    `inference: ${engine.join(' · ')}`,
  ].join('\n');
}

/** Throws unless the dev script's host is a plain hostname or IP literal: on win32 the URL passes through cmd. */
export function dashboardUrl(pkgRoot: string, env: NodeJS.ProcessEnv): string {
  const { host, port } = buildStartupPortChecks(env, join(pkgRoot, 'dashboard', 'package.json')).dashboard;
  if (!DashboardHostSchema.safeParse(host).success) throw new Error(`Invalid dashboard host "${host}" in dashboard/package.json.`);
  if (!PortSchema.safeParse(port).success) throw new Error(`Invalid dashboard port ${port} in dashboard/package.json.`);
  return `http://${isIPv6(host) ? `[${host}]` : host}:${port}`;
}

export type DashboardOpener = { command: string; args: string[]; windowsVerbatimArguments: boolean };

/** Verbatim on win32, so cmd sees `start "" <url>` rather than Node's escaped `"\"\""` title. */
export function dashboardOpener(platform: NodeJS.Platform, url: string): DashboardOpener {
  if (platform === 'win32') return { command: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '""', url], windowsVerbatimArguments: true };
  return { command: platform === 'darwin' ? 'open' : 'xdg-open', args: [url], windowsVerbatimArguments: false };
}
