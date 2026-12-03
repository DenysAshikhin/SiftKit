# Interactive `siftkit` CLI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Task format follows the repo-agent contract in the user's CLAUDE.md: Goal / Files / Decisions / Failing test / Acceptance; no implementation bodies, no commits.

**Goal:** Typing `siftkit` in a terminal opens a pi-style interactive session over the dashboard chat-session API. It offers to start the server when the server is down, and stops a server it started when the CLI exits.

**Architecture:** `src/cli/interactive/` holds four units:
- a server launcher (probe / prompt / spawn / stop)
- a typed session client (JSON plus SSE projection streams)
- pi-tui views (transcript, footer, overlays)
- an app shell that wires them together with slash commands

The SSE reader and the projection decoder move from the dashboard into `@siftkit/contracts`, so the dashboard and the CLI share them. `start-dev` gains IPC shutdown, parent-disconnect, and SIGHUP triggers.

**Tech Stack:** TypeScript on Node 26, `@earendil-works/pi-tui@1.7.0` (pinned exactly; successor of the deprecated `@mariozechner/pi-tui`), zod 4, node:test, vitest (dashboard).

**Spec:** [docs/superpowers/specs/2026-12-02-interactive-cli-design.md](../specs/2026-12-02-interactive-cli-design.md)

---

## File structure

| Path | Responsibility |
|---|---|
| `packages/contracts/src/chat-stream-reader.ts` (moved) | SSE packet parsing → `ChatStreamEvent`; `ChatStreamReader` |
| `packages/contracts/src/chat-operation-projection.ts` (moved) | `ChatOperationProjection`: frames → `ChatProjectionDelivery` |
| `src/lib/child-process-stop.ts` (moved) | `stopChildProcessTree`, `stopStatusChild`, `CHILD_STOP_TIMEOUT_MS` |
| `scripts/start-dev-process.ts` | keeps `raiseChildTreePriority`; adds `bindShutdownTriggers` |
| `src/cli/interactive/server-launcher.ts` | health probe, Y/n prompt, spawn start-dev, wait-ready, stop; `ServerConnection` |
| `src/cli/interactive/session-client.ts` | typed HTTP client for sessions, streams, decide, question, stop, config, status |
| `src/cli/interactive/transcript-view.ts` | pi-tui `Component` rendering persisted messages + live snapshot |
| `src/cli/interactive/footer-view.ts` | pi-tui `Component` for the footer line |
| `src/cli/interactive/overlays.ts` | approval / question / picker / settings overlays |
| `src/cli/interactive/prompt-overlays.ts` | `PromptOverlays`: approval/question overlay state and answer posting |
| `src/cli/interactive/slash-commands.ts` | command table, parsing, autocomplete items, pure item builders (`resumeItems`, `samePath`) |
| `src/cli/interactive/app.ts` | `InteractiveApp`: TUI layout, editor, keys, run lifecycle, command execution |
| `src/cli/interactive/run-interactive.ts` | `runInteractive` (testable core) and `runInteractiveCli` (process wiring) |
| `src/cli/dispatch.ts` | routes no-arg / `-c` TTY invocations to `runInteractiveCli` |
| `tests/helpers/fake-tui-terminal.ts` | records writes and injects keys; implements pi-tui `Terminal` |
| `tests/fixtures/interactive/fake-status-server.ts` | tiny `/health` server that exits on IPC shutdown/disconnect |

---

### Task 1: Move the chat stream reader and projection decoder into contracts

**Goal:** The CLI must consume chat SSE exactly like the dashboard does. This task moves `ChatStreamReader`, `parseChatStreamPacket`, `ChatStreamEvent`, and `ChatOperationProjection` into `@siftkit/contracts` and deletes the dashboard copies.

**Files:**
- Create: `packages/contracts/src/chat-stream-reader.ts` (content from `dashboard/src/lib/chat-stream-parser.ts:1-120`)
- Create: `packages/contracts/src/chat-operation-projection.ts` (content from `dashboard/src/lib/chat-operation-projection.ts:1-264`)
- Modify: `packages/contracts/src/index.ts` (export both)
- Modify: `dashboard/src/api.ts`, `dashboard/src/hooks/useChatSessions.ts`, `dashboard/src/lib/chat-stream-transitions.ts` (imports)
- Modify: `dashboard/tests/chat-stream-parser.test.ts`, `dashboard/tests/chat-operation-projection.test.ts`, `dashboard/tests/chat-attach-transitions.test.ts` (imports)
- Delete: `dashboard/src/lib/chat-stream-parser.ts`, `dashboard/src/lib/chat-operation-projection.ts`

**Decisions:**
- Contracts must not import from `src/`. Replace `parseJsonValueText` (`src/lib/json.ts:13`) with a contracts-local `z.json().parse(JSON.parse(text))`. Replace `JsonValue`/`JsonObject` from `src/lib/json-types.ts` with `z.infer` of `z.json()` / `z.record(z.string(), z.json())` declared in the moved file.
- Public names and behaviour are unchanged. There are no re-export shims in `dashboard/src/lib`.
- Grep for any other importer (`tests/`, `src/`) of the two deleted paths and repoint it.

