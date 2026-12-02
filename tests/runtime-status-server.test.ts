import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ActiveStatusRun } from '@siftkit/contracts';

import { loadConfig, getConfigPath } from '../src/config/index.ts';
import { getRuntimeDatabase, closeAllRuntimeDatabases, runtimeDatabaseExists } from '../src/state/runtime-db.ts';
import { getDefaultMetrics, METRICS_SCHEMA_VERSION, readMetrics, writeMetrics } from '../src/status-server/metrics.ts';
import { resolveStatusRunLogIdentity } from '../src/status-server/status-run-log.ts';
import { createEmptyToolTypeStats } from '../src/line-read-guidance.ts';

const TextRowSchema = z.object({ text: z.string().nullish() }).optional();
const RequestJsonRowSchema = z.object({ request_json: z.string().nullish() }).optional();
const RunIdentityRowSchema = z.object({
  operation_type: z.string().nullable(),
  operation_preset_id: z.string().nullable(),
  model_preset_id: z.string().nullable(),
  operation_preset_json: z.string().nullable(),
  model_preset_json: z.string().nullable(),
});
const SpeculativeRowSchema = z
  .object({ speculative_accepted_tokens: z.number(), speculative_generated_tokens: z.number() })
  .optional();
const ModelRowSchema = z.object({ model: z.string().nullable(), speculative_accepted_tokens: z.number().nullable() });
const RunGroupingRowSchema = z.object({ run_kind: z.string(), run_group: z.string(), operation_type: z.string().nullable() });
import { writeConfig } from '../src/status-server/config-store.ts';
import { awaitRepoSearchRunPersistence, executeRepoSearchRequest } from '../src/repo-search/execute.ts';
import { mockSiftConfig } from './helpers/mock-config.ts';
import { DEAD_BASE_URL } from './helpers/dead-endpoints.ts';
import { repoAgentFinishResponses } from './helpers/repo-agent-mock-responses.ts';
import { readStatusText } from '../src/status-server/status-file.ts';
import { upsertRepoSearchRun } from '../src/status-server/dashboard-runs.ts';

import {
  applyManagedScriptConfig,
  FAST_LEASE_WAIT_MS,
  getDefaultConfig,
  requestJson,
  sleep,
  withTempEnv,
  withRealStatusServer,
  readIdleSummarySnapshots,
  acquireChildPortLease,
  writeManagedEngineHost,
  waitForAsyncExpectation,
  postStatusTerminalMetadata,
  postStatusComplete,
  postCompletedStatus,
  type RuntimeStatusResponse,
  type InferenceModelsResponse,
  type HealthCheckResponse,
} from './_runtime-helpers.ts';
import { OutputCapture } from './helpers/stdout-capture.ts';
import { UNRECORDED_RUN_IDENTITY } from '../src/status-server/dashboard-runs/run-identity.ts';
import {
  REMOVED_BACKEND_MANAGED_READY_FIELD,
  REMOVED_BACKEND_MANAGED_STARTING_FIELD,
  REMOVED_BACKEND_MANAGED_STARTUP_WARNING_FIELD,
} from './helpers/legacy-backend-fixtures.ts';
import { openStoredRuntimeDatabase } from './helpers/stored-runtime-database.ts';
import { withRuntimeDatabaseConnection } from './helpers/runtime-database-probe.ts';

interface StatusPostResponse {
  ok?: boolean;
  running?: boolean;
  status?: string;
  busy?: boolean;
}

type RuntimeStatusWithActiveRuns = RuntimeStatusResponse & { activeRuns: ActiveStatusRun[] };

