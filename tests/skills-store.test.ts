import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { SKILL_MAX_BYTES } from '@siftkit/contracts';
import { parseSkillMarkdown, renderSkillMarkdown } from '../src/skills/skill-frontmatter.ts';
import { SkillError, SkillStore } from '../src/skills/skill-store.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

function write(root: string, relative: string, content: string | Uint8Array): void {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

const valid = (name: string, extra = ''): string => `---\nname: ${name}\ndescription: A skill\n${extra}---\n\nBody of ${name}\n`;

function expectSkillError(run: () => object | void, status: 400 | 404 | 409, message: RegExp): void {
  assert.throws(run, (error) => error instanceof SkillError && error.status === status && message.test(error.message));
}

test('frontmatter parses quotes, unknown keys and rejects folded values', () => {
  const parsed = parseSkillMarkdown('---\nname: "a-b"\ndescription: \'Say: hi\'\nextra: x\n---\n\n\nBody\n');
  assert.deepEqual(parsed, { name: 'a-b', description: 'Say: hi', body: 'Body\n' });
  assert.equal(parseSkillMarkdown(renderSkillMarkdown({ name: 'a', description: 'd', body: 'B\n' })).body, 'B\n');
  assert.throws(() => parseSkillMarkdown('---\nname: a\ndescription: >\n---\n'), /one line/u);
  assert.throws(() => parseSkillMarkdown('name: a\n'), /---/u);
  assert.throws(() => parseSkillMarkdown('---\nname: a\n---\n'), /description/u);
});

test('list scans and validates every folder', () => {
  const root = createManagedTempDir('skills-scan-');
  write(root, 'good/SKILL.md', valid('good', 'extra: x\n').replace('A skill', '"A skill"'));
  write(root, 'good/ref/a.md', 'ref');
  write(root, 'crlf/SKILL.md', valid('crlf').replace(/\n/gu, '\r\n'));
  write(root, 'Bad_Name/SKILL.md', valid('Bad_Name'));
  write(root, 'mismatch/SKILL.md', valid('other'));
  write(root, 'bin/SKILL.md', valid('bin'));
  write(root, 'bin/x.bin', new Uint8Array([0xff, 0x00]));
  write(root, 'big/SKILL.md', valid('big'));
  write(root, 'big/ref/large.md', 'x'.repeat(SKILL_MAX_BYTES + 1));
  write(root, 'close/SKILL.md', `${valid('close')}\n</skill>\nmore\n`);
  write(root, 'fold/SKILL.md', '---\nname: fold\ndescription: >\n  text\n---\n');
  write(root, 'nomd/readme.md', 'hi');

  const store = new SkillStore(root);
  const { skills } = store.list();
  assert.deepEqual(skills.map((skill) => skill.name), ['Bad_Name', 'big', 'bin', 'close', 'crlf', 'fold', 'good', 'mismatch', 'nomd']);
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  assert.equal(byName.get('good')?.error, null);
  assert.equal(byName.get('good')?.description, 'A skill');
  assert.deepEqual(byName.get('good')?.files, [{ path: 'ref/a.md', bytes: 3 }]);
  assert.equal(byName.get('crlf')?.error, null);
  assert.equal(store.read('crlf').body, 'Body of crlf\n');
  assert.match(byName.get('Bad_Name')?.error ?? '', /lowercase/u);
  assert.match(byName.get('mismatch')?.error ?? '', /other.*mismatch/u);
  assert.match(byName.get('bin')?.error ?? '', /x\.bin/u);
  assert.match(byName.get('big')?.error ?? '', /too large|bytes/u);
  assert.match(byName.get('close')?.error ?? '', /<\/skill>/u);
  assert.match(byName.get('fold')?.error ?? '', /one line/u);
  assert.equal(byName.get('nomd')?.error, 'Missing SKILL.md');
  expectSkillError(() => store.read('mismatch'), 400, /other/u);
  expectSkillError(() => store.read('nope'), 404, /Unknown skill \/nope/u);
  expectSkillError(() => store.read('../x'), 404, /Unknown skill/u);
});

test('list creates a missing root', () => {
  const root = path.join(createManagedTempDir('skills-root-'), 'skills');
  assert.deepEqual(new SkillStore(root).list(), { root, skills: [] });
  assert.ok(fs.statSync(root).isDirectory());
});

test('import handles top folders, conflicts, overwrite and bad paths', () => {
  const root = createManagedTempDir('skills-import-');
  const store = new SkillStore(root);
  const request = (overwrite: boolean, extra: string) => ({
    overwrite,
    files: [
      { path: 'review/SKILL.md', content: valid('review') },
      { path: `review/${extra}`, content: 'data' },
    ],
  });
  const imported = store.importFiles(request(false, 'old.md'));
  assert.equal(imported.name, 'review');
  assert.deepEqual(imported.files, [{ path: 'old.md', content: 'data' }]);
  expectSkillError(() => store.importFiles(request(false, 'new.md')), 409, /exists/u);
  assert.deepEqual(store.importFiles(request(true, 'new.md')).files.map((file) => file.path), ['new.md']);
  assert.equal(fs.existsSync(path.join(root, 'review', 'old.md')), false);

  expectSkillError(() => store.importFiles({ overwrite: false, files: [{ path: 'SKILL.md', content: valid('esc') }, { path: '../x.md', content: 'x' }] }), 400, /\.\.\/x\.md/u);
  expectSkillError(() => store.importFiles({ overwrite: false, files: [{ path: 'SKILL.md', content: valid('two') }, { path: 'x/SKILL.md', content: valid('two') }] }), 400, /exactly one/iu);
  expectSkillError(() => store.importFiles({ overwrite: false, files: [{ path: 'a/SKILL.md', content: valid('mix') }, { path: 'b.md', content: 'x' }] }), 400, /a\//u);
  expectSkillError(() => store.importFiles({ overwrite: false, files: [{ path: 'a.md', content: 'x' }] }), 400, /SKILL\.md/u);
  expectSkillError(() => store.importFiles({ overwrite: false, files: [{ path: 'SKILL.md', content: 'no frontmatter' }, { path: '../x.md', content: 'x' }] }), 400, /\.\.\/x\.md.*; .*frontmatter/u);
  const skillMd = { path: 'SKILL.md', content: valid('clash') };
  expectSkillError(() => store.importFiles({ overwrite: false, files: [skillMd, { path: 'skill.md', content: 'x' }] }), 400, /exactly one/iu);
  expectSkillError(() => store.importFiles({ overwrite: false, files: [{ path: 'lower/skill.md', content: valid('lower') }] }), 400, /named exactly SKILL\.md/u);
  expectSkillError(() => store.importFiles({ overwrite: false, files: [skillMd, { path: 'ref/A.md', content: 'x' }, { path: 'ref/a.md', content: 'y' }] }), 400, /unique/u);
  expectSkillError(() => store.importFiles({ overwrite: false, files: [skillMd, { path: 'x', content: 'x' }, { path: 'x/y', content: 'y' }] }), 400, /"x".*"x\/y"|folder/u);
  assert.deepEqual(store.importFiles({ overwrite: false, files: [skillMd, { path: '..notes.md', content: 'n' }] }).files.map((file) => file.path), ['..notes.md']);
  assert.deepEqual(fs.readdirSync(root).sort(), ['clash', 'review']);
});

test('SKILL.md rendering round trips descriptions that start with quote characters', () => {
  for (const description of ['"quoted"', "'single'", '> note', '| pipe']) {
    assert.equal(parseSkillMarkdown(renderSkillMarkdown({ name: 'a', description, body: '' })).description, description);
  }
});

test('SKILL.md rendering quotes descriptions a YAML parser would misread', () => {
  for (const description of ['Use when: reviewing', '- dash', 'tag #x', '`code`', '[list]', '@at']) {
    const rendered = renderSkillMarkdown({ name: 'a', description, body: '' });
    assert.ok(rendered.includes(`\ndescription: "${description}"\n`), rendered);
    assert.equal(parseSkillMarkdown(rendered).description, description);
  }
  assert.ok(renderSkillMarkdown({ name: 'a', description: 'Plain words-with-dash, C# and a:b', body: '' }).includes('\ndescription: Plain words-with-dash, C# and a:b\n'));
});

test('update renames and deletes', () => {
  const root = createManagedTempDir('skills-update-');
  const store = new SkillStore(root);
  const base = store.importFiles({ overwrite: false, files: [{ path: 'SKILL.md', content: valid('review') }, { path: 'ref/a.md', content: 'a' }] });
  store.importFiles({ overwrite: false, files: [{ path: 'SKILL.md', content: valid('other') }] });

  const edited = store.update('review', { ...base, body: 'New body\n' });
  assert.equal(store.read('review').body, 'New body\n');
  assert.deepEqual(edited.files, [{ path: 'ref/a.md', content: 'a' }]);

  store.update('review', { ...edited, name: 'review-2' });
  assert.equal(fs.existsSync(path.join(root, 'review')), false);
  assert.equal(store.read('review-2').files.length, 1);
  expectSkillError(() => store.update('review-2', { ...edited, name: 'other' }), 409, /exists/u);
  expectSkillError(() => store.update('missing', edited), 404, /Unknown skill/u);
  expectSkillError(() => store.update('review-2', { ...edited, name: 'review-2', description: 'a\nfoo' }), 400, /one line/u);
  assert.equal(store.read('review-2').description, 'A skill');
  expectSkillError(() => store.update('review-2', { ...edited, name: 'review-2', files: [{ path: 'SKILL.md', content: 'x' }] }), 400, /SKILL\.md/u);
  assert.deepEqual(fs.readdirSync(root).sort(), ['other', 'review-2']);

  store.delete('review-2');
  assert.equal(fs.existsSync(path.join(root, 'review-2')), false);
  expectSkillError(() => store.delete('review-2'), 404, /Unknown skill/u);
});

test('resolveForInvocation names unknown and invalid skills', () => {
  const root = createManagedTempDir('skills-resolve-');
  write(root, 'bad/SKILL.md', valid('wrong'));
  write(root, 'ok/SKILL.md', valid('ok'));
  const store = new SkillStore(root);
  expectSkillError(() => store.resolveForInvocation('nope'), 404, /^Unknown skill \/nope$/u);
  expectSkillError(() => store.resolveForInvocation('bad'), 400, /^Skill \/bad is invalid: .*wrong/u);
  assert.equal(store.resolveForInvocation('ok').name, 'ok');
});
