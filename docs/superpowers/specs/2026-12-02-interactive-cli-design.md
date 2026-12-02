# Interactive `siftkit` CLI session — design

## Goal

Typing `siftkit` in a terminal opens a pi-style interactive session (inline scrollback, multi-line editor, footer) backed by the existing dashboard chat sessions. If the status server is down, the CLI offers to start it; a server the CLI started is stopped when the CLI exits, including when the terminal window closes.

## Decisions

| Topic | Decision |
|---|---|
| Session core | Terminal client for the existing `/dashboard/chat/sessions` API. Sessions persist server-side and appear in the dashboard. |
| Modes | Client-side: `agent` (default), `chat`, `plan`, `search`. Mode selects the stream endpoint. |
| Server start | `node <pkgRoot>/scripts/start-dev.ts --stable` (status server + built dashboard + assistant shell). |
| Server ownership | Stopped on exit only if this CLI process started it. An already-running server is never stopped. |
| TUI | `@mariozechner/pi-tui`, pinned to `0.73.1`. |
| Sessions on launch | New session by default; `-c`/`--continue` resumes; `/resume` picker. |
| Global config | Stays in the dashboard (`/dashboard` opens it). The CLI edits session-scoped settings only. |

## 1. Entry and arguments

- `siftkit` with no arguments and a TTY stdin/stdout opens the interactive session.
- `siftkit` with no arguments and a non-TTY stdin or stdout shows help (current behaviour, [dispatch.ts](../../../src/cli/dispatch.ts)).
- `siftkit -c` / `siftkit --continue` (TTY) resumes the most recently updated session whose `planRepoRoot` equals the resolved cwd. If none exists, it starts a new session and prints a one-line notice.
- `siftkit help`, `--help`, `-h` keep showing help. All other commands are unchanged.
- Code lives in `src/cli/interactive/`; `dispatch.ts` routes the two invocations above to it.

## 2. Server lifecycle

### Startup

1. Probe `GET /health` once with the configured health timeout. No retry/backoff loop.
2. Reachable → attach. Footer shows `server:attached`.
3. Unreachable → before the TUI starts, prompt with plain readline:
   `SiftKit server is not running. Start it? [Y/n]`
   - `n`/`no` → print `SiftKit server not started.` to stderr, exit 1.
   - Enter/`y`/`yes` → spawn the server (below).
4. Spawn: `process.execPath <pkgRoot>/scripts/start-dev.ts --stable`, `cwd = pkgRoot`, `stdio = ['ignore', logFd, logFd, 'ipc']`, `windowsHide: true`. The log file is `<runtimeRoot>/logs/cli-server-<UTC timestamp>.log`. `pkgRoot` is resolved from `import.meta.dirname`, not the user's cwd.
5. Show a spinner `Starting SiftKit server…` and poll `/health` until ok, with a 120 s deadline.
   - Child exits early, or the deadline passes → stop the child (if alive), print the log path and its last 20 lines to stderr, exit 1.
   - Ok → start the TUI. Footer shows `server:owned`.

### Shutdown

Exit triggers: `/quit`, Ctrl-D on an empty editor, a second Ctrl-C within 1 s on an empty editor, `SIGHUP` (Windows console close / terminal hangup), `SIGTERM`, `SIGINT`.

On exit:
1. Stop the TUI and restore the terminal.
2. If the server is owned: send `SHUTDOWN_MESSAGE` over IPC, await child exit, and tree-kill once `DEV_CHILD_STOP_TIMEOUT_MS` passes. Reuse `stopStatusChild` / `stopChildProcessTree` from [start-dev-process.ts](../../../scripts/start-dev-process.ts). Print `Stopping SiftKit server…` while waiting.
3. If attached: do nothing to the server. An active operation is left running server-side and stays visible in the dashboard.
4. Exit is idempotent: a second trigger while shutting down tree-kills an owned server immediately and exits 130.

### start-dev changes ([start-dev.ts](../../../scripts/start-dev.ts))

- `process.on('message')`: `SHUTDOWN_MESSAGE` → `shutdown('SIGTERM')`.
- `process.on('disconnect')` (only when started with IPC) → `shutdown('SIGTERM')`. A CLI that crashes or is hard-killed therefore cannot orphan the server.
- `process.on('SIGHUP')` → `shutdown('SIGTERM')`.

## 3. Session client

`src/cli/interactive/session-client.ts`: a typed client over the status server origin (from `getStatusBackendUrl`). Every response is parsed with `@siftkit/contracts` schemas; nothing is cast.

| Use | Route |
|---|---|
| list / create / get / update / delete session | `GET/POST /dashboard/chat/sessions`, `GET/PUT/DELETE /dashboard/chat/sessions/:id` |
| send (by mode) | `POST …/:id/repo-agent/stream` (agent), `…/messages/stream` (chat), `…/plan/stream` (plan), `…/repo-search/stream` (search) |
| reattach to running op | `GET …/:id/operation/stream` |
| stop | `POST …/:id/stop` |
| approval decision | `POST …/:id/repo-agent/decide` |
| approval mode | `POST …/:id/repo-agent/approval-mode` |
| question answer | `POST …/:id/question` |
| condense | `POST …/:id/condense` |
| status | `GET /status`, `GET /runtime/inference` |
| model presets | `GET /config` (read-only, for the `/model` picker) |

- New sessions are created with `planRepoRoot = cwd`.
- Stream requests carry fresh `submissionId`/`operationId` UUIDs.
- The agent stream carries the session's current `approval` mode and `maxTurns` when one is set.

### Shared stream parsing (DRY move)

