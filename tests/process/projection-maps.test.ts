import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createManagedTempDir } from '../helpers/temp-dirs.ts';
import { ProjectionStore, sha256 } from '../../src/status-server/projection-store.ts';
import { ProjectionMaps } from '../../src/status-server/projection-maps.ts';
import { getDefaultConfigObject } from '../../src/config/defaults.ts';
import { getActiveModelPreset } from '../../src/config/getters.ts';
import { writeConfig } from '../../src/status-server/config-store.ts';
import { closeAllRuntimeDatabases } from '../../src/state/runtime-db.ts';
import { SIFT_DEFAULT_EXL3_PYTHON_PATH } from '../../src/config/constants.ts';

test('a saved engine change invalidates the inspector even for an already checked model', async t => {
  const root = createManagedTempDir('projection-interpreter-');
  t.after(async () => {
    closeAllRuntimeDatabases();
    await rm(root, { recursive: true, force: true });
  });
  const modelPath = join(root, 'model');
  await mkdir(modelPath);
  await writeFile(join(modelPath, 'config.json'), '{}');
  await writeFile(join(modelPath, 'model-00001-of-00001.safetensors'), 'a');
  const configPath = join(root, 'runtime.sqlite');
  const config = getDefaultConfigObject();
  const preset = getActiveModelPreset(config);
  preset.ModelPath = modelPath;
  const engine = config.Server.Engines.Exl3;
  engine.ModelRoot = root;
  engine.Managed = true;
  writeConfig(configPath, config);
  const maps = new ProjectionMaps(configPath);
  const request = { presetId: preset.id, modelPath, action: 'status' } as const;
  assert.equal((await maps.request(request)).state, 'unsupported');
  engine.PythonPath = join(root, 'absent-python.exe');
  writeConfig(configPath, config);
  await assert.rejects(maps.request(request), /ENOENT/u);
});

test('a stale deletion cannot remove a replacement map', async t => {
  const root = createManagedTempDir('projection-replaced-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectionStore(root, SIFT_DEFAULT_EXL3_PYTHON_PATH);
  const target = { model: root, key: 'a'.repeat(64), identity: { quant: 'b'.repeat(64) } };
  await mkdir(join(root, target.key));
  await writeFile(store.file(target), 'replacement');
  await assert.rejects(store.delete(target, 'c'.repeat(64)), /changed/u);
  assert.equal(await readFile(store.file(target), 'utf8'), 'replacement');
  await store.delete(target, sha256(Buffer.from('replacement')));
  assert.equal((await store.inspect(target)).state, 'missing');
});

test('projection identity uses actual files, rejects unsupported layouts and never writes into the model', async t => {
  const root = createManagedTempDir('projection-store-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const model = join(root, 'model');
  await mkdir(model);
  const store = new ProjectionStore(join(root, 'maps'), SIFT_DEFAULT_EXL3_PYTHON_PATH);
  await writeFile(join(model, 'config.json'), '{}');
  assert.equal(await store.identify(model), null);
  await writeFile(join(model, 'config.json'), JSON.stringify({
    architectures: ['Qwen3_5ForConditionalGeneration'], text_config: { hidden_size: 5120, num_hidden_layers: 64 },
  }));
  const shard = join(model, 'model-00001-of-00001.safetensors');
  for (const file of ['tokenizer.json', 'tokenizer_config.json', 'chat_template.jinja',
    'quantization_config.json', 'model.safetensors.index.json']) await writeFile(join(model, file), '{}');
  await writeFile(shard, 'a');
  const first = await store.identify(model);
  assert.ok(first);
  assert.equal(first.model, model);
  assert.equal((await store.inspect(first)).state, 'missing');
  assert.deepEqual(await store.identify(model), first);
  await assert.rejects(store.publish(first, shard, undefined), /map/i);
  assert.equal((await store.inspect(first)).state, 'missing');
  await writeFile(shard, 'b');
  const second = await store.identify(model);
  assert.ok(second);
  assert.notEqual(first.key, second.key);
  await writeFile(join(model, 'chat_template.jinja'), 'new template');
  const changedTemplate = await store.identify(model);
  assert.ok(changedTemplate);
  assert.notEqual(second.key, changedTemplate.key);
  assert.equal(second.identity.quant, changedTemplate.identity.quant);
  await mkdir(join(root, 'maps', first.key), { recursive: true });
  await writeFile(store.file(first), 'corrupted');
  assert.equal((await store.inspect(first)).state, 'invalid');
  await assert.rejects(store.publish(first, shard, sha256(Buffer.from('corrupted'))), /map/i);
  assert.equal(await readFile(store.file(first), 'utf8'), 'corrupted');
  await store.delete(first, sha256(Buffer.from('corrupted')));
  assert.equal((await store.inspect(first)).state, 'missing');
  assert.equal(await readFile(shard, 'utf8'), 'b');
});
