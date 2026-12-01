import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { SkillDocumentSchema, SkillListResponseSchema } from '@siftkit/contracts';
import { startStatusServer } from '../src/status-server/index.ts';
import { writeConfig } from '../src/status-server/config-store.ts';
import { getConfigPath } from '../src/config/index.ts';
import { getAddressInfo, requestJson } from './helpers/dashboard-http.ts';
import { createManagedTempDir, removeDirectoryWithRetries } from './helpers/temp-dirs.ts';
import { getDefaultServerConfig } from './helpers/mock-config.ts';
import { configureDashboardTestEnv, enterDashboardTestRepo, restoreDashboardTestRepo } from './helpers/dashboard-test-repo.ts';

async function withStatusServer(run: (baseUrl: string, tempRoot: string) => Promise<void>): Promise<void> {
  const tempRoot = createManagedTempDir('siftkit-skills-routes-');
  const previousCwd = enterDashboardTestRepo(tempRoot);
  const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
  const configPath = path.join(tempRoot, '.siftkit', 'config.json');
  const envBackup = configureDashboardTestEnv(tempRoot, statusPath, configPath);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  writeConfig(getConfigPath(), getDefaultServerConfig());
  const server = startStatusServer({ disableManagedEngineStartup: true });
  await server.startupPromise;
  try {
    await run(`http://127.0.0.1:${getAddressInfo(server).port}`, tempRoot);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    restoreDashboardTestRepo(previousCwd);
    await removeDirectoryWithRetries(tempRoot);
  }
}

function send(baseUrl: string, method: string, route: string, body?: object) {
  return requestJson(`${baseUrl}/dashboard/skills${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const skillMarkdown = '---\nname: hello\ndescription: Says hello\n---\nSay hello.\n';

test('skills routes list and read a skill written directly on disk', async () => {
  await withStatusServer(async (baseUrl, tempRoot) => {
    const folder = path.join(tempRoot, '.siftkit', 'skills', 'hello');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'SKILL.md'), skillMarkdown);

    const list = await send(baseUrl, 'GET', '');
    assert.equal(list.statusCode, 200);
    const parsedList = SkillListResponseSchema.parse(list.body);
    assert.ok(parsedList.root.endsWith('skills'));
    assert.equal(parsedList.skills.length, 1);
    assert.equal(parsedList.skills[0]?.name, 'hello');
    assert.equal(parsedList.skills[0]?.error, null);

    const read = await send(baseUrl, 'GET', '/hello');
    assert.equal(read.statusCode, 200);
    const doc = SkillDocumentSchema.parse(read.body);
    assert.equal(doc.description, 'Says hello');
    assert.equal(doc.body.trim(), 'Say hello.');
  });
});

test('skills routes import, conflict, overwrite, rename and delete', async () => {
  await withStatusServer(async (baseUrl) => {
    const files = [{ path: 'SKILL.md', content: skillMarkdown }];
    const imported = await send(baseUrl, 'POST', '/import', { files, overwrite: false });
    assert.equal(imported.statusCode, 201);
    const doc = SkillDocumentSchema.parse(imported.body);
    assert.equal(doc.name, 'hello');

    assert.equal((await send(baseUrl, 'POST', '/import', { files, overwrite: false })).statusCode, 409);
    assert.equal((await send(baseUrl, 'POST', '/import', { files, overwrite: true })).statusCode, 201);

    const renamed = await send(baseUrl, 'PUT', '/hello', { ...doc, name: 'goodbye' });
    assert.equal(renamed.statusCode, 200);
    assert.equal(SkillDocumentSchema.parse(renamed.body).name, 'goodbye');
    assert.equal((await send(baseUrl, 'GET', '/hello')).statusCode, 404);

    const removed = await send(baseUrl, 'DELETE', '/goodbye');
    assert.equal(removed.statusCode, 200);
    assert.deepEqual(removed.body, { ok: true });
    assert.equal((await send(baseUrl, 'DELETE', '/goodbye')).statusCode, 404);
  });
});

test('skills routes reject escaping paths and malformed bodies with 400', async () => {
  await withStatusServer(async (baseUrl, tempRoot) => {
    const files = [{ path: 'SKILL.md', content: skillMarkdown }];
    const doc = SkillDocumentSchema.parse((await send(baseUrl, 'POST', '/import', { files, overwrite: false })).body);

    const escaped = await send(baseUrl, 'PUT', '/hello', { ...doc, files: [{ path: '../escape.md', content: 'x' }] });
    assert.equal(escaped.statusCode, 400);
    assert.equal((await send(baseUrl, 'POST', '/import', {})).statusCode, 400);

    assert.equal(fs.existsSync(path.join(tempRoot, '.siftkit', 'skills', 'escape.md')), false);
    const unchanged = await send(baseUrl, 'GET', '/hello');
    assert.equal(unchanged.statusCode, 200);
    assert.deepEqual(SkillDocumentSchema.parse(unchanged.body), doc);
  });
});

test('skills routes answer 404 for a malformed percent-escape in the name', async () => {
  await withStatusServer(async (baseUrl) => {
    assert.equal((await send(baseUrl, 'GET', '/%E0')).statusCode, 404);
  });
});

test('skills routes report invalid bodies as plain issue messages', async () => {
  await withStatusServer(async (baseUrl) => {
    const doc = SkillDocumentSchema.parse((await send(baseUrl, 'POST', '/import', { files: [{ path: 'SKILL.md', content: skillMarkdown }], overwrite: false })).body);
    const badName = await send(baseUrl, 'PUT', '/hello', { ...doc, name: 'My Skill' });
    assert.equal(badName.statusCode, 400);
    assert.deepEqual(badName.body, { error: 'Skill names use lowercase letters, digits and single dashes.' });
    const badImport = await send(baseUrl, 'POST', '/import', { files: [], overwrite: false });
    assert.equal(badImport.statusCode, 400);
    assert.deepEqual(badImport.body, { error: 'Too small: expected array to have >=1 items' });
  });
});

test('skills routes delete an invalid folder whose name needs URL encoding', async () => {
  await withStatusServer(async (baseUrl, tempRoot) => {
    const folder = path.join(tempRoot, '.siftkit', 'skills', 'my skill');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'SKILL.md'), skillMarkdown);
    assert.match(SkillListResponseSchema.parse((await send(baseUrl, 'GET', '')).body).skills[0]?.error ?? '', /does not match folder "my skill"/u);

    assert.equal((await send(baseUrl, 'DELETE', `/${encodeURIComponent('../skills')}`)).statusCode, 404);
    const removed = await send(baseUrl, 'DELETE', `/${encodeURIComponent('my skill')}`);
    assert.equal(removed.statusCode, 200);
    assert.equal(fs.existsSync(folder), false);
  });
});