- Move `ChatStreamReader`, `parseChatStreamPacket`, and `ChatStreamEvent` from `dashboard/src/lib/chat-stream-parser.ts` into `packages/contracts/src/chat-stream-reader.ts`.
- Export them from `@siftkit/contracts` and update the dashboard imports. Delete the old file.
- Its two `src/lib/json*` helper imports move with it, or are replaced with contracts-local equivalents. Contracts must not import from `src/`.
- Projection frames fold into transcript state with the existing contracts transcript reducer (`reduceChatTranscript` / `finalizeChatRunTranscript`), the same path the dashboard uses.

## 4. TUI (pi-tui)

Layout, top to bottom, inline in normal scrollback (no alternate screen):

1. **Header** (once at start): `SiftKit <version> · <session title> · <cwd>`.
2. **Transcript** `Container`:
   - user rows
   - assistant answers as `Markdown`
   - thinking as dimmed text, collapsed to its first line
   - tool rows: `⚙ <activity> <subject> → exit <code> · <tokens> tok`
   - errors in red
   - On resume, the persisted transcript is rendered first.
3. **Loader** while an operation is active.
4. **Editor**: multi-line, history, slash-command autocomplete.
5. **Footer**: `<mode> · approval:<mode> · <model> · <used>/<window> tok · <cwd> · server:<owned|attached>`.

### Keys

| Key | Action |
|---|---|
| Enter | submit |
| Shift+Enter | newline |
| Esc | stop the active operation (`/stop`) |
| Ctrl-C | clear the editor; on an empty editor, a second press within 1 s exits |
| Ctrl-D | exit when the editor is empty |
| Up/Down | editor history (pi-tui) |

- Submitting while an operation is active is refused, with an inline hint to wait or press Esc. Queueing is out of scope.

### Approvals and questions

- A repo-agent approval message opens a `SelectList` overlay with Approve / Deny / Abort.
  - Deny opens an `Input` for an optional reason.
  - The result is posted to `/repo-agent/decide`.
- A chat question opens a `SelectList` of its options (plus free text when the question allows it) and is posted to `/question`.

## 5. Slash commands

All slash commands appear in the editor's autocomplete. Unknown commands print `Unknown command /x. Type /help.`

| Command | Behaviour |
|---|---|
| `/agent` `/chat` `/plan` `/search` | switch mode |
| `/new` | create a new session for the cwd and clear the transcript view |
| `/resume` | `SelectList` of sessions with `planRepoRoot = cwd`, newest first; picking one renders its transcript and reattaches if it has an active operation |
| `/resume all` | same picker over every session |
| `/rename <title>` | `PUT` session title |
| `/delete` | confirm, delete the current session, then behave as `/new` |
| `/condense` | condense the current session |
| `/settings` | `SettingsList` overlay: approval mode, thinking, web search, model preset override, max turns; each change saved immediately via `PUT` session or `/approval-mode` (max turns is held client-side and sent with agent requests) |
| `/approval <interactive\|auto\|off>` | set approval mode |
| `/model` | `SelectList` of model presets → sets the session `modelPresetOverrideId` |
| `/skill <name> <prompt>` | send with `skill` set |
| `/status` | print server ownership, model, and runtime state |
| `/stop` | stop the active operation |
| `/dashboard` | open the dashboard URL in the default browser |
| `/help` | list commands and keys |
| `/quit` | exit (see Shutdown) |

## 6. Error handling

- HTTP errors are shown inline in the transcript with their status and message. The session stays usable.
- Stream drop mid-operation: show `Connection lost — reattaching…` and reattach once via `operation/stream`. If that fails, show the error and leave the editor enabled.
- A 409 busy session (another client is running): show the conflict and offer reattach.
- Server death while owned (child `exit` event): show `SiftKit server exited (code N). Log: <path>` and disable sending. `/quit` still works.
- A malformed frame fails loudly with the parser's error. There is no silent skipping.

## 7. Testing

TDD; prefer process-level E2E through public interfaces.

- **Interactive E2E** (`tests/process/`): run the interactive entry against a test status server, with a fake pi-tui `Terminal` that records writes and injects keys. Requests use the existing `mockResponses` / `mockCommandResults` stream fields. Scenarios:
  - prompt → streamed answer rendered
  - approval overlay → approve and deny round trips
  - mode switch changes the endpoint
  - `/new`, `/resume`, `/rename`, `/delete`, `/settings`, `/approval`, `/model`, `/stop`, unknown command
  - `-c` resumes the latest cwd session, and starts a new one when none exists
- **Lifecycle E2E:**
  - server down + `n` → exit 1, nothing spawned
  - server down + `y` → spawned, healthy, then `/quit` stops it
  - attached server survives `/quit`
  - spawn failure prints the log tail and exits 1
- **start-dev:** IPC shutdown message, IPC disconnect, and SIGHUP each trigger shutdown.
- **Contracts:** existing dashboard stream-parser tests move with the reader and keep passing.
- **Dispatch:** no args with a TTY → interactive; no args without a TTY → help.

Before completion: the relevant tests, `npm test`, `npm run test:dashboard`, `npm run typecheck`, `npm run lint`.

## Out of scope

- Editing global server config (engine, presets, web-search keys) in the terminal.
- Message queueing while an operation runs.
- Orchestrator sessions, image attachments, and inline image rendering.

## Risks

- Windows gives about 5 s after a console close before it force-kills attached processes. The engine may not finish a graceful shutdown in that window; the IPC disconnect and the OS kill are the backstop.
- `--stable` start-dev requires a built dashboard. A missing build surfaces through the startup failure path (log tail).
- pi-tui is an external pre-1.0 dependency, so its version is pinned exactly.
