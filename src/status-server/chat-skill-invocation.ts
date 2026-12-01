import { SkillNameSchema, renderSkillInvocation } from '@siftkit/contracts';
import { toError } from '../lib/errors.ts';
import type { JsonObject } from '../lib/json-types.ts';
import { SkillError, SkillStore, getSkillsRoot } from '../skills/skill-store.ts';
import type { ChatRequestRejection } from './chat-route-request-normalizers.ts';

/** Renders `/skillName` ahead of the typed text; no skill keeps the text, a missing or invalid one is a rejection. */
export function expandSkillContent(skillName: string | undefined, typed: string): string | ChatRequestRejection {
  if (skillName === undefined) return typed;
  try {
    return renderSkillInvocation(new SkillStore(getSkillsRoot()).resolveForInvocation(skillName), typed);
  } catch (error) {
    if (error instanceof SkillError) return { error: error.message };
    throw toError(error);
  }
}

/** Replaces `content` with the expanded skill and drops `skill`; a body without `skill` is unchanged. */
export function applySkillToBody(body: JsonObject): { body: JsonObject } | ChatRequestRejection {
  const { skill, ...rest } = body;
  if (skill === undefined) return { body };
  const name = SkillNameSchema.safeParse(skill);
  if (!name.success) return { error: name.error.issues.map((issue) => issue.message).join('; ') };
  if (typeof body.content !== 'string') return { error: 'Expected content to be a string.' };
  const content = expandSkillContent(name.data, body.content);
  return typeof content === 'string' ? { body: { ...rest, content } } : content;
}
