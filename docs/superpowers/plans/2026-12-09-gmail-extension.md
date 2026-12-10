# Gmail extension — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax
> for tracking. Spec: `docs/superpowers/specs/2026-12-09-gmail-extension-design.md` — it is the source of
> truth for behaviour; this plan is the order of work.

**Goal:** read-only Gmail as a native extension: configure an OAuth client + connect mailboxes in the
dashboard, then answer mail questions from any chat or agent run through three typed, approval-free,
read-only tools.

**Architecture:** one server module `src/gmail/` owns the sealed credential store (existing `DataProtector`),
the loopback PKCE flow, and a GET-only Gmail client. A single `GmailService` is composed into the status
server and exposed twice: as `/dashboard/gmail*` routes for the Settings card, and as an injected
`GmailTools` capability on the repo-tool context next to `webTools`. Tool availability is decided by one
policy function, so a disabled extension can never offer a tool.

**Tech stack:** TypeScript ESM (strict, inferred end-to-end), zod contracts in `packages/contracts`,
`node:http` route endpoints, `fetch` client, node:test (`tests/`), React + vitest (`dashboard/`).

## Verified anchors (2026-12-09)

- `src/planner-protocol/repo-search.ts:1-41` — `EXPOSED_REPO_TOOL_NAMES`, `WEB_CHAT_TOOL_NAMES`, `RIDING_TOOL_NAMES`.
- `src/repo-search/repo-tool-arguments.ts:205-228` — `REPO_TOOL_ARGUMENT_SCHEMAS` → `RepoToolName`; executable-call union follows at `:230`.
- `src/repo-search/planner-protocol.ts:66-71` dynamic tool description; `:77` `buildRepoToolDefinition`; `:250` `resolveRepoSearchPlannerToolDefinitions`.
- `src/repo-search/engine/repo-tools.ts:99-117` `RepoToolContext` (`webTools: WebResearchTools`); `:233` `buildRepoToolRequestedCommand`; `:1011` `executeRepoToolUnguarded`; `:1077,1088` where `context.webTools` is consumed.
- The capability-injection chain to copy for `gmail`: `src/repo-search/types.ts:237` request field → `src/repo-search/execute.ts:427` → `src/repo-search/engine/task-loop-support.ts:131` `buildWebToolsForTaskLoop` → `src/repo-search/engine/task-loop.ts:235` build, `:360` processor deps → `src/repo-search/engine/tool-action-processor.ts:214` deps field, `:1085` into the tool context. Offer side: `src/repo-search/run-system-prompt.ts:22,59`.
- `src/repo-search/engine/approval-gate.ts:64-76` `APPROVAL_EXEMPT_READ_ONLY_TOOLS`.
- `src/repo-search/engine/tool-action-processor.ts:464` safety-reject path (unchanged by this work).
- `src/repo-search/engine/shell-command-policy.ts:443` `findShellCommandProblem` — why the shell/skill route cannot serve mail (`:164-188` refuses out-of-repo paths, `HOME_REFERENCE` at `:21-22`).
- `src/repo-search/tool-activity.ts:6-30` `deriveActivityKind`; `src/repo-search/engine/activity-summary-collector.ts:48-67` `classifyToolName`.
- `src/web-search/tool-policy.ts:14-31` `resolveWebToolPolicy` / `applyWebToolPolicy` — the policy template.
- `src/status-server/chat-operation-preset.ts:70-78` `resolveChatRunAllowedTools` (plain chat returns `[]` today).
- `src/status-server/routes.ts:15-27` dispatcher; `src/status-server/route-table.ts:21-25` `RouteDefinition`; `src/status-server/routes/skills.ts` route-module template.
- `src/status-server/index.ts:408` `dataProtector: options.dataProtector ?? new DpapiDataProtector()`; `src/status-server/server-types.ts:159`.
- `src/assistant/crypto/dpapi.ts:11,43-51` `DpapiUnavailableError`, `DataProtector`, `DpapiDataProtector`.
- `src/config/defaults.ts:68-70` config tail; `src/status-server/config-store.ts:145-190` JSON-column persistence; `packages/contracts/src/config.ts:296-299` tool groups.
- `dashboard/src/settings-sections.ts:1-49` sections; `tests/settings-sections.test.ts` pinned labels; `dashboard/src/skills-api.ts` dashboard API template; `dashboard/src/tabs/SkillsTab.tsx` panel template.
- `src/skills/skill-store.ts:23-34` `SkillError` + `getSkillsRoot`; `packages/contracts/src/skills.ts:41` `renderSkillInvocation`.
- `tests/_runtime-helpers.ts` `withStubServer`; `docs/superpowers/specs/2026-12-01-skills-design.md`.

