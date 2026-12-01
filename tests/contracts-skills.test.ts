import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SKILL_FILE_NAME,
  SkillDocumentSchema,
  comparePaths,
  SkillImportRequestSchema,
  renderSkillInvocation,
  splitSkillInvocation,
} from '@siftkit/contracts';

const skill = {
  name: 'review-diff',
  description: 'Review a diff',
  body: '# Review\nDo it.\n\n',
  files: [
    { path: 'b.md', content: 'has ``` fence' },
    { path: 'a.md', content: 'plain' },
  ],
};

test('render and split round trip with sorted, fenced files', () => {
  const rendered = renderSkillInvocation(skill, 'focus on X');
  const split = splitSkillInvocation(rendered);
  assert.ok(split.skill);
  assert.equal(split.skill.name, 'review-diff');
  assert.equal(split.text, 'focus on X');
  assert.ok(split.skill.content.startsWith('# Review\nDo it.\n\na.md\n```\nplain\n```'));
  assert.ok(split.skill.content.indexOf('a.md') < split.skill.content.indexOf('b.md'));
  assert.ok(split.skill.content.includes('b.md\n````\nhas ``` fence\n````'));
});

test('empty typed text renders no trailing text', () => {
  const rendered = renderSkillInvocation(skill, '');
  assert.ok(rendered.endsWith('\n</skill>'));
  assert.deepEqual(splitSkillInvocation(rendered).text, '');
});

test('non-skill content is returned unchanged', () => {
  for (const content of [
    'hello <skill name="x">\nbody\n</skill>',
    '<skill name="Bad">\nbody\n</skill>',
    '<skill name="ok">\nbody with no close',
  ]) {
    assert.deepEqual(splitSkillInvocation(content), { skill: null, text: content });
  }
});

test('only a full blank-line separator is stripped from the remainder', () => {
  const single = splitSkillInvocation('<skill name="a">\nb\n</skill>\nfoo');
  assert.equal(single.skill?.content, 'b');
  assert.equal(single.text, '\nfoo');
  assert.equal(splitSkillInvocation('<skill name="a">\nb\n</skill>').text, '');
});

test('comparePaths orders by code unit and SKILL_FILE_NAME is the skill file', () => {
  assert.deepEqual(['b', 'B', 'a/b', 'a', 'a'].sort(comparePaths), ['B', 'a', 'a', 'a/b', 'b']);
  assert.equal(SKILL_FILE_NAME, 'SKILL.md');
});

test('schemas reject invalid skills and empty imports', () => {
  assert.equal(SkillDocumentSchema.safeParse({ ...skill, description: 'a\nb' }).success, false);
  assert.equal(SkillDocumentSchema.safeParse({ ...skill, name: 'Bad_Name' }).success, false);
  assert.equal(SkillDocumentSchema.safeParse(skill).success, true);
  assert.equal(SkillImportRequestSchema.safeParse({ files: [], overwrite: false }).success, false);
});
