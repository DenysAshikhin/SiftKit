/** Tools offered to non-interactive repository search. */
export const EXPOSED_REPO_TOOL_NAMES = [
  'read',
  'grep',
  'find',
  'ls',
  'git',
  'web_search',
  'web_fetch',
] as const;

/** Full repository tool surface for human-approved runs. */
export const INTERACTIVE_REPO_TOOL_NAMES = [
  ...EXPOSED_REPO_TOOL_NAMES,
  'write',
  'edit',
  'run',
] as const;

/** Tools only a web chat can serve: they need a person looking at the conversation. */
export const WEB_CHAT_TOOL_NAMES = [
  'ask_user',
  'show_image',
] as const;

/** Offered beside `run` to a run that owns background jobs. */
export const BACKGROUND_JOB_TOOL_NAME = 'job' as const;

/** Tools that ride on top of any surface, so they never turn a full one into a restricted one. */
export const RIDING_TOOL_NAMES = [...WEB_CHAT_TOOL_NAMES, BACKGROUND_JOB_TOOL_NAME] as const;

/**
 * The read-only mail tools. They belong to no fixed surface: only the Gmail extension offers them,
 * one call per read, and the credential decision was already made in Settings — which is why they
 * travel as their own list instead of joining `EXPOSED_REPO_TOOL_NAMES` or riding `RIDING_TOOL_NAMES`.
 */
export const GMAIL_TOOL_NAMES = ['gmail_search', 'gmail_read', 'gmail_labels'] as const;
export type GmailToolName = (typeof GMAIL_TOOL_NAMES)[number];

/**
 * The operation each mail tool performs, spelled the way a transcript or an activity summary names it
 * (`gmail·search`). One spelling shared by the activity subject and the summary label so a mail row reads
 * identically wherever it is shown, and carries nothing but the operation.
 */
export const GMAIL_TOOL_OPERATIONS: Record<GmailToolName, string> = {
  gmail_search: 'gmail·search',
  gmail_read: 'gmail·read',
  gmail_labels: 'gmail·labels',
};

const GMAIL_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(GMAIL_TOOL_NAMES);

export function isGmailToolName(toolName: string): toolName is GmailToolName {
  return GMAIL_TOOL_NAME_SET.has(toolName);
}

/** Tools only an orchestrator parent is offered: the host executes them against its run. */
export const ORCHESTRATOR_TOOL_NAMES = [
  'save_plan',
  'update_tasks',
  'change_approach',
  'dispatch',
  'decide',
  'run_check',
  'record_review',
] as const;
export type OrchestratorToolName = (typeof ORCHESTRATOR_TOOL_NAMES)[number];
