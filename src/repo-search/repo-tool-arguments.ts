import {
  DEFAULT_JOB_WAIT_MS,
  DEFAULT_RUN_TIMEOUT_MS,
  MAX_JOB_WAIT_MS,
  MAX_RUN_TIMEOUT_MS,
} from './engine/run-limits.ts';
import {
  CHAT_QUESTION_MAX_CHOICES,
  OrchestratorChangeApproachArgsSchema,
  OrchestratorDecideArgsSchema,
  OrchestratorDispatchArgsSchema,
  OrchestratorRecordReviewArgsSchema,
  OrchestratorRunCheckArgsSchema,
  OrchestratorSavePlanArgsSchema,
  OrchestratorUpdateTasksArgsSchema,
} from '@siftkit/contracts';
import { z } from '../lib/zod.ts';

const PATH_CONTROL_ESCAPES = /[\t\n\r\b\f]/gu;
const COMMAND_PATH_CONTROL_ESCAPES = /(?<=\S)[\t\r\b\f](?=\S)/gu;
const CONTROL_ESCAPE_LETTERS: Record<string, string> = {
  '\t': 't',
  '\n': 'n',
  '\r': 'r',
  '\b': 'b',
  '\f': 'f',
};

function restoreWindowsSeparators(value: string, kind: 'path' | 'command'): string {
  return value.replace(kind === 'path' ? PATH_CONTROL_ESCAPES : COMMAND_PATH_CONTROL_ESCAPES, (match) => {
    const letter = CONTROL_ESCAPE_LETTERS[match];
    return letter === undefined ? match : `\\${letter}`;
  });
}

export function restoreModelCommandSeparators(value: string): string {
  return restoreWindowsSeparators(value, 'command');
}

const RequiredTrimmedTextSchema = z.string().trim().min(1);
const PathSchema = RequiredTrimmedTextSchema.transform((value) => restoreWindowsSeparators(value, 'path'));
// An empty or blank directory names the repository root, as an omitted one does.
const DirectoryPathSchema = z.string().trim().transform((value) => (value === '' ? '.' : restoreWindowsSeparators(value, 'path')));
const CommandSchema = RequiredTrimmedTextSchema.transform(restoreModelCommandSeparators);
const PositiveIntegerSchema = z.number().int().positive();
const VerbatimNonEmptyTextSchema = z.string().min(1);
const MAX_PATHS_PER_CALL = 32;
const GitRefSchema = RequiredTrimmedTextSchema
  .refine((value) => !value.startsWith('-'), 'Git refs must not begin with "-".')
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), 'Git refs must not contain ASCII control characters.');
const GitPathSchema = PathSchema.refine((value) => !value.startsWith('-'), 'Git paths must not begin with "-".');
const GitPathScopeSchema = z.union([
  GitPathSchema,
  z.array(GitPathSchema).min(1).max(MAX_PATHS_PER_CALL),
]);

export const ReadToolArgsSchema = z.object({
  path: PathSchema.describe('Path to the file to read, relative to the repository root'),
  offset: PositiveIntegerSchema.describe('Line number to start reading from (1-indexed)').optional(),
  limit: PositiveIntegerSchema.describe('Maximum number of lines to read').optional(),
}).strict();

export const GrepToolArgsSchema = z.object({
  pattern: RequiredTrimmedTextSchema.describe('Search pattern (regex, or literal string when literal=true)'),
  path: PathSchema.describe('Directory or file to search, relative to the repository root (default: repository root)').optional(),
  glob: RequiredTrimmedTextSchema.describe("Filter files by glob pattern, e.g. '*.ts' or 'src/**/*.test.ts'").optional(),
  ignoreCase: z.boolean().describe('Case-insensitive search (default: true)').optional(),
  literal: z.boolean().describe('Treat pattern as a literal string instead of a regex (default: false)').optional(),
  context: z.number().int().nonnegative().describe('Number of lines to show before and after each match (default: 0)').optional(),
  before: z.number().int().nonnegative().describe('Number of lines to show before each match; conflicts with context').optional(),
  after: z.number().int().nonnegative().describe('Number of lines to show after each match; conflicts with context').optional(),
  maxLines: PositiveIntegerSchema.describe('Maximum number of output lines, including any truncation notice').optional(),
  filesOnly: z.boolean().describe('Return each matching filename once instead of matching lines').optional(),
  limit: PositiveIntegerSchema.describe('Maximum number of matches to return (default: 100)').optional(),
}).strict().superRefine((args, context) => {
  if (args.context !== undefined && (args.before !== undefined || args.after !== undefined)) {
    context.addIssue({ code: 'custom', message: 'context cannot be combined with before or after.' });
  }
  if (args.filesOnly === true && (args.context !== undefined || args.before !== undefined || args.after !== undefined || args.maxLines !== undefined)) {
    context.addIssue({ code: 'custom', message: 'filesOnly cannot be combined with context, before, after, or maxLines.' });
  }
});

