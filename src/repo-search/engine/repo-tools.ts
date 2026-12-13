import { createHash } from 'node:crypto';
import { existsSync, statSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { z } from 'zod';
import { type IgnorePolicy } from '../command-safety.ts';
import { estimateTokenCount } from '../../lib/token-estimate.ts';
import { findContiguousUnreadRange, type ToolOutputContinueArgument, type ToolOutputTruncationUnit, type ToolOutputKeep } from '../../tool-output-fit.ts';
import { buildReadPathKey, getOrCreateFileReadState, type FileReadState } from './read-overlap.ts';
import { parseJsonValueText } from '../../lib/json.ts';
import { applyEolStyle, detectEolStyle, readTextFileWithEncoding, toLfText } from '../../lib/text-encoding.ts';
import { isJsonObject, type JsonObject, type JsonValue, type OptionalJsonValue } from '../../lib/json-types.ts';
import type { ToolTranscriptAction } from '../../tool-call-messages.ts';
import { formatRejectedCallCut } from '../../planner-protocol/native-actions.ts';
import { containsUnifiedDiff } from '../../tool-loop-governor.ts';
import { spawnDirectCommand } from '../../lib/command-spawn.ts';
import { buildAgentRunEnv } from '../../lib/agent-run-marker.ts';
import { runAgentCommand } from './agent-command.ts';
import { commandTexts } from './shell-command-policy.ts';
import type {
  EditToolArgs,
  FindToolArgs,
  GrepToolArgs,
  LsToolArgs,
  RepoNativeToolCall,
  RepoExecutableToolCall,
  RunToolArgs,
  WriteToolArgs,
} from '../repo-tool-arguments.ts';
import { GitToolArgsSchema, resolveRunTimeoutMs } from '../repo-tool-arguments.ts';
import { ReadOnlyGitTool, buildReadOnlyGitCommand } from './read-only-git-tool.ts';
import { formatToolCommand } from './tool-command.ts';
import { WebResearchTools } from '../../web-search/web-research-tools.ts';
import { GMAIL_SETTINGS_PATH } from '../../gmail/errors.ts';
import type { GmailRequestBudget } from '../../gmail/client.ts';
import type { GmailToolContext, GmailTools } from '../../gmail/tools-types.ts';
import type { GmailToolName } from '../../planner-protocol/repo-search.ts';
import type { ImageDataUrl, ImageMetadata, ImageTokenBudget } from '@siftkit/contracts';
import { isImagePath } from '../../llm-protocol/image-attachments.ts';
import { executeImageRead, executeImageShow } from './image-read.ts';
import type { RejectionKind } from './task-loop-support.ts';
import { isRepoRelativePathIgnored, resolveRepoScopedDirectory, resolveRepoScopedPath, toPosixPath } from './repo-paths.ts';
import { describeFileLines, formatFileLines, formatLineCount, READ_MAX_BYTES, splitSourceLines } from '../../lib/source-lines.ts';

export const GREP_DEFAULT_LIMIT = 100;
export const FIND_DEFAULT_LIMIT = 1000;
export const LS_DEFAULT_LIMIT = 500;
/** Lines a limit-less read past the end of a file shows from the file's tail. */
export const READ_PAST_END_WINDOW_LINES = 40;

export type RepoToolExecution =
  | {
    ok: true;
    requestedCommand?: string;
    command: string;
    exitCode: number;
    output: string;
    toolType: string;
    readFile?: {
      commandPath: string;
      pathKey: string;
      displayPath: string;
      startLine: number;
      endLineExclusive: number;
      totalEndLineExclusive: number;
      hasUnread: boolean;
    };
    /**
     * Repository-relative path a mutating tool wrote to, with its on-disk casing preserved. The
     * caller folds it into a read-window key and reports it as the file the run changed.
     */
    mutatedPath?: string;
    outputUnit?: ToolOutputTruncationUnit;
    // Which end survives per-tool truncation. Omitted → 'head'. `run` sets 'tail' so a trailing
    // summary or error survives, except for diffs, logs and file dumps.
    outputKeep?: ToolOutputKeep;
    /** Set by a numbered `read`, so a cut result names the offset that continues it. */
    continueArgument?: ToolOutputContinueArgument;
    /** `run` only: the digest of the raw output, taken before validation shaping cuts it; absent when no parser recognised it. */
    digest?: string;
    /** `run` only: bytes the command's output window dropped from the middle, so the digest's heading can say so. */
    droppedBytes?: number;
    lineReadStats?: {
      lineReadCalls: number;
      lineReadLinesTotal: number;
      lineReadTokensTotal: number;
    };
    /** Set by an image `read`; the engine appends this as a user-role message after the tool result. */
    imageDataUrl?: ImageDataUrl;
    imageMetadata?: ImageMetadata;
    /** Path key of the image, so the caller can track what is live in context. */
    imagePathKey?: string;
  }
  | {
    ok: false;
    command: string;
    reason: string;
    toolType: string;
    rejectionKind: ToolFailureKind;
  };

/** `safety` for a path outside what the run may touch; `failed` for a call the tool could not do. */
export type ToolFailureKind = Extract<RejectionKind, 'safety' | 'failed'>;

export type RepoToolContext = {
  repoRoot: string;
  ignorePolicy: IgnorePolicy;
  webTools: WebResearchTools;
  fileReadStateByPath?: Map<string, FileReadState>;
  abortSignal?: AbortSignal;
  expandReads: boolean;
  agentRunId: string;
  /** The status server holding the run's model lock, for the nested-run marker. */
  agentServerUrl: string;
  visionEnabled: boolean;
  /** 0 refuses images on every path, including this one. -1 is unbounded. */
  visionImageRetention: number;
  /** User pixel cap from Task 8b; 0 means the model ceiling is the only limit. */
  visionMaxImagePixels: number;
  imageTokenBudget: ImageTokenBudget;
  /** Path keys of images currently live in the transcript. */
  liveImagePathKeys: Set<string>;
  /**
   * The Gmail extension this run may read. Its ABSENCE is the honest answer to "this run has no mail
   * capability" — the mail tools then refuse with the Settings pointer rather than pretending — and
   * `offersTools()` false says the same thing about an extension that is switched off, in private mode,
   * or with no mailbox connected.
   */
  gmail?: GmailTools;
  /**
   * The run's one `Gmail.RequestsPerRun` budget, charged by every mail call the run makes — built with
   * the run itself, so a spent cap refuses the next read instead of letting the loop keep going.
   */
  gmailBudget: GmailRequestBudget;
};

export type ReadPlan = {
  requestedCommand: string;
  commandPath: string;
  requestedStartLine: number;
  requestedEndLine: number;
  effectiveStartLine: number;
  effectiveEndLineExclusive: number;
  totalEndLineExclusive: number;
  pathKey: string;
  displayPath: string;
  lines: string[];
  hasUnread: boolean;
  noUnreadOutput: string | null;
  /** The requested offset when it was past the end and the read moved to the file's tail. */
  pastEndOffset: number | null;
};

type FailedPlan = { ok: false; command: string; reason: string };

export function isFailedReadPlan(plan: ReadPlan | FailedPlan): plan is FailedPlan {
  return 'ok' in plan && plan.ok === false;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

const PositiveIntegerSchema = z.number().int().positive().finite();
type PositiveInteger = z.infer<typeof PositiveIntegerSchema>;
const NonNegativeIntegerSchema = z.number().int().nonnegative().finite();

function readString(value: OptionalJsonValue): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parsePositiveInteger(value: OptionalJsonValue): PositiveInteger | undefined {
  const parsed = PositiveIntegerSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function parseNonNegativeInteger(value: OptionalJsonValue): number | undefined {
  const parsed = NonNegativeIntegerSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function resolvePositiveInteger(
  value: OptionalJsonValue,
  fallback: PositiveInteger,
  reason: string,
): PositiveInteger | string {
  if (value === undefined) {
    return fallback;
  }
  return parsePositiveInteger(value) ?? reason;
}

function resolveOptionalPositiveInteger(
  value: OptionalJsonValue,
  reason: string,
): PositiveInteger | undefined | string {
  if (value === undefined) {
    return undefined;
  }
  return parsePositiveInteger(value) ?? reason;
}

// ---------------------------------------------------------------------------
// Synthetic command strings — the dedup / transcript / progress key for a call
// ---------------------------------------------------------------------------

function rawString(value: OptionalJsonValue): string {
  return typeof value === 'string' ? value : '';
}

function shortSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 10);
}

/** Order-stable digest over the (oldText, newText) pairs so key order in the model's JSON cannot split fingerprints. */
function editContentDigest(edits: OptionalJsonValue): string {
  const pairs = Array.isArray(edits)
    ? edits.map((edit) => (
      edit !== null && typeof edit === 'object' && !Array.isArray(edit)
        ? [rawString(edit.oldText), rawString(edit.newText)]
        : []
    ))
    : [];
  return shortSha256(JSON.stringify(pairs));
}

export function buildReadCommand(pathText: string, offset: PositiveInteger, limit?: PositiveInteger): string {
  return formatToolCommand('read', [
    ['path', pathText],
    ['offset', offset],
    ['limit', limit],
  ]);
}

function optionalBoolean(value: OptionalJsonValue): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function optionalString(value: OptionalJsonValue): string | undefined {
  const text = readString(value);
  return text ? text : undefined;
}

function optionalStringArray(value: OptionalJsonValue): readonly string[] | undefined {
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === 'string')) {
    return undefined;
  }
  return value;
}