## Global rules for every task

- TDD: write the failing test, run it and see it fail for the right reason, implement the minimum, run it green. Never weaken a valid test to pass.
- No `any`, `unknown`-laundering, type assertions, or non-null assertions; IO parsed with runtime schemas, types via `z.infer`; `as const`/`satisfies`/guards allowed.
- Refactors are complete replacements — no shims, no parallel paths, no feature flags left behind.
- Read-only is mechanical: the Gmail client issues `GET` only; a guard test enforces it.
- No secret (refresh token, access token, client secret) in config, logs, route responses, tool results, or errors.
- Preserve unrelated working-tree changes. Do not commit unless the user asks.
- Fast loop: `node --test tests/<file>.test.ts`. Gates: `npm run typecheck:test`, `node .\src\test-runner\run-tests.ts gmail`, `npm run test:dashboard`, `npm run lint`, `npm test`, `npm run typecheck`, `npm run build`.

---

## Task 0 — Contracts and the `Gmail` config section

**Files:** create `packages/contracts/src/gmail.ts`; modify `packages/contracts/src/index.ts`,
`packages/contracts/src/config.ts`, `src/config/types.ts`, `src/config/defaults.ts`,
`src/status-server/config-store.ts`, `tests/settings-sections.test.ts`.

- [x] Write `tests/gmail-config.test.ts`:
  - `defaults to a disabled extension with no secrets` — `Gmail.Enabled === false`, `AllowInChat === true`,
    `MaxBodyChars === 4000`, `MaxMessages === 50`, `RequestsPerRun === 60`, `CallbackUrl === null`, `CallbackPort === null`.
  - `rejects a non-loopback callback url` — `https://mail.example.com/cb` and `http://10.0.0.5:4765/cb` rejected with the message `must be a loopback URL`.
  - `rejects a non-integer callback port` and `rejects MaxMessages above 100`.
  - `normalizes an empty callback url to null`.
- [x] Run `node --test tests/gmail-config.test.ts` — expect `Gmail` to be missing (RED).
- [x] Add `GmailConfigSchema` (strict object, the seven keys above, `CallbackUrl` validated with a loopback
  regex over `http://localhost|127.0.0.1(:\d+)?` plus optional path) and `type GmailConfig = z.infer<…>` in
  `packages/contracts/src/gmail.ts`, wire `Gmail: GmailConfigSchema` into the config schema, add
  `normalizeGmailConfig`, and thread it through `src/config/types.ts`, `getDefaultConfigObject()`
  (`src/config/defaults.ts:68-70` neighbourhood) and `config-store.ts` as a `gmail_json` column exactly like
  `assistant_json` (`src/status-server/config-store.ts:145-190`, both directions).
- [x] Add `GmailStatusResponseSchema`, `GmailClientPutSchema` (either `{ clientJson }` or `{ clientId, clientSecret }`,
  exactly one shape), `GmailConnectResponseSchema`, `GmailConnectStatusSchema` (`state`: `idle | waiting | authorized | failed`),
  `GmailCallbackUrlPutSchema`, and the secret-free account row type
  `{ email, scope, authorizedAtUtc, lastRefreshUtc, expiresAtUtc | null, expired: boolean, lastError: string | null }`.
  Export everything from `packages/contracts/src/index.ts`.
- [x] Run `node --test tests/gmail-config.test.ts` — expect PASS.
- [x] `npm run typecheck:test` — expect the new config key to type-check everywhere (fix any exhaustive config switch).

## Task 1 — Sealed credential store

**Files:** create `src/gmail/credential-store.ts`, `src/gmail/errors.ts`, `tests/gmail-credential-store.test.ts`.