export const FindToolArgsSchema = z.object({
  pattern: RequiredTrimmedTextSchema.describe("Glob pattern to match files, e.g. '*.ts', '**/*.json', or 'src/**/*.test.ts'"),
  path: PathSchema.describe('Directory to search in, relative to the repository root (default: repository root)').optional(),
  limit: PositiveIntegerSchema.describe('Maximum number of results (default: 1000)').optional(),
}).strict();

export const LsToolArgsSchema = z.object({
  path: z.union([
    DirectoryPathSchema,
    z.array(PathSchema).min(1).max(MAX_PATHS_PER_CALL),
  ]).describe('Directory to list, or a non-empty bounded list of named files to count, relative to the repository root (default: repository root)').optional(),
  glob: RequiredTrimmedTextSchema.describe('Case-insensitive glob filter for immediate directory names, applied before limit').optional(),
  limit: PositiveIntegerSchema.describe('Maximum number of entries to return (default: 500)').optional(),
}).strict().refine((args) => !Array.isArray(args.path) || args.glob === undefined, {
  path: ['glob'], message: 'glob requires a directory path',
});

export const WriteToolArgsSchema = z.object({
  path: PathSchema.describe('Path to the file to write, relative to the repository root'),
  content: VerbatimNonEmptyTextSchema.describe('Content to write to the file'),
}).strict();

const EditReplacementSchema = z.object({
  oldText: VerbatimNonEmptyTextSchema.describe('Exact text for one targeted replacement. Must be unique in the original file and must not overlap any other edits[].oldText in the same call.'),
  newText: z.string().describe('Replacement text for this targeted edit.'),
}).strict();

export const EditToolArgsSchema = z.object({
  path: PathSchema.describe('Path to the file to edit, relative to the repository root'),
  edits: z.array(EditReplacementSchema)
    .min(1)
    .describe('One or more targeted replacements. Each edit is matched against the original file, not incrementally.'),
}).strict();

export const RunToolArgsSchema = z.object({
  command: CommandSchema.describe('Command to execute'),
  cwd: DirectoryPathSchema
    .describe('Repository-relative directory to execute in (optional, defaults to the repository root)')
    .optional(),
  timeoutMs: PositiveIntegerSchema.max(MAX_RUN_TIMEOUT_MS, `timeoutMs is at most ${MAX_RUN_TIMEOUT_MS}.`)
    .describe(`Timeout in milliseconds (optional, default ${DEFAULT_RUN_TIMEOUT_MS}, max ${MAX_RUN_TIMEOUT_MS})`)
    .optional(),
  background: z.boolean()
    .describe('Return at once with a job id and keep working; read the result with the job tool (default: false).')
    .optional(),
  escalate: z.boolean()
    .describe('Manual review in place of an automatic refusal. The command skips the pre-approval command checks (a path outside the repository root, a command that only reads, an unsupported validation pipeline, and the rest) and waits for a person to approve or deny it, in every approval mode; it never runs unchecked, and a call naming it is refused outright on a run with no approver. Use it only where a refusal blocked the exact command the task needs, never on ordinary commands.')
    .optional(),
}).strict();

/** How long a run may take: its own limit, or its kind's default. */
export function resolveRunTimeoutMs(args: Pick<RunToolArgs, 'timeoutMs'>): number {
  return args.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
}

const JobIdSchema = RequiredTrimmedTextSchema.describe('The id `run` returned, such as j1');
export const JobToolArgsSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('wait'),
    jobId: JobIdSchema,
    waitMs: PositiveIntegerSchema.max(MAX_JOB_WAIT_MS)
      .describe(`Longest wait in milliseconds (optional, default ${DEFAULT_JOB_WAIT_MS}, max ${MAX_JOB_WAIT_MS}); returns as soon as the job ends`).optional(),
  }).strict(),
  z.object({ action: z.literal('output'), jobId: JobIdSchema }).strict(),
  z.object({ action: z.literal('stop'), jobId: JobIdSchema }).strict(),
  z.object({ action: z.literal('list') }).strict(),
]);