export function buildRepoToolRequestedCommand(toolName: string, args: JsonObject): string {
  if (toolName === 'read') {
    return buildReadCommand(
      readString(args.path),
      parsePositiveInteger(args.offset) ?? 1,
      parsePositiveInteger(args.limit),
    );
  }
  if (toolName === 'grep') {
    return formatToolCommand('grep', [
      ['pattern', readString(args.pattern)],
      ['path', optionalString(args.path)],
      ['glob', optionalString(args.glob)],
      ['ignoreCase', optionalBoolean(args.ignoreCase)],
      ['literal', optionalBoolean(args.literal)],
      ['context', parseNonNegativeInteger(args.context)],
      ['before', parseNonNegativeInteger(args.before)],
      ['after', parseNonNegativeInteger(args.after)],
      ['maxLines', parsePositiveInteger(args.maxLines)],
      ['filesOnly', optionalBoolean(args.filesOnly)],
      ['limit', parsePositiveInteger(args.limit)],
    ]);
  }
  if (toolName === 'find') {
    return formatToolCommand('find', [
      ['pattern', readString(args.pattern)],
      ['path', optionalString(args.path)],
      ['limit', parsePositiveInteger(args.limit)],
    ]);
  }
  if (toolName === 'ls') {
    const pathValue = optionalStringArray(args.path) ?? (readString(args.path) || '.');
    return formatToolCommand('ls', [
      ['path', pathValue],
      ['glob', optionalString(args.glob)],
      ['limit', parsePositiveInteger(args.limit)],
    ]);
  }
  if (toolName === 'write') {
    const content = rawString(args.content);
    return formatToolCommand('write', [
      ['path', readString(args.path)],
      ['bytes', Buffer.byteLength(content, 'utf8')],
      ['sha', shortSha256(content)],
    ]);
  }
  if (toolName === 'edit') {
    return formatToolCommand('edit', [
      ['path', readString(args.path)],
      ['edits', Array.isArray(args.edits) ? args.edits.length : 0],
      ['sha', editContentDigest(args.edits)],
    ]);
  }
  if (toolName === 'run') {
    return formatToolCommand('run', [
      ['command', readString(args.command)],
      ['cwd', typeof args.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd : undefined],
      ['timeoutMs', parsePositiveInteger(args.timeoutMs)],
      ['background', args.background === true ? true : undefined],
      // Kept in the recorded command so the transcript shows why a person was asked about this one.
      ['escalate', args.escalate === true ? true : undefined],
    ]);
  }
  if (toolName === 'job') {
    return formatToolCommand('job', [
      ['action', readString(args.action)],
      ['jobId', optionalString(args.jobId)],
      ['waitMs', parsePositiveInteger(args.waitMs)],
    ]);
  }
  if (toolName === 'git') {
    return buildReadOnlyGitCommand(GitToolArgsSchema.parse(args));
  }
  if (toolName === 'web_search') {
    return formatToolCommand('web_search', [['query', readString(args.query)]]);
  }
  if (toolName === 'web_fetch') {
    return formatToolCommand('web_fetch', [['url', readString(args.url)]]);
  }
  if (toolName === 'ask_user') {
    return formatToolCommand('ask_user', [['question', readString(args.question)]]);
  }
  if (toolName === 'show_image') {
    return formatToolCommand('show_image', [['path', readString(args.path)]]);
  }
  if (toolName === 'gmail_search') {
    return formatToolCommand('gmail_search', [
      ['q', optionalString(args.q)],
      ['label', optionalString(args.label)],
      ['account', optionalString(args.account)],
      ['max', parsePositiveInteger(args.max)],
    ]);
  }
  if (toolName === 'gmail_read') {
    return formatToolCommand('gmail_read', [
      ['id', readString(args.id)],
      ['account', optionalString(args.account)],
      ['full', optionalBoolean(args.full)],
    ]);
  }
  if (toolName === 'gmail_labels') {
    return formatToolCommand('gmail_labels', [['account', optionalString(args.account)]]);
  }
  if (toolName === 'change_approach') {
    return formatToolCommand('change_approach', [['title', readString(args.title)], ['rollback', optionalBoolean(args.rollback)]]);
  }
  if (toolName === 'run_check') {
    return formatToolCommand('run_check', [['command', readString(args.command)], ['cwd', readString(args.cwd)]]);
  }
  if (toolName === 'record_review') {
    return formatToolCommand('record_review', [['taskId', readString(args.taskId)], ['verdict', readString(args.verdict)]]);
  }
  if (toolName === 'decide') {
    return formatToolCommand('decide', [['approvalId', readString(args.approvalId)], ['decision', readString(args.decision)]]);
  }
  return formatToolCommand(toolName, []);
}