test('real status server normalizes legacy non-boolean status text to false', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
    const configPath = getConfigPath();
    const config = getDefaultConfig();
    fs.mkdirSync(path.dirname(statusPath), { recursive: true });
    fs.writeFileSync(statusPath, 'foreign_lock', 'utf8');
    writeConfig(configPath, config);

    await withRealStatusServer(async ({ statusUrl }) => {
      await waitForAsyncExpectation(async () => {
        assert.equal(readStatusText(getConfigPath()), 'false');
      }, 2000);
      const status = await requestJson<RuntimeStatusResponse>(statusUrl);
      assert.equal(status.running, false);
      assert.equal(status.status, 'false');
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server normalizes non-boolean statuses in POST /status payloads', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const config = getDefaultConfig();
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

    await withRealStatusServer(async ({ statusUrl }) => {
      const status = await requestJson<StatusPostResponse>(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ status: 'foreign_lock', requestId: 'foreign-status' }),
      });
      assert.equal(status.running, false);
      assert.equal(status.status, 'false');
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server accepts boolean-like running payload variants', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const config = getDefaultConfig();
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

    await withRealStatusServer(async ({ statusUrl }) => {
      const stopped = await requestJson<StatusPostResponse>(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ status: false, requestId: 'boolean-stopped' }),
      });
      assert.equal(stopped.running, false);
      assert.equal(stopped.status, 'false');
      assert.equal(readStatusText(getConfigPath()), 'false');

      const running = await requestJson<StatusPostResponse>(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ running: 'true', requestId: 'boolean-running' }),
      });
      assert.equal(running.running, true);
      assert.equal(running.status, 'true');
      assert.equal(readStatusText(getConfigPath()), 'true');
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server preserves true status while an active request is tracked', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const config = getDefaultConfig();
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

    await withRealStatusServer(async ({ statusUrl }) => {
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ running: true, requestId: 'preserved-active' }),
      });

      assert.equal(readStatusText(getConfigPath()), 'true');
      // Stability assertion (a non-event): the status must stay 'true' across the whole
      // lease window. This is a fixed wait by necessity — you cannot poll for the absence
      // of a change. Load only lengthens the window, which keeps the assertion valid.
      await sleep(FAST_LEASE_WAIT_MS);
      assert.equal(readStatusText(getConfigPath()), 'true');
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server persists aggregate metrics and exposes them from GET /status', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const config = getDefaultConfig();
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

    await withRealStatusServer(async ({ statusUrl }) => {
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ running: true, requestId: 'aggregate-metrics', rawInputCharacterCount: 400, taskKind: 'summary' }),
      });
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({
          running: false,
          requestId: 'aggregate-metrics',
          taskKind: 'summary',
          promptCharacterCount: 410,
          inputTokens: 100,
          outputCharacterCount: 120,
          outputTokens: 25,
          toolTokens: 7,
          speculativeAcceptedTokens: 9,
          speculativeGeneratedTokens: 12,
          requestDurationMs: 800,
        }),
      });

      const status = await requestJson<RuntimeStatusResponse>(statusUrl);
      assert.equal(status.metrics.inputCharactersTotal, 410);
      assert.equal(status.metrics.outputCharactersTotal, 120);
      assert.equal(status.metrics.inputTokensTotal, 100);
      assert.equal(status.metrics.outputTokensTotal, 25);
      assert.equal(status.metrics.thinkingTokensTotal, 0);
      assert.equal(status.metrics.toolTokensTotal, 7);
      assert.equal(status.metrics.speculativeAcceptedTokensTotal, 9);
      assert.equal(status.metrics.speculativeGeneratedTokensTotal, 12);
      assert.equal(status.metrics.requestDurationMsTotal, 800);
      assert.ok(status.metrics.completedRequestCount >= 0);
      assert.equal(status.metrics.taskTotals.summary.inputTokensTotal, 100);
      assert.equal(status.metrics.taskTotals.summary.outputTokensTotal, 25);
      assert.equal(status.metrics.taskTotals.summary.toolTokensTotal, 7);
      assert.equal(status.metrics.taskTotals.summary.speculativeAcceptedTokensTotal, 9);
      assert.equal(status.metrics.taskTotals.summary.speculativeGeneratedTokensTotal, 12);
      assert.equal(status.metrics.taskTotals.plan.inputTokensTotal, 0);
      assert.equal(typeof status.metrics.updatedAtUtc, 'string');
      assert.equal(runtimeDatabaseExists(path.join(tempRoot, '.siftkit', 'runtime.sqlite')), true);
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
    });

    await withRealStatusServer(async ({ statusUrl }) => {
      const status = await requestJson<RuntimeStatusResponse>(statusUrl);
      assert.equal(status.metrics.inputCharactersTotal, 410);
      assert.equal(status.metrics.outputCharactersTotal, 120);
      assert.equal(status.metrics.inputTokensTotal, 100);
      assert.equal(status.metrics.outputTokensTotal, 25);
      assert.equal(status.metrics.thinkingTokensTotal, 0);
      assert.equal(status.metrics.toolTokensTotal, 7);
      assert.equal(status.metrics.speculativeAcceptedTokensTotal, 9);
      assert.equal(status.metrics.speculativeGeneratedTokensTotal, 12);
      assert.equal(status.metrics.taskTotals.summary.inputTokensTotal, 100);
      assert.equal(status.metrics.taskTotals.summary.outputTokensTotal, 25);
      assert.equal(status.metrics.taskTotals.summary.toolTokensTotal, 7);
      assert.equal(status.metrics.taskTotals.summary.speculativeAcceptedTokensTotal, 9);
      assert.equal(status.metrics.taskTotals.summary.speculativeGeneratedTokensTotal, 12);
      assert.equal(status.metrics.requestDurationMsTotal, 800);
      assert.ok(status.metrics.completedRequestCount >= 0);
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server starts the managed engine during server startup before serving requests and reports idle after ready', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    await using enginePortLease = await acquireChildPortLease('runtime-status-server');
    const managed = writeManagedEngineHost(tempRoot, enginePortLease.port);
    const config = getDefaultConfig();
    applyManagedScriptConfig(config, managed);
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

    await withRealStatusServer(async ({ port, statusUrl }) => {
      assert.equal(readStatusText(getConfigPath()), 'false');
      await waitForAsyncExpectation(async () => {
        const models = await requestJson<InferenceModelsResponse>(`${managed.baseUrl}/v1/models`);
        assert.equal(models.data[0].id, 'managed-test-model');
      }, 5000);
      await waitForAsyncExpectation(async () => {
        const status = await requestJson<RuntimeStatusResponse>(statusUrl);
        assert.equal(status.running, false);
        assert.equal(status.status, 'false');
        assert.equal(readStatusText(getConfigPath()), 'false');
      }, 5000);
      assert.equal(managed.launcher.launches.length, 1);

      const previousConfigUrl = process.env.SIFTKIT_CONFIG_SERVICE_URL;
      const previousStatusUrl = process.env.SIFTKIT_STATUS_BACKEND_URL;
      process.env.SIFTKIT_CONFIG_SERVICE_URL = `http://127.0.0.1:${port}/config`;
      process.env.SIFTKIT_STATUS_BACKEND_URL = statusUrl;

      try {
        const loadedConfig = await loadConfig({ ensure: true });
        assert.equal(loadedConfig.Server.ModelPresets.Presets[0].BaseUrl, managed.baseUrl);
        assert.equal(loadedConfig.Server.ModelPresets.Presets[0].ModelPath, managed.modelPath);
      } finally {
        if (previousConfigUrl === undefined) {
          delete process.env.SIFTKIT_CONFIG_SERVICE_URL;
        } else {
          process.env.SIFTKIT_CONFIG_SERVICE_URL = previousConfigUrl;
        }
        if (previousStatusUrl === undefined) {
          delete process.env.SIFTKIT_STATUS_BACKEND_URL;
        } else {
          process.env.SIFTKIT_STATUS_BACKEND_URL = previousStatusUrl;
        }
      }

      assert.equal(managed.launcher.serving, true);
    }, {
      statusPath,
      configPath,
      managedEngineHost: managed.host,
    });

    await waitForAsyncExpectation(
      async () => assert.rejects(() => requestJson(`${managed.baseUrl}/v1/models`)),
      5000
    );
    await sleep(50);
  });
});