**Failing test:** Change the imports in `dashboard/tests/chat-stream-parser.test.ts` and `dashboard/tests/chat-operation-projection.test.ts` to `@siftkit/contracts`. Run `npm run test:dashboard`; it fails with missing exports.

**Acceptance:**
- [ ] `npm run test:dashboard` passes.
- [ ] `npm run typecheck` passes (includes contracts, dashboard, lint).
- [ ] `git grep -n "chat-stream-parser\|lib/chat-operation-projection"` returns only the new contracts paths.

---

### Task 2: Move child-process stop helpers into `src/lib`

**Goal:** The CLI (under `src/`) needs start-dev's graceful stop logic. `src/` never imports from `scripts/`, so the helpers move into `src/lib`.

**Files:**
- Create: `src/lib/child-process-stop.ts` (from `scripts/start-dev-process.ts:9-56`)
- Modify: `scripts/start-dev-process.ts` (keeps `raiseChildTreePriority`, lines 18-23; removes the moved code)
- Modify: `scripts/start-dev.ts:18`, `scripts/start-dev-restarter.ts:8` (imports)
- Modify: `tests/process/start-dev-ports.test.ts:9` (import)

**Decisions:**
- Exports: `stopChildProcessTree(child, options?)`, `stopStatusChild(child, signal)`, and `CHILD_STOP_TIMEOUT_MS` (renamed from the unexported `DEV_CHILD_STOP_TIMEOUT_MS`; same value, `SHUTDOWN_FORCED_EXIT_TIMEOUT_MS + 5_000`).
- Behaviour is unchanged, and the old names are not re-exported from scripts.

**Failing test:** Point `tests/process/start-dev-ports.test.ts:9` at `../../src/lib/child-process-stop.ts`. Run `node --test tests/process/start-dev-ports.test.ts`; it fails on a missing module.

**Acceptance:**
- [ ] `npm run test:process` passes.
- [ ] `npm run typecheck` passes.

---

### Task 3: start-dev shuts down on IPC shutdown, parent disconnect, and SIGHUP

**Goal:** A start-dev spawned by the CLI stops gracefully when asked over IPC, when its parent's IPC channel closes (CLI crash or kill), and when the console closes (SIGHUP).

**Files:**
- Modify: `scripts/start-dev-process.ts` (add `bindShutdownTriggers`)
- Modify: `scripts/start-dev.ts:228-229` (replace the two `process.on` lines with one `bindShutdownTriggers(process, …)` call)
- Test: `tests/process/start-dev-shutdown-triggers.test.ts`

**Decisions:**

```ts
export type ShutdownSignal = 'SIGINT' | 'SIGTERM';
export interface ShutdownHandler { shutdown(signal: ShutdownSignal): Promise<void> }
export function bindShutdownTriggers(source: NodeJS.EventEmitter, handler: ShutdownHandler): void;
```

- Mapping:

  | Event on `source` | Calls |
  |---|---|
  | `SIGINT` | `shutdown('SIGINT')` |
  | `SIGTERM`, `SIGHUP` | `shutdown('SIGTERM')` |
  | `message` that parses with `ShutdownMessageSchema` (`src/status-server/shutdown-message.ts`) | `shutdown('SIGTERM')` |
  | `disconnect` | `shutdown('SIGTERM')` |

- Other messages are ignored.
- In start-dev, the handler object wraps the existing module-level `shutdown` function.

**Failing test:** `tests/process/start-dev-shutdown-triggers.test.ts`. One test drives an `EventEmitter` with a recording `ShutdownHandler`:
- Emit `SIGINT`, `SIGTERM`, `SIGHUP`, `message` `{type:'shutdown'}`, `message` `{type:'other'}`, and `disconnect`.
- Assert the recorded signals equal `['SIGINT','SIGTERM','SIGTERM','SIGTERM','SIGTERM']`.

Run `node --test tests/process/start-dev-shutdown-triggers.test.ts`.

**Acceptance:**
- [ ] The new test passes.
- [ ] `npm run test:process` passes.
- [ ] `npm run typecheck` passes.

---

### Task 4: Server launcher

**Goal:** Probe `/health` once.
- If the server is up, attach.
- If it is down, ask `Start it? [Y/n]`. On yes, spawn the launch spec with logs to a file and wait for health. On no, return null.

An owned server can be stopped gracefully, and its unexpected death is observable.

**Files:**
- Create: `src/cli/interactive/server-launcher.ts`
- Create: `tests/fixtures/interactive/fake-status-server.ts`
- Test: `tests/process/interactive-server-launcher.test.ts`

**Decisions:**

```ts
export type ServerLaunchSpec = {
  entry: string; args: string[]; cwd: string;
  logDir: string; healthUrl: string; readyTimeoutMs: number;
};
export type PromptIo = { input: NodeJS.ReadableStream; output: NodeJS.WritableStream };
export type ServerOwnership = 'owned' | 'attached';
export function buildStartDevLaunchSpec(): ServerLaunchSpec; // pkgRoot/scripts/start-dev.ts --stable, cwd pkgRoot,
  // logDir <runtimeRoot>/logs (src/config/paths.ts), healthUrl getStatusServerHealthUrl(), readyTimeoutMs 120_000
export class ServerConnection extends EventEmitter<{ exit: [code: number | null] }> {
  static open(spec: ServerLaunchSpec, io: PromptIo): Promise<ServerConnection | null>;
  readonly ownership: ServerOwnership;
  readonly logPath: string | null;
  stop(): Promise<void>;       // owned: SHUTDOWN_MESSAGE via IPC + stopStatusChild fallback; attached: no-op; idempotent
  forceStop(): Promise<void>;  // owned: stopChildProcessTree immediately
}
```