export function buildNativeToolRequestedCommand(call: RepoNativeToolCall): string {
  if (call.toolName === 'git') {
    return buildReadOnlyGitCommand(call.args);
  }
  return buildRepoToolRequestedCommand(call.toolName, call.args);
}

function parseEffectiveReadArgs(command: string, fallbackArgs: JsonObject): JsonObject {
  const match = /^read path=("(?:(?:\\")|[^"])*"|\S+) offset=(\d+)(?: limit=(\d+))?/u.exec(command.trim());
  if (!match) {
    return fallbackArgs;
  }
  let pathText = readString(fallbackArgs.path);
  try {
    const parsedPath = parseJsonValueText(match[1]);
    pathText = typeof parsedPath === 'string' ? parsedPath : pathText;
  } catch {
    pathText = readString(fallbackArgs.path);
  }
  return {
    path: pathText,
    offset: Number.parseInt(match[2], 10),
    ...(match[3] ? { limit: Number.parseInt(match[3], 10) } : {}),
  };
}

export function buildEffectiveTranscriptAction(options: {
  toolName: string;
  rawArgs: JsonObject;
  commandToRun: string;
}): ToolTranscriptAction {
  if (options.toolName === 'read') {
    return { toolName: options.toolName, args: parseEffectiveReadArgs(options.commandToRun, options.rawArgs) };
  }
  return { toolName: options.toolName, args: options.rawArgs };
}

/** Serialized-argument size above which a move-on refusal is kept as a shortened copy in the re-sent history. */
export const REJECTED_ARGS_SHORTEN_LIMIT = 512;

/** Leading chars kept of each long string; a real excerpt, unlike a placeholder, is not copied back as a call. */
const REJECTED_ARGS_EXCERPT_CHARS = 40;

/** Strings up to this length stay whole: cutting them would save less than the cut marker costs. */
const REJECTED_ARGS_KEEP_WHOLE_CHARS = REJECTED_ARGS_EXCERPT_CHARS * 2;

function shortenRejectedValue(value: JsonValue): JsonValue {
  if (typeof value === 'string') {
    return value.length <= REJECTED_ARGS_KEEP_WHOLE_CHARS
      ? value
      : `${value.slice(0, REJECTED_ARGS_EXCERPT_CHARS)}${formatRejectedCallCut(value.length - REJECTED_ARGS_EXCERPT_CHARS)}`;
  }
  if (Array.isArray(value)) return value.map(shortenRejectedValue);
  return isJsonObject(value) ? shortenRejectedObject(value) : value;
}

function shortenRejectedObject(value: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shortenRejectedValue(entry)]));
}

/** What a refusal asks of the model: send the call again (kept whole) or do something else (shortened when long). */
export type RejectedCallFollowUp = 'resend' | 'move_on';

/** Transcript action for a call refused before execution: whole for a resend or a small payload, else shortened. */
export function buildRejectedTranscriptAction(options: {
  toolName: string;
  rawArgs: JsonObject;
  commandToRun: string;
  followUp: RejectedCallFollowUp;
}): ToolTranscriptAction {
  const effective = buildEffectiveTranscriptAction(options);
  if (options.followUp === 'resend' || JSON.stringify(effective.args).length <= REJECTED_ARGS_SHORTEN_LIMIT) {
    return effective;
  }
  return { toolName: effective.toolName, args: shortenRejectedObject(effective.args) };
}

function failure(toolType: string, command: string, reason: string): RepoToolExecution {
  return { ok: false, command, reason, toolType, rejectionKind: 'failed' };
}

/** A path outside the repository root or ignored by policy: refused, not failed. */
function refused(toolType: string, command: string, reason: string): RepoToolExecution {
  return { ok: false, command, reason, toolType, rejectionKind: 'safety' };
}

// ---------------------------------------------------------------------------
// Output ordering — find and ls must agree on it
// ---------------------------------------------------------------------------

function compareDisplayNames(left: string, right: string): number {
  return left.localeCompare(right);
}

// ---------------------------------------------------------------------------
// Glob matching
// ---------------------------------------------------------------------------

function globToRegExp(glob: string): RegExp {
  let pattern = '^';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') {
      // `**/` spans zero or more directories, so `**/name.md` also matches a
      // search-root `name.md`. A bare `**` stays a cross-separator wildcard.
      if (glob[index + 2] === '/') {
        pattern += '(?:.*/)?';
        index += 2;
        continue;
      }
      pattern += '.*';
      index += 1;
      continue;
    }
    if (char === '*') {
      pattern += '[^/]*';
      continue;
    }
    if (char === '?') {
      pattern += '[^/]';
      continue;
    }
    if ('\\.[]{}()+^$|'.includes(char)) {
      pattern += `\\${char}`;
      continue;
    }
    pattern += char;
  }
  pattern += '$';
  return new RegExp(pattern, 'iu');
}

function matchesGlob(relativePath: string, globText: string): boolean {
  const normalizedPath = toPosixPath(relativePath);
  const normalizedGlob = toPosixPath(globText.trim());
  if (!normalizedGlob) {
    return true;
  }
  const target = normalizedGlob.includes('/') ? normalizedPath : posix.basename(normalizedPath);
  return globToRegExp(normalizedGlob).test(target);
}

function listFilesRecursive(
  currentAbsolutePath: string,
  currentRelativePath: string,
  ignorePolicy: IgnorePolicy,
  includeFiles: string[],
): void {
  for (const entry of readdirSync(currentAbsolutePath, { withFileTypes: true })) {
    const nextRelativePath = currentRelativePath ? `${currentRelativePath}/${entry.name}` : entry.name;
    if (isRepoRelativePathIgnored(nextRelativePath, ignorePolicy)) {
      continue;
    }
    const nextAbsolutePath = join(currentAbsolutePath, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(nextAbsolutePath, nextRelativePath, ignorePolicy, includeFiles);
      continue;
    }
    if (entry.isFile()) {
      includeFiles.push(toPosixPath(nextRelativePath));
    }
  }
}

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

function formatNumberedTextBlock(lines: string[], startLine: number): string {
  return lines.map((line, index) => `${startLine + index}: ${line}`).join('\n');
}

