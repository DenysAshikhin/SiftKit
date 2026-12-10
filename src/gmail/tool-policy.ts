import { GMAIL_TOOL_NAMES } from '../planner-protocol/repo-search.ts';
import type { GmailTools } from './tools-types.ts';

const GMAIL_TOOL_NAME_SET = new Set<string>(GMAIL_TOOL_NAMES);

/**
 * The mail capability one surface has: the connected addresses it may read, or `undefined` for no mail
 * at all. `GmailTools.offersTools()` is the single answer to "extension on, private mode off, a
 * mailbox connected", so this adds no rule of its own — and the addresses it hands over are exactly
 * what the tool descriptions name, so a model is never told of a mailbox it cannot read.
 */
export function resolveGmailToolPolicy(gmail: GmailTools | undefined): readonly string[] | undefined {
  return gmail === undefined || !gmail.offersTools() ? undefined : gmail.accounts();
}

/**
 * A surface without the capability loses the three names and nothing else, in the caller's own order:
 * the sibling of `applyWebToolPolicy` (`src/web-search/tool-policy.ts:25-31`), so a preset that still
 * names a mail tool can never offer one that cannot answer. An address list with nothing in it is no
 * capability either — a mail tool with no mailbox has nothing to read.
 */
export function applyGmailToolPolicy(
  toolNames: readonly string[],
  policy: readonly string[] | undefined,
): string[] {
  const offering = policy !== undefined && policy.length > 0;
  return toolNames.filter((toolName) => offering || !GMAIL_TOOL_NAME_SET.has(toolName));
}