- `pkgRoot` is resolved from `import.meta.dirname`.
- Spawn: `process.execPath`, `[entry, ...args]`, `stdio ['ignore', logFd, logFd, 'ipc']`, `windowsHide: true`. The log file is `cli-server-<UTC timestamp, ':' and '.' replaced by '-'>.log`.
- Probe: one `httpClient.requestJson` GET with a 2 s timeout, parsed by the same schema `ensureStatusServerReachable` uses (`src/config/status-backend.ts:137-141`). Any error means "down".
- Prompt: `readline/promises`. Answers `''`, `y`, and `yes` (case-insensitive) mean yes; everything else means no.
- No → write `SiftKit server not started.\n` to `io.output` and return `null`.
- Wait: poll health every 250 ms until ok, `readyTimeoutMs`, or child exit. On failure, write `SiftKit server failed to start. Log: <path>\n` plus the last 20 log lines, force-stop, and throw `Error('SiftKit server failed to start.')`.
- An `exit` event is emitted only for an unexpected exit, never for one caused by `stop()`/`forceStop()`.
- The fixture server reads its port from `argv[2]` and serves `GET /health` → `{"ok":true}` after an optional `argv[3]` delay in ms. On IPC `{type:'shutdown'}` it writes `shutdown-received` to stdout and exits 0. On `disconnect` it exits 0. With `argv[2] === 'crash'` it exits 3 immediately.

**Failing test:** `tests/process/interactive-server-launcher.test.ts`, one test per scenario. Each uses an ephemeral free port and a temp `logDir` (`createManagedTempDir`):
1. Up already: start the fixture as a plain child first. `open` returns `ownership 'attached'`, `logPath null`, and does not prompt (the input stream is never read). `stop()` leaves the fixture's health ok.
2. Down + `n\n`: returns `null`; output contains `Start it? [Y/n]` and `SiftKit server not started.`; nothing is listening on the port.
3. Down + `\n`: returns `owned`; health ok. `stop()` resolves, the port is closed, and the log file contains `shutdown-received`.
4. Down + `y\n` with a crash spec: rejects with `SiftKit server failed to start.`; output contains `Log:`.
5. Owned, then the fixture is killed externally (`process.kill(pid)`): the `exit` event fires once.

Run `node --test tests/process/interactive-server-launcher.test.ts`.

**Acceptance:**
- [ ] All 5 scenarios pass.
- [ ] No orphan fixture processes remain (each test awaits `stop`/`forceStop` in `finally`).
- [ ] `npm run test:process` passes.
- [ ] `npm run typecheck` passes.

---

### Task 5: Session client

**Goal:** A typed client for every server call the interactive session makes. Every response is schema-parsed, and streams yield projection deliveries.

**Files:**
- Create: `src/cli/interactive/session-client.ts`
- Test: `tests/interactive-session-client.test.ts`

**Decisions:**

```ts
export type InteractiveMode = 'agent' | 'chat' | 'plan' | 'search';
export function streamPathForMode(mode: InteractiveMode): 'repo-agent/stream' | 'messages/stream' | 'plan/stream' | 'repo-search/stream';
export type SendRequest = { mode: InteractiveMode; content: string; skill?: SkillName; approval: ApprovalMode; maxTurns?: number; repoRoot: string };
export class SessionClient {
  constructor(baseUrl: string);
  listSessions(): Promise<ChatSessionSummary[]>;
  createSession(planRepoRoot: string, mode: InteractiveMode): Promise<ChatSessionResponse>;   // POST then PUT { planRepoRoot }
  getSession(id: string): Promise<ChatSessionResponse>;
  updateSession(id: string, update: ChatSessionUpdateRequest): Promise<ChatSessionResponse>;
  deleteSession(id: string): Promise<void>;
  condense(id: string): Promise<ChatSessionResponse>;
  send(sessionId: string, request: SendRequest, signal: AbortSignal): AsyncGenerator<ChatProjectionDelivery>; // exposes operationId
  attach(sessionId: string, signal: AbortSignal): AsyncGenerator<ChatProjectionDelivery>;
  stop(sessionId: string, operationId: string): Promise<StopChatOperationResponse>;
  decide(sessionId: string, decision: RepoAgentDecision): Promise<ChatRepoAgentDecideResponse>;
  setApprovalMode(sessionId: string, approval: ApprovalMode): Promise<ChatRepoAgentApprovalModeResponse>;
  answerQuestion(sessionId: string, request: ChatQuestionAnswerRequest): Promise<ChatQuestionAnswerResponse>;
  listModelPresets(): Promise<ModelRuntimePreset[]>;                    // GET /config → Server.ModelPresets.Presets
  readStatus(): Promise<InteractiveServerStatus>;                       // GET /status + /runtime/inference
}
```