export function planRead(
  args: JsonObject,
  repoRoot: string,
  ignorePolicy: IgnorePolicy,
  fileReadStateByPath?: Map<string, FileReadState>,
  expandReads = true,
): ReadPlan | FailedPlan {
  const commandPath = readString(args.path);
  const requestedCommand = buildRepoToolRequestedCommand('read', args);
  const offset = resolvePositiveInteger(args.offset, 1, 'offset must be a positive integer');
  if (typeof offset === 'string') {
    return { ok: false, command: requestedCommand, reason: offset };
  }
  const limit = resolveOptionalPositiveInteger(args.limit, 'limit must be a positive integer');
  if (typeof limit === 'string') {
    return { ok: false, command: requestedCommand, reason: limit };
  }
  const resolvedPath = resolveRepoScopedPath(repoRoot, args.path);
  if (!resolvedPath) {
    return { ok: false, command: requestedCommand, reason: 'path must stay within the repository root' };
  }
  if (isRepoRelativePathIgnored(resolvedPath.relativePath, ignorePolicy)) {
    return { ok: false, command: requestedCommand, reason: 'path is ignored by runtime policy' };
  }
  if (!existsSync(resolvedPath.absolutePath)) {
    return { ok: false, command: requestedCommand, reason: 'path is not a readable file' };
  }
  if (!statSync(resolvedPath.absolutePath).isFile()) {
    return { ok: false, command: requestedCommand, reason: 'path is not a readable file' };
  }
  const fileLines = describeFileLines(resolvedPath.absolutePath);
  if (fileLines.kind === 'too_large') {
    return {
      ok: false,
      command: requestedCommand,
      reason: `file is ${fileLines.bytes} bytes; read supports files up to ${READ_MAX_BYTES} bytes — use grep to extract the lines you need`,
    };
  }
  const displayPath = resolvedPath.relativePath;
  if (fileLines.kind === 'binary') {
    return { ok: false, command: requestedCommand, reason: `${displayPath} is a binary file; read shows text files only` };
  }

  const { lines } = fileLines;
  const pathKey = buildReadPathKey(displayPath);
  const pastEnd = lines.length > 0 && offset > lines.length;
  const totalEndLineExclusive = lines.length + 1;
  // A past-end offset is a wrong guess at the file's length; its tail is what the model was looking for.
  const startLine = pastEnd ? Math.max(1, lines.length - (limit ?? READ_PAST_END_WINDOW_LINES) + 1) : offset;
  const requestedEndExclusive = limit === undefined
    ? totalEndLineExclusive
    : Math.max(startLine + 1, Math.min(startLine + limit, totalEndLineExclusive));
  const state = fileReadStateByPath ? getOrCreateFileReadState(fileReadStateByPath, pathKey) : null;
  // Both modes skip lines already returned. expandReads decides only whether the window may run
  // past the requested limit to end of file.
  const returnedRanges = state?.mergedReturnedRanges ?? [];
  const hasReturnedRanges = returnedRanges.length > 0;
  // An empty file has nothing to return at any offset.
  const unreadRange = lines.length === 0
    ? { start: 1, end: 1, hasUnread: false }
    : findContiguousUnreadRange({
      requestedStart: startLine,
      totalEnd: expandReads && hasReturnedRanges ? totalEndLineExclusive : requestedEndExclusive,
      returnedRanges,
    });

  return {
    requestedCommand,
    commandPath,
    requestedStartLine: startLine,
    requestedEndLine: requestedEndExclusive - 1,
    effectiveStartLine: unreadRange.start,
    effectiveEndLineExclusive: unreadRange.end,
    totalEndLineExclusive,
    pathKey,
    displayPath,
    lines,
    hasUnread: unreadRange.hasUnread,
    noUnreadOutput: unreadRange.hasUnread
      ? null
      : lines.length === 0
        ? `${displayPath} is empty (0 lines).`
        : `Lines ${startLine}-${requestedEndExclusive - 1} of ${displayPath} were already returned in this run. Read a different range, or edit/write the file to re-read it.`,
    pastEndOffset: pastEnd ? offset : null,
  };
}

/** Says the offset was past the end, naming only the lines this read actually returns. */
function describePastEnd(plan: ReadPlan, offset: number): string {
  const lineCount = plan.totalEndLineExclusive - 1;
  const shown = plan.hasUnread ? `; showing lines ${plan.effectiveStartLine}-${plan.effectiveEndLineExclusive - 1}` : '';
  return `offset ${offset} is past the end of ${plan.displayPath} (${formatLineCount(lineCount)})${shown}.`;
}

export function buildReadExecution(
  toolName: string,
  plan: ReadPlan,
): RepoToolExecution {
  const readFile = {
    commandPath: plan.commandPath,
    pathKey: plan.pathKey,
    displayPath: plan.displayPath,
    startLine: plan.effectiveStartLine,
    endLineExclusive: plan.hasUnread ? plan.effectiveEndLineExclusive : plan.effectiveStartLine,
    totalEndLineExclusive: plan.totalEndLineExclusive,
    hasUnread: plan.hasUnread,
  };
  const noticePrefix = plan.pastEndOffset === null ? '' : `${describePastEnd(plan, plan.pastEndOffset)}\n`;
  if (!plan.hasUnread) {
    return {
      ok: true,
      requestedCommand: plan.requestedCommand,
      command: plan.requestedCommand,
      exitCode: 0,
      output: `${noticePrefix}${String(plan.noUnreadOutput || '').trim()}`,
      toolType: toolName,
      outputUnit: 'lines',
      readFile,
      lineReadStats: { lineReadCalls: 0, lineReadLinesTotal: 0, lineReadTokensTotal: 0 },
    };
  }

  const selectedLines = plan.lines.slice(plan.effectiveStartLine - 1, plan.effectiveEndLineExclusive - 1);
  const numberedText = formatNumberedTextBlock(selectedLines, plan.effectiveStartLine).trim();
  // Marking the last line stops models from probing past it.
  const lineCount = plan.totalEndLineExclusive - 1;
  return {
    ok: true,
    requestedCommand: plan.requestedCommand,
    command: buildReadCommand(
      plan.commandPath,
      plan.effectiveStartLine,
      plan.effectiveEndLineExclusive - plan.effectiveStartLine,
    ),
    exitCode: 0,
    output: noticePrefix + (plan.effectiveEndLineExclusive === plan.totalEndLineExclusive
      ? `${numberedText}\n(end of file: ${formatLineCount(lineCount)})`
      : numberedText),
    toolType: toolName,
    outputUnit: 'lines',
    continueArgument: 'offset',
    readFile,
    lineReadStats: {
      lineReadCalls: 1,
      lineReadLinesTotal: selectedLines.length,
      lineReadTokensTotal: Math.max(1, estimateTokenCount(undefined, selectedLines.join('\n'))),
    },
  };
}

// ---------------------------------------------------------------------------
// grep — argv is built here, never parsed from a model-authored string
// ---------------------------------------------------------------------------