test('managed engine live stream logs flush after idle without model request release', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const runtimeDbPath = path.join(tempRoot, '.siftkit', 'runtime.sqlite');
    await using enginePortLease = await acquireChildPortLease('runtime-status-server');
    const deferredLogLine = 'deferred-live-stderr-log';
    const managed = writeManagedEngineHost(tempRoot, enginePortLease.port, 'managed-test-model', { deferredLogLine });
    const config = getDefaultConfig();
    applyManagedScriptConfig(config, managed);
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

    await withRealStatusServer(async () => {
      await waitForAsyncExpectation(
        async () => assert.equal(managed.launcher.serving, true),
        5000
      );

      managed.launcher.releaseDeferredLog();

      await waitForAsyncExpectation(async () => {
        const database = openStoredRuntimeDatabase(runtimeDbPath);
        try {
          const row = TextRowSchema.parse(database.prepare(`
            SELECT GROUP_CONCAT(chunk_text, '') AS text
            FROM inference_run_log_chunks
            WHERE stream_kind = 'engine_stderr'
          `).get());
          assert.ok(String(row?.text || '').includes(deferredLogLine));
        } finally {
          database.close();
        }
      }, 5000);
    }, {
      statusPath,
      configPath,
      inferenceRunFlushIdleDelayMs: 50,
      managedEngineHost: managed.host,
    });
  });
});

test('real status server accepts independent running request ids instead of returning busy', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    await withRealStatusServer(async ({ statusUrl }) => {
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({
          running: true,
          requestId: 'stale-running-request',
          rawInputCharacterCount: 100,
        }),
      });
      const response = await requestJson<StatusPostResponse>(statusUrl, {
        method: 'POST',
        body: JSON.stringify({
          running: true,
          requestId: 'fresh-running-request',
          rawInputCharacterCount: 200,
        }),
      });

      assert.equal(response.busy, undefined);
      assert.equal(response.ok, true);
      const status = await requestJson<RuntimeStatusWithActiveRuns>(statusUrl);
      assert.deepEqual(
        status.activeRuns.map((run) => run.requestId),
        ['stale-running-request', 'fresh-running-request'],
      );
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server accepts deferred summary artifacts on terminal posts and drains them after responding', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const runtimeDbPath = path.join(tempRoot, '.siftkit', 'runtime.sqlite');
    const requestId = 'deferred-summary-request';

    await withRealStatusServer(async ({ statusUrl }) => {
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({
          running: true,
          requestId,
          taskKind: 'summary',
          rawInputCharacterCount: 400,
          promptCharacterCount: 410,
          promptTokenCount: 100,
        }),
      });

      const terminalResponse = await postStatusTerminalMetadata(statusUrl, {
        requestId,
        taskKind: 'summary',
        terminalState: 'completed',
        deferredMetadata: {
          rawInputCharacterCount: 400,
          promptCharacterCount: 410,
          inputTokens: 100,
          outputCharacterCount: 120,
          outputTokens: 25,
          requestDurationMs: 800,
        },
        deferredArtifacts: [
          {
            artifactType: 'summary_request',
            artifactRequestId: requestId,
            artifactPayload: {
              requestId,
              question: 'Summarize this short input.',
              inputText: 'Line one.\nLine two.',
              provider: 'mock',
              model: 'mock-model',
              classification: 'summary',
              summary: 'mock summary',
            },
            identity: {
              operationType: 'summary',
              operationPresetId: 'summary',
              operationPresetJson: '{"id":"summary"}',
              modelPresetId: 'default',
              modelPresetJson: '{"id":"default","Model":"mock-model"}',
            },
          },
        ],
      });

      assert.equal(terminalResponse.ok, true);
      const immediateStatus = await requestJson<RuntimeStatusResponse>(statusUrl);
      assert.equal(immediateStatus.metrics.inputTokensTotal, 0);
      assert.equal(immediateStatus.metrics.outputTokensTotal, 0);

      const immediateDb = openStoredRuntimeDatabase(runtimeDbPath);
      try {
        const immediateRow = RequestJsonRowSchema.parse(immediateDb.prepare(`
          SELECT request_json
          FROM run_logs
          WHERE request_id = ?
        `).get(requestId));
        assert.equal(immediateRow?.request_json ?? null, null);
      } finally {
        immediateDb.close();
      }

      const completeResponse = await postStatusComplete(statusUrl, {
        requestId,
        taskKind: 'summary',
        terminalState: 'completed',
      });
      assert.equal(completeResponse.ok, true);

      await waitForAsyncExpectation(async () => {
        const eventualStatus = await requestJson<RuntimeStatusResponse>(statusUrl);
        assert.equal(eventualStatus.metrics.inputTokensTotal, 100);
        assert.equal(eventualStatus.metrics.outputTokensTotal, 25);
        const verifyDb = openStoredRuntimeDatabase(runtimeDbPath);
        try {
          const row = RequestJsonRowSchema.parse(verifyDb.prepare(`
            SELECT request_json
            FROM run_logs
            WHERE request_id = ?
          `).get(requestId));
          assert.equal(typeof row?.request_json, 'string');
          assert.match(String(row?.request_json || ''), /mock summary/u);
          const identity = RunIdentityRowSchema.parse(verifyDb.prepare(`
            SELECT operation_type, operation_preset_id, model_preset_id, operation_preset_json, model_preset_json
            FROM run_logs
            WHERE request_id = ?
          `).get(requestId));
          assert.deepEqual(identity, {
            operation_type: 'summary',
            operation_preset_id: 'summary',
            model_preset_id: 'default',
            operation_preset_json: '{"id":"summary"}',
            model_preset_json: '{"id":"default","Model":"mock-model"}',
          });
        } finally {
          verifyDb.close();
        }
      }, 2000);
    }, {
      statusPath,
      configPath,
      terminalMetadataIdleDelayMs: 50,
      disableManagedEngineStartup: true,
    });
  });
});