export const GitToolArgsSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('status'),
    path: GitPathScopeSchema.optional(),
    limit: PositiveIntegerSchema.optional(),
  }).strict(),
  z.object({
    operation: z.literal('log'),
    limit: PositiveIntegerSchema.optional(),
    ref: GitRefSchema.optional(),
    path: GitPathSchema.optional(),
    patches: z.boolean().optional(),
  }).strict(),
  z.object({
    operation: z.literal('show'),
    ref: GitRefSchema,
    path: GitPathSchema.optional(),
  }).strict(),
  z.object({
    operation: z.literal('diff'),
    base: GitRefSchema.optional(),
    target: GitRefSchema.optional(),
    path: GitPathScopeSchema.optional(),
    stat: z.boolean().optional(),
  }).strict(),
  z.object({
    operation: z.literal('blame'),
    path: GitPathSchema,
    startLine: PositiveIntegerSchema.optional(),
    endLine: PositiveIntegerSchema.optional(),
  }).strict().superRefine((args, context) => {
    if ((args.startLine === undefined) !== (args.endLine === undefined)) {
      context.addIssue({ code: 'custom', message: 'startLine and endLine must be supplied together.' });
    } else if (args.startLine !== undefined && args.endLine !== undefined && args.startLine > args.endLine) {
      context.addIssue({ code: 'custom', message: 'startLine must not exceed endLine.' });
    }
  }),
  z.object({
    operation: z.literal('grep'),
    pattern: RequiredTrimmedTextSchema,
    ref: GitRefSchema.optional(),
    path: GitPathSchema.optional(),
    ignoreCase: z.boolean().optional(),
    limit: PositiveIntegerSchema.optional(),
  }).strict(),
  z.object({
    operation: z.literal('ls_files'),
    path: GitPathSchema.optional(),
    limit: PositiveIntegerSchema.optional(),
  }).strict(),
]);

export const WebSearchToolArgsSchema = z.object({
  query: RequiredTrimmedTextSchema,
  timeFilter: z.enum(['day', 'week', 'month', 'year']).optional(),
}).strict();

export const WebFetchToolArgsSchema = z.object({
  url: RequiredTrimmedTextSchema,
}).strict();

export const AskUserToolArgsSchema = z.object({
  question: RequiredTrimmedTextSchema,
  choices: z.array(RequiredTrimmedTextSchema).max(CHAT_QUESTION_MAX_CHOICES).optional(),
}).strict();

export const ShowImageToolArgsSchema = z.object({
  path: PathSchema,
}).strict();

/**
 * The three mail tools. The `Gmail.MaxMessages` ceiling on `max` is deliberately absent: it is runtime
 * config the client clamps against (`src/gmail/client.ts`), so naming it here would be a second copy of
 * a limit that can move in Settings. `GmailSearchArgs`, `GmailReadArgs` and `GmailLabelsArgs` in
 * `src/gmail/tools-types.ts` are the shapes these parse into.
 */
export const GmailSearchToolArgsSchema = z.object({
  q: RequiredTrimmedTextSchema.describe("Gmail's own search query, e.g. 'from:ana@example.com is:unread'").optional(),
  label: RequiredTrimmedTextSchema.describe('One label id or name to search within').optional(),
  account: RequiredTrimmedTextSchema.describe('One connected mailbox; omitted asks every connected one').optional(),
  max: PositiveIntegerSchema.describe('Maximum hits per mailbox, clamped to Gmail.MaxMessages').optional(),
}).strict();

export const GmailReadToolArgsSchema = z.object({
  id: RequiredTrimmedTextSchema.describe('The message id a gmail_search row returned'),
  account: RequiredTrimmedTextSchema.describe('The mailbox holding the id; omitted asks the connected ones in order').optional(),
  full: z.boolean().describe('Ask for more of the body than the default truncation').optional(),
}).strict();

export const GmailLabelsToolArgsSchema = z.object({
  account: RequiredTrimmedTextSchema.describe('One connected mailbox; omitted asks every connected one').optional(),
}).strict();

export const REPO_TOOL_ARGUMENT_SCHEMAS = {
  read: ReadToolArgsSchema,
  grep: GrepToolArgsSchema,
  find: FindToolArgsSchema,
  ls: LsToolArgsSchema,
  write: WriteToolArgsSchema,
  edit: EditToolArgsSchema,
  run: RunToolArgsSchema,
  job: JobToolArgsSchema,
  git: GitToolArgsSchema,
  web_search: WebSearchToolArgsSchema,
  web_fetch: WebFetchToolArgsSchema,
  ask_user: AskUserToolArgsSchema,
  show_image: ShowImageToolArgsSchema,
  gmail_search: GmailSearchToolArgsSchema,
  gmail_read: GmailReadToolArgsSchema,
  gmail_labels: GmailLabelsToolArgsSchema,
  save_plan: OrchestratorSavePlanArgsSchema,
  update_tasks: OrchestratorUpdateTasksArgsSchema,
  change_approach: OrchestratorChangeApproachArgsSchema,
  dispatch: OrchestratorDispatchArgsSchema,
  decide: OrchestratorDecideArgsSchema,
  run_check: OrchestratorRunCheckArgsSchema,
  record_review: OrchestratorRecordReviewArgsSchema,
} as const;