function buildGrepArgs(
  args: GrepToolArgs,
  ignorePolicy: IgnorePolicy,
  searchPath: string,
): string[] {
  // '/' separators on every platform, so grep paths match the ones find, ls, and read print.
  // --engine auto switches to PCRE2 only for patterns the default engine refuses (backreferences, lookaround).
  const argv = ['--no-ignore', '--color', 'never', '--path-separator', '/', '--engine', 'auto'];
  if (args.filesOnly) argv.push('--files-with-matches');
  else argv.push('--line-number', '--with-filename');
  argv.push(args.ignoreCase === false ? '--case-sensitive' : '--ignore-case');
  if (args.literal) argv.push('--fixed-strings');
  if (args.context) argv.push('--context', String(args.context));
  if (args.before) argv.push('--before-context', String(args.before));
  if (args.after) argv.push('--after-context', String(args.after));
  if (args.glob) argv.push('--iglob', args.glob);
  // Parity with isRepoRelativePathIgnored: names are ignored case-insensitively and whether the
  // segment is a directory or a plain file; paths exclude the entry itself and its contents.
  for (const name of ignorePolicy.names) {
    argv.push('--iglob', `!**/${name}`, '--iglob', `!**/${name}/**`);
  }
  for (const ignoredPath of ignorePolicy.paths) {
    argv.push('--iglob', `!${ignoredPath}`, '--iglob', `!${ignoredPath}/**`);
  }
  argv.push('--regexp', args.pattern, '--', searchPath);
  return argv;
}

const GREP_MATCH_LINE_PATTERN = /^.+?:\d+:/u;

/**
 * Applies `limit` to match lines only. With context enabled, rg interleaves `path-12-text`
 * context lines and `--` group separators; counting those as matches made the cap fire early and
 * the "more matches" figure wrong.
 */
function truncateGrepOutput(outputLines: string[], limit: number): string {
  let totalMatches = 0;
  let lastRetainedMatchIndex = -1;
  let cutIndex = -1;
  for (let index = 0; index < outputLines.length; index += 1) {
    if (!GREP_MATCH_LINE_PATTERN.test(outputLines[index])) {
      continue;
    }
    totalMatches += 1;
    if (totalMatches <= limit) {
      lastRetainedMatchIndex = index;
      continue;
    }
    if (cutIndex === -1) {
      const separatorIndex = outputLines.lastIndexOf('--', index - 1);
      cutIndex = separatorIndex > lastRetainedMatchIndex ? separatorIndex : index;
    }
  }
  if (cutIndex === -1) {
    return outputLines.join('\n');
  }
  return `${outputLines.slice(0, cutIndex).join('\n')}\n... ${totalMatches - limit} more matches beyond limit=${limit}; narrow the pattern, glob, or path.`;
}

function truncateGrepFiles(outputLines: string[], limit: number): string {
  if (outputLines.length <= limit) {
    return outputLines.join('\n');
  }
  return `${outputLines.slice(0, limit).join('\n')}\n... ${outputLines.length - limit} more files beyond limit=${limit}; narrow the pattern, glob, or path.`;
}

function truncateGrepLines(output: string, maxLines: number | undefined): string {
  if (maxLines === undefined) {
    return output;
  }
  const outputLines = output.split('\n');
  if (outputLines.length <= maxLines) {
    return output;
  }
  const matchNotice = outputLines.at(-1)?.startsWith('... ') === true ? outputLines.at(-1) : undefined;
  const bodyLines = matchNotice === undefined ? outputLines : outputLines.slice(0, -1);
  const noticeSlots = matchNotice === undefined ? 1 : 2;
  const visibleBodyLines = Math.max(0, maxLines - noticeSlots);
  const notice = `... ${bodyLines.length - visibleBodyLines} more lines beyond maxLines=${maxLines}; narrow the pattern, glob, or path.`;
  const shown = bodyLines.slice(0, visibleBodyLines);
  if (matchNotice !== undefined && maxLines > 1) {
    shown.push(matchNotice);
  }
  shown.push(notice);
  return shown.slice(0, maxLines).join('\n');
}

async function executeGrep(args: GrepToolArgs, context: RepoToolContext): Promise<RepoToolExecution> {
  const command = buildRepoToolRequestedCommand('grep', args);
  const resolvedPath = resolveRepoScopedPath(context.repoRoot, args.path ?? '.');
  if (!resolvedPath) {
    return refused('grep', command, 'path must stay within the repository root');
  }
  if (isRepoRelativePathIgnored(resolvedPath.relativePath, context.ignorePolicy)) {
    return refused('grep', command, 'path is ignored by runtime policy');
  }
  if (!existsSync(resolvedPath.absolutePath)) {
    return failure('grep', command, 'path is not a readable file or directory');
  }

  const filesOnly = args.filesOnly === true;
  const limit = args.limit ?? GREP_DEFAULT_LIMIT;
  const searchPath = resolvedPath.relativePath === '' ? '.' : resolvedPath.relativePath;
  const result = await spawnDirectCommand('rg', buildGrepArgs(args, context.ignorePolicy, searchPath), {
    cwd: context.repoRoot,
    abortSignal: context.abortSignal,
  });
  // rg exit codes: 0 = matches, 1 = no matches, 2 = error.
  if (result.exitCode >= 2) {
    return failure('grep', command, `rg failed: ${result.output || `exit ${result.exitCode}`}`);
  }
  // A root search prints paths as './src/a.ts'; the prefix goes so they match find, ls, and read.
  const matchLines = result.stdout.split('\n')
    .map((line) => line.replace(/\r$/u, ''))
    .map((line) => (searchPath === '.' && line.startsWith('./') ? line.slice(2) : line))
    .filter(Boolean);
  if (matchLines.length === 0) {
    return {
      ok: true, requestedCommand: command, command, exitCode: 0,
      output: 'No matches found.', toolType: 'grep', outputUnit: filesOnly ? 'files' : 'lines',
    };
  }
  const output = filesOnly
    ? truncateGrepFiles(matchLines, limit)
    : truncateGrepLines(truncateGrepOutput(matchLines, limit), args.maxLines);
  return { ok: true, requestedCommand: command, command, exitCode: 0, output, toolType: 'grep', outputUnit: filesOnly ? 'files' : 'lines' };
}

// ---------------------------------------------------------------------------
// find
// ---------------------------------------------------------------------------

/** A `find`/`ls` entry: the name as listed, then the file's line count. */
function labelListedFile(directory: string, name: string): string {
  return `${name} ${formatFileLines(describeFileLines(join(directory, name)))}`;
}