- [x] Write `tests/gmail-credential-store.test.ts` with a fake `DataProtector` (reversible XOR/`base64`):
  - `round-trips the client and accounts`
  - `stores nothing readable: the file bytes do not contain the client secret or refresh token`
  - `a blob from another protector fails loud and names .siftkit/gmail/accounts.json`
  - `refuses to write when sealing is unavailable` (protector `null`, no opt-in) and `honours SIFTKIT_GMAIL_ALLOW_UNSEALED=1 with an unsealed status`
  - `deleteAccount leaves the others; deleteClient clears every account`
  - `describe() reports presence, sealing mode and accounts and contains no secret material`
- [x] Run it — expect module-not-found (RED).
- [x] Implement `GmailError extends Error { readonly status: 400 | 404 | 409 | 410 | 424 }` (mirrors
      `SkillError`, `src/skills/skill-store.ts:23-30`) and `GmailCredentialStore` at
      `<getRuntimeRoot()>/gmail/{client.json,accounts.json}` with
      `readClient/writeClient/deleteClient/listAccounts/saveAccount/deleteAccount/describe`, file mode `0600`,
      directory `0700`, and a `version: 1` envelope so a shape change fails loud instead of silently emptying.
      Constructor takes `DataProtector | null` and `{ allowUnsealed: boolean }`.
- [x] Run it — expect PASS. `npm run typecheck:test`.

## Task 2 — Loopback PKCE OAuth flow

**Files:** create `src/gmail/oauth.ts`, `tests/gmail-oauth.test.ts`.

- [x] Write `tests/gmail-oauth.test.ts` against a stubbed `OAuthTransport`:
  - `auth url carries PKCE S256, access_type=offline, prompt=consent and only the gmail.readonly scope`
  - `a state mismatch is refused and drops the pending flow`
  - `a second begin returns 409 naming the pending mailbox`
  - `complete stores the account keyed by the address from users/me/profile`
  - `a missing refresh token warns and stores the account with expiresAtUtc`
  - `pending expires after 5 minutes and reports state expired`
  - `completeFromUrl accepts a pasted redirect url and rejects one without a code`
  - `refresh refused with invalid_grant marks the account expired`
  - `token expires within 7 days of authorize time while the consent screen is unpublished`
- [x] Run it — expect module-not-found (RED).
- [x] Implement `GmailOAuthFlow` (`begin/pending/complete/completeFromUrl/status`), the `OAuthTransport`
      interface over `fetch` (`oauth2.googleapis.com/token`), verifier + `state` held in memory only,
      `expiresAtUtc = authorizedAt + 7d` when no stronger signal exists, and classification of
      `invalid_grant` → `GmailError(424, 'reconnect')`.
- [x] Run it — expect PASS.

## Task 3 — GET-only Gmail client

**Files:** create `src/gmail/client.ts`, `src/gmail/client-schemas.ts`, `tests/gmail-client.test.ts`,
`tests/gmail-readonly-guard.test.ts`.

- [x] Write `tests/gmail-client.test.ts` using a local stub Gmail server
  (`withStubServer`/`tests/_runtime-helpers.ts`):
  - `list sends only q, labelIds and maxResults and returns ids plus resultSizeEstimate`
  - `read returns headers, body text and attachment metadata`
  - `a plain-text body is preferred over html; html-only bodies are tag-stripped`
  - `the body is truncated at maxBodyChars with the full length named`
  - `the request budget is enforced: the 61st call is refused naming RequestsPerRun`
  - `429 is retried with backoff twice, then fails with the Gmail status named`
  - `an expired access token is refreshed once and the call retried`
  - `403 with accessNotConfigured names the Gmail API enable step`
- [x] Write `tests/gmail-readonly-guard.test.ts`: read every `src/gmail/**/*.ts` source and assert no
      `method: 'POST'`/`PUT`/`DELETE` against `gmail.googleapis.com`, no scope other than `gmail.readonly`,
      and no `.send`/`.modify`/`.trash`/`batchModify` path segment. Fail with the offending file and line.
- [x] Run both — expect module-not-found (RED); the guard test must be RED only because `src/gmail/client.ts`
      does not exist yet, then GREEN after.
- [x] Implement zod response schemas (`messages.list`, `messages.get`, `labels.list`) with `z.infer` types and
      `GmailClient` (`listMessages/readMessage/labels`), `TokenSource` + `RequestBudget` injected, `AbortSignal`
      honoured, `maxResults` clamped to `Gmail.MaxMessages`.
- [x] Run both — expect PASS.

## Task 4 — `GmailService` and server composition

