import { getRuntimeDatabase, runtimeDatabaseExists } from '../../state/runtime-db.ts';
import Database from 'better-sqlite3';
import { z } from '../../lib/zod.ts';
import { getRuntimeDatabasePath } from '../../config/paths.ts';
import { type JsonlEvent } from '../../state/jsonl-transcript.ts';
import { countPromptCacheBreaksByRun } from '../../state/engine-events.ts';
import { OrchestratorPhaseSchema, OrchestratorTaskStateSchema, deriveAttemptOutcome, type AttemptOutcome } from '@siftkit/contracts';
import { parseJsonText } from '../../lib/json.ts';
import { STORED_ATTEMPT_COLUMNS, StoredAttemptRowSchema, parseStoredOrchestratorAttempt } from '../../orchestrator/stored-attempt.ts';
import {
  RunLogDbRowSchema,
  type DashboardRunsQueryOptions,
  type RunLogGroup,
  type RunRecord,
} from './types.ts';
import {
  normalizeRunRecordFromDbRow,
  parseJsonlEventsFromText,
  parseJsonObjectText,
} from './run-records.ts';

type DatabaseInstance = InstanceType<typeof Database>;

const RUN_LOG_LIST_SELECT_COLUMNS = `
  id,
  run_id,
  request_id,
  run_kind,
  run_group,
  operation_type,
  operation_preset_id,
  model_preset_id,
  operation_preset_json,
  model_preset_json,
  terminal_state,
  started_at_utc,
  finished_at_utc,
  title,
  model,
  backend,
  repo_root,
  input_tokens,
  output_tokens,
  thinking_tokens,
  tool_tokens,
  prompt_cache_tokens,
  prompt_eval_tokens,
  prompt_eval_duration_ms,
  generation_duration_ms,
  speculative_accepted_tokens,
  speculative_generated_tokens,
  throughput_json,
  duration_ms,
  provider_duration_ms,
  wall_duration_ms
`;

const RUN_LOG_DETAIL_SELECT_COLUMNS = `
  id,
  run_id,
  request_id,
  run_kind,
  run_group,
  operation_type,
  operation_preset_id,
  model_preset_id,
  operation_preset_json,
  model_preset_json,
  terminal_state,
  started_at_utc,
  finished_at_utc,
  title,
  model,
  backend,
  repo_root,
  input_tokens,
  output_tokens,
  thinking_tokens,
  tool_tokens,
  prompt_cache_tokens,
  prompt_eval_tokens,
  prompt_eval_duration_ms,
  generation_duration_ms,
  speculative_accepted_tokens,
  speculative_generated_tokens,
  throughput_json,
  duration_ms,
  provider_duration_ms,
  wall_duration_ms,
  request_json,
  planner_debug_json,
  failed_request_json,
  abandoned_request_json,
  repo_search_json,
  repo_search_transcript_jsonl
`;

const HistoryRowsSchema = z.array(StoredAttemptRowSchema.extend({
  phase: OrchestratorPhaseSchema, task_json: z.string().nullable(),
}));