function executeFind(args: FindToolArgs, context: RepoToolContext): RepoToolExecution {
  const command = buildRepoToolRequestedCommand('find', args);
  const resolvedPath = resolveRepoScopedPath(context.repoRoot, args.path ?? '.');
  if (!resolvedPath) {
    return refused('find', command, 'path must stay within the repository root');
  }
  if (isRepoRelativePathIgnored(resolvedPath.relativePath, context.ignorePolicy)) {
    return refused('find', command, 'path is ignored by runtime policy');
  }
  if (!existsSync(resolvedPath.absolutePath) || !statSync(resolvedPath.absolutePath).isDirectory()) {
    return failure('find', command, 'path is not a readable directory');
  }

  // The walk must carry repository-root-relative paths, because that is the frame
  // ignorePolicy.paths is written in. The glob and the output are search-directory
  // relative, so the base prefix comes back off before matching.
  const basePath = resolvedPath.relativePath;
  const repoRelativeFiles: string[] = [];
  listFilesRecursive(resolvedPath.absolutePath, basePath, context.ignorePolicy, repoRelativeFiles);
  const basePrefixLength = basePath ? basePath.length + 1 : 0;
  const filtered = repoRelativeFiles
    .map((repoRelativePath) => repoRelativePath.slice(basePrefixLength))
    .filter((searchRelativePath) => matchesGlob(searchRelativePath, args.pattern))
    .sort(compareDisplayNames);
  const limit = args.limit ?? FIND_DEFAULT_LIMIT;
  const truncated = filtered.length > limit;
  const shown = filtered.slice(0, limit).map((searchRelativePath) => labelListedFile(resolvedPath.absolutePath, searchRelativePath));
  const output = filtered.length === 0
    ? 'No files matched.'
    : truncated
      ? `${shown.join('\n')}\n... ${filtered.length - limit} more files beyond limit=${limit}; narrow the pattern or path.`
      : shown.join('\n');
  return { ok: true, requestedCommand: command, command, exitCode: 0, output, toolType: 'find', outputUnit: 'files' };
}

// ---------------------------------------------------------------------------
// ls
// ---------------------------------------------------------------------------

function executeLsNamedFiles(
  paths: readonly string[],
  args: LsToolArgs,
  context: RepoToolContext,
  command: string,
): RepoToolExecution {
  const limit = args.limit ?? LS_DEFAULT_LIMIT;
  if (paths.length > limit) {
    return failure('ls', command, `limit=${limit} would omit ${paths.length - limit} named files; raise limit or provide fewer paths`);
  }
  const labels: string[] = [];
  for (const filePath of paths) {
    const resolvedFile = resolveRepoScopedPath(context.repoRoot, filePath);
    if (!resolvedFile) {
      return refused('ls', command, 'path must stay within the repository root');
    }
    if (isRepoRelativePathIgnored(resolvedFile.relativePath, context.ignorePolicy)) {
      return refused('ls', command, 'path is ignored by runtime policy');
    }
    if (!existsSync(resolvedFile.absolutePath) || !statSync(resolvedFile.absolutePath).isFile()) {
      return failure('ls', command, `${resolvedFile.relativePath} is not a readable file`);
    }
    labels.push(labelListedFile(context.repoRoot, resolvedFile.relativePath));
  }
  return {
    ok: true,
    requestedCommand: command,
    command,
    exitCode: 0,
    output: labels.join('\n'),
    toolType: 'ls',
    outputUnit: 'files',
  };
}

function executeLs(args: LsToolArgs, context: RepoToolContext): RepoToolExecution {
  const command = buildRepoToolRequestedCommand('ls', args);
  if (Array.isArray(args.path)) {
    return executeLsNamedFiles(args.path, args, context, command);
  }
  const resolvedPath = resolveRepoScopedPath(context.repoRoot, args.path ?? '.');
  if (!resolvedPath) {
    return refused('ls', command, 'path must stay within the repository root');
  }
  if (isRepoRelativePathIgnored(resolvedPath.relativePath, context.ignorePolicy)) {
    return refused('ls', command, 'path is ignored by runtime policy');
  }
  if (!existsSync(resolvedPath.absolutePath) || !statSync(resolvedPath.absolutePath).isDirectory()) {
    return failure('ls', command, 'path is not a readable directory');
  }

  const basePath = resolvedPath.relativePath;
  const entries: { name: string; isFile: boolean }[] = [];
  for (const entry of readdirSync(resolvedPath.absolutePath, { withFileTypes: true })) {
    const entryRelativePath = basePath ? `${basePath}/${entry.name}` : entry.name;
    if (isRepoRelativePathIgnored(entryRelativePath, context.ignorePolicy)) {
      continue;
    }
    if (args.glob !== undefined && !matchesGlob(entry.name, args.glob)) {
      continue;
    }
    entries.push({ name: entry.isDirectory() ? `${entry.name}/` : entry.name, isFile: entry.isFile() });
  }
  entries.sort((left, right) => compareDisplayNames(left.name, right.name));
  const limit = args.limit ?? LS_DEFAULT_LIMIT;
  const truncated = entries.length > limit;
  const shown = entries.slice(0, limit).map((entry) => (entry.isFile ? labelListedFile(resolvedPath.absolutePath, entry.name) : entry.name));
  const output = entries.length === 0
    ? args.glob === undefined ? 'Directory is empty.' : 'No entries matched.'
    : truncated
      ? `${shown.join('\n')}\n... ${entries.length - limit} more entries beyond limit=${limit}.`
      : shown.join('\n');
  return { ok: true, requestedCommand: command, command, exitCode: 0, output, toolType: 'ls', outputUnit: 'files' };
}

// ---------------------------------------------------------------------------
// write / edit / run — implemented and tested, never exposed to the model.
// See EXPOSED_REPO_TOOL_NAMES in planner-protocol.ts.
// ---------------------------------------------------------------------------

function executeWrite(args: WriteToolArgs, context: RepoToolContext): RepoToolExecution {
  const command = buildRepoToolRequestedCommand('write', args);
  const resolvedPath = resolveRepoScopedPath(context.repoRoot, args.path);
  if (!resolvedPath) {
    return refused('write', command, 'path must stay within the repository root');
  }
  if (isRepoRelativePathIgnored(resolvedPath.relativePath, context.ignorePolicy)) {
    return refused('write', command, 'path is ignored by runtime policy');
  }
  mkdirSync(dirname(resolvedPath.absolutePath), { recursive: true });
  // Overwriting an existing uniformly-CRLF file keeps its endings; new files and
  // mixed/LF files are written exactly as the model composed them (LF).
  const overwriteTarget = existsSync(resolvedPath.absolutePath) && statSync(resolvedPath.absolutePath).isFile()
    ? readTextFileWithEncoding(resolvedPath.absolutePath)
    : null;
  const finalContent = overwriteTarget === null
    ? args.content
    : applyEolStyle(args.content, detectEolStyle(overwriteTarget));
  writeFileSync(resolvedPath.absolutePath, finalContent, 'utf8');
  return {
    ok: true, requestedCommand: command, command, exitCode: 0,
    output: `Wrote ${Buffer.byteLength(finalContent, 'utf8')} bytes to ${resolvedPath.relativePath} (${formatLineCount(splitSourceLines(args.content).length)}).`,
    toolType: 'write', outputUnit: 'lines',
    mutatedPath: resolvedPath.relativePath,
  };
}

type ResolvedEdit = { index: number; start: number; end: number; newText: string };

/** 1-based line number of a character offset in LF-normalized text. */
function lineNumberAt(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length;
}

