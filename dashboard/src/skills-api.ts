import { z } from 'zod';
import {
  SkillDocumentSchema,
  SkillListResponseSchema,
  type SkillDocument,
  type SkillImportRequest,
  type SkillListResponse,
} from '@siftkit/contracts';
import { parseJsonResponse } from './api.ts';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const SkillDeleteResponseSchema = z.strictObject({ ok: z.literal(true) });
const SkillErrorBodySchema = z.object({ error: z.string() });

export type SkillImportResult = { kind: 'created'; skill: SkillDocument } | { kind: 'exists'; message: string };

function skillUrl(name: string): string {
  return `/dashboard/skills/${encodeURIComponent(name)}`;
}

async function parseSkillResponse<S extends z.ZodTypeAny>(response: Response, schema: S): Promise<z.infer<S>> {
  if (response.ok) return parseJsonResponse(response, schema);
  const body = SkillErrorBodySchema.safeParse(await response.json().catch(() => null));
  throw new Error(body.success ? body.data.error : `Skill request failed (${response.status}).`);
}

export async function listSkills(): Promise<SkillListResponse> {
  return parseSkillResponse(await fetch('/dashboard/skills'), SkillListResponseSchema);
}

export async function getSkill(name: string): Promise<SkillDocument> {
  return parseSkillResponse(await fetch(skillUrl(name)), SkillDocumentSchema);
}

export async function updateSkill(name: string, doc: SkillDocument): Promise<SkillDocument> {
  const body = JSON.stringify(doc);
  return parseSkillResponse(await fetch(skillUrl(name), { method: 'PUT', headers: JSON_HEADERS, body }), SkillDocumentSchema);
}

export async function deleteSkill(name: string): Promise<void> {
  await parseSkillResponse(await fetch(skillUrl(name), { method: 'DELETE' }), SkillDeleteResponseSchema);
}

export async function importSkill(request: SkillImportRequest): Promise<SkillImportResult> {
  const response = await fetch('/dashboard/skills/import', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(request),
  });
  if (response.status === 409) {
    const body = SkillErrorBodySchema.safeParse(await response.json().catch(() => null));
    return { kind: 'exists', message: body.success ? body.data.error : 'Skill already exists.' };
  }
  return { kind: 'created', skill: await parseSkillResponse(response, SkillDocumentSchema) };
}
