import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createManagedTempDir } from '../helpers/temp-dirs.ts';
import { ProjectionStore } from '../../src/status-server/projection-store.ts';
import { SIFT_DEFAULT_EXL3_PYTHON_PATH } from '../../src/config/constants.ts';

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
  await assert.rejects(store.publish(first, shard), /map/i);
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
  await assert.rejects(store.publish(first, shard), /map/i);
  assert.equal(await readFile(store.file(first), 'utf8'), 'corrupted');
  await store.delete(first);
  assert.equal((await store.inspect(first)).state, 'missing');
  assert.equal(await readFile(shard, 'utf8'), 'b');
});
