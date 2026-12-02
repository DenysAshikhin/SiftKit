# Repo-agent and orchestrator task kinds Implementation Plan

> **For agentic workers:** implement one task at a time, test first. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Repo-agent and orchestrator runs are reported, counted and shown as their own task kinds instead of being folded into `repo-search`.

**Architecture:**
- The contract enum `TaskMetricKindSchema` gains `repo-agent` and `orchestrator`, and becomes the single list every task-kind consumer derives from. Today seven copies are spelled out by hand.
- The repo-search engine reports the kind it actually ran.
- The status server counts per kind, and the dashboard labels and colours each kind from one table.

**Tech stack:**
- TypeScript (Node 26, `node:test`), zod 4.4;
- `better-sqlite3`;
- React dashboard (vitest).

---

## Facts

- **The collapse:**
  - `src/repo-search/execute.ts:333-339` keeps the real kind in `executionTaskKind` (`plan | repo-search | chat | repo-agent | orchestrator`, `src/repo-search/task-kind.ts:3-9`).
  - It also builds a collapsed `taskKind` that turns everything but `plan` and `chat` into `'repo-search'`.
  - The collapsed value feeds the timing metadata (`:357`), the `task=` log line (`:368`), the running and terminal status notifications (`:374`, `:572`, `:711`), the live snapshot (`:396`), run persistence (`:597`, `:725`), and the chat checks (`:438`, `:462-466`).
- **Metric kinds:**
  - The contract enum is `packages/contracts/src/metrics.ts:3`, `TaskMetricKindSchema = z.enum(['summary', 'plan', 'repo-search', 'chat'])`.
  - These copies are spelled out by hand:
    - `ToolStatsByTaskSchema` (`metrics.ts:31-36`, an object with four literal keys);
    - `TASK_KINDS` (`src/status-server/metrics.ts:15`);
    - `getDefaultTaskTotals` and `getDefaultToolStats` (`src/status-server/metrics.ts:92-108`);
    - the literal defaults in `src/status-server/idle-summary.ts:~85-216`;
    - the `ToolStatsByTask` literal at `src/status-server/dashboard-runs/metrics.ts:460`;
    - `normalizeTaskKind` (`src/status-server/status-run-log.ts:16-20`);
    - the `parsed.taskKind ===` chain in `src/status-server/status-file.ts:202-209`;
    - the `taskKind` union and guard in `src/config/status-backend.ts:177` and `:254`.
- **Stored metrics:**
  - Cumulative totals live as JSON in `runtime_metrics_totals.task_totals_json` and `tool_stats_json` (`src/state/runtime-schema.ts:365`).
  - Day-by-day task metrics are differences between idle-summary snapshots (`src/status-server/dashboard-runs/metrics.ts:325-430`).
  - Both readers loop over `TASK_KINDS` and read a missing kind as zero (`src/status-server/metrics.ts:243-290`, `src/status-server/idle-summary.ts:170-270`).
  - `METRICS_SCHEMA_VERSION` (`src/status-server/metrics.ts:14`) must not change: `normalizeMetrics` resets every total when the version differs.
- **Run logs:**
  - `run_logs.operation_type` already stores the real kind (`packages/contracts/src/operation-types.ts:1-22`).
  - `run_kind` and `run_group` are a deliberately coarse grouping that "collapses `repo-agent` into `repo_search`", set in `upsertRepoSearchRun` (`src/status-server/dashboard-runs/artifact-upserts.ts:286-318`) and `resolveStatusRunLogIdentity` (`src/status-server/status-run-log.ts:58-75`).
- **Dashboard:**
  - Task colours are in `dashboard/src/metrics-view.ts:37-43`.
  - Series order and titles are written out by hand in `metrics-view.ts:169-192`.
  - `formatTaskKindLabel` and `formatTaskKindClass` (`dashboard/src/lib/format.ts:355-377`) have no callers in `dashboard/src`.
- **Live snapshot:** `taskKind` is a free string (`src/repo-search/live-snapshot/schemas.ts:81`).

## Decisions

- **The new enum, in display order:**

  ```ts
  export const TaskMetricKindSchema = z.enum(['summary', 'repo-search', 'repo-agent', 'orchestrator', 'plan', 'chat']);
  ```

- **No history rewrite and no schema upgrade.**
  - Totals and snapshots recorded before this change keep agent runs inside `repo-search`; a total cannot be split after the fact.
  - The new kinds start at zero. Stored JSON without them reads as zero, which is their true recorded value.
  - `METRICS_SCHEMA_VERSION` stays `2`.
- **`run_kind` and `run_group` stay coarse.** `resolveStatusRunLogIdentity` maps `repo-agent` and `orchestrator` to `runKind: 'repo_search'` and `runGroup: 'repo_search'`, with `titlePrefix` set to the kind, matching what `upsertRepoSearchRun` writes. `operation_type` already distinguishes them.
- **Benchmarks are out of scope** (`BenchmarkTaskKind`, `src/state/dashboard-benchmark.ts`).