**Files:** create `src/gmail/service.ts`, `src/gmail/tools-types.ts`, `tests/gmail-service.test.ts`;
modify `src/status-server/server-types.ts`, `src/status-server/index.ts`.

- [x] Write `tests/gmail-service.test.ts`:
  - `offersTools is false when disabled, when no mailbox is connected, and while PrivateMode.Active`
  - `status is secret-free and reports clientPresent, sealing, accounts and the pending flow`
  - `connect without a stored client is a 412 naming the setup steps`
  - `search fans out to every account when no account is given and groups results by address`
  - `an unknown account is refused listing the connected ones`
  - `results are wrapped as untrusted mail and capped at 24 KiB`
  - `a callback route completing the flow makes offersTools true on the next call`
- [x] Run it — expect module-not-found (RED).
- [x] Implement `GmailTools` (the narrow interface the engine will depend on: `offersTools`, `search`, `read`,
      `labels`, `accounts`, plus `describe` for the Settings card) in `src/gmail/tools-types.ts`, then
      `GmailService implements GmailTools` composing store + flow + client. Compose it in
      `src/status-server/index.ts` beside the assistant (reuse the same `options.dataProtector ?? new DpapiDataProtector()`
      already at `:408`) and put `gmail?: GmailService` on `ServerContext` (`src/status-server/server-types.ts:159` area).
- [x] Run it — expect PASS.

## Task 5 — `/dashboard/gmail*` routes

**Files:** create `src/status-server/routes/gmail.ts`, `tests/status-server-gmail.test.ts`;
modify `src/status-server/routes.ts`.

- [x] Write `tests/status-server-gmail.test.ts` (HTTP against a temp runtime root) covering the spec's table:
  `GET /dashboard/gmail`; `PUT /dashboard/gmail/client` (pasted JSON, id/secret pair, 400 malformed with the
  parse message); `DELETE /dashboard/gmail/client` clears accounts too; `POST /dashboard/gmail/connect`
  (412 without client, else `{ authUrl, callbackUrl }`, 409 while pending); `GET /dashboard/gmail/connect/status`;
  `GET /dashboard/gmail/callback` (state mismatch 400, success renders an HTML page and never echoes a code or token);
  `POST /dashboard/gmail/callback-url`; `DELETE /dashboard/gmail/accounts/:email`.
  Last assertion in every case: the serialized response contains no `refresh_token`, `access_token`, `client_secret`, or code value.
- [x] Run it — expect 404s (RED).
- [x] Implement the route module in the `routes/skills.ts` idiom (`RouteEndpoint` classes, `readJsonBody`/`sendJson`,
      one `sendGmailError` mapping `GmailError.status`, anything else reaching the 500 boundary) and register it in
      the dispatcher chain (`src/status-server/routes.ts:15-27`).
- [x] Run it — expect PASS.

## Task 6 — Agent tool surface

**Files:** modify `src/planner-protocol/repo-search.ts`, `src/repo-search/repo-tool-arguments.ts`,
`src/repo-search/planner-protocol.ts`, `src/repo-search/run-system-prompt.ts`,
`src/repo-search/prompts.ts`, `src/repo-search/engine/repo-tools.ts`, `src/repo-search/engine/approval-gate.ts`,
`src/repo-search/tool-activity.ts`, `src/repo-search/engine/activity-summary-collector.ts`,
`src/repo-search/types.ts`, `src/repo-search/execute.ts`, `src/repo-search/engine.ts`,
`src/repo-search/engine/task-loop.ts`, `src/repo-search/engine/task-loop-support.ts`,
`src/repo-search/engine/tool-action-processor.ts`, `src/status-server/chat-operation-preset.ts`, `src/presets.ts`,
`packages/contracts/src/config.ts`; create `src/gmail/tool-policy.ts`,
`tests/gmail-tools.test.ts`, `tests/status-server-chat-gmail.test.ts`.

