import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, rmSync } from 'node:fs';

import { writeSizedReadFile } from './helpers/sized-read-file.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

test('a sized read file leaves only the requested file in the repo root', () => {
  const root = createManagedTempDir('siftkit-sized-read-');
  try {
    writeSizedReadFile(root, 'sized.txt', 6_000);

    assert.deepEqual(readdirSync(root), ['sized.txt']);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
