import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { JsonObjectSchema } from '../src/lib/json-types.ts';
import { z } from '../src/lib/zod.ts';
import { OrchestratorRunStore } from '../src/orchestrator/run-store.ts';
import { CURRENT_SCHEMA_VERSION, closeAllRuntimeDatabases, getRuntimeDatabase, getSchemaVersion } from '../src/state/runtime-db.ts';
import { writeConfig } from '../src/status-server/config-store.ts';
import { getDefaultServerConfig } from './helpers/mock-config.ts';
import { makeOrchestratorPlan, makeOrchestratorRequest, makeOrchestratorTask, savePlanned } from './helpers/orchestrator-plan.ts';
import { withRuntimeDatabaseConnection } from './helpers/runtime-database-probe.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

test('the dispatch upgrade removes freeform attempt instructions but archives them outside work', (t) => {
  t.after(closeAllRuntimeDatabases);
  const dbPath = path.join(createManagedTempDir('siftkit-dispatch-upgrade-'), 'runtime.sqlite');
  writeConfig(dbPath, getDefaultServerConfig());
  const database = getRuntimeDatabase(dbPath);
  const store = new OrchestratorRunStore(database);
  const created = store.create(makeOrchestratorRequest({ repoRoot: createManagedTempDir('siftkit-dispatch-repo-') }));
  const task = makeOrchestratorTask({ id: 'greeting' });
  const planned = savePlanned(store, created, makeOrchestratorPlan([task]));
  const attempt = store.reserveAttempt(planned.runId, planned.revision, task.id,
    { kind: 'implementation', planPath: 'docs/plan.md', planHash: 'hash', task },
    'The run is under way.');
  closeAllRuntimeDatabases();
  withRuntimeDatabaseConnection(dbPath, (current) => {
    const row = z.object({ attempt_json: z.string() }).parse(current.prepare(
      'SELECT attempt_json FROM orchestrator_attempts WHERE child_run_id = ?',
    ).get(attempt.childRunId));
    const stored = JsonObjectSchema.parse(JSON.parse(row.attempt_json));
    current.prepare('UPDATE orchestrator_attempts SET attempt_json = ? WHERE child_run_id = ?')
      .run(JSON.stringify({ ...stored, work: { ...JsonObjectSchema.parse(stored.work), instruction: 'Historical assignment details.' } }), attempt.childRunId);
    current.exec('UPDATE runtime_schema SET version = 107 WHERE id = 1');
  });
  const upgraded = getRuntimeDatabase(dbPath);
  assert.equal(getSchemaVersion(upgraded), CURRENT_SCHEMA_VERSION);
  const work = new OrchestratorRunStore(upgraded).read(planned.runId).attempts[0]?.work;
  assert.ok(work);
  assert.equal('instruction' in work, false);
  assert.deepEqual(work.task.steps, task.steps);
  const archived = new OrchestratorRunStore(upgraded).read(planned.runId).attempts[0]?.archivedInstruction;
  assert.equal(archived, 'Historical assignment details.');
});

test('the dispatch upgrade fails loudly when a stored attempt has no legacy instruction', (t) => {
  t.after(closeAllRuntimeDatabases);
  const dbPath = path.join(createManagedTempDir('siftkit-dispatch-upgrade-invalid-'), 'runtime.sqlite');
  writeConfig(dbPath, getDefaultServerConfig());
  const database = getRuntimeDatabase(dbPath);
  const store = new OrchestratorRunStore(database);
  const created = store.create(makeOrchestratorRequest({ repoRoot: createManagedTempDir('siftkit-dispatch-invalid-repo-') }));
  const task = makeOrchestratorTask({ id: 'greeting' });
  const planned = savePlanned(store, created, makeOrchestratorPlan([task]));
  const attempt = store.reserveAttempt(planned.runId, planned.revision, task.id,
    { kind: 'implementation', planPath: 'docs/plan.md', planHash: 'hash', task }, 'The run is under way.');
  closeAllRuntimeDatabases();
  withRuntimeDatabaseConnection(dbPath, (current) => current.exec('UPDATE runtime_schema SET version = 107 WHERE id = 1'));
  assert.throws(() => getRuntimeDatabase(dbPath), new RegExp(`Orchestrator attempt ${attempt.childRunId} has an unreadable dispatch assignment`, 'u'));
  assert.equal(withRuntimeDatabaseConnection(dbPath, (current) => getSchemaVersion(current)), 107);
});