test('managed engine receives only its launch environment, not status-path coordination args or env vars', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
    const configPath = getConfigPath();
    await using enginePortLease = await acquireChildPortLease('runtime-status-server');
    const managed = writeManagedEngineHost(tempRoot, enginePortLease.port, 'managed-test-model');
    const config = getDefaultConfig();
    applyManagedScriptConfig(config, managed);
    writeConfig(configPath, config);

    await withRealStatusServer(async () => {
      await waitForAsyncExpectation(async () => {
        const [launch] = managed.launcher.launches;
        assert.ok(launch);
        assert.deepEqual(launch.args, [managed.engine.Entrypoint]);
        assert.equal(launch.environment.TABBY_MODEL_MODEL_NAME, 'managed-test-model');
        for (const coordinationVariable of [
          'SIFTKIT_SERVER_CONFIG_PATH',
          'SIFTKIT_SERVER_CONFIG_URL',
          'SIFTKIT_SERVER_STATUS_PATH',
          'SIFTKIT_SERVER_STATUS_URL',
          'SIFTKIT_SERVER_HEALTH_URL',
        ]) {
          assert.equal(launch.environment[coordinationVariable] ?? '', '', coordinationVariable);
        }
      }, 5000);
    }, {
      statusPath,
      configPath,
      managedEngineHost: managed.host,
    });
  });
});

test('real status server ignores legacy non-boolean status text when starting the managed engine', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
    const configPath = getConfigPath();
    await using enginePortLease = await acquireChildPortLease('runtime-status-server');
    const managed = writeManagedEngineHost(tempRoot, enginePortLease.port);
    const config = getDefaultConfig();
    applyManagedScriptConfig(config, managed);
    fs.mkdirSync(path.dirname(statusPath), { recursive: true });
    fs.writeFileSync(statusPath, 'foreign_lock', 'utf8');
    writeConfig(configPath, config);

    await withRealStatusServer(async ({ statusUrl }) => {
      await waitForAsyncExpectation(async () => {
        assert.equal(managed.launcher.serving, true);
        const status = await requestJson<RuntimeStatusResponse>(statusUrl);
        assert.equal(status.running, false);
        assert.equal(status.status, 'false');
      }, 5000);
    }, {
      statusPath,
      configPath,
      awaitStartup: false,
      managedEngineHost: managed.host,
    });
  });
});

test('real status server reports idle false while the managed engine stays ready', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    await using enginePortLease = await acquireChildPortLease('runtime-status-server');
    const managed = writeManagedEngineHost(tempRoot, enginePortLease.port);
    const config = getDefaultConfig();
    applyManagedScriptConfig(config, managed);
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

    await withRealStatusServer(async ({ statusUrl }) => {
      await waitForAsyncExpectation(async () => {
        const models = await requestJson<InferenceModelsResponse>(`${managed.baseUrl}/v1/models`);
        assert.equal(models.data[0].id, 'managed-test-model');
      }, 5000);

      assert.equal(readStatusText(getConfigPath()), 'false');
      // Stability assertion (a non-event): idle stays false and the status stays 'false'
      // across the lease window while the managed engine remains ready. A fixed wait is required
      // because there is no positive event to poll for; load only lengthens it harmlessly.
      await sleep(FAST_LEASE_WAIT_MS);

      const status = await requestJson<RuntimeStatusResponse>(statusUrl);
      assert.equal(status.running, false);
      assert.equal(status.status, 'false');
      assert.equal(readStatusText(getConfigPath()), 'false');
    }, {
      statusPath,
      configPath,
      managedEngineHost: managed.host,
    });
  });
});

test('real status server keeps running in degraded mode when the managed engine interpreter is missing', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    await using enginePortLease = await acquireChildPortLease('runtime-status-server');
    const managed = writeManagedEngineHost(tempRoot, enginePortLease.port);
    const config = getDefaultConfig();
    applyManagedScriptConfig(config, managed, { StartupTimeoutMs: 1_000 });
    config.Server.Engines.Exl3.PythonPath = path.join(tempRoot, 'missing-python.exe');
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

    await withRealStatusServer(async ({ healthUrl }) => {
      const health = await requestJson<HealthCheckResponse>(healthUrl);
      assert.equal(health.ok, true);
      assert.equal(REMOVED_BACKEND_MANAGED_READY_FIELD in health, false);
      assert.equal(REMOVED_BACKEND_MANAGED_STARTING_FIELD in health, false);
      assert.equal(REMOVED_BACKEND_MANAGED_STARTUP_WARNING_FIELD in health, false);
      assert.equal(managed.launcher.serving, false);
    }, {
      statusPath,
      configPath,
      managedEngineHost: managed.host,
    });
  });
});