- Mode is persisted as the session's `presetId` (the server derives session mode from `presetId` and rejects direct mode updates, `src/status-server/routes/chat.ts:485`). Builtin preset ids (`src/preset-catalog.ts:14`) map 1:1:

  ```ts
  export function presetIdForMode(mode: InteractiveMode): 'repo-agent' | 'chat' | 'plan' | 'repo-search';
  export function modeForSession(session: Pick<ChatSession, 'presetId' | 'mode'>): InteractiveMode;
  ```

  `modeForSession` maps a builtin `presetId` back; for a custom preset id it falls back to `session.mode` (`plan`/`repo-search`/`chat` → `plan`/`search`/`chat`), and to `chat` when `mode` is absent.
- `createSession(planRepoRoot, mode)` posts `{ title, presetId: presetIdForMode(mode) }`, then PUTs `{ planRepoRoot }`. The server's create handler ignores the client's cwd (`src/status-server/new-chat-session.ts:20`).
- `baseUrl` is the status-server origin (`new URL(getStatusBackendUrl()).origin`).
- JSON calls go through `httpClient.requestJson` (`src/lib/http-client.ts:228`). Streams go through `httpClient.fetch` (`:209`), and the body is read with contracts `ChatStreamReader` + `ChatOperationProjection`. `queue` events are ignored.
- `send` mints `submissionId`/`operationId` with `randomUUID()`. Only `repo-agent/stream` carries `approval`. `repoRoot` is sent for agent/plan/search and omitted for chat. The current `operationId` is readable via `get activeOperationId(): string | null`.
- Non-2xx responses throw `ChatClientHttpError(status, message)`, with the message taken from the server's error body. A 409 busy response throws `ChatSessionBusyError`.
- `InteractiveServerStatus` is a zod schema in this file, picking only the fields `/status` shows. There is no `any` and no casts.

**Failing test:** `tests/interactive-session-client.test.ts` uses `startHarness('siftkit-interactive-client-', t, { engineService })` (`tests/helpers/streamed-op-harness.ts:58`) with a `ScriptedEngineService` (`tests/helpers/scripted-engine-service.ts:29`) whose `children` hold `repoAgentFinishResponses('agent done')` (`tests/helpers/repo-agent-mock-responses.ts`). One cohesive test:
- `createSession(tmpRepo, 'agent')` → `planRepoRoot === tmpRepo`, `presetId === 'repo-agent'`; `listSessions()` contains it. `modeForSession` returns `agent` for it, and `search` for `{ presetId: 'custom-x', mode: 'repo-search' }`.
- `send({ mode:'agent', approval:'off', content:'do it', repoRoot: tmpRepo })` → the last `view` delivery has an `assistant_answer` with content `agent done`, followed by a `terminal` delivery.
- `getSession` → the persisted messages include the answer.
- `updateSession(id, { title: 'Renamed' })` → title updated.
- `deleteSession(id)` → `listSessions()` no longer contains it.
- `getSession('missing')` rejects with `ChatClientHttpError` status 404.

A second, table test: `streamPathForMode` for all four modes.

Run `node --test tests/interactive-session-client.test.ts`.

**Acceptance:**
- [ ] Both tests pass.
- [ ] `npm test` passes.
- [ ] `npm run typecheck` passes.

---

### Task 6: Transcript and footer views

**Goal:** pi-tui components that render a session's persisted messages plus the live run snapshot, and the footer line.

**Files:**
- Create: `src/cli/interactive/transcript-view.ts`, `src/cli/interactive/footer-view.ts`
- Modify: `package.json` (add `"@earendil-works/pi-tui": "1.7.0"` to dependencies, exact pin; run `npm install`)
- Test: `tests/interactive-views.test.ts`

**Decisions:**

```ts
export class TranscriptView implements Component {
  setHistory(messages: PersistedChatTranscriptMessage[]): void;
  setLive(snapshot: ChatOperationSnapshot | null): void;
  addNotice(kind: 'info' | 'error', text: string): void;   // inline notices (errors, hints)
  clear(): void;
  render(width: number): string[];
}
export type FooterState = { mode: InteractiveMode; approval: ApprovalMode; model: string | null;
  usedTokens: number | null; windowTokens: number | null; cwd: string; ownership: ServerOwnership };
export class FooterView implements Component { set(state: FooterState): void; render(width: number): string[] }
```

- Rendering per message kind:

  | Kind | Rendering |
  |---|---|
  | `user_text` | `you  <content>` (bold label) |
  | `assistant_answer` | pi-tui `Markdown` |
  | `assistant_thinking` | dim, first line only, suffixed `…` when longer |
  | `assistant_tool_call` | `⚙ <toolCallCommand> → exit <code> · <outputTokens> tok`; `running` while `toolCallStatus === 'running'` |
  | `assistant_narration`, `assistant_status_update` | dim text |
  | `repo_agent_approval` | `✔ approved` / `✖ denied: <reason>` |
  | `compaction_summary` | dim `[condensed history]` |
  | `memory_context`, `tool_image` | not rendered |

