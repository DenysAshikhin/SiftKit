import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from '../src/lib/zod.ts';
import { buildPlannerJsonSchema } from '../src/planner-protocol/json-schema.ts';

test('planner schemas omit machine integer bounds but retain declared limits and validation', () => {
  const args = z.strictObject({ offset: z.int().positive(), count: z.int().min(1).max(500) });
  const parameters = buildPlannerJsonSchema(args);
  assert.deepEqual(parameters.properties, {
    offset: { type: 'integer', exclusiveMinimum: 0 },
    count: { type: 'integer', minimum: 1, maximum: 500 },
  });
  assert.equal(parameters.additionalProperties, false);
  assert.equal(args.safeParse({ offset: Number.MAX_SAFE_INTEGER + 1, count: 1 }).success, false);
});