const RECOPY_HINT = 'Re-read the file and copy oldText verbatim.';

/**
 * Names the longest line-prefix of oldText that does occur in the file and the first line after
 * it that does not, so the model sees where its copy diverged instead of a prefix that matches.
 */
function describeMissingOldText(originalText: string, oldText: string, index: number): string {
  const label = `edits[${index}].oldText not found in file`;
  const lines = oldText.split('\n');
  for (let count = lines.length - 1; count >= 1; count -= 1) {
    const start = originalText.indexOf(lines.slice(0, count).join('\n'));
    if (start < 0) continue;
    const fileLine = lineNumberAt(originalText, start);
    const fileLines = originalText.split('\n');
    const nextIndex = fileLine - 1 + count;
    const nextFileLine = fileLines[nextIndex];
    const atEnd = nextFileLine === undefined || (nextIndex === fileLines.length - 1 && nextFileLine === '');
    const actual = atEnd ? '"" (end of file)' : JSON.stringify(nextFileLine);
    return `${label}; oldText lines 1-${count} match at file line ${fileLine}, but oldText line ${count + 1} is ${JSON.stringify(lines[count])} while the file has ${actual}. ${RECOPY_HINT}`;
  }
  return `${label}; its first line does not occur anywhere: ${JSON.stringify(lines[0])}. ${RECOPY_HINT}`;
}

function resolveEdits(originalText: string, rawEdits: EditToolArgs['edits']): ResolvedEdit[] | string {
  const resolved: ResolvedEdit[] = [];
  const failures: string[] = [];
  for (const [index, { oldText, newText }] of rawEdits.entries()) {
    const start = originalText.indexOf(oldText);
    if (start < 0) {
      failures.push(describeMissingOldText(originalText, oldText, index));
      continue;
    }
    const second = originalText.indexOf(oldText, start + 1);
    if (second >= 0) {
      failures.push(`edits[${index}].oldText is not unique in file; it matches at file lines ${lineNumberAt(originalText, start)} and ${lineNumberAt(originalText, second)}. Extend oldText with neighbouring lines so it matches once.`);
      continue;
    }
    resolved.push({ index, start, end: start + oldText.length, newText });
  }
  if (failures.length > 0) {
    return failures.join('\n');
  }
  const ordered = [...resolved].sort((left, right) => left.start - right.start);
  for (let position = 1; position < ordered.length; position += 1) {
    if (ordered[position].start < ordered[position - 1].end) {
      const first = ordered[position - 1];
      const second = ordered[position];
      const range = (edit: ResolvedEdit) => `${lineNumberAt(originalText, edit.start)}-${lineNumberAt(originalText, Math.max(edit.start, edit.end - 1))}`;
      return `edits[${first.index}] (file lines ${range(first)}) and edits[${second.index}] (file lines ${range(second)}) overlap; merge them into one edit`;
    }
  }
  return ordered;
}

/** Where each edit's new text now sits, in file order, and the file's new length. */
function describePlacedEdits(updatedText: string, placed: readonly { start: number; length: number }[]): string {
  const totalLines = splitSourceLines(updatedText).length;
  const ranges = placed.map(({ start, length }) => {
    // A removal names the line its gap sits on, which is one past the end after removing the last line.
    const first = Math.min(lineNumberAt(updatedText, start), Math.max(totalLines, 1));
    return { first, last: length === 0 ? first : lineNumberAt(updatedText, start + length - 1), removed: length === 0 };
  });
  const label = ranges.length === 1 && ranges[0].first === ranges[0].last ? 'line' : 'lines';
  const text = ranges.map(({ first, last, removed }) => (removed ? `${first} (removed)` : first === last ? `${first}` : `${first}-${last}`));
  return `${label} ${text.join(', ')}; file now ${formatLineCount(totalLines)}`;
}

function executeEdit(args: EditToolArgs, context: RepoToolContext): RepoToolExecution {
  const command = buildRepoToolRequestedCommand('edit', args);
  const resolvedPath = resolveRepoScopedPath(context.repoRoot, args.path);
  if (!resolvedPath) {
    return refused('edit', command, 'path must stay within the repository root');
  }
  if (isRepoRelativePathIgnored(resolvedPath.relativePath, context.ignorePolicy)) {
    return refused('edit', command, 'path is ignored by runtime policy');
  }
  if (!existsSync(resolvedPath.absolutePath) || !statSync(resolvedPath.absolutePath).isFile()) {
    return failure('edit', command, 'path is not a readable file');
  }

  const rawText = readTextFileWithEncoding(resolvedPath.absolutePath);
  const eolStyle = detectEolStyle(rawText);
  // The model matches against LF (the read contract); the on-disk style is
  // re-applied on write-back so an edit never rewrites unrelated line endings.
  const originalText = toLfText(rawText);
  const resolved = resolveEdits(originalText, args.edits);
  if (typeof resolved === 'string') {
    return failure('edit', command, resolved);
  }
  let updatedText = '';
  let cursor = 0;
  const placed: { start: number; length: number }[] = [];
  for (const edit of resolved) {
    updatedText += originalText.slice(cursor, edit.start);
    placed.push({ start: updatedText.length, length: edit.newText.length });
    updatedText += edit.newText;
    cursor = edit.end;
  }
  updatedText += originalText.slice(cursor);
  writeFileSync(resolvedPath.absolutePath, applyEolStyle(updatedText, eolStyle), 'utf8');
  return {
    ok: true, requestedCommand: command, command, exitCode: 0,
    output: `Applied ${resolved.length} edit(s) to ${resolvedPath.relativePath}: ${describePlacedEdits(updatedText, placed)}.`,
    toolType: 'edit', outputUnit: 'lines',
    mutatedPath: resolvedPath.relativePath,
  };
}

async function executeRun(args: RunToolArgs, context: RepoToolContext): Promise<RepoToolExecution> {
  const command = buildRepoToolRequestedCommand('run', args);
  const cwd = resolveRepoScopedDirectory(context.repoRoot, args.cwd ?? '.');
  if (cwd === null) {
    return refused('run', command, 'cwd must be an existing directory inside the repository root');
  }
  const result = await runAgentCommand(args.command, {
    cwd: cwd.absolutePath,
    abortSignal: context.abortSignal,
    timeoutMs: resolveRunTimeoutMs(args),
    env: buildAgentRunEnv(context.agentRunId, context.agentServerUrl),
  });
  return {
    ok: true, requestedCommand: command, command,
    exitCode: result.exitCode, output: result.output, droppedBytes: result.droppedBytes,
    toolType: 'run', outputUnit: 'lines', outputKeep: runOutputKeep(args.command, result.output),
  };
}

/** A command that shows git history or dumps a file; git global options may precede the subcommand. */
const HEAD_FIRST_COMMAND = /^(?:git(?:\s+(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?))*\s+(?:log|show)\b|(?:cat|head)\s)/u;

