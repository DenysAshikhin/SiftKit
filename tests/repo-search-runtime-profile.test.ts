import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeRepoSearchTaskKind,
  REPO_SEARCH_TASK_KINDS,
  RepoSearchTaskKindSchema,
} from '../src/repo-search/task-kind.ts';
import { RepoSearchRuntimeProfile } from '../src/repo-search/engine/runtime-profile.ts';

test('task-kind schema and normalizer preserve every exact execution kind', () => {
  for (const kind of REPO_SEARCH_TASK_KINDS) {
    assert.equal(RepoSearchTaskKindSchema.parse(kind), kind);
    assert.equal(normalizeRepoSearchTaskKind(kind), kind);
  }
  assert.equal(normalizeRepoSearchTaskKind(undefined), 'repo-search');
  assert.equal(RepoSearchTaskKindSchema.safeParse('summary').success, false);
});

test('runtime profile owns turn limits and loop kinds for every task kind', () => {
  const expectations = [
    { kind: 'plan', maxTurns: 45, loopKind: 'repo-search', contextOverflowPolicy: 'force_answer' },
    { kind: 'repo-search', maxTurns: 45, loopKind: 'repo-search', contextOverflowPolicy: 'force_answer' },
    { kind: 'chat', maxTurns: 45, loopKind: 'chat', contextOverflowPolicy: 'compact' },
    { kind: 'repo-agent', maxTurns: 100, loopKind: 'repo-agent', contextOverflowPolicy: 'compact' },
  ] as const;

  for (const expectation of expectations) {
    const profile = new RepoSearchRuntimeProfile(expectation.kind);
    assert.equal(profile.resolveMaxTurns(undefined, 45), expectation.maxTurns);
    assert.equal(profile.resolveMaxTurns(125, 45), 125);
    assert.equal(profile.loopKind, expectation.loopKind);
    assert.equal(profile.contextOverflowPolicy, expectation.contextOverflowPolicy);
  }
});

test('runtime profile owns automatic validation shaping without a rerun mode', () => {
  const output = Array.from(
    { length: 60 },
    (_, index) => `validation-line-${index + 1}`,
  ).join('\n');
  const agent = new RepoSearchRuntimeProfile('repo-agent');
  const standard = new RepoSearchRuntimeProfile('repo-search');
  const automatic = agent.applyRunOutput({
    command: 'npm test',
    output,
  });
  assert.match(automatic, /^10 lines omitted/u);
  assert.doesNotMatch(automatic, /validation-line-1\b/u);
  assert.match(automatic, /validation-line-60\b/u);

  assert.equal(agent.applyRunOutput({ command: 'rg test src', output }), output);
  assert.equal(standard.applyRunOutput({
    command: 'npm test',
    output,
  }), output);
});

test('runtime profile owns the invalid-response limit: the orchestrator conversation gets 5, every other kind 3, and a requested limit wins', () => {
  for (const kind of REPO_SEARCH_TASK_KINDS) {
    const profile = new RepoSearchRuntimeProfile(kind);
    assert.equal(profile.resolveMaxInvalidResponses(undefined), kind === 'orchestrator' ? 5 : 3, kind);
    assert.equal(profile.resolveMaxInvalidResponses(2), 2, kind);
  }
});