## Conventions

- Run tests:
  - one file: `node ./src/test-runner/run-tests.ts <basename-without-.test.ts>`;
  - unit suite: `npm test`;
  - process suite: `npm run test:process`;
  - dashboard: `npm run test:dashboard`, from PowerShell only (it fails to load under Git Bash);
  - types and lint: `npm run typecheck` (includes lint).
- **Code rules:**
  - No `any`, no `as` casts (only `as const`), no `!`, no namespace imports.
  - Build typed records by parsing through the zod schema, not by casting.
  - Comments are 1-2 lines.
- **Process rules:**
  - No shims or parallel paths: every hand-written copy listed in Facts is replaced, not kept beside the derived one.
  - Do not commit. Do not use SiftKit.
  - Do not edit `src/` while a SiftKit run is live on the status server.
  - The Bash tool strips `\\` from heredocs, so make backslash edits with the Edit tool.

---

### Task 1: One task-kind list, with repo-agent and orchestrator

**Goal:** `TaskMetricKindSchema` lists the six kinds, and every task-kind list, default and guard on the server derives from it. A status notification with `taskKind: 'repo-agent'` or `'orchestrator'` is counted under that kind.

**Files:**
- `packages/contracts/src/metrics.ts:3`, `:31-36`:
  - the new enum;
  - `ToolStatsByTaskSchema = z.record(TaskMetricKindSchema, z.record(z.string(), ToolTypeStatsSchema))` (exhaustive in zod 4);
  - export `TaskTotalsSchema = z.record(TaskMetricKindSchema, MetricTotalsSchema)`.
- `packages/contracts/src/idle-summary.ts:5-6`: reuse `TaskTotalsSchema` and `ToolStatsByTaskSchema` instead of its own copies.
- `src/status-server/metrics.ts:15`, `:92-108`:
  - `TASK_KINDS = TaskMetricKindSchema.options`;
  - export `getDefaultTaskTotals()` and `getDefaultToolStats()`, each built from `TASK_KINDS` and parsed through `TaskTotalsSchema` / `ToolStatsByTaskSchema`;
  - `TaskTotals` becomes `z.infer<typeof TaskTotalsSchema>`.
- `src/status-server/idle-summary.ts`: delete its literal default builders and use the two exports.
- `src/status-server/dashboard-runs/metrics.ts:460`: `getDefaultToolStats()`.
- `src/status-server/status-run-log.ts:16-20`, `:58-75`:
  - `normalizeTaskKind` returns `TaskMetricKindSchema.safeParse(value)`'s data, or null;
  - `resolveStatusRunLogIdentity` becomes an exhaustive `switch` over `TaskKind`, with the two new kinds mapped as in Decisions.
- `src/status-server/status-file.ts:202-209`: `metadata.taskKind` from `TaskMetricKindSchema.safeParse`.
- `src/config/status-backend.ts:177`, `:254`: `taskKind?: TaskMetricKind | null`, and the guard becomes a `safeParse`.
- **Tests:**
  - `tests/contracts-metrics.test.ts`: update "requires all four task keys" to all six;
  - `tests/runtime-status-server.test.ts`, near the test asserting `taskTotals['repo-search']` (`:829`);
  - `tests/_runtime-helpers.ts`, plus any fixture with a four-key `toolStats` / `taskTotals` literal: expected values only.

**Failing tests first:**
1. Contracts:
   - `ToolStatsByTaskSchema` rejects an object missing `repo-agent`, and accepts all six keys;
   - `TaskMetricKindSchema.options` equals the six kinds in the order above.
2. Status server:
   - a run notified with `taskKind: 'repo-agent'` (running, then terminal with output and tool tokens) raises `taskTotals['repo-agent']` and leaves `taskTotals['repo-search']` at zero;
   - the same holds for `'orchestrator'`.
3. Stored metrics:
   - metrics JSON written with only the old four kinds (the shape stored today) reads back with the four totals intact and zeroed `repo-agent` / `orchestrator` buckets;
   - `schemaVersion` stays `2`.
4. Run-log identity: `resolveStatusRunLogIdentity('repo-agent')` gives `{ runKind: 'repo_search', runGroup: 'repo_search', titlePrefix: 'repo-agent' }`, and the same pattern for `'orchestrator'`.

**Acceptance:**
- The four tests pass.
- `grep -n "'summary', 'plan', 'repo-search', 'chat'\|=== 'repo-search' ||" src packages` finds nothing.
- `npm test` and `npm run typecheck` pass.

---

### Task 2: The engine reports the kind it ran

**Goal:** A repo-agent or orchestrator run reports its own kind in status notifications, the live snapshot, the `task=` log line and the timing metadata. Only run persistence collapses it, inside `upsertRepoSearchRun`.

