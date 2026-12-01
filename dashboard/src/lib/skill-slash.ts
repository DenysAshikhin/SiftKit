import { comparePaths, type SkillSummary } from '@siftkit/contracts';

export type SlashMatch = { start: number; query: string };

const SLASH_TOKEN = /(?:^|\s)\/([a-z0-9-]*)$/u;

/** Finds a `/query` token ending at the caret, started at text start or after whitespace. */
export function findSlashQuery(text: string, caret: number): SlashMatch | null {
  const match = SLASH_TOKEN.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[1] ?? '';
  return { start: caret - query.length - 1, query };
}

export function filterSkills(skills: readonly SkillSummary[], query: string): SkillSummary[] {
  return skills
    .filter((skill) => skill.error === null && skill.name.includes(query))
    .sort((a, b) => comparePaths(a.name, b.name));
}

/** Drops the whole `/token`, including any name characters after the caret. */
export function removeSlashQuery(text: string, match: SlashMatch): string {
  const after = text.slice(match.start + 1 + match.query.length);
  return text.slice(0, match.start) + after.replace(/^[a-z0-9-]*/u, '');
}
