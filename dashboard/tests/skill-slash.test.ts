import { test } from 'vitest';
import assert from 'node:assert/strict';

import type { SkillSummary } from '@siftkit/contracts';
import { filterSkills, findSlashQuery, removeSlashQuery } from '../src/lib/skill-slash.ts';

function skill(name: string, error: string | null = null): SkillSummary {
  return { name, description: name, files: [], error };
}

test('findSlashQuery detects a slash token ending at the caret', () => {
  assert.deepEqual(findSlashQuery('/re', 3), { start: 0, query: 're' });
  assert.deepEqual(findSlashQuery('see /re', 7), { start: 4, query: 're' });
  assert.deepEqual(findSlashQuery('/', 1), { start: 0, query: '' });
  assert.equal(findSlashQuery('a/re', 4), null);
  assert.equal(findSlashQuery('/re x', 5), null);
});

test('filterSkills drops broken and non-matching skills', () => {
  const skills = [skill('review'), skill('broken', 'bad'), skill('deploy'), skill('preview')];
  assert.deepEqual(filterSkills(skills, 'view').map((s) => s.name), ['preview', 'review']);
  assert.deepEqual(filterSkills(skills, '').map((s) => s.name), ['deploy', 'preview', 'review']);
});

test('removeSlashQuery drops the slash and query only', () => {
  const text = 'see /re now';
  const match = findSlashQuery(text, 7);
  assert.ok(match);
  assert.equal(removeSlashQuery(text, match), 'see  now');
  const midWord = findSlashQuery('/review it', 2);
  assert.ok(midWord);
  assert.equal(removeSlashQuery('/review it', midWord), ' it');
});