**Files:**
- `src/repo-search/execute.ts:333-339`:
  - delete the collapsed `taskKind`;
  - use `executionTaskKind` at `:357`, `:368`, `:374`, `:396`, `:572`, `:711`;
  - the chat checks at `:438` and `:462-466` compare `executionTaskKind === 'chat'`;
  - pass `executionTaskKind` to `scheduleRepoSearchRunPersistence` (`:597`, `:725`).
- `src/status-server/dashboard-runs/artifact-upserts.ts:286-318`:
  - `upsertRepoSearchRun`'s `taskKind` becomes `RepoSearchTaskKind`;
  - it keeps computing `runKind` and `runGroup` as today (`plan` gives `plan` / `planner`; every other kind gives `repo_search` / `repo_search`);
  - update its doc comment.
- `RepoSearchRunPersistenceOptions` (`execute.ts`, read by `scheduleRepoSearchRunPersistence` at `:245`) is spread into `upsertRepoSearchRun`, so its `taskKind` widens with it. No other type declares `'plan' | 'repo-search' | 'chat'`.
- **Tests:**
  - `tests/live-run-snapshot-execute.test.ts`;
  - `tests/runtime-status-server.test.ts`, or the existing test that runs `executeRepoSearchRequest` against a status server;
  - the `run_logs` assertion wherever repo-agent persistence is already tested.

**Failing tests first:**
1. Live snapshot: a mock `executeRepoSearchRequest` run with `taskKind: 'repo-agent'` has `snapshot.taskKind === 'repo-agent'` while in flight. Model it on "a live snapshot exists while the run is in flight" (`tests/live-run-snapshot-execute.test.ts:40`).
2. Status server, end to end: a mock repo-agent run against a test status server is counted under `taskTotals['repo-agent']` and not under `taskTotals['repo-search']`.
3. Run log: that run's `run_logs` row still has `run_kind = 'repo_search'` and `run_group = 'repo_search'`, with `operation_type = 'repo-agent'`.

**Acceptance:**
- The three tests pass.
- `execute.ts` has no variable that maps `repo-agent` to `'repo-search'`.
- `npm test`, `npm run test:process` and `npm run typecheck` pass.

---

### Task 3: The dashboard shows each kind once, from one table

**Goal:** The task-runs graph has its own series, label and colour for Repo Agent and Orchestrator, ordered by the contract enum, with no hand-written per-kind branches.

**Files:**
- `dashboard/src/metrics-view.ts:37-43`, `:152-195`:
  - replace `TASK_KIND_COLORS`, the inline title ternary and the two hand-written order arrays with one table:

    ```ts
    const TASK_KIND_DISPLAY = {
      summary: { label: 'Summary', color: '#c08947' },
      'repo-search': { label: 'Repo Search', color: '#42a08f' },
      'repo-agent': { label: 'Repo Agent', color: '#d0735f' },
      orchestrator: { label: 'Orchestrator', color: '#b5a33f' },
      plan: { label: 'Plan', color: '#8f79d1' },
      chat: { label: 'Chat', color: '#5f95d8' },
    } as const satisfies Record<TaskMetricKind, { label: string; color: string }>;
    ```

  - order series by `TaskMetricKindSchema.options`;
  - `TaskMetricDay.taskKind` is already a `TaskMetricKind`, so drop the `'#5f6b79'` and raw-kind fallbacks.
- `dashboard/src/lib/format.ts:355-377`: delete `formatTaskKindLabel` and `formatTaskKindClass` if no test or source uses them. Check with `grep -rn "formatTaskKind" dashboard tests` first, and move any remaining caller onto `TASK_KIND_DISPLAY`.
- **Tests:**
  - `tests/dashboard-metrics-view.test.ts:158`, "buildTaskRunsSeries combines task rows";
  - any dashboard fixture with a four-key `toolStats` literal, for example `dashboard/tests/fixtures.ts`.

**Failing test first:** `buildTaskRunsSeries` over rows for `chat`, `repo-agent`, `repo-search` and `orchestrator` (in that input order) returns series:
- keyed `runs-repo-search`, `runs-repo-agent`, `runs-orchestrator`, `runs-chat`, in that order;
- titled `Repo Search`, `Repo Agent`, `Orchestrator`, `Chat`;
- with the table's colours.

**Acceptance:**
- The test passes.
- `grep -n "'summary', 'repo-search', 'plan', 'chat'" dashboard/src` finds nothing.
- `npm test`, `npm run test:dashboard` (PowerShell) and `npm run typecheck` pass.

---

## Verification after all tasks

1. Full suites: `npm test`, `npm run test:process`, `npm run test:dashboard` (PowerShell), `npm run typecheck`.
2. **Live check (primary agent), on the 27B preset:**
   - Start SiftKit and run one `siftkit repo-agent` task.
   - While it runs, its `.siftkit/live/run-*.json` shows `taskKind: "repo-agent"`.
   - Afterwards, `GET /dashboard/metrics/timeseries` shows the run under `repo-agent` in `taskDays`, and `run_logs` holds `run_kind = 'repo_search'` and `operation_type = 'repo-agent'`.
   - Stop SiftKit cleanly.
