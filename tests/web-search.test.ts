import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { researchTools } from '../src/web-search/research-tools.ts';

test('the outer model cannot open URLs or internal research labels', () => {
  const definitions = resolveRepoSearchPlannerToolDefinitions(['web_search']);
  assert.deepEqual(
    definitions.map((tool) => tool.function.name),
    ['web_search'],
  );
  assert.equal(definitions[0]?.resultSource, 'external');
  assert.deepEqual(
    researchTools.map((tool) => tool.function.name),
    ['web_search', 'web_open'],
  );
  assert.ok(researchTools.every((tool) => tool.resultSource === 'external'));
});