- Error notices are red. Every line is clipped with `truncateToWidth` / wrapped with `wrapTextWithAnsi`, so no line exceeds `width`.
- The footer format is `<mode> · approval:<approval> · <model|no model> · <used>/<window> tok · <cwd> · server:<ownership>`, truncated to the width. Token counts are formatted with one decimal and a `k` suffix at ≥1000.
- Styling uses one exported `theme` object of raw SGR helpers in `transcript-view.ts`, reused by the footer and overlays. `chalk` is not imported (it is only pi-tui's transitive dependency).

**Failing test:** `tests/interactive-views.test.ts` (ANSI stripped before asserting):
- `TranscriptView` with history [user `hi`, thinking `line1\nline2`, tool call (`repo_rg "x"`, exit 0), answer `**bold** done`] renders lines containing:
  - `you  hi`
  - `line1…`, but not `line2`
  - `⚙ repo_rg "x" → exit 0`
  - `bold done`
- `setLive` with a snapshot appends its messages after the history.
- `addNotice('error','boom')` renders `boom`.
- Rendering at width 20 yields no line with `visibleWidth > 20`.
- `FooterView` with `{mode:'agent', approval:'auto', model:'qwen', usedTokens:14200, windowTokens:128000, cwd:'C:/r', ownership:'owned'}` renders `agent · approval:auto · qwen · 14.2k/128.0k tok · C:/r · server:owned`.

Run `node --test tests/interactive-views.test.ts`.

**Acceptance:**
- [ ] The tests pass.
- [ ] `package.json` pins `@earendil-works/pi-tui` `1.7.0` exactly.
- [ ] `npm run typecheck` passes.
- [ ] `npm run lint` passes.

---

### Task 7: App shell — editor, send, stream, stop, exit

**Goal:** `InteractiveApp` lays out the header, transcript, loader, editor, and footer. It sends the editor text in the current mode, renders streamed deliveries live, and handles the keys Esc / Ctrl-C / Ctrl-D. It refuses a send while a run is active.

**Files:**
- Create: `src/cli/interactive/app.ts`
- Create: `tests/helpers/fake-tui-terminal.ts`
- Test: `tests/interactive-app.e2e.test.ts`

**Decisions:**

```ts
export type InteractiveAppOptions = { terminal: Terminal; client: SessionClient; cwd: string;
  ownership: ServerOwnership; session: ChatSessionResponse };
export class InteractiveApp {
  constructor(options: InteractiveAppOptions);
  run(): Promise<void>;          // resolves when the user exits; stops the TUI first
  quit(): void;                  // used by signal wiring (Task 10) and /quit
  serverExited(code: number | null, logPath: string | null): void;  // shows notice, disables sending
}
```

- Layout children in order: header `Text` (`SiftKit · <title> · <cwd>`), `TranscriptView`, `Loader` (added only while a run is active), `Editor`, `FooterView`. The editor is focused.
- The initial mode is `modeForSession(session)` and the initial approval is `auto`. `maxTurns` is held in app state, unset by default.
- On submit:
  - Empty text is ignored.
  - Text starting with `/` goes to the command handler (Task 9 fills the table; this task supports `/quit` only, plus `Unknown command /x. Type /help.`).
  - During an active run, show the notice `A run is active — wait or press Esc to stop.` and keep the text in the editor.
  - Otherwise: clear the editor, add the text to the editor history, and stream `client.send`. Each `view` → `transcript.setLive(snapshot)` + `requestRender`. On `terminal`, refetch the session → `setHistory`, `setLive(null)`, and refresh footer tokens from `contextUsage`. On `failure`, show an error notice with the failure message.
- Stream errors: show the notice `Connection lost — reattaching…` and call `client.attach` once. A second error becomes an error notice. HTTP errors become error notices.
- Keys come from a `tui.addInputListener` using pi-tui `matchesKey`:
  - `escape` during a run → `client.stop`.
  - `ctrl+c`: if the editor is non-empty, clear it. If empty, the first press shows `Press Ctrl-C again to exit` and a second within 1000 ms quits.
  - `ctrl+d` on an empty editor quits.
- Shift+Enter newlines and the history are pi-tui `Editor` defaults.
- Fake terminal: it implements pi-tui `Terminal`.
  - `start(onInput, onResize)` stores `onInput`.
  - `write` appends to a buffer.
  - It has 100 columns and 40 rows.
  - Helpers: `type(text)` (feeds each char), `press(seq)` (raw sequence, e.g. `'\r'`, `'\x1b'`, `'\x03'`, `'\x04'`), `text()` (all writes, ANSI stripped), `waitFor(substring, timeoutMs)`.
  - The other methods are recording no-ops.

**Failing test:** `tests/interactive-app.e2e.test.ts` uses the harness + `ScriptedEngineService` (as in Task 5), a created session, and the fake terminal.
1. `type('do it'); press('\r')` → `waitFor('agent done')`; the footer text contains `agent · approval:auto`.
2. While a run is gated (scripted child that awaits a promise released by the test), `type('again'); press('\r')` → `waitFor('A run is active')`. Then `press('\x1b')` → the run ends with a stopped terminal; the transcript does not contain an answer for `again`.
3. `type('/nope'); press('\r')` → `waitFor('Unknown command /nope')`.
4. `press('\x03')` on an empty editor → `waitFor('Press Ctrl-C again')`; a second `press('\x03')` → the `run()` promise resolves.
5. A fresh app, then `press('\x04')` → `run()` resolves.

Run `node --test tests/interactive-app.e2e.test.ts`.

**Acceptance:**
- [ ] All scenarios pass.
- [ ] `npm test` passes.
- [ ] `npm run typecheck` passes.

---

### Task 8: Approval and question overlays

**Goal:** A pending actionable approval or question in the live snapshot opens an overlay. The user's choice is posted, and the run continues.

**Files:**
- Create: `src/cli/interactive/overlays.ts`
- Modify: `src/cli/interactive/app.ts`
- Test: `tests/interactive-app.e2e.test.ts` (add scenarios)

**Decisions:**

```ts
export class ApprovalOverlay  // SelectList: Approve / Deny / Abort; Deny opens an Input for an optional reason
export class QuestionOverlay  // SelectList of choices, plus "Write a reply…" → Input
export class PickerOverlay<T> // generic SelectList over labelled values (reused by /resume, /model in Task 9/10)
```

- Each overlay resolves through a promise (`result(): Promise<…>`). The app awaits it, so no callbacks are passed around. The overlay calls `tui.showOverlay(component)` and hides itself on resolve.
- The app opens the approval overlay when `snapshot.approval?.actionable && snapshot.approval.outcome === null` and none is open for that `toolCallId`. It does the same for questions by `questionId`.
- The overlay shows the approval's command and summary (fields of `ChatStreamApprovalSchema`, `packages/contracts/src/chat.ts:638`).
- Decisions map to `{decision:'approve'}`, `{decision:'deny', reason}` (`reason` omitted when blank), `{decision:'abort'}` → `client.decide`.
- A question maps to `{questionId, reply:{choiceIndex, note}}` → `client.answerQuestion`.
- Esc in the overlay = Deny (approval) or Abort (question). Approvals never auto-approve.

**Failing test:** Add to `tests/interactive-app.e2e.test.ts`. Set approval to `interactive` (direct `client.setApprovalMode` before the app starts, until Task 10 adds `/approval`). Script a child that writes a file (follow the approval flow in `tests/status-server-chat-repo-agent.test.ts:276-345`).
1. Prompt → `waitFor('Approve')` → `press('\r')` → `waitFor('approved')`; the persisted session has `repo_agent_approval` with `approvalDecision 'approve'`.
2. Same flow, but arrow down to Deny → `type('out of scope'); press('\r')` → the persisted `approvalReason` is `'out of scope'`.

Run `node --test tests/interactive-app.e2e.test.ts`.

**Acceptance:**
- [ ] The new and existing scenarios pass.
- [ ] `npm test` passes.
- [ ] `npm run typecheck` passes.

---

### Task 9: Slash commands — modes, sessions, help

**Goal:** Implement the mode and session-navigation slash commands with editor autocomplete.

**Files:**
- Create: `src/cli/interactive/slash-commands.ts`
- Modify: `src/cli/interactive/app.ts`
- Test: `tests/interactive-slash-commands.test.ts` (parsing), `tests/interactive-app.e2e.test.ts` (behaviour)

**Decisions:**

```ts
export const SLASH_COMMANDS = [
  { name: 'agent', usage: '/agent', description: 'Repo-agent mode' }, /* …one entry per command listed below */
] as const satisfies readonly SlashCommandSpec[];
export type SlashCommandName = (typeof SLASH_COMMANDS)[number]['name'];
export type ParsedSlashCommand = { name: SlashCommandName; args: string } | { name: null; raw: string };
export function parseSlashCommand(text: string): ParsedSlashCommand;
```

- The editor autocomplete uses pi-tui `CombinedAutocompleteProvider` built from `SLASH_COMMANDS`.
- The app dispatches with an exhaustive `switch` on `name` (a `never` default). In this task `SLASH_COMMANDS` holds only: agent, chat, plan, search, new, resume, rename, delete, condense, stop, help, quit. Task 10 appends its commands and their cases together.
- Behaviour:

  | Command | Behaviour |
  |---|---|
  | `/agent` `/chat` `/plan` `/search` | `updateSession({ presetId: presetIdForMode(mode) })`, then set the mode; update the footer; notice `Mode: <mode>` |
  | `/new` | `client.createSession(cwd, currentMode)`; transcript `clear()`; header title updated |
  | `/resume` | `PickerOverlay` of `listSessions()` filtered by `planRepoRoot === cwd`, sorted by `updatedAtUtc` descending, labelled `<title> · <updatedAtUtc local>`. `/resume all` skips the filter. Picking one: `getSession` → `setHistory`, then `client.attach` once (an idle 404 is ignored, a live one streams). Esc cancels. |
  | `/rename <title>` | `updateSession`; an empty title shows `Usage: /rename <title>` |
  | `/delete` | confirm picker `Delete "<title>"?` Yes/No; Yes → `deleteSession`, then `/new` behaviour |
  | `/condense` | `client.condense` → `setHistory` |
  | `/stop` | same as Esc |
  | `/help` | notice listing every command's usage + description and the key bindings |
  | `/quit` | `quit()` |

- Path comparison for the `/resume` filter uses `path.resolve` plus case-insensitive comparison on win32.

**Failing test:**
- `tests/interactive-slash-commands.test.ts`: `parseSlashCommand('/rename  New name ')` → `{name:'rename', args:'New name'}`; `'/x'` → `{name:null, raw:'/x'}`; `'/AGENT'` → `{name:'agent', args:''}`.
- `tests/interactive-app.e2e.test.ts` scenario:
  - `/chat` → footer contains `chat ·`.
  - `/rename Alpha` → `getSession` title `Alpha`.
  - `/new` → the `listSessions` count increases by 1.
  - `/resume` → `waitFor('Alpha')`, `press('\r')` → the header shows `Alpha`.
  - `/delete` + Yes → `Alpha` is absent from `listSessions`.
  - `/help` → `waitFor('/resume')`.

Run `node --test tests/interactive-slash-commands.test.ts tests/interactive-app.e2e.test.ts`.

**Acceptance:**
- [ ] The tests pass.
- [ ] `npm test` passes.
- [ ] `npm run typecheck` passes.

---

### Task 10: Slash commands — settings, approval, model, skill, status, dashboard

**Goal:** Implement session-scoped settings and the remaining commands.

**Files:**
- Modify: `src/cli/interactive/slash-commands.ts`, `src/cli/interactive/app.ts`, `src/cli/interactive/overlays.ts`
- Test: `tests/interactive-app.e2e.test.ts`

**Decisions:**

| Command | Behaviour |
|---|---|
| `/settings` | `SettingsOverlay` wrapping pi-tui `SettingsList`, with items:<br>• approval (`interactive`/`auto`/`off`) → app state (sent with every agent request); also `setApprovalMode` only while an agent run is active (the endpoint requires an active run, `src/status-server/routes/chat-repo-agent.ts:381`)<br>• thinking (on/off) → `updateSession({thinkingEnabled})`<br>• web search (on/off) → `updateSession({webSearchEnabled})`<br>• model preset → `PickerOverlay` of `listModelPresets()` plus "Default" → `updateSession({modelPresetOverrideId})`<br>• max turns (`default`, 25, 50, 100, 200, 500) → app state only<br>Each change applies immediately; a failure shows an error notice and reverts the item. |
| `/approval <mode>` | validates with `ApprovalModeSchema`, then same effect as the settings item; otherwise `Usage: /approval interactive\|auto\|off` |
| `/model` | the same picker as the settings item |
| `/skill <name> <prompt>` | `SkillNameSchema` validates the name; sends `prompt` in the current mode with `skill` set; a missing prompt shows `Usage: /skill <name> <prompt>` |
| `/status` | notice with server ownership, log path (owned), and `readStatus()` fields |
| `/dashboard` | opens `http://<host>:<port>`, host/port from `buildStartupPortChecks(process.env, <pkgRoot>/dashboard/package.json).dashboard` (`scripts/start-dev-ports.ts:58`). Moving `buildStartupPortChecks` + `readDashboardDevScript` + helpers into `src/lib/dev-ports.ts` is part of this task (`src/` never imports `scripts/`); `scripts/start-dev-ports.ts` and `tests/process/start-dev-ports.test.ts` import from there. Open with `spawn('cmd.exe', ['/d','/s','/c','start','""',url], {detached:true, stdio:'ignore', windowsHide:true}).unref()` on win32, `open` on darwin, `xdg-open` otherwise. The URL is also printed as a notice. |

**Failing test:** Add to `tests/interactive-app.e2e.test.ts`:
- `/approval off` → footer `approval:off`; `/approval bogus` → usage notice.
- `/settings` → toggle thinking (arrow to item, Enter/Space per pi-tui `SettingsList` keys) → `getSession().session.thinkingEnabled` flipped.
- `/model` → pick the first preset → `getSession().session.modelPresetOverrideId` equals its id.
- `/skill` with no args → usage notice.
- `/status` → `waitFor('server:')`.

`/dashboard` browser launch is not exercised (no env test hooks). Its URL comes from an exported `dashboardUrl(pkgRoot: string, env: NodeJS.ProcessEnv): string` in `slash-commands.ts`. A unit test in `tests/interactive-slash-commands.test.ts` asserts it returns the default `http://127.0.0.1:6876` for the repo's `dashboard/package.json`.

Run `node --test tests/interactive-app.e2e.test.ts tests/interactive-slash-commands.test.ts`.

**Acceptance:**
- [ ] The tests pass.
- [ ] `npm run test:process` passes (moved port helpers).
- [ ] `npm test` passes.
- [ ] `npm run typecheck` passes.

---

### Task 11: Entry wiring — `siftkit`, `-c`, server lifecycle, signals

**Goal:** `siftkit` (TTY) opens the session through the server launcher. `-c` resumes. Exit paths stop an owned server. Non-TTY behaviour is unchanged.

**Files:**
- Create: `src/cli/interactive/run-interactive.ts`
- Modify: `src/cli/dispatch.ts:45-48`, `src/cli/args.ts:18` (`stdout` type gains `& { isTTY?: boolean }`)
- Modify: `src/cli/help.ts` (one line: `siftkit            Interactive session (TTY); -c resumes the last session here`)
- Modify: `README.md` (short "Interactive session" section after "Invoking on Windows")
- Test: `tests/interactive-run.e2e.test.ts`, `tests/cli-interactive-dispatch.test.ts`

**Decisions:**

```ts
export function resolveInteractiveInvocation(argv: string[], stdinIsTty: boolean, stdoutIsTty: boolean): { continueSession: boolean } | null;
  // [] → {false}; ['-c'] | ['--continue'] → {true}; otherwise null; null unless both TTY
export type RunInteractiveOptions = { terminal: Terminal; prompt: PromptIo; launch: ServerLaunchSpec;
  baseUrl: string; cwd: string; continueSession: boolean; stderr: NodeJS.WritableStream };
export async function runInteractive(options: RunInteractiveOptions): Promise<number>;
export async function runInteractiveCli(invocation: { continueSession: boolean }, stdin, stdout, stderr): Promise<number>;
```

- `runInteractive`:
  1. `ServerConnection.open`; `null` → return 1.
  2. Choose the session: `continueSession` → newest `planRepoRoot === cwd` from `listSessions`. If there is none, `createSession(cwd, 'agent')` plus the notice `No previous session here; started a new one.`
  3. Build the `InteractiveApp`. Wire `connection.on('exit')` → `app.serverExited`.
  4. `await app.run()`, then `connection.stop()` in `finally`, and return 0.
  5. Launch errors → write the message to stderr and return 1.
- `runInteractiveCli`: uses `new ProcessTerminal()`, `buildStartDevLaunchSpec()`, and `process.cwd()`.
  - `SIGINT`, `SIGTERM`, and `SIGHUP` call `app.quit()` on the first trigger. On a second trigger: `connection.forceStop()` and `process.exit(130)`.
  - The wiring lives in this function only, and listeners are removed on return.
- Dispatch: `resolveInteractiveInvocation(options.argv, options.stdin?.isTTY === true, stdout.isTTY === true)` runs before the help check. A non-null result → `runInteractiveCli`. The existing no-arg non-TTY path still shows help.

**Failing test:**
- `tests/cli-interactive-dispatch.test.ts`, table over `resolveInteractiveInvocation`:

  | argv | stdin TTY | stdout TTY | Expected |
  |---|---|---|---|
  | `[]` | yes | yes | `{continueSession:false}` |
  | `['-c']` | yes | yes | `{true}` |
  | `['--continue']` | yes | yes | `{true}` |
  | `[]` | no | yes | `null` |
  | `[]` | yes | no | `null` |
  | `['summary']` | yes | yes | `null` |

  Plus: `runCli({argv:[], stdin:{isTTY:false}…})` still writes help (existing `showHelp` text).
- `tests/interactive-run.e2e.test.ts`, with the fake terminal and the Task 4 fixture server spec (no real start-dev):
  1. Server down, prompt `\n` → `runInteractive` resolves after `type('/quit'); press('\r')` with 0. The fixture log contains `shutdown-received` and the port is closed.

     In every scenario, `launch.healthUrl` points at the fixture (lifecycle) and `baseUrl` points at a `startHarness` server (session API). This proves ownership and stop without a real start-dev.
  2. Server up (fixture already running), `/quit` → returns 0 and the fixture is still healthy.
  3. Server down, prompt `n\n` → returns 1; the terminal was never started (the fake terminal's `start` was not called).
  4. `continueSession:true` with two existing sessions for the cwd → the header shows the newer title. With none, the notice `No previous session here` appears.
  5. The owned fixture is killed mid-session → `waitFor('SiftKit server exited')`; sending shows `Server is not running`.

Run `node --test tests/cli-interactive-dispatch.test.ts tests/interactive-run.e2e.test.ts`.

**Acceptance:**
- [ ] The tests pass.
- [ ] `npm test`, `npm run test:process`, and `npm run test:dashboard` pass.
- [ ] `npm run typecheck` passes.
- [ ] `npm run lint` passes.
- [ ] Manual smoke (primary agent, real TTY): `npm run refresh-global`; with the server stopped, `siftkit` → `y` → the session opens; `/quit` → `Get-NetTCPConnection -LocalPort 4765` shows nothing listening. Repeat by closing the terminal window instead of `/quit` and confirm the same.

---

## Self-review notes

- **Spec coverage:**

  | Spec section | Task(s) |
  |---|---|
  | §1 entry | 11 |
  | §2 lifecycle | 2, 3, 4, 11 |
  | §3 client + DRY move | 1, 5 |
  | §4 TUI / keys / overlays | 6, 7, 8 |
  | §5 slash commands | 9, 10 |
  | §6 errors (HTTP notice, reattach, 409, server death, malformed frame via moved reader) | 5, 7, 11 |
  | §7 tests | in each task |

- The spec's `/dashboard` needs the dashboard port. Task 10 moves the port helpers into `src/lib` so `src/` does not import `scripts/`.
- Task 10's `/dashboard` test note: there is no env test hook. It is covered by a pure `dashboardUrl` unit test.
- Names are consistent across tasks: `ServerConnection`, `ServerLaunchSpec`, `PromptIo`, `ServerOwnership`, `SessionClient`, `InteractiveMode`, `TranscriptView`, `FooterView`, `PickerOverlay`, `InteractiveApp`, `runInteractive`, `resolveInteractiveInvocation`.
