import { ToolActivitySchema, type ToolActivity, type ToolActivityKind, type ToolActivitySubject } from '@siftkit/contracts';

import type { RepoNativeToolCall } from './repo-tool-arguments.ts';
import { GMAIL_TOOL_OPERATIONS } from '../planner-protocol/repo-search.ts';
import { isValidationCommand } from './engine/validation-command-output-policy.ts';

function deriveActivityKind(call: RepoNativeToolCall): ToolActivityKind {
  switch (call.toolName) {
    case 'read':
      return 'read';
    case 'grep':
    case 'find':
    case 'ls':
    case 'git':
      return 'search';
    // Reading a mailbox is its own activity: a mail row must never look like a code search.
    case 'gmail_search':
    case 'gmail_read':
    case 'gmail_labels':
      return 'mail';
    case 'write':
    case 'edit':
      return 'edit';
    case 'web_search':
      return 'web_search';
    case 'web_fetch':
      return 'web_fetch';
    case 'run':
      return isValidationCommand(call.args.command) ? 'validate' : 'command';
    case 'job':
      return 'command';
    case 'ask_user':
      return 'ask';
    case 'show_image':
      return 'image';
    case 'save_plan':
    case 'update_tasks':
    case 'change_approach':
    case 'dispatch':
    case 'decide':
    case 'run_check':
    case 'record_review':
      return 'orchestrate';
  }
}

function getFileSubject(path: string): ToolActivitySubject {
  const segments = path.replace(/\\/gu, '/').split('/').filter(Boolean);
  const value = segments[segments.length - 1];
  return value ? { kind: 'file', value } : { kind: 'none' };
}

function getActivitySubject(call: RepoNativeToolCall): ToolActivitySubject {
  switch (call.toolName) {
    case 'read':
    case 'write':
    case 'edit':
    case 'show_image':
      return getFileSubject(call.args.path);
    case 'web_fetch':
      try {
        const url = new URL(call.args.url);
        return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname
          ? { kind: 'host', value: url.hostname }
          : { kind: 'none' };
      } catch {
        return { kind: 'none' };
      }
    case 'gmail_search':
    case 'gmail_read':
    case 'gmail_labels':
      // The operation is the whole subject: a mailbox address or a message id belongs to the arguments,
      // not to a row that outlives the run.
      return { kind: 'mail', value: GMAIL_TOOL_OPERATIONS[call.toolName] };
    case 'grep':
    case 'find':
    case 'ls':
    case 'git':
    case 'run':
    case 'job':
    case 'web_search':
    case 'ask_user':
    case 'save_plan':
    case 'update_tasks':
    case 'change_approach':
    case 'dispatch':
    case 'decide':
    case 'run_check':
    case 'record_review':
      return { kind: 'none' };
  }
}

export function getToolActivity(call: RepoNativeToolCall): ToolActivity {
  return ToolActivitySchema.parse({
    activityKind: deriveActivityKind(call),
    activitySubject: getActivitySubject(call),
  });
}