function loadAttemptOutcomes(database: DatabaseInstance, ids: string[]): Map<string, AttemptOutcome> {
  if (ids.length === 0) return new Map();
  const rows = HistoryRowsSchema.parse(database.prepare(`
    SELECT ${STORED_ATTEMPT_COLUMNS}, r.phase,
      (SELECT t.value FROM json_each(r.state_json, '$.tasks') t
       WHERE json_extract(t.value, '$.taskId') = a.task_id) AS task_json
    FROM orchestrator_attempts a JOIN orchestrator_runs r ON r.run_id = a.run_id
    WHERE a.child_run_id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(ids)));
  const outcomes = new Map<string, AttemptOutcome>();
  for (const row of rows) {
    const attempt = parseStoredOrchestratorAttempt(row);
    const task = row.task_json === null ? undefined : parseJsonText(row.task_json, OrchestratorTaskStateSchema);
    outcomes.set(attempt.childRunId, deriveAttemptOutcome(attempt, task, row.phase));
  }
  return outcomes;
}

function normalizeSearchToken(value: string | undefined): string {
  return String(value || '').trim().toLowerCase();
}

function isRunLogGroup(value: string): value is RunLogGroup {
  return value === 'summary'
    || value === 'repo_search'
    || value === 'planner'
    || value === 'chat'
    || value === 'other';
}

export function loadDashboardRuns(runtimeRoot: string): RunRecord[] {
  void runtimeRoot;
  const databasePath = getRuntimeDatabasePath();
  if (!runtimeDatabaseExists(databasePath)) {
    return [];
  }
  return queryDashboardRunsFromDb(getRuntimeDatabase(databasePath));
}

export function buildDashboardRunDetail(runId: string): { run: RunRecord; events: JsonlEvent[] } | null {
  const databasePath = getRuntimeDatabasePath();
  if (!runtimeDatabaseExists(databasePath)) {
    return null;
  }
  return queryDashboardRunDetailFromDb(getRuntimeDatabase(databasePath), runId);
}

export function queryDashboardRunsFromDb(
  database: DatabaseInstance,
  options: DashboardRunsQueryOptions = {},
): RunRecord[] {
  const search = normalizeSearchToken(options.search);
  const kind = normalizeSearchToken(options.kind);
  const status = normalizeSearchToken(options.status);
  const shouldApplyInitialCap = options.initial === true && !search && !kind && !status;
  const limitPerGroup = Math.max(1, Math.min(200, Number.isFinite(Number(options.limitPerGroup)) ? Math.trunc(Number(options.limitPerGroup)) : 20));
  const rows = shouldApplyInitialCap
    ? z.array(RunLogDbRowSchema).parse(database.prepare(`
      SELECT ${RUN_LOG_LIST_SELECT_COLUMNS}
      FROM run_logs
      ORDER BY COALESCE(finished_at_utc, started_at_utc, '1970-01-01T00:00:00.000Z') DESC, id DESC
      LIMIT ?
    `).all(limitPerGroup))
    : (() => {
      const whereClauses: string[] = [];
      const params: string[] = [];
      if (kind) {
        whereClauses.push(isRunLogGroup(kind) ? 'lower(run_group) = ?' : 'lower(run_kind) = ?');
        params.push(kind);
      }
      if (status) {
        whereClauses.push('lower(terminal_state) = ?');
        params.push(status);
      }
      if (search) {
        whereClauses.push('(lower(title) LIKE ? OR lower(run_id) LIKE ?)');
        const likePattern = `%${search}%`;
        params.push(likePattern, likePattern);
      }
      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      return z.array(RunLogDbRowSchema).parse(database.prepare(`
        SELECT ${RUN_LOG_LIST_SELECT_COLUMNS}
        FROM run_logs
        ${whereSql}
        ORDER BY COALESCE(started_at_utc, '1970-01-01T00:00:00.000Z') DESC, id DESC
      `).all(...params));
    })();
  const ids = rows.map((row) => row.run_id ?? '');
  const breakCounts = countPromptCacheBreaksByRun(database, ids);
  const outcomes = loadAttemptOutcomes(database, ids);
  return rows.map((row) => ({
    ...normalizeRunRecordFromDbRow(row, breakCounts.get(row.run_id ?? '') ?? 0),
    attemptOutcome: outcomes.get(row.run_id ?? '') ?? null,
  }));
}

export function queryDashboardRunDetailFromDb(
  database: DatabaseInstance,
  runId: string,
): { run: RunRecord; events: JsonlEvent[] } | null {
  const rawRow = database.prepare(`
    SELECT ${RUN_LOG_DETAIL_SELECT_COLUMNS}
    FROM run_logs
    WHERE run_id = ?
    LIMIT 1
  `).get(runId);
  if (rawRow == null) {
    return null;
  }
  const row = RunLogDbRowSchema.parse(rawRow);
  const run = {
    ...normalizeRunRecordFromDbRow(row, countPromptCacheBreaksByRun(database, [runId]).get(runId) ?? 0),
    attemptOutcome: loadAttemptOutcomes(database, [runId]).get(runId) ?? null,
  };
  const events: JsonlEvent[] = [];
  events.push(...parseJsonlEventsFromText(typeof row.repo_search_transcript_jsonl === 'string' ? row.repo_search_transcript_jsonl : null));
  const requestPayload = parseJsonObjectText(typeof row.request_json === 'string' ? row.request_json : null);
  if (requestPayload) {
    events.push({ kind: 'summary_request', at: run.startedAtUtc, payload: requestPayload });
  }
  const plannerPayload = parseJsonObjectText(typeof row.planner_debug_json === 'string' ? row.planner_debug_json : null);
  if (plannerPayload) {
    events.push({ kind: 'planner_debug', at: run.startedAtUtc, payload: plannerPayload });
  }
  const failedPayload = parseJsonObjectText(typeof row.failed_request_json === 'string' ? row.failed_request_json : null);
  if (failedPayload) {
    events.push({ kind: 'failed_request', at: run.startedAtUtc, payload: failedPayload });
  }
  const abandonedPayload = parseJsonObjectText(typeof row.abandoned_request_json === 'string' ? row.abandoned_request_json : null);
  if (abandonedPayload) {
    events.push({ kind: 'request_abandoned', at: run.startedAtUtc, payload: abandonedPayload });
  }
  const repoPayload = parseJsonObjectText(typeof row.repo_search_json === 'string' ? row.repo_search_json : null);
  if (repoPayload) {
    events.push({ kind: 'repo_search', at: run.startedAtUtc, payload: repoPayload });
  }
  return { run, events };
}
