import assert from 'node:assert/strict';
import test from 'node:test';

import path from 'node:path';
import { OrchestratorRunStore } from '../src/orchestrator/run-store.ts';
import { closeAllRuntimeDatabases, getRuntimeDatabase } from '../src/state/runtime-db.ts';
import { queryDashboardRunDetailFromDb, queryDashboardRunsFromDb } from '../src/status-server/dashboard-runs/queries.ts';
import { seedRunLogThroughput } from './helpers/run-log-throughput.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';
import {
  makeOrchestratorPlan,
  makeOrchestratorRequest,
  makeOrchestratorTask,
  savePlanned,
} from './helpers/orchestrator-plan.ts';

test('historical worker runs expose the shared attempt outcome in list and detail', () => {
  const dbPath = path.join(createManagedTempDir('siftkit-dashboard-outcome-'), 'runtime.sqlite');
  const database = getRuntimeDatabase(dbPath);
  try {
    const store = new OrchestratorRunStore(database);
    const created = store.create(makeOrchestratorRequest({ repoRoot: 'C:/repo' }));
    const plan = makeOrchestratorPlan([makeOrchestratorTask()]);
    const task = plan.tasks[0];
    if (task === undefined) throw new Error('Test plan has no task.');
    let state = savePlanned(store, created, plan, 'hash');
    const attempt = store.reserveAttempt(state.runId, state.revision, 'inspect', {
      kind: 'implementation', planPath: 'plan.md', planHash: 'hash', task,
    }, 'Started worker.');
    state = store.markAttemptRunning(state.runId, store.read(state.runId).revision, attempt.childRunId);
    state = store.recordAttemptResult(state.runId, state.revision, {
      taskId: 'inspect', purpose: 'implementation', attempt: 1, childRunId: attempt.childRunId,
      workerStatus: 'completed', workerOutput: 'done', report: { status: 'completed', deviations: [] },
      outcome: 'passed', submissions: 1, passed: true, checks: [], findings: [], changedPaths: [], changeDigest: null,
    });
    const review = { attempt: 1, purpose: 'implementation' as const, verdict: 'pass' as const, criteria: [], findings: [] };
    store.recordReview(state.runId, state.revision, attempt.childRunId, review, 'completed');
    seedRunLogThroughput(database, attempt.childRunId, [1, 1], [1, 1]);
    database.prepare('UPDATE run_logs SET repo_search_json = ? WHERE run_id = ?')
      .run(JSON.stringify({ scorecard: { tasks: [{ reason: 'max_turns' }] } }), attempt.childRunId);

    assert.equal(store.read(state.runId).attempts[0]?.result?.endReason, 'max_turns');
    const listed = queryDashboardRunsFromDb(database);
    assert.equal(listed[0]?.attemptOutcome, 'incomplete');
    const detail = queryDashboardRunDetailFromDb(database, attempt.childRunId);
    assert.equal(detail?.run.attemptOutcome, 'incomplete');
  } finally {
    closeAllRuntimeDatabases();
  }
});