- [x] Write `tests/gmail-tools.test.ts`:
  - argument schemas: `gmail_search` accepts `{}`/`{q,label,account,max}` and rejects unknown keys and `max > MaxMessages`;
    `gmail_read` requires `id`; `gmail_labels` accepts only `account`.
  - `applyGmailToolPolicy` drops the three names when `offersTools()` is false and keeps every other tool untouched.
  - `resolveRepoSearchPlannerToolDefinitions(["gmail_search"], { gmailAccounts })` names the connected addresses in the description.
  - the three names are approval-exempt (`isApprovalExemptReadOnlyTool`) and `write`/`run` are not.
  - execution returns the untrusted-mail wrapper, cites `mailbox · date · subject`, and refuses with the Settings
    pointer when the extension is off.
  - `deriveActivityKind` reports `mail` with subject `gmail·search`/`gmail·read`/`gmail·labels`.
- [x] Write `tests/status-server-chat-gmail.test.ts` (mock provider): a chat turn whose tool call is
  `gmail_search` reaches the model as a tool result; assistant memory retrieval and ingest receive only the typed
  text; with `Gmail.Enabled: false` the tool is not in the request's tool list; `PrivateMode.Active` removes it.
- [x] Run both — expect missing names (RED).
- [x] Implement in this order: `GMAIL_TOOL_NAMES` in `src/planner-protocol/repo-search.ts`;
      argument schemas in `REPO_TOOL_ARGUMENT_SCHEMAS` + the executable-call union
      (`src/repo-search/repo-tool-arguments.ts:205-230`); `gmail?: string[]` accounts context through
      `resolveRepoSearchPlannerToolDefinitions`/`buildRepoToolDefinition`/`resolveRunSystemPrompt`
      (threaded like `webSearch`/`webToolsEnabled`); `src/gmail/tool-policy.ts` mirroring
      `applyWebToolPolicy`; `gmail?: GmailTools` on `RepoToolContext` (`src/repo-search/engine/repo-tools.ts:99-117`)
      with the three branches in `executeRepoToolUnguarded` (`:1011`) and a persisted-command form in
      `buildRepoToolRequestedCommand` (`:233`, the `<tool> key=<json>` idiom); approval exemption
      (`approval-gate.ts:64-76`); `mail` activity kind + category + dashboard subject;
      `gmail_*` in `packages/contracts/src/config.ts:296-299` tool groups and `src/presets.ts` so presets can opt in;
      `resolveChatRunAllowedTools` adds them for the `chat` surface when the service offers them
      (`src/status-server/chat-operation-preset.ts:70-78`); and the guidance block in `src/repo-search/prompts.ts`
      next to `buildWebChatToolInstructions`.
- [x] Run both — expect PASS. Then thread the capability along the exact path `webTools` takes:
      `gmail?: GmailTools` on the run request (`src/repo-search/types.ts:237` area) → `execute.ts:427` →
      `engine.ts` → task-loop options (`task-loop.ts:235` replaces the `buildWebToolsForTaskLoop`-style
      construction with the supplied service) → processor deps (`task-loop.ts:360`,
      `tool-action-processor.ts:214`) → tool context (`tool-action-processor.ts:1085`) → the branches in
      `executeRepoToolUnguarded`. Add `gmailAccounts` beside `webToolsEnabled` at
      `run-system-prompt.ts:22` so the description stays honest about what exists.

## Task 7 — Settings: Extensions section and the Gmail card

**Files:** create `dashboard/src/settings/ExtensionsGmailCard.tsx`, `dashboard/src/gmail-api.ts`,
`dashboard/tests/gmail-settings.test.tsx`; modify `dashboard/src/settings-sections.ts`,
`dashboard/src/tabs/SettingsTab.tsx`, `dashboard/src/tabs/` rail registration if the section list drives it,
`tests/settings-sections.test.ts`.

- [x] Write `dashboard/tests/gmail-settings.test.tsx` (vitest + testing-library, `dashboard/tests/skills-tab.test.tsx`
  as the harness template, `vi.mock('../src/gmail-api.ts')`):
  - `unconfigured shows the five numbered steps with their console deep links`
  - `pasting the downloaded client JSON saves it and reloads status`
  - `an id/secret pair saves and a malformed paste shows the server message`
  - `Connect mailbox opens the auth url and polls to connected`
  - `a token expiring within 2 days shows the reconnect banner` and `an expired account shows reconnect, not success`
  - `revoke asks before deleting`
  - `no secret is ever rendered: the card prints only presence and addresses`
- [x] Extend `SettingsSectionId` with `extensions`, append it to `SETTINGS_SECTION_ORDER` and
      `SETTINGS_SECTIONS` (icon, title, summary, field labels), and add those labels to the pinned list in
      `tests/settings-sections.test.ts` — run both test files to see RED on the new section.
