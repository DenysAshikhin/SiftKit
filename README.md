# SiftKit

SiftKit is a Windows-first toolkit that makes AI coding agents (Codex, Claude Code, and similar runners) dramatically cheaper and more focused by compressing noisy shell output and repo exploration into exactly the information the agent actually needs. It runs a local `llama.cpp` model as the cheap "sifter" so your expensive frontier model never has to chew through 10k-line logs, full directory dumps, or raw `rg` output.

## Why use it

Modern coding agents burn most of their tokens on three things:

1. Reading huge command logs (`npm test`, `cargo build`, `pytest -v`, container logs).
2. Exploring unfamiliar repos with broad `grep`/`rg`/`ls` sweeps.
3. Re-reading files they already touched because context got evicted.

SiftKit intercepts those flows and routes them through a local model first. The agent asks a **specific extraction question**, SiftKit answers it with a small, structured response, and the raw output is preserved on disk for audit or follow-up. The net effect:

- **~10x to 100x token reduction** on long shell output without losing decisive information.
- **Deterministic raw-first behavior** on short or error-dense output, so SiftKit never hides a stack trace you actually needed.
- **Free local inference** via `llama.cpp` — no extra API costs for the sift pass.
- **Single server-owned runtime state** so agent sessions and background tooling observe one consistent activity signal.

## Invoking on Windows

`siftkit` works from PowerShell, cmd, and Git Bash. `npm run refresh-global` builds the dashboard, links this checkout as the global package, and smoke-checks that Git Bash's sh shim runs (`src/cli/main.ts` carries `#!/usr/bin/env node`) and that embedded double quotes survive shell argument passing. Quote prompts per your shell — `'task "quoted"'` in PowerShell or Git Bash, `"task \"quoted\""` in cmd.

## Interactive session

Run `siftkit` with no arguments in a terminal to open an interactive session on the current directory; `siftkit -c` (`--continue`) resumes the newest session for it. If the status server is down, SiftKit offers to start it (`scripts/start-dev.ts --stable`) and stops it again on exit — `/quit`, Ctrl-D, double Ctrl-C, or closing the window. Type `/help` for the slash commands. Piped or redirected invocations keep the one-shot CLI.

## What SiftKit does

### `siftkit summary` — compress command output
Pipe any command's stdout/stderr in and ask an extraction-oriented question. SiftKit runs a conservative policy (short output stays raw, error-dense output stays raw-first, only long noisy output gets summarized) and returns a focused answer.

```powershell
npm test 2>&1 | siftkit summary --question "did tests pass? list failing suites and root causes"
git diff 2>&1 | siftkit summary --question "summarize behavioral changes and risks"
Get-Content .\logs\app.log -Tail 400 | siftkit summary --question "extract errors with timestamps as JSON"
```

Supports stdin, `--text`, or `--file`. Raw logs are always captured to the runtime folder so nothing is lost.

### `siftkit repo-search` — agent-style code exploration
Instead of a blind `rg` sweep, repo-search runs a constrained planner loop with a curated tool set (`read`, `grep`, `find`, `ls`, `git`, plus `web_search`). It answers questions like "where is X defined and who calls it" without dumping the whole repo into the parent agent's context.

