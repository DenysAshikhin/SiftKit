import { z } from '../lib/zod.ts';

const SERVICE = 'llm-framework-web-access';
export const healthResponseSchema = z.strictObject({ ok: z.literal(true), service: z.literal(SERVICE) });
export const searchResultSchema = z.strictObject({
  sourceId: z.uuid(),
  url: z.url(),
  title: z.string(),
  snippet: z.string(),
  publishedAt: z.iso.datetime().optional(),
});
export const searchResponseSchema = z.strictObject({
  results: z.array(searchResultSchema),
  withheld: z.int().min(0),
  notice: z.string().optional(),
});
export const pageResponseSchema = z.strictObject({ url: z.url(), text: z.string() });
export const scanResponseSchema = z.strictObject({
  blocked: z.boolean(),
  score: z.number().min(0).max(1),
  backend: z.enum(['webgpu', 'cpu']),
  windowsScanned: z.int().min(1),
});
export const errorResponseSchema = z.strictObject({ error: z.string() });
export const querySchema = z.string().trim().min(1).max(500);
export const unavailable = 'Screening is unavailable, so nothing was returned.';
export const webFailure = 'Web access failed. No content was returned.';
export const rateLimited = 'Web access is rate limited. Use available evidence.';
export const withheldNotice = 'Some results were withheld by prompt-injection screening.';
export const pageErrors = z.enum([
  'Page withheld: prompt-injection screening flagged it.',
  'Page has no readable text.',
  'Page withheld: too long to screen.',
]);
const publicUrl = z.url({ protocol: /^https?$/u });

export const screenedSearchSchema = searchResponseSchema.refine(
  ({ results, notice, withheld }) =>
    results.length <= 5 &&
    new Set(results.map((item) => item.sourceId)).size === results.length &&
    notice === (withheld > 0 ? withheldNotice : undefined) &&
    results.every(
      (item) => item.title.length <= 500 && item.snippet.length <= 2_000 && publicUrl.safeParse(item.url).success,
    ),
);

export const screenedPageSchema = pageResponseSchema.refine(
  ({ url, text }) => publicUrl.safeParse(url).success && text.trim().length > 0 && text.length <= 12_000,
);
