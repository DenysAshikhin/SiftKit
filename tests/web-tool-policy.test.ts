import test from 'node:test';
import assert from 'node:assert/strict';

import { EXPOSED_REPO_TOOL_NAMES } from '../src/planner-protocol/repo-search.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { applyWebToolPolicy, resolveWebToolPolicy } from '../src/web-search/tool-policy.ts';
import { buildWebSearchConfig } from './helpers/mock-config.ts';

test('resolveWebToolPolicy follows the configured default', () => {
  assert.deepEqual(resolveWebToolPolicy(buildWebSearchConfig({ EnabledDefault: false }), undefined), { webSearch: false });
  assert.deepEqual(resolveWebToolPolicy(buildWebSearchConfig({ EnabledDefault: true }), undefined), { webSearch: true });
});

test('an explicit setting overrides the configured default', () => {
  const config = buildWebSearchConfig({ EnabledDefault: true });
  assert.deepEqual(resolveWebToolPolicy(config, false), { webSearch: false });
  assert.deepEqual(resolveWebToolPolicy({ EnabledDefault: false }, true), { webSearch: true });
});

test('applyWebToolPolicy strips only denied web_search calls and preserves order', () => {
  const names = ['read', 'grep', 'web_search', 'find', 'git'];
  assert.deepEqual(applyWebToolPolicy(names, { webSearch: false }), ['read', 'grep', 'find', 'git']);
  assert.deepEqual(applyWebToolPolicy(names, { webSearch: true }), names);
});

test('the public repo tool surface contains only web_search', () => {
  const exposedToolNames: readonly string[] = EXPOSED_REPO_TOOL_NAMES;
  assert.equal(exposedToolNames.includes('web_search'), true);
  assert.equal(exposedToolNames.includes('web_fetch'), false);
});

test('disabled web config removes web_search from planner definitions', () => {
  const policy = resolveWebToolPolicy(buildWebSearchConfig({ EnabledDefault: false }), undefined);
  const allowed = applyWebToolPolicy([...EXPOSED_REPO_TOOL_NAMES], policy);
  const names = resolveRepoSearchPlannerToolDefinitions(allowed).map((definition) => definition.function.name);
  assert.equal(names.includes('web_search'), false);
});
