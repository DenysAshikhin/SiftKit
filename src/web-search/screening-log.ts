import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { getRuntimeLogsPath } from '../config/paths.ts';
import { z } from '../lib/zod.ts';
import { scanResponseSchema } from './gateway-contract.ts';

const eventSchema = scanResponseSchema
  .omit({ blocked: true })
  .partial()
  .extend({
    kind: z.enum(['prompt', 'external', 'search', 'page']),
    operationId: z.string(),
    toolCallId: z.string().optional(),
    innerCallId: z.string().optional(),
    gatewayRequestId: z.string().optional(),
    sourceIds: z.array(z.uuid()).optional(),
    status: z.int(),
    elapsedMs: z.number(),
    withheld: z.int().optional(),
    retryAfter: z.int().optional(),
    verdict: z.enum(['pass', 'blocked', 'unavailable', 'failed']),
  })
  .strict();

let rotated = '';

export function recordScreening(event: z.infer<typeof eventSchema>): void {
  const data = eventSchema.parse(event);
  const now = new Date();
  const dir = join(getRuntimeLogsPath(), 'screening');
  const day = now.toISOString().slice(0, 10);
  const file = join(dir, day + '.ndjson');
  mkdirSync(dir, { recursive: true });
  appendFileSync(file, JSON.stringify({ ...data, at: now.toISOString() }) + '\n');
  if (rotated === file) return;
  const oldest = new Date(now.getTime() - 29 * 86400000).toISOString().slice(0, 10);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && /^\d{4}-\d\d-\d\d\.ndjson$/u.test(entry.name) && entry.name.slice(0, 10) < oldest) {
      unlinkSync(join(dir, entry.name));
    }
  }
  rotated = file;
}