test('real status server falls back to zeroed metrics when the metrics cache is invalid', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const metricsPath = path.join(tempRoot, 'metrics', 'compression.json');

    fs.mkdirSync(path.dirname(metricsPath), { recursive: true });
    fs.writeFileSync(metricsPath, '{invalid-json', 'utf8');

    await withRealStatusServer(async ({ statusUrl }) => {
      const status = await requestJson<RuntimeStatusResponse>(statusUrl);
      assert.equal(status.metrics.inputCharactersTotal, 0);
      assert.equal(status.metrics.outputCharactersTotal, 0);
      assert.equal(status.metrics.inputTokensTotal, 0);
      assert.equal(status.metrics.outputTokensTotal, 0);
      assert.equal(status.metrics.thinkingTokensTotal, 0);
      assert.equal(status.metrics.requestDurationMsTotal, 0);
      assert.equal(status.metrics.completedRequestCount, 0);
      assert.equal(status.metrics.updatedAtUtc, null);
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server resets metrics when metrics schema is outdated', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const idleSummaryDbPath = path.join(tempRoot, '.siftkit', 'runtime.sqlite');
    writeMetrics(idleSummaryDbPath, {
      ...getDefaultMetrics(),
      inputCharactersTotal: 99,
      inputTokensTotal: 22,
      outputTokensTotal: 11,
    });
    const database = getRuntimeDatabase(idleSummaryDbPath);
    try {
      database.exec('UPDATE runtime_metrics_totals SET schema_version = 1 WHERE id = 1');
      database.prepare(`
        INSERT INTO idle_summary_snapshots (
          emitted_at_utc,
          completed_request_count,
          input_characters_total,
          output_characters_total,
          input_tokens_total,
          output_tokens_total,
          thinking_tokens_total,
          saved_tokens,
          saved_percent,
          compression_ratio,
          request_duration_ms_total,
          avg_request_ms,
          avg_tokens_per_second
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        '2026-04-08T00:00:00.000Z',
        1,
        100,
        25,
        50,
        10,
        0,
        40,
        0.8,
        5.0,
        1000,
        1000,
        10.0,
      );
    } finally {
      closeAllRuntimeDatabases();
    }

    await withRealStatusServer(async ({ statusUrl }) => {
      const status = await requestJson<RuntimeStatusResponse>(statusUrl);
      assert.equal(status.metrics.schemaVersion, 2);
      assert.equal(status.metrics.inputCharactersTotal, 0);
      assert.equal(status.metrics.inputTokensTotal, 0);
      assert.equal(status.metrics.outputTokensTotal, 0);
      assert.equal(status.metrics.toolTokensTotal, 0);
      assert.equal(status.metrics.completedRequestCount, 0);
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
      idleSummaryDbPath,
    });

    assert.equal(readIdleSummarySnapshots(idleSummaryDbPath).length, 1);
  });
});

test('real status server accumulates provider payload totals across a chunked request while counting one completed request', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const requestId = 'chunked-request';

    await withRealStatusServer(async (server) => {
      const { statusUrl } = server;
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ running: true, requestId, rawInputCharacterCount: 1000, chunkIndex: 1, chunkTotal: 2 }),
      });
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ running: false, requestId, promptCharacterCount: 600, inputTokens: 10, outputCharacterCount: 120, outputTokens: 2, requestDurationMs: 100 }),
      });
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ running: true, requestId, rawInputCharacterCount: 1000, chunkIndex: 2, chunkTotal: 2 }),
      });
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ running: false, requestId, promptCharacterCount: 610, inputTokens: 11, outputCharacterCount: 130, outputTokens: 3, requestDurationMs: 110 }),
      });
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ running: true, requestId, rawInputCharacterCount: 1000 }),
      });
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({ running: false, requestId, promptCharacterCount: 400, inputTokens: 5, outputCharacterCount: 60, outputTokens: 1, requestDurationMs: 50 }),
      });
      await postCompletedStatus(statusUrl, {
        requestId,
        taskKind: 'summary',
        terminalState: 'completed',
        rawInputCharacterCount: 1000,
      });

      let status = await requestJson<RuntimeStatusResponse>(statusUrl);
      await waitForAsyncExpectation(async () => {
        status = await requestJson<RuntimeStatusResponse>(statusUrl);
        assert.equal(status.metrics.completedRequestCount, 1);
      }, 1000);
      assert.equal(status.metrics.inputCharactersTotal, 1610);
      assert.equal(status.metrics.outputCharactersTotal, 310);
      assert.equal(status.metrics.inputTokensTotal, 26);
      assert.equal(status.metrics.outputTokensTotal, 6);
      assert.equal(status.metrics.thinkingTokensTotal, 0);
      assert.equal(status.metrics.requestDurationMsTotal, 260);
      assert.equal(status.metrics.completedRequestCount, 1);
    }, {
      statusPath,
      configPath,
      terminalMetadataIdleDelayMs: 0,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server aggregates task-scoped tool stats and tool tokens', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const requestId = 'tool-stats-request';

    await withRealStatusServer(async ({ statusUrl }) => {
      await requestJson(statusUrl, {
        method: 'POST',
        body: JSON.stringify({
          running: true,
          requestId,
          taskKind: 'repo-search',
          rawInputCharacterCount: 150,
          promptCharacterCount: 150,
          promptTokenCount: 30,
        }),
      });
      await postCompletedStatus(statusUrl, {
        requestId,
        taskKind: 'repo-search',
        terminalState: 'completed',
        promptCharacterCount: 150,
        inputTokens: 30,
        outputCharacterCount: 80,
        outputTokens: 12,
        toolTokens: 9,
        requestDurationMs: 90,
        toolStats: {
          rg: {
            calls: 2,
            outputCharsTotal: 210,
            outputTokensTotal: 44,
            outputTokensEstimatedCount: 1,
          },
        },
      });

      // Terminal metadata is drained asynchronously; poll until the metrics
      // aggregation lands rather than racing the first read.
      await waitForAsyncExpectation(async () => {
        const status = await requestJson<RuntimeStatusResponse>(statusUrl);
        assert.equal(status.metrics.outputTokensTotal, 12);
        assert.equal(status.metrics.toolTokensTotal, 9);
        assert.equal(status.metrics.taskTotals['repo-search'].outputTokensTotal, 12);
        assert.equal(status.metrics.taskTotals['repo-search'].toolTokensTotal, 9);
        assert.equal(status.metrics.toolStats['repo-search'].rg.calls, 2);
        assert.equal(status.metrics.toolStats['repo-search'].rg.outputCharsTotal, 210);
        assert.equal(status.metrics.toolStats['repo-search'].rg.outputTokensTotal, 44);
        assert.equal(status.metrics.toolStats['repo-search'].rg.outputTokensEstimatedCount, 1);
      }, 10000);
    }, {
      statusPath,
      configPath,
      terminalMetadataIdleDelayMs: 0,
      disableManagedEngineStartup: true,
    });
  });
});

for (const taskKind of ['repo-agent', 'orchestrator'] as const) {
  test(`real status server counts ${taskKind} runs under their own task kind`, async () => {
    await withTempEnv(async (tempRoot) => {
      const statusPath = path.join(tempRoot, 'status', 'inference.txt');
      const configPath = path.join(tempRoot, 'config.json');
      const requestId = `${taskKind}-request`;

      await withRealStatusServer(async ({ statusUrl }) => {
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({ running: true, requestId, taskKind, promptCharacterCount: 150, promptTokenCount: 30 }),
        });
        await postCompletedStatus(statusUrl, {
          requestId,
          taskKind,
          terminalState: 'completed',
          promptCharacterCount: 150,
          inputTokens: 30,
          outputCharacterCount: 80,
          outputTokens: 12,
          toolTokens: 9,
          requestDurationMs: 90,
          toolStats: { rg: { calls: 2, outputCharsTotal: 210, outputTokensTotal: 44, outputTokensEstimatedCount: 1 } },
        });

        await waitForAsyncExpectation(async () => {
          const status = await requestJson<RuntimeStatusResponse>(statusUrl);
          assert.equal(status.metrics.taskTotals[taskKind].completedRequestCount, 1);
          assert.equal(status.metrics.taskTotals[taskKind].outputTokensTotal, 12);
          assert.equal(status.metrics.taskTotals[taskKind].toolTokensTotal, 9);
          assert.equal(status.metrics.toolStats[taskKind].rg.calls, 2);
          assert.equal(status.metrics.taskTotals['repo-search'].completedRequestCount, 0);
          assert.equal(status.metrics.taskTotals['repo-search'].outputTokensTotal, 0);
          assert.deepEqual(status.metrics.toolStats['repo-search'], {});
        }, 10000);
      }, {
        statusPath,
        configPath,
        terminalMetadataIdleDelayMs: 0,
        disableManagedEngineStartup: true,
      });
    });
  });
}

test('stored metrics without the repo-agent and orchestrator kinds read back with those kinds zeroed', async () => {
  await withTempEnv(async (tempRoot) => {
    const dbPath = path.join(tempRoot, '.siftkit', 'runtime.sqlite');
    const zero = getDefaultMetrics().taskTotals.summary;
    const legacyTaskTotals = {
      summary: { ...zero, outputTokensTotal: 1, completedRequestCount: 1 },
      plan: { ...zero, outputTokensTotal: 2, completedRequestCount: 1 },
      'repo-search': { ...zero, outputTokensTotal: 3, completedRequestCount: 1 },
      chat: { ...zero, outputTokensTotal: 4, completedRequestCount: 1 },
    };
    const rgStats = { ...createEmptyToolTypeStats(), calls: 5 };
    writeMetrics(dbPath, getDefaultMetrics());
    getRuntimeDatabase(dbPath)
      .prepare('UPDATE runtime_metrics_totals SET task_totals_json = ?, tool_stats_json = ? WHERE id = 1')
      .run(JSON.stringify(legacyTaskTotals), JSON.stringify({ summary: {}, plan: {}, 'repo-search': { rg: rgStats }, chat: {} }));
    try {
      const metrics = readMetrics(dbPath);
      assert.equal(metrics.schemaVersion, 2);
      assert.equal(METRICS_SCHEMA_VERSION, 2);
      assert.deepEqual(metrics.taskTotals, { ...legacyTaskTotals, 'repo-agent': zero, orchestrator: zero });
      assert.deepEqual(metrics.toolStats, {
        summary: {}, 'repo-search': { rg: rgStats }, 'repo-agent': {}, orchestrator: {}, plan: {}, chat: {},
      });
    } finally {
      closeAllRuntimeDatabases();
    }
  });
});

test('status run-log identity keeps repo-agent and orchestrator in the coarse repo_search group', () => {
  assert.deepEqual(resolveStatusRunLogIdentity('repo-agent'), { runKind: 'repo_search', runGroup: 'repo_search', titlePrefix: 'repo-agent' });
  assert.deepEqual(resolveStatusRunLogIdentity('orchestrator'), { runKind: 'repo_search', runGroup: 'repo_search', titlePrefix: 'orchestrator' });
});

test('an executed repo-agent run is counted under repo-agent and persisted in the coarse repo_search group', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const runtimeDbPath = path.join(tempRoot, '.siftkit', 'runtime.sqlite');
    const requestId = 'executed-repo-agent';

    await withRealStatusServer(async ({ statusUrl }) => {
      const result = await executeRepoSearchRequest({
        presetId: 'repo-search',
        taskKind: 'repo-agent',
        requestId,
        prompt: 'finish immediately',
        repoRoot: tempRoot,
        statusBackendUrl: statusUrl,
        config: mockSiftConfig({ Server: { ModelPresets: { Presets: [{ BaseUrl: DEAD_BASE_URL, NumCtx: 32000 }] } } }),
        availableModels: ['mock'],
        mockResponses: repoAgentFinishResponses('done'),
        mockCommandResults: {},
      });
      assert.equal(result.scorecard.verdict, 'pass');
      await awaitRepoSearchRunPersistence();

      await waitForAsyncExpectation(async () => {
        const status = await requestJson<RuntimeStatusResponse>(statusUrl);
        assert.equal(status.metrics.taskTotals['repo-agent'].completedRequestCount, 1);
        assert.equal(status.metrics.taskTotals['repo-search'].completedRequestCount, 0);
      }, 10000);
      const database = openStoredRuntimeDatabase(runtimeDbPath);
      try {
        const row = RunGroupingRowSchema.parse(database.prepare(
          'SELECT run_kind, run_group, operation_type FROM run_logs WHERE request_id = ?').get(requestId));
        assert.deepEqual(row, { run_kind: 'repo_search', run_group: 'repo_search', operation_type: 'repo-agent' });
      } finally {
        database.close();
      }
    }, {
      statusPath,
      configPath,
      terminalMetadataIdleDelayMs: 0,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server patches speculative acceptance onto an existing repo-search run log row', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const runtimeDbPath = path.join(tempRoot, '.siftkit', 'runtime.sqlite');
    const requestId = 'repo-run-speculative';

    await withRealStatusServer(async ({ statusUrl }) => {
      withRuntimeDatabaseConnection(runtimeDbPath, (database) => {
        upsertRepoSearchRun({
          database,
          requestId,
          taskKind: 'repo-search',
          identity: UNRECORDED_RUN_IDENTITY,
          prompt: 'find tool calls',
          repoRoot: tempRoot,
          model: 'mock-model',
          backend: 'exl3',
          requestMaxTokens: 512,
          maxTurns: 2,
          transcriptText: '',
          artifactPayload: { requestId, prompt: 'find tool calls', repoRoot: tempRoot },
          terminalState: 'completed',
          startedAtUtc: '2026-04-20T11:49:38.706Z',
          finishedAtUtc: '2026-04-20T11:50:26.779Z',
          requestDurationMs: 48073,
          promptTokens: 10,
          outputTokens: 5,
          thinkingTokens: 2,
          toolTokens: 1,
          promptCacheTokens: 3,
          promptEvalTokens: 7,
          promptEvalDurationMs: null,
          generationDurationMs: null,
          speculativeAcceptedTokens: null,
          speculativeGeneratedTokens: null,
        });
      });

      await postCompletedStatus(statusUrl, {
        requestId,
        taskKind: 'repo-search',
        terminalState: 'completed',
        promptCharacterCount: 25,
        inputTokens: 7,
        outputCharacterCount: 12,
        outputTokens: 5,
        thinkingTokens: 2,
        promptCacheTokens: 3,
        promptEvalTokens: 7,
        speculativeAcceptedTokens: 12,
        speculativeGeneratedTokens: 18,
        requestDurationMs: 48073,
      });

      await waitForAsyncExpectation(() => {
        const verifyDb = openStoredRuntimeDatabase(runtimeDbPath);
        try {
          const row = SpeculativeRowSchema.parse(verifyDb.prepare(`
            SELECT speculative_accepted_tokens, speculative_generated_tokens
            FROM run_logs
            WHERE request_id = ?
          `).get(requestId));
          assert.equal(row?.speculative_accepted_tokens, 12);
          assert.equal(row?.speculative_generated_tokens, 18);
        } finally {
          verifyDb.close();
        }
      });
    }, {
      statusPath,
      configPath,
      terminalMetadataIdleDelayMs: 0,
      disableManagedEngineStartup: true,
    });
  });
});

// Real case (run e85529c8): workers finished as the swap back began and were labelled with the orchestrator's model.
test('real status server keeps the model the engine recorded instead of the preset active when the status lands', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    const runtimeDbPath = path.join(tempRoot, '.siftkit', 'runtime.sqlite');
    const requestId = 'repo-run-served-model';
    writeConfig(getConfigPath(), getDefaultConfig());

    await withRealStatusServer(async ({ statusUrl }) => {
      withRuntimeDatabaseConnection(runtimeDbPath, (database) => {
        upsertRepoSearchRun({
          database, requestId, taskKind: 'repo-search', identity: UNRECORDED_RUN_IDENTITY, prompt: 'find tool calls',
          repoRoot: tempRoot, model: 'served-model', backend: 'exl3', requestMaxTokens: 512, maxTurns: 2, transcriptText: '',
          artifactPayload: { requestId, prompt: 'find tool calls', repoRoot: tempRoot }, terminalState: 'completed',
          startedAtUtc: '2026-04-20T11:49:38.706Z', finishedAtUtc: '2026-04-20T11:50:26.779Z', requestDurationMs: 48073,
          promptTokens: 10, outputTokens: 5, thinkingTokens: 2, toolTokens: 1, promptCacheTokens: 3, promptEvalTokens: 7,
          promptEvalDurationMs: null, generationDurationMs: null, speculativeAcceptedTokens: null, speculativeGeneratedTokens: null,
        });
      });

      await postCompletedStatus(statusUrl, {
        requestId, taskKind: 'repo-search', terminalState: 'completed', promptCharacterCount: 25, inputTokens: 7,
        outputCharacterCount: 12, outputTokens: 5, thinkingTokens: 2, promptCacheTokens: 3, promptEvalTokens: 7,
        speculativeAcceptedTokens: 12, speculativeGeneratedTokens: 18, requestDurationMs: 48073,
      });

      await waitForAsyncExpectation(() => {
        const verifyDb = openStoredRuntimeDatabase(runtimeDbPath);
        try {
          const row = ModelRowSchema.parse(verifyDb.prepare(
            'SELECT model, speculative_accepted_tokens FROM run_logs WHERE request_id = ?').get(requestId));
          assert.equal(row.speculative_accepted_tokens, 12, 'the terminal status write has landed');
          assert.equal(row.model, 'served-model');
        } finally {
          verifyDb.close();
        }
      });
    }, { statusPath, configPath, terminalMetadataIdleDelayMs: 0, disableManagedEngineStartup: true });
  });
});

test('real status server suppresses intermediate false log for single-step completed requests',async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    await withRealStatusServer(async ({ statusUrl }) => {
      const capture = OutputCapture.start(process.stdout);
      try {
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: true,
            requestId: 'single-step',
            rawInputCharacterCount: 426,
            promptCharacterCount: 468,
            promptTokenCount: 86,
          }),
        });
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: false,
            requestId: 'single-step',
            promptCharacterCount: 468,
            outputTokens: 130,
            requestDurationMs: 1_000,
          }),
        });
        await postCompletedStatus(statusUrl, {
          requestId: 'single-step',
          taskKind: 'summary',
          terminalState: 'completed',
          rawInputCharacterCount: 426,
        });
        await waitForAsyncExpectation(async () => {
          const status = await requestJson<RuntimeStatusResponse>(statusUrl);
          assert.equal(status.metrics.completedRequestCount, 1);
        }, 1000);
      } finally {
        capture.restore();
      }
      const lines = capture.lines;
      const falseLines = lines.filter((line) => /st [\w-]{8}  done  .*output_tokens=130/u.test(line));
      assert.equal(falseLines.length, 1, lines.join('\n'));
      assert.match(falseLines[0], /st [\w-]{8}  done  (?:task=summary )?total_elapsed=0s output_tokens=130/u);
      assert.equal(falseLines.some((line) => /st [\w-]{8}  done  elapsed=/u.test(line)), false, lines.join('\n'));
    }, {
      statusPath,
      configPath,
      terminalMetadataIdleDelayMs: 0,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server logs intermediate false line for first chunked leaf step', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    await withRealStatusServer(async ({ statusUrl }) => {
      const capture = OutputCapture.start(process.stdout);
      try {
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: true,
            requestId: 'chunked-step',
            rawInputCharacterCount: 1_000,
            chunkIndex: 1,
            chunkTotal: 2,
          }),
        });
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: false,
            requestId: 'chunked-step',
            promptCharacterCount: 600,
            outputTokens: 82,
            requestDurationMs: 4_000,
          }),
        });
      } finally {
        capture.restore();
      }
      const lines = capture.lines;
      const falseLines = lines.filter((line) => /st [\w-]{8}  done  elapsed=0s output_tokens=82/u.test(line));
      assert.equal(falseLines.length, 1, lines.join('\n'));
      assert.match(falseLines[0], /st [\w-]{8}  done  elapsed=0s output_tokens=82/u);
    }, {
      statusPath,
      configPath,
      terminalMetadataIdleDelayMs: 0,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server logs explicit chunk failures and clears them before the next request', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    await withRealStatusServer(async ({ statusUrl }) => {
      const capture = OutputCapture.start(process.stdout);
      try {
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: true,
            requestId: 'failed-request',
            rawInputCharacterCount: 3_322_607,
            promptCharacterCount: 342_395,
            promptTokenCount: 147_694,
            chunkIndex: 1,
            chunkTotal: 10,
            chunkPath: '1/10',
          }),
        });
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: false,
            requestId: 'failed-request',
            promptCharacterCount: 342_395,
            requestDurationMs: 91_000,
          }),
        });
        await postCompletedStatus(statusUrl, {
          requestId: 'failed-request',
          taskKind: 'summary',
          terminalState: 'failed',
          errorMessage: 'leaf chunk failed',
          rawInputCharacterCount: 3_322_607,
          promptCharacterCount: 342_395,
          promptTokenCount: 147_694,
          chunkIndex: 1,
          chunkTotal: 10,
          chunkPath: '1/10',
        });
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: true,
            requestId: 'next-request',
            rawInputCharacterCount: 281_469,
            promptCharacterCount: 283_752,
            promptTokenCount: 99_240,
          }),
        });
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: false,
            requestId: 'next-request',
            promptCharacterCount: 283_752,
            outputTokens: 154,
            requestDurationMs: 18_000,
          }),
        });
        await postCompletedStatus(statusUrl, {
          requestId: 'next-request',
          taskKind: 'summary',
          terminalState: 'completed',
          rawInputCharacterCount: 281_469,
        });
        await waitForAsyncExpectation(async () => {
          const status = await requestJson<RuntimeStatusResponse>(statusUrl);
          assert.equal(status.metrics.completedRequestCount, 1);
        }, 1000);
      } finally {
        capture.restore();
      }
      const lines = capture.lines;
      assert.ok(lines.some((line) => /st [\w-]{8}  failed  (?:task=summary )?raw_chars=3,322,607 prompt=342,395 \(147,694\) chunk 1\/10 elapsed=0s error=leaf chunk failed/u.test(line)), lines.join('\n'));
      assert.ok(lines.some((line) => /st [\w-]{8}  start  (?:task=summary )?raw_chars=281,469 prompt=283,752 \(99,240\)/u.test(line)), lines.join('\n'));
      assert.ok(lines.some((line) => /st [\w-]{8}  done  (?:task=summary )?total_elapsed=0s output_tokens=154/u.test(line)), lines.join('\n'));

      const status = await requestJson<RuntimeStatusResponse>(statusUrl);
      assert.equal(status.metrics.completedRequestCount, 1);
    }, {
      statusPath,
      configPath,
      terminalMetadataIdleDelayMs: 0,
      disableManagedEngineStartup: true,
    });
  });
});

test('real status server keeps separate request ids active when a new request starts', async () => {
  await withTempEnv(async (tempRoot) => {
    const statusPath = path.join(tempRoot, 'status', 'inference.txt');
    const configPath = path.join(tempRoot, 'config.json');
    await withRealStatusServer(async ({ statusUrl }) => {
      const capture = OutputCapture.start(process.stdout);
      try {
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: true,
            requestId: 'stale-request',
            rawInputCharacterCount: 3_322_607,
            promptCharacterCount: 342_395,
            promptTokenCount: 147_694,
            chunkIndex: 1,
            chunkTotal: 10,
            chunkPath: '1/10',
          }),
        });
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: false,
            requestId: 'stale-request',
            promptCharacterCount: 342_395,
            requestDurationMs: 91_000,
          }),
        });
        await requestJson(statusUrl, {
          method: 'POST',
          body: JSON.stringify({
            running: true,
            requestId: 'fresh-request',
            rawInputCharacterCount: 281_469,
            promptCharacterCount: 283_752,
            promptTokenCount: 99_240,
          }),
        });
      } finally {
        capture.restore();
      }
      const lines = capture.lines;
      assert.equal(lines.some((line) => /Abandoned because a new request started/u.test(line)), false, lines.join('\n'));
      assert.ok(lines.some((line) => /st [\w-]{8}  start  (?:task=summary )?raw_chars=281,469 prompt=283,752 \(99,240\)/u.test(line)), lines.join('\n'));
      const status = await requestJson<RuntimeStatusWithActiveRuns>(statusUrl);
      assert.deepEqual(
        status.activeRuns.map((run) => run.requestId),
        ['stale-request', 'fresh-request'],
      );
    }, {
      statusPath,
      configPath,
      disableManagedEngineStartup: true,
    });
  });
});