export type RepoToolName = keyof typeof REPO_TOOL_ARGUMENT_SCHEMAS;

const REPO_EXECUTABLE_TOOL_CALLS = [
  z.object({ toolName: z.literal('read'), args: ReadToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('grep'), args: GrepToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('find'), args: FindToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('ls'), args: LsToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('write'), args: WriteToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('edit'), args: EditToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('run'), args: RunToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('git'), args: GitToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('web_search'), args: WebSearchToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('web_fetch'), args: WebFetchToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('show_image'), args: ShowImageToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('gmail_search'), args: GmailSearchToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('gmail_read'), args: GmailReadToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('gmail_labels'), args: GmailLabelsToolArgsSchema }).strict(),
] as const;

/** What the repository executes; ask_user is answered by the person in the chat, never run here. */
export const RepoExecutableToolCallSchema = z.discriminatedUnion('toolName', REPO_EXECUTABLE_TOOL_CALLS);
/** Calls the orchestrator host executes against its run, never the repository tools. */
const ORCHESTRATOR_TOOL_CALLS = [
  z.object({ toolName: z.literal('save_plan'), args: OrchestratorSavePlanArgsSchema }).strict(),
  z.object({ toolName: z.literal('update_tasks'), args: OrchestratorUpdateTasksArgsSchema }).strict(),
  z.object({ toolName: z.literal('change_approach'), args: OrchestratorChangeApproachArgsSchema }).strict(),
  z.object({ toolName: z.literal('dispatch'), args: OrchestratorDispatchArgsSchema }).strict(),
  z.object({ toolName: z.literal('decide'), args: OrchestratorDecideArgsSchema }).strict(),
  z.object({ toolName: z.literal('run_check'), args: OrchestratorRunCheckArgsSchema }).strict(),
  z.object({ toolName: z.literal('record_review'), args: OrchestratorRecordReviewArgsSchema }).strict(),
] as const;
export const OrchestratorToolCallSchema = z.discriminatedUnion('toolName', [...ORCHESTRATOR_TOOL_CALLS]);
export type OrchestratorToolCall = z.infer<typeof OrchestratorToolCallSchema>;
const ORCHESTRATOR_TOOL_CALL_NAMES = new Set<string>(ORCHESTRATOR_TOOL_CALLS.map((call) => call.shape.toolName.value));

export const RepoNativeToolCallSchema = z.discriminatedUnion('toolName', [
  ...REPO_EXECUTABLE_TOOL_CALLS,
  z.object({ toolName: z.literal('ask_user'), args: AskUserToolArgsSchema }).strict(),
  z.object({ toolName: z.literal('job'), args: JobToolArgsSchema }).strict(),
  ...ORCHESTRATOR_TOOL_CALLS,
]);

export type RepoNativeToolCall = z.infer<typeof RepoNativeToolCallSchema>;

export function isOrchestratorToolCall(call: RepoNativeToolCall): call is OrchestratorToolCall {
  return isOrchestratorToolName(call.toolName);
}

export function isOrchestratorToolName(toolName: string): boolean {
  return ORCHESTRATOR_TOOL_CALL_NAMES.has(toolName);
}
export type RepoExecutableToolCall = z.infer<typeof RepoExecutableToolCallSchema>;
export type ReadToolArgs = z.infer<typeof ReadToolArgsSchema>;
export type GrepToolArgs = z.infer<typeof GrepToolArgsSchema>;
export type FindToolArgs = z.infer<typeof FindToolArgsSchema>;
export type LsToolArgs = z.infer<typeof LsToolArgsSchema>;
export type WriteToolArgs = z.infer<typeof WriteToolArgsSchema>;
export type EditToolArgs = z.infer<typeof EditToolArgsSchema>;
export type RunToolArgs = z.infer<typeof RunToolArgsSchema>;
export type JobToolArgs = z.infer<typeof JobToolArgsSchema>;
export type GitToolArgs = z.infer<typeof GitToolArgsSchema>;
export type WebSearchToolArgs = z.infer<typeof WebSearchToolArgsSchema>;
export type WebFetchToolArgs = z.infer<typeof WebFetchToolArgsSchema>;
export type AskUserToolArgs = z.infer<typeof AskUserToolArgsSchema>;
export type GmailSearchToolArgs = z.infer<typeof GmailSearchToolArgsSchema>;
export type GmailReadToolArgs = z.infer<typeof GmailReadToolArgsSchema>;
export type GmailLabelsToolArgs = z.infer<typeof GmailLabelsToolArgsSchema>;