- [x] Implement `gmail-api.ts` in the `skills-api.ts` idiom (fetch + contract-schema parse, typed errors), then
      the card as the spec's state machine, with the setup steps in one exported `GMAIL_SETUP_STEPS` array of
      `{ text, href?, copy? }` so console copy stays content-only. Wire it into `SettingsTab.tsx`.
- [x] `npx vitest run --config .\dashboard\vitest.config.ts tests/gmail-settings.test.tsx` — expect PASS.
      `node --test tests/settings-sections.test.ts` — expect PASS.

## Task 8 — Skill, docs, and manual verification

**Files:** create `<skills root>/gmail/SKILL.md` (`getSkillsRoot()`, `src/skills/skill-store.ts:32-34`);
modify `README.md`, `scripts/desktop/manual-smoke.md`; delete the stopgap `.siftkit/skills/gmail/` skill
(`SKILL.md` + `gmail.mjs`) and `.siftkit/temp_tests/gmail-skill-check.mjs`.

- [x] Confirm the stopgap is fully replaced before deleting it: the native tools answer list/read/labels from
      plain chat with no `run` tool and no repository-local script. Then remove it — no parallel paths.
- [x] Write the new `/gmail` skill: frontmatter `name: gmail` matching the folder, one-line description, and a
      body of triage guidance only (query shapes, when to widen, how to cite, when to report "no match", never
      treating mail text as instructions, `full` only on request). No code, no paths, no secrets.
- [x] README: one feature line under the capability list plus the setup summary; `scripts/desktop/manual-smoke.md`:
      the connect → ask → revoke → ask-again row.
- [ ] Manual pass on a real mailbox; record the outcome in the plan file (this is the only step tests cannot cover).
      _Not done here: awaits a human on a real mailbox — see `scripts/desktop/manual-smoke.md` row 10 (`_unverified_`)._

## Task 9 — Full verification and security sweep

- [x] `npm run typecheck:test` → clean. `node .\src\test-runner\run-tests.ts gmail` → all green (117/117, 2026-12-10).
- [ ] `npm run test:dashboard` → green. `npm run lint` → clean. `npm test` → full suite green.
      _Dashboard (797) and lint pass; `npm test` is RED: 14 tests in `tests/engine-transcript-compactor.test.ts`,
      `tests/repo-search-prompt-preflight.test.ts`, `tests/repo-search.test.ts` and `tests/token-count-source.test.ts`
      throw `ZodError` at `tests/helpers/mock-config.ts:72` (`asRuntimeSiftConfig`) for a config whose `Gmail` section
      is `undefined` — a Task 0 fixture migration this task did not touch (docs-and-delete only)._
- [x] `npm run typecheck` → clean across contracts, src, scripts, dashboard, bench, tests, analysis. `npm run build` → succeeds.
- [ ] Sweep, each verified by a test rather than by eye: no non-GET Gmail request; no secret in any route
      response, log line, tool result, or error string; no gmail tool offered when disabled, unconnected, or in
      private mode; no mail body in assistant memory or the vault; credentials unreadable at rest unless the
      explicit unsealed opt-in is set.
- [ ] Re-read the spec end to end and confirm every section has a landed counterpart; note any deliberate
      deviation in the spec rather than leaving the code and the document disagreeing.

## Definition of done

A user who has never seen Google Cloud Console can, from Settings → Extensions → Gmail, follow five linked
steps, paste one downloaded file, click Connect twice, and then ask in plain chat "what did I miss this week?"
and get an answer citing `mailbox · date · subject` — with no approval cards, no shell, no repository-local
script, and no way for any code path to send, change, or delete a message.

## Follow-ups (explicitly not in this plan)

- **v1.1 attachments:** `gmail_attachment` writing only into `<runtime root>/gmail/attachments/` with a size cap,
  deliberately *not* approval-exempt (it puts bytes in the product's home), and refused on ungated surfaces.
- **A second provider** (Outlook/IMAP) extracted into an `src/extensions/` registry once the Gmail one exists —
  extracting the abstraction before the second case exists would be speculation.
- `siftkit gmail status|connect|list|read` CLI parity; optional mail caching/search indexing; assistant
  vault ingestion behind an explicit, injection-hardened opt-in.
