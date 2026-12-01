import { z } from 'zod';

export const SKILL_MAX_BYTES = 128 * 1024;
export const SKILL_FILE_NAME = 'SKILL.md';

/** Code-unit order, so sorting never depends on locale. */
export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const SkillNameSchema = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/u, 'Skill names use lowercase letters, digits and single dashes.');
export const SkillFileSchema = z.strictObject({ path: z.string().min(1), content: z.string() });
export const SkillDocumentSchema = z.strictObject({
  name: SkillNameSchema,
  description: z.string().trim().min(1).regex(/^[^\r\n]*$/u, 'Description must be one line.'),
  body: z.string(),
  files: z.array(SkillFileSchema),
});
export const SkillSummarySchema = z.strictObject({
  name: z.string(), description: z.string(),
  files: z.array(z.strictObject({ path: z.string(), bytes: z.number().int().nonnegative() })),
  error: z.string().nullable(),
});
export const SkillListResponseSchema = z.strictObject({ root: z.string(), skills: z.array(SkillSummarySchema) });
export const SkillImportRequestSchema = z.strictObject({ files: z.array(SkillFileSchema).min(1), overwrite: z.boolean() });

export type SkillDocument = z.infer<typeof SkillDocumentSchema>;
export type SkillSummary = z.infer<typeof SkillSummarySchema>;
export type SkillListResponse = z.infer<typeof SkillListResponseSchema>;
export type SkillImportRequest = z.infer<typeof SkillImportRequestSchema>;

export const SKILL_CLOSE_LINE = '</skill>';
const SKILL_OPEN_PATTERN = /^<skill name="([^"\r\n]*)">\n/u;

function fenceFor(content: string): string {
  const longestRun = Math.max(0, ...(content.match(/`+/gu) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longestRun + 1));
}

/** The one format the server writes into a message and the dashboard reads back. */
export function renderSkillInvocation(skill: SkillDocument, typed: string): string {
  const files = [...skill.files]
    .sort((a, b) => comparePaths(a.path, b.path))
    .map((file) => {
      const fence = fenceFor(file.content);
      return `\n\n${file.path}\n${fence}\n${file.content}\n${fence}`;
    });
  const block = `<skill name="${skill.name}">\n${skill.body.replace(/\n+$/u, '')}${files.join('')}\n${SKILL_CLOSE_LINE}`;
  return typed.length > 0 ? `${block}\n\n${typed}` : block;
}

export function splitSkillInvocation(content: string): { skill: { name: string; content: string } | null; text: string } {
  const open = SKILL_OPEN_PATTERN.exec(content);
  const name = open ? SkillNameSchema.safeParse(open[1]) : null;
  if (!open || !name?.success) {
    return { skill: null, text: content };
  }
  const lines = content.slice(open[0].length).split('\n');
  const closeIndex = lines.indexOf(SKILL_CLOSE_LINE);
  if (closeIndex < 0) {
    return { skill: null, text: content };
  }
  const rest = lines.slice(closeIndex).join('\n').slice(SKILL_CLOSE_LINE.length);
  return {
    skill: { name: name.data, content: lines.slice(0, closeIndex).join('\n') },
    text: rest.startsWith('\n\n') ? rest.slice(2) : rest,
  };
}