/** A diff, log or file dump means most at its start; other commands put their verdict and errors last. */
function runOutputKeep(command: string, output: string): ToolOutputKeep {
  return containsUnifiedDiff(output) || commandTexts(command).some((text) => HEAD_FIRST_COMMAND.test(text)) ? 'head' : 'tail';
}

// ---------------------------------------------------------------------------
// Gmail — the three read-only mail tools
// ---------------------------------------------------------------------------

/** Why this call cannot be answered, phrased as the one thing a person can still do about it. */
function gmailUnavailable(gmail: GmailTools | undefined): string {
  return gmail === undefined
    ? `This run has no Gmail capability attached — connect a mailbox and switch mail on under ${GMAIL_SETTINGS_PATH}.`
    : `Gmail is not offering its tools — check ${GMAIL_SETTINGS_PATH}: the extension may be off, private mode on, or no mailbox connected.`;
}

/**
 * One mail read. The output is exactly what `GmailTools` returned — already wrapped as untrusted mail
 * and cut to the per-call ceiling — and a refusal or a thrown `GmailError` costs one failed tool result
 * rather than the run.
 */
async function executeGmailTool(options: {
  toolName: GmailToolName;
  command: string;
  unit: ToolOutputTruncationUnit;
  context: RepoToolContext;
  read: (gmail: GmailTools, mail: GmailToolContext) => Promise<string>;
}): Promise<RepoToolExecution> {
  const gmail = options.context.gmail;
  if (gmail === undefined || !gmail.offersTools()) {
    return failure(options.toolName, options.command, gmailUnavailable(gmail));
  }
  try {
    const output = await options.read(gmail, {
      budget: options.context.gmailBudget,
      signal: options.context.abortSignal ?? null,
    });
    return {
      ok: true, requestedCommand: options.command, command: options.command, exitCode: 0,
      output, toolType: options.toolName, outputUnit: options.unit,
    };
  } catch (error) {
    return failure(options.toolName, options.command, error instanceof Error ? error.message : String(error));
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

async function executeRepoToolUnguarded(
  call: RepoExecutableToolCall,
  context: RepoToolContext,
): Promise<RepoToolExecution> {
  if (call.toolName === 'read') {
    const requestedCommand = buildRepoToolRequestedCommand('read', call.args);
    const resolvedPath = resolveRepoScopedPath(context.repoRoot, call.args.path);
    if (!resolvedPath) {
      return refused('read', requestedCommand, 'path must stay within the repository root');
    }
    if (isRepoRelativePathIgnored(resolvedPath.relativePath, context.ignorePolicy)) {
      return refused('read', requestedCommand, 'path is ignored by runtime policy');
    }
    if (isImagePath(resolvedPath.relativePath)) {
      return executeImageRead({
        args: call.args,
        requestedCommand,
        absolutePath: resolvedPath.absolutePath,
        displayPath: resolvedPath.relativePath,
        context,
      });
    }
    const plan = planRead(call.args, context.repoRoot, context.ignorePolicy, context.fileReadStateByPath, context.expandReads);
    return isFailedReadPlan(plan)
      ? failure('read', plan.command, plan.reason)
      : buildReadExecution('read', plan);
  }
  if (call.toolName === 'grep') {
    return executeGrep(call.args, context);
  }
  if (call.toolName === 'find') {
    return executeFind(call.args, context);
  }
  if (call.toolName === 'ls') {
    return executeLs(call.args, context);
  }
  if (call.toolName === 'write') {
    return executeWrite(call.args, context);
  }
  if (call.toolName === 'edit') {
    return executeEdit(call.args, context);
  }
  if (call.toolName === 'run') {
    return executeRun(call.args, context);
  }
  if (call.toolName === 'git') {
    return new ReadOnlyGitTool({
      repoRoot: context.repoRoot,
      ignorePolicy: context.ignorePolicy,
      abortSignal: context.abortSignal,
    }).execute(call.args);
  }
  if (call.toolName === 'show_image') {
    const requestedCommand = buildRepoToolRequestedCommand('show_image', call.args);
    const resolvedPath = resolveRepoScopedPath(context.repoRoot, call.args.path);
    if (!resolvedPath) {
      return refused('show_image', requestedCommand, 'path must stay within the repository root');
    }
    if (isRepoRelativePathIgnored(resolvedPath.relativePath, context.ignorePolicy)) {
      return refused('show_image', requestedCommand, 'path is ignored by runtime policy');
    }
    return executeImageShow({ requestedCommand, absolutePath: resolvedPath.absolutePath, displayPath: resolvedPath.relativePath, context });
  }
  // Answered explicitly because the tail of this chain is `web_fetch`: a mail name that fell past here
  // would fetch a URL instead of reading a mailbox.
  if (call.toolName === 'gmail_search') {
    return executeGmailTool({
      toolName: 'gmail_search',
      command: buildRepoToolRequestedCommand('gmail_search', call.args),
      unit: 'results',
      context,
      read: (gmail, mail) => gmail.search(call.args, mail),
    });
  }
  if (call.toolName === 'gmail_read') {
    return executeGmailTool({
      toolName: 'gmail_read',
      command: buildRepoToolRequestedCommand('gmail_read', call.args),
      unit: 'characters',
      context,
      read: (gmail, mail) => gmail.read(call.args, mail),
    });
  }
  if (call.toolName === 'gmail_labels') {
    return executeGmailTool({
      toolName: 'gmail_labels',
      command: buildRepoToolRequestedCommand('gmail_labels', call.args),
      unit: 'results',
      context,
      read: (gmail, mail) => gmail.labels(call.args, mail),
    });
  }
  if (call.toolName === 'web_search') {
    const command = buildRepoToolRequestedCommand('web_search', call.args);
    try {
      const result = await context.webTools.search(call.args);
      return {
        ok: true, requestedCommand: command, command: result.command, exitCode: 0,
        output: result.output, toolType: 'web_search', outputUnit: 'results',
      };
    } catch (error) {
      return failure('web_search', command, error instanceof Error ? error.message : String(error));
    }
  }
  const command = buildRepoToolRequestedCommand('web_fetch', call.args);
  try {
    const result = await context.webTools.fetch(call.args);
    return {
      ok: true, requestedCommand: command, command: result.command, exitCode: 0,
      output: result.output, toolType: 'web_fetch', outputUnit: 'characters',
    };
  } catch (error) {
    return failure('web_fetch', command, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Native tools run synchronous fs calls that can throw (EPERM, ENOTDIR, delete races). A throw
 * must cost one failed tool result — the same price as any other failure — not the whole run:
 * nothing above this function catches.
 */
export async function executeRepoTool(
  call: RepoExecutableToolCall,
  context: RepoToolContext,
): Promise<RepoToolExecution> {
  try {
    return await executeRepoToolUnguarded(call, context);
  } catch (error) {
    return failure(
      call.toolName,
      buildNativeToolRequestedCommand(call),
      `tool error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