Agents that may execute commands (repo-agent's `run` and `run_check`, orchestrator verification checks) run them in Git Bash, found from the `git.exe` on PATH (`<git root>\bin\bash.exe`, never the WSL launcher). Each command runs inside a Windows job created by `native/agent-job/bin/siftkit-agent-job.exe`, capped by `AGENT_JOB_LIMITS` in `src/repo-search/engine/agent-command.ts`; whatever a command leaves running ends with it. Rebuild that helper with `npm run native:build-agent-job` after changing `native/agent-job/`.

```powershell
siftkit repo-search --prompt "find the definition and all call sites of buildPlannerToolDefinitions"
```

### `siftkit repo-agent "task"` — agent-style code changes
Repo-agent runs a constrained planner loop with write capabilities. It defaults to `auto` approval, so safe actions proceed without prompting. In a TTY it runs interactively with human-readable output; in non-TTY environments it emits exactly one JSON object per boundary (completion, approval request, failure, or abort).

```powershell
siftkit repo-agent "fix the login bug"
siftkit repo-agent -turns 10000 "fix the login bug"
siftkit repo-agent "refactor auth module" --model gpt-4 --approval interactive
```

Start invocations accept `-turns <number>` for a maximum run turn budget from 1 through 9007199254740991. The default is 100 for direct repo-agent CLI runs, and normal early completion remains possible.

In the dashboard, repo-agent sessions have a session-local `Turns` control beside the approval controls. Leave it blank to use the selected preset's limit (or 100), or enter a whole number from 1 through 9007199254740991; the value applies to later runs in that session.

Resumable commands for non-TTY callers:

```powershell
siftkit repo-agent status <run-id>
siftkit repo-agent decide <run-id> approve
siftkit repo-agent decide <run-id> deny --reason "out of scope"
siftkit repo-agent decide <run-id> abort
```

Machine-readable help:

```powershell
siftkit repo-agent --help --json
```

### `siftkit orchestrator "task"` — planned, verified multi-step changes
The orchestrator takes a task, a Markdown plan, or both. It works in this order:

1. It prepares an executable plan. A supplied plan is kept as-is when it is adequate. Otherwise the orchestrator writes a new plan to `.siftkit/orchestrator/<runId>/plan.md`.
2. It hands each task to a `repo-agent` or `repo-search` worker.
3. It runs every declared check itself.
4. It reviews code changes for drift before the next task that depends on them can start.

```powershell
siftkit orchestrator "add a greeting endpoint with tests"
siftkit orchestrator --plan docs/plan.md --approval interactive
siftkit orchestrator --minutes 240 --dispatches 30 "make the import twice as fast; npm run benchmark is the measure"
siftkit orchestrator attach <runId> --after 12
siftkit orchestrator status <runId>
siftkit orchestrator decide <runId> <approvalId> deny --reason "out of scope"
siftkit orchestrator abort <runId>
```

**Models and the subagent cap**

- Planning, review, and approval phases run on the orchestrator preset's model. Workers run on their own preset's model. `Current model` means whatever is loaded when that step is admitted.
- The parent never holds a model while it waits for a worker.
- **Maximum concurrent subagents** (default 1, in Settings) is an upper limit, not a promise of parallel work. Read-only tasks may overlap. A task that changes files always runs alone and owns the repository until its checks and review finish.

**Approvals and configuration**

- Every check command in the plan is approved on its own before it runs: `interactive` asks you, `auto` lets the orchestrator's model decide, and `off` runs it directly. A denied check never runs, so it fails the attempt.
- A run keeps the preset configuration it started with. Editing presets mid-run affects only later runs.

**Attempt budgets**

- Each task gets at most two implementation attempts. The second attempt is given the real failed-check output from the first.
- Drift correction has its own separate budget of two attempts.
- A worker reporting "completed" does not complete the task. The task completes only when the orchestrator's own checks, the drift review, and cleanup all pass.
- A task that runs out of attempts stays `failed`. The orchestrator retires it and adds a replacement that does the work differently, so a failed task does not end the run.

**Run budget and approaches**

- A run keeps working until its final verification passes or its budget is spent. The budget is `--minutes` (default 720, wall-clock time, waits included) and `--dispatches` (default 80, workers started).
- When the dispatches are spent, no new worker starts, and the next failing final verification ends the run. When the minutes are spent, the run stops wherever it is. Both end as `failed` with the code `budget_exhausted`.
- There is no limit on final verification attempts. After one fails, a worker must run before the orchestrator can try again.
- The orchestrator's work is divided into approaches. When a design does not work, it ends the approach with a lesson and starts the next. It can roll the files back to how they were when the approach began, or keep them.
- A rollback restores every file git does not ignore. It is refused when a commit was made since the approach began.
- Retired tasks and ended approaches stay on the run's record with their reasons, so the same thing is not tried twice.
- The orchestrator ends a run as `blocked` only when no approach can meet the goal, for example a missing credential.

**Drift review**

- Every step that changes code gets a critical review against the task and the repository's rules. The review must cite real changed lines.
- A review with zero findings is a valid outcome.
- Cosmetic, speculative, or pre-existing issues are not findings.
- Confirmed findings go to a `repo-agent` as direct fix bullets, with no second plan file. The result is reviewed again.

**Approvals**

- `auto` (the default): when a worker needs permission, it pauses and unloads its model. The orchestrator model is loaded and told to decide. After the decision, the worker's model is reloaded and the same attempt continues.
- `interactive`: requests go to you, either through `decide` or the chat panel. The orchestrator's own verification commands also ask first.
- `off`: never asks.

**Reconnect, stop, and restart**

- Closing the CLI or the browser tab only detaches; the run keeps going. `attach` replays committed events from a cursor.
- `abort` stops the run and its workers.
- A run that was active when the server restarted is marked `interrupted` and is never re-dispatched automatically.
- Task temp files go in the run's `scratch/` directory and are removed at the end. The plan and the run record are kept.

In the dashboard, pick the **Orchestrator** preset in a chat, save a repo folder, set the budget if the default does not suit, and press **Run orchestrator**. The panel shows:

- the phase and plan path
- the budget used and the active approach
- what each earlier approach taught, and the retired tasks
- each task's `Implementation attempt n of 2` or `Drift correction n of 2`
- failed checks
- pending approvals
- either "No actionable drift" or the top three findings

`siftkit run --preset <orchestrator>` is rejected; use `siftkit orchestrator` instead.

### `siftkit run --preset <id>` — preset-driven runs
Presets are reusable personas that bundle a prompt prefix, an operation mode (`summary`, `read-only`, or `full`), an allowed tool list, and startup-context controls. Each preset independently controls AGENTS.md loading, repository file-list loading, and an ordered list of individual autoload files. Relative autoload files resolve from the run repository root; absolute PC paths are accepted. Loaded content is labelled and added to the system prompt. Invalid configured files are skipped with a visible warning. Built-in presets cover summary, chat, plan, repo-search, repo-agent, and orchestrator flows. Custom presets can be created and edited from the dashboard.

```powershell
siftkit preset list
siftkit run --preset plan --question "outline the work to migrate the config store to sqlite"
```

### Interactive / PowerShell integration
For Windows users there is a PowerShell compatibility module that exposes `Invoke-SiftSummary`, `Invoke-SiftCommand`, and a dot-sourced interactive wrapper. This is the only reason PowerShell exists in the project — TypeScript is the runtime authority; PowerShell is kept strictly as a shell-surface shim.

```powershell
Import-Module .\SiftKit\SiftKit.psd1 -Force

Get-Content .\build.log -Raw |
    Invoke-SiftSummary -Question 'extract the root exception and first relevant application frame'

Invoke-SiftCommand -Command pytest -ArgumentList '-q' -Question 'did tests pass? if not, list only failing tests'
```

### Web dashboard
A local React/Vite dashboard (served by the status server) exposes:

- **Runs** — historical summary/run/repo-search/benchmark sessions with full raw logs and metric graphs.
- **Metrics** — token usage, cache hit rate, tool-call stats, daily/per-task rollups.
- **Presets** — visual editor for custom presets, including allowed-tool matrices, startup-context sources, ordered autoload files, and per-surface visibility.
- **Settings** — live edit of the config file with schema-driven sections.
- **Run-log admin** — bulk preview and deletion of stored runs by age, type, or session.

Start it with `npm run start:dashboard` during development, or use the built assets served by the status server.

### Mail extension (Gmail)
Read-only Gmail ships as an opt-in extension with three tools — `gmail_search`, `gmail_read`, and `gmail_labels` — that answer mail questions from plain chat and from agent runs with no shell, no approval card, and no repository-local script. Enable it under **Settings → Extensions → Gmail** and follow the five linked steps: create a Google Cloud project, enable the Gmail API, fill in the OAuth consent screen (the read-only scope plus every address to read as a test user), create a **Desktop app** OAuth client, then connect. Paste the downloaded Google OAuth client — or an id/secret pair — and connect one or more mailboxes; each consent runs in the browser and the refresh token stays sealed on the machine. The consent only ever asks for the `gmail.readonly` scope, so reading is all the extension can do mechanically — there is no send, modify, or delete path to grant. Turning the switch off, enabling private mode, or having no connected mailbox removes the three tools from every surface (chat tool list, planner protocol, preset matrices), and a mail call made without them is refused with the Settings path rather than a guess.

## Architecture

SiftKit is split into two processes:

1. **TypeScript client** — the `siftkit` CLI, PowerShell shims, and all runtime behavior for summary, run, repo-search, preset, eval, install, and find-files.
2. **Status/config server** — a separate long-running Node process that owns the config file, the runs database, the `llama.cpp` lifecycle, and the dashboard UI.

The client preflights `GET /health` on every server-dependent command and fails closed if the server is unreachable. There is no local config fallback and no local status-file fallback — the server is the single source of truth.

### Inference supervision
The status server can manage `llama-server` and TabbyAPI automatically. Each model preset selects its backend and keeps the shared inference options. At runtime SiftKit translates those options to llama.cpp launch/request parameters or Tabby load/request parameters. Active work drains before a preset switch; only the selected preset is resident.

#### Per-operation model routing
Each operation preset has a **Model preset** setting in Dashboard Settings. `Current model` (the default) runs on whichever model is loaded when the operation is admitted. Choosing a model makes the operation load it, run on it, and leave it loaded afterward; nothing switches back until another operation asks for a different model. Saving an assignment never loads a model by itself.

- The model is resolved when an operation is admitted, not when it is queued. An existing chat therefore runs its next turn on whatever its preset resolves to at that moment. The session records the model each run actually used.
- Queued requests that fit the loaded model are admitted ahead of ones needing a switch. There is no fairness guarantee between models.
- A CLI `--model` value must match a configured model preset's `Model`. An unknown name is a request error, and nothing runs.
- A model preset still assigned to an operation cannot be deleted until those operations are reassigned.
- A pass-through host must already serve the admitted model; SiftKit cannot switch a host's model.
- Idle unload works exactly as before, applying to whichever model is resident.

If you want the status server without managed startup (e.g., you launch `llama-server` yourself), run it with `--disable-managed-llama-startup`. In that mode it still serves health, status, and config but skips process lifecycle work, and `GET /health` advertises `disableManagedLlamaStartup: true` so external launchers can verify safely.

### EXL3 presets

Choose `EXL3 (TabbyAPI)` on an individual preset in Dashboard Settings. Fields without a per-preset Tabby equivalent remain visible but disabled. SiftKit supplies Tabby's missing idle unload/reload lifecycle: workload routes wake the configured model, including requests from another SiftKit instance, while `GET /v1/models` reports the configured model without waking it. See [EXL3 setup](docs/exl3-backend-setup.md) and [validation evidence](docs/exl3-backend-validation.md).

### Benchmark route

`/bench/v1/*` on the status server serves evaluation harnesses. `model` is a model preset id. Unlike
`/v1/chat/completions`, it forwards the caller's sampling, `max_tokens` and thinking settings unchanged,
requires `max_tokens`, and loads the preset transiently: the saved active preset is not changed, and the
next ordinary request switches back. `POST /bench/v1/identity` reports what is resident and what the
server could verify. A request may carry `X-SiftKit-Bench-Overrides`, a JSON object of load-affecting
preset fields, to run a variant of a saved preset without saving it. See [local-evals](local-evals/README.md).

### Status protocol
The published status file uses a simple boolean-like activity signal:

- `true` — SiftKit is currently active.
- `false` — SiftKit is currently idle.

`GET /status` returns the same boolean-like `status` text. Its `running` boolean is an aggregate: it remains `true` while any request is active. `activeRuns` identifies each active request with `requestId`, `statusPath`, `taskKind`, `startedAtUtc`, `currentStepStartedAtUtc`, `stepCount`, `chunkIndex`, and `chunkTotal`. It never includes prompts, generated text, images, credentials, or raw request content.

Each dashboard chat session admits one generation operation at a time. A second message, plan, or repo-search request for that session receives `409` immediately; it is not queued. Different sessions and CLI/CMD requests remain independent. EXL3 admits concurrent work up to backend capacity, while llama.cpp executes admitted model work FIFO.

Dashboard SSE streams are connection-local. Reloading the browser disconnects the stream; there is no resume protocol, although completed session history remains persisted.

### Server contract
The client expects these endpoints from the status server:

- `GET /health`, `GET /status`, `POST /status`, `POST /status/complete`, `POST /status/terminal-metadata`
- `GET /config`, `PUT /config`
- `GET /runtime/inference` (read-only runtime status)
- `GET /v1/models`, `POST /v1/chat/completions`, `POST /tokenize`, `POST /v1/token/encode`

Default URLs:

- `http://127.0.0.1:4765/health`
- `http://127.0.0.1:4765/status`
- `http://127.0.0.1:4765/config`

Overrides: `SIFTKIT_STATUS_BACKEND_URL`, `SIFTKIT_CONFIG_SERVICE_URL`, `SIFTKIT_STATUS_HOST`, `SIFTKIT_STATUS_PORT`.

Status mutations require a non-empty `requestId`; that ID is the sole lifecycle identity across running, completion, and terminal-metadata delivery.

### Server log output

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `SIFTKIT_LOG_LEVEL` | `quiet` \| `normal` \| `debug` | `normal` | Status-server log verbosity. `quiet` keeps only terminal and error lines; `debug` adds preflight-start, notify, persist and enqueue tracing. Read per line, so it takes effect without a restart. |
| `NO_COLOR` / `FORCE_COLOR` | any non-empty value | unset | Force colour off / on. Colour is otherwise enabled only when stdout is a TTY. |

Lines are `HH:MM:SS  <scope> <id8>  <event>  <fields>`, where scope is `rs` (repo-search),
`st` (status server), `plan` (planner), `llama` (managed llama.cpp) or `proxy`
(inference passthrough), and `id8` is the first eight characters of the request id.

## Command surface

**Client-owned commands:**

- `siftkit summary` — compress piped output
- `siftkit repo-search` — constrained repo exploration
- `siftkit repo-agent` — agent-style code changes with resumable JSON boundaries
- `siftkit orchestrator` — planned, verified multi-step changes delegated to workers
- `siftkit preset list` — list available presets
- `siftkit assistant` — inspect and control the background assistant (status, pause, resume, export, backup, restore, factory-reset)
- `siftkit run` — execute a command or a preset
- `siftkit find-files` — local fuzzy file finder (no server required)
- `siftkit internal` — run one internal operation from a JSON request file (`--op <op> --request-file <path>`)
- `siftkit argv-probe` — echo its argv as JSON so the shim smoke checks can prove quotes survive shell argument passing
- `siftkit help` — print the command synopsis

Local-only commands (`repo-agent`, `run`, `find-files`, `internal`, `argv-probe`) do not require the external server.

## Install and usage

Requires Node.js 26 or newer: Node runs the TypeScript sources directly, so the CLI and server have no build step. `npm run build` only typechecks and builds the dashboard (Vite):

```powershell
npm run build
```

`npm test` typechecks and runs node:test on `tests/**/*.test.ts`; `npm run test:dashboard` typechecks and runs the dashboard tests with Vitest.

Start the status/config server (development, `node --watch` on `src/status-server/main.ts`):

```powershell
npm start
```

Start the server without file-watch restarts (stable mode for long benchmark or test loops):

```powershell
npm run start:status:stable
```

Start the server without managed `llama.cpp` lifecycle (you launch `llama-server` yourself):

```powershell
npm start -- --disable-managed-llama-startup
```

Start the dashboard dev server:

```powershell
npm run start:dashboard
```

Verify the whole client flow end-to-end (assumes the server is already running):

```powershell
npm run verify:client
```

Install the global npm link:

```powershell
npm run refresh-global
```

Install the PowerShell shims globally:

```powershell
Import-Module .\SiftKit\SiftKit.psd1 -Force
Install-SiftKitShellIntegration
```

Dot-source the interactive wrapper for PowerShell-only capture support:

```powershell
. "$HOME\bin\siftkit-shell.ps1"
```

## Logging and audit

Every managed llama startup attempt captures stdout/stderr under `logs\managed-llama\` with:

- `latest-startup.log` — rolling reviewable dump of the most recent attempt
- per-attempt `startup-review.log` in a timestamped folder
- startup-script env handoff: `SIFTKIT_LLAMA_SCRIPT_STDOUT_PATH`, `SIFTKIT_LLAMA_SCRIPT_STDERR_PATH`, `SIFTKIT_LLAMA_STDOUT_PATH`, `SIFTKIT_LLAMA_STDERR_PATH`

If captured logs contain warning/error markers after a nominally successful startup, the server dumps a failure file, stops the managed process, and fails closed.

Run-level artifacts (summaries, repo-search sessions, benchmark matrices, eval results, managed llama runs) are stored via the status server and browsable from the dashboard Runs view.

## Notes

- TypeScript is the runtime authority. PowerShell exists only as a shell-surface compatibility layer.
- Inference uses the selected managed llama.cpp or TabbyAPI/EXL3 OpenAI-compatible endpoint.
- The runtime is deliberately conservative: short output stays raw, error-dense output stays raw-first, only long/noisy output is compressed, and managed command execution always preserves raw logs.
- Mock provider hooks and related environment variables are test seams, not a public extensibility surface.
## Web research and screening

Web search uses the active model with a fresh conversation containing only a focused public query. The private tool loop searches and opens screened pages, then returns the selected final URLs and plain text to the main conversation for citation. Labels such as `S1` are local to a single request. The gateway UUIDs never enter the model transcript.

The status server needs home LAN access to `http://10.0.0.18:8889` from `10.0.0.0/24`. The browser checks availability through the dashboard server. Search, page reading and classification run on the gateway. No browser or search provider credentials are required here. Upgrading removes the old provider settings and API keys.

Each user turn allows 25 calls shared across all web searches and page opens. Failed attempts count toward the limit. Shared queues can delay work up to ten minutes. Stop cancels pending requests. On a rate limit or exhausted budget the researcher makes one final selection without tools. Unavailable, rejected or oversized content is withheld. A quoted prompt-injection example can trigger a false positive.

**Screen messages** also sends your prompt text to the gateway before inference. It starts off. External mail results are screened independently. These requests use plain HTTP on the trusted LAN. The daily screening audit under `logs/screening` retains metadata for 30 days. Its `gatewayRequestId` matches the server's `X-Request-ID`.
