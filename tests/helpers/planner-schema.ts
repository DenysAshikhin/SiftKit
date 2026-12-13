import assert from 'node:assert/strict';
import { JsonObjectSchema, type JsonValue } from '../../src/lib/json-types.ts';
import { z } from '../../src/lib/zod.ts';

/** Compare to Zod independently, excluding the document dialect and implicit machine integer limits. */
export function assertPlannerSchema(parameters: JsonValue, args: z.ZodType, name: string): void {
  const { $schema, ...expected } = z.toJSONSchema(args, { io: 'input' });
  assert.equal(typeof $schema, 'string');
  const wire = JSON.stringify(JsonObjectSchema.parse(expected), (key, value: JsonValue) => {
    if (key === 'maximum' && value === Number.MAX_SAFE_INTEGER) return undefined;
    if (key === 'minimum' && value === Number.MIN_SAFE_INTEGER) return undefined;
    return value;
  });
  assert.equal(JSON.stringify(parameters), wire, name);
}
