# Isolated web research implementation plan

> **For agentic workers** Use superpowers:executing-plans to implement this plan task by task after approval. Track each step with the checkboxes below.

**Goal** Let the active agent research a public question in its own context window and bring only screened pages back to the main conversation.

**Architecture** The main agent calls `web_search({ query })` once per research request. A fresh transcript on the already admitted model exposes two private functions, `web_search` and `web_open`. The harness copies selected pages from validated gateway replies into one correlated parent result. The main agent writes the answer and cites the final URLs.

**Tech stack** Node 26, TypeScript, Zod 4, `node:http`, the existing inference client, SQLite, React, Node tests and Vitest.

**Spec** The owner's December 13 harness-only gateway contract and isolated-context clarification are captured below. They supersede the deployment and local screening sections of LLM_Framework at `3b2987a`.

## Global constraints

- No deployment, LAN probes, asset downloads or service changes. Implementation tests use loopback fakes exclusively. The owner operates the gateway and all search, extraction, browsing and classification services.
- Use a single replacement wherever the existing web capability is enabled. Keep unrelated tool permissions, model selection, user approvals and general turn limits unchanged. No direct URL reader, provider fallback, browser gateway access or local classifier.
- Count **ten inner function calls per outer user turn**, shared across all research requests in that turn. An outer invocation consumes its usual tool slot. Other parent tools do not spend web calls. A research request gets its own empty source set, even if a second request fits in the same turn.
- Use the existing admitted model, endpoint, preset, reasoning settings, context limit, cancellation signal and accounting identity. Never acquire a second model lock, start another process, switch presets, or copy the parent transcript or cache prefix into research.
- All runtime boundaries use strict Zod schemas and inferred types. Keep all code and tests in TypeScript. No worktree. Commit verified changes. Check for a watched live server on port 4765 before implementation edits. Run tasks sequentially. For each task run its named test red, implement, rerun green and inspect the diff before proceeding. Tasks 4 and 5 form one atomic migration with two sets of regression tests. Run both sets red before changing the live tool catalog and require both green together.

## Review focus

1. A second request or replay quotes a valid UUID from earlier work. It must cause zero page requests (tasks 2 and 5).
2. A tool batch spans calls 9–12 or gets a 429 mid-batch. Resolve every call ID and issue exactly one constrained final request (task 3).
3. A model fabricates an approved-looking URL or page. Only actual successful opens can reach the parent (tasks 3 and 4).
4. A parked request is stopped. Destroy the socket and cancel the research loop without generating a final answer (tasks 1 and 9).
5. A flagged result or split markup leaks through a progress event, replay, debug record or queued message before validation. Assert absence at every sink (tasks 6–9).

---

## Evidence flow and decisions

| Boundary | Permitted data |
|---|---|
| Main agent → research | One focused public query, trimmed to 1–500 characters. Supply the date and fixed research instructions separately. No files, chat history, memory, mail, images, private instructions or unrelated tools. |
| Research → gateway | Server-side requests to the fixed host. The inner `web_search` calls the gateway directly. It cannot dispatch another research request. |
| Gateway → research | Validated search metadata including `withheld` and optional notice. An approved open receives `{url,text}` or a fixed failure. Both private tools declare `resultSource: "external"`. |
| Research → main agent | One tool result under the original call ID. Successful payload is `{pages: [{url, text}, …]}`. Use exact final URLs and screened text. Never forward snippets, UUIDs, search history, inner messages, reasoning, model-authored summaries or selection JSON. A failed request returns only a safe fixed notice. |
| Main agent → user | Answer from returned evidence, cite the URLs used and identify gaps. The UI may show research progress and final source links. |

The research model sees short labels such as `S1`, `S2` and `S3`. Assign them in order across searches in that request. Only the harness resolves a label to a gateway UUID. The model selects by label. It never rewrites evidence. Treat the public-query rule and citation quality as prompt guidance. The enforceable controls are the isolated transcript, tool allowlist, current-request IDs, server verdicts and deterministic page projection. The gateway is trusted over plain HTTP on the home LAN. Optional prompt screening and external tool screening send text to that host.

## Gateway contract

Use these exact wire schemas in `src/web-search/gateway-contract.ts`. Keep additional semantic checks separate.

```ts
const SERVICE = 'llm-framework-web-access';
const healthResponseSchema = z.strictObject({ ok: z.literal(true), service: z.literal(SERVICE) });
const searchResultSchema = z.strictObject({
  sourceId: z.uuid(), url: z.url(), title: z.string(), snippet: z.string(), publishedAt: z.iso.datetime().optional(),
});
const searchResponseSchema = z.strictObject({
  results: z.array(searchResultSchema),
  withheld: z.int().min(0),
  notice: z.string().optional(),
});
const pageResponseSchema = z.strictObject({ url: z.url(), text: z.string() });
const scanResponseSchema = z.strictObject({
  blocked: z.boolean(), score: z.number().min(0).max(1), backend: z.enum(['webgpu', 'cpu']), windowsScanned: z.int().min(1),
});
const errorResponseSchema = z.strictObject({ error: z.string() });
```

| Response | Harness action |
|---|---|
| 200 search with withheld results | Keep the count and `Some results were withheld by prompt-injection screening.` inside research. An empty approved list grants no IDs. |
| 404 page | Return `This source is unknown or expired. Search again.` and remove the ID. Treat other 404s as route failures. |
| 422 page | Allow only `Page withheld: prompt-injection screening flagged it.`, `Page has no readable text.` or `Page withheld: too long to screen.` |
| 503 | `Screening is unavailable, so nothing was returned.` |
| 413 scan | Withhold the whole input as unscreenable. Never truncate and retry. |
| 429 | Capture valid `Retry-After` seconds for diagnostics. Close web execution immediately and complete the pending batch with fixed notices. Never requeue locally. |
| 400, 405, 403 | Classify caller or LAN configuration errors in diagnostics. Return a fixed failure without exposing response details. |
| 500, 502, 504, transport failure, wrong shape, unexpected status or unrecognized text | Return `Web access failed. No content was returned.` For scanning, fail closed as unavailable. Never reflect arbitrary error bodies. |

The reference gives no literal final fallback. Proposed constant for an invalid final response is `I couldn’t verify an answer from the available web sources.` Use it only for that failure. A normal empty selection reports `No readable sources were verified.` Cancellation propagates separately.

## Task 1 — Validate and cancel gateway requests

**Files** Create `src/web-search/gateway-contract.ts:1`, `src/web-search/gateway-client.ts:1`, `tests/helpers/web-gateway.ts:1` and `tests/web-gateway-client.test.ts:1`.

- [ ] **Failing test** Use a loopback HTTP server to capture methods, encoded parameters, headers and JSON. Exercise every response row above, missing request IDs, malformed JSON, extra keys, wrong service, wrong backend, slow headers, abort before send, while parked and during body read. Run `npm test -- web-gateway-client`.
- [ ] **Decisions** Implement `WebGatewayClient.health`, `.search`, `.page` and `.scan` with a signal and schema-derived results carrying `gatewayRequestId` on success and failure when available. Production origin is fixed at `http://10.0.0.18:8889`. Allow test construction with a loopback endpoint. No browser-supplied URL or headers, redirects, retries, queue or DNS discovery. Send exactly the expected Host and omit Origin and Sec-Fetch-Site.
- [ ] **Decisions** Use GET `/health`, GET `/search?q=…`, GET `/page?source=…` and POST `/scan` with JSON `{text}`. Use a 900,000 ms wall deadline for work and a short 3,000 ms health probe. Destroy the request on timeout and abort, and clear timers and listeners on every exit. Validate every complete JSON response including errors. Preserve status independently so malformed 429 bodies still stop further work.
- [ ] **Acceptance** Rerun the test. Verify the fake sees disconnects and no retry. The gateway alone schedules searches and opens, enforces ten-minute ID expiry, and applies its upstream and token limits.

## Task 2 — Enforce source authority inside research

**Files** Create `src/web-search/research-tools.ts:1` and `tests/web-research-tools.test.ts:1`. Reuse `src/planner-protocol/json-schema.ts:6` and `src/tool-call-messages.ts:35`.

- [ ] **Failing test** Search returns one passing UUID and one withheld count. Verify the model receives `S1` only. Attempt an invented UUID, raw URL, ID copied from page text, prior request ID and approved ID. Only the last reaches the fake page route. Repeat with expiration, redirected final URL, each 422, 503 and malformed results. Run `npm test -- web-research-tools`.
- [ ] **Decisions** Define private native tools with strict `{query: z.string().trim().min(1).max(500)}` and `{sourceId: z.string().regex(/^S[1-9][0-9]*$/u)}`. Keep provenance as harness metadata and serialize only supported function fields to the provider. Validate the entire response before adding IDs. Reject over five results, conflicting IDs, non-HTTP(S) links, inconsistent notices, titles over 500, snippets over 2,000, blank or over-12,000-character pages. No extraction, rewriting or second scan.
- [ ] **Decisions** A fresh `ResearchTools` owns an approved-ID set and a map of successful opens keyed by ID. Check membership before any page request. Store the validated final response only on success. Never recover authority from messages, URLs, saved commands or model output.
- [ ] **Acceptance** Rerun the test. Exact screened text survives unchanged. No flagged, empty, invalid or failed page can be selected. Zero calls to `/scan` for web evidence.

## Task 3 — Run the same model in a separate context

**Files** Create `src/web-search/research-loop.ts:1`, `tests/web-research-loop.test.ts:1`. Use `src/llm-protocol/inference-client.ts:113,237`, `src/llm-protocol/inference-request-builder.ts:58`, `src/repo-search/prompt-budget.ts` and `src/tool-call-messages.ts:35`. Use `tests/helpers/fake-chat-server.ts:41` for captured requests.

- [ ] **Failing test** Capture the sequence search → two opens → selection. Assert identical active model and preset, distinct messages, no private parent sentinel, no recursion and serial gateway traffic. Cover duplicate or missing call IDs, unknown names, malformed arguments, calls 9–12, a 429 in the middle, stop, context pressure and a final reply containing a tool call, split markup or invented ID. Run `npm test -- web-research-loop`.
- [ ] **Decisions** Use `InferenceClient.chat` under the current admission with a new local messages array, its own prompt accounting and only the two private functions. Start with today's date and the public query. Ask for one focused search first, dated first-party evidence, useful opens and a final strict `{sourceIds: z.array(sourceLabel)}` selection. Treat results as untrusted data. No user-facing token callbacks or inherited custom tools or tool choice. Count inner usage once under the parent operation with a distinct research stage.
- [ ] **Decisions** Preflight nonblank, unique call IDs across the research transcript before side effects. Fail closed on ambiguous identity. Charge each requested function individually, including invalid arguments and denied IDs. Reject invalid names or arguments under the original ID without execution. Append the assistant calls once followed by one ordered result per ID. Preserve the original wire arguments for correlation. Never execute markup.
- [ ] **Decisions** After call ten or the first 429, latch the parent turn's web budget closed. Resolve all remaining calls with fixed notices. Issue exactly one private final selection request with `toolChoice: 'none'`, `retry: false` and a request-only instruction to select useful opened evidence or return an empty list. A normal valid selection ends research immediately. Never run the general three-attempt synthesizer at `src/repo-search/engine/terminal-synthesizer.ts:18` for this step. The main agent resumes its existing task and handles citations and limitations. Further web requests in the same turn cannot restart the loop.
- [ ] **Decisions** Measure the child prompt against its own full window and reserve final-selection space. Under pressure retain the query and a compact index of successful opens for selection, keeping complete pages in the map. Drop complete exchanges together. Reject an invalid, interrupted or tool-bearing final selection with the fixed fallback. Resolve unique selected IDs in order, deduplicate final URLs, and copy only validated page records. Discard all research state on return or abort.
- [ ] **Acceptance** Rerun the test. Inspect the wire for `tool_choice: "none"`, no unmatched IDs, no eleventh execution, no extra final request and no private final instruction in the next parent prompt.

## Task 4 — Replace the public tool path and return usable evidence

**Files** Replace `src/web-search/web-research-tools.ts:27`, `tool-policy.ts:1` and `web-tool-command.ts:1` in that directory. Update `src/planner-protocol/repo-search.ts:8`, `src/repo-search/{planner-protocol.ts:167,repo-tool-arguments.ts:204,run-system-prompt.ts:67,prompts.ts:393,tool-activity.ts:24}`, `src/repo-search/engine/{task-loop.ts:237,task-loop-support.ts:119,repo-tools.ts:323,tool-action-processor.ts:1137,tool-result-budgeter.ts:87,activity-summary-collector.ts:68}` and `src/status-server/chat-operation-preset.ts:106`. Recheck the current execution and fitting methods before editing because those files changed during planning.

**Tests** Update `tests/{web-search,web-tool-policy,web-tool-command,repo-tool-arguments,repo-search-planner-protocol,repo-tools,engine-tool-result-budgeter}.test.ts` and `tests/helpers/mock-web-tools.ts:1`.

- [ ] **Failing test** Offer web alongside the existing permitted tools. Only one public web function appears. Reject `web_fetch`, direct `web_open`, URL arguments and legacy search filters. Capture a multiple-page result with quoted strings, Unicode and a small remaining parent window. Run `npm test -- web-search` and `npm test -- engine-tool-result-budgeter`.
- [ ] **Decisions** Bind the research loop to the active task's inference settings, native outer call ID, signal, remaining result capacity and turn-owned web counter. Share that counter across batches, compaction and retries. Reset on a new outer user turn, never on a provider round. In a run that consumes queued messages at `src/repo-search/engine/task-loop.ts:685`, start one new budget when a fresh user batch enters the transcript. Keep the existing serial parent batch executor and normal non-web budgets. Dispatch explicitly and remove the implicit fetch branch at the end of `executeRepoTool`.
- [ ] **Decisions** Fit complete page records in selected order using measured serialized token cost. Skip pages that cannot fit. If none fit, return a fixed capacity notice. Never slice JSON, cut a URL, feed web output into command digesting, or count a notice as evidence. Show one parent tool activity. Preserve normal model usage accounting separately from retained parent context size.
- [ ] **Acceptance** Rerun the named tests and `npm test -- repo-tool`. Parent evidence parses against the agreed schema. Direct URL egress is unreachable from every tool surface. Complete the coupled catalog and storage migration in task 5 before releasing this change.

## Task 5 — Migrate configuration, grounding and replay

**Files** Update `packages/contracts/src/{config.ts:223,system.ts:77,chat.ts:24}`, `src/config/{defaults.ts:182,normalization.ts:338,types.ts:46,index.ts:29}`, `src/status-server/{config-store.ts:154,chat.ts:268,routes/chat.ts:388,routes/dashboard.ts:266}`, `src/state/{runtime-db.ts:57,schema-upgrades/preset-model-routing.ts:20}`, `src/repo-search/{chat-grounding-policy.ts:36,types.ts:254,execute.ts:478,engine.ts:168,engine/task-loop-support.ts:275,engine/task-loop.ts:268,engine/tool-action-processor.ts:894}`. Create `src/state/schema-upgrades/web-research.ts:1`.

**Dashboard** Update `dashboard/src/{App.tsx:59,api.ts:147,settings-draft-editor.ts:44,settings-action-groups.ts:72,preset-editor.ts:40,lib/tool-policy-matrix.ts:12,lib/tool-activity-ring.ts:93,hooks/useMetricsController.ts:57,hooks/useSettingsController.ts:622,tabs/SettingsTab.tsx:270,tabs/MetricsTab.tsx:220}`.

**Tests** Add `tests/runtime-db-schema-web-research.test.ts:1`. Update `tests/{chat-grounding-policy,repo-search-chat-loop,chat-context-replay,config-normalization,web-search-quota,settings-draft-editor}.test.ts`, `tests/{_test-helpers.ts:217,helpers/mock-config.ts:75,helpers/runtime-config.ts:142}`, `dashboard/tests/{fixtures.ts:56,settings-tab.test.tsx:86,tool-policy-matrix.test.ts:9}` and the affected config and preset fixtures.

- [ ] **Failing test** Upgrade a populated database from the current version (108 at inspection) with custom tool lists, provider keys and an old conversation. Check both enabled and disabled sessions. Verify a retained command cannot approve an ID, satisfy current evidence requirements or suppress a new search. Run `npm test -- runtime-db-schema-web-research` and `npm test -- chat-grounding-policy`.
- [ ] **Decisions** Keep `WebSearch.EnabledDefault` and the existing session override. Remove `web_fetch` from executable presets and mode lists without expanding permissions. Migrate `app_config.web_search_json`, `presets_json` and `operation_mode_allowed_tools_json` transactionally. Preserve historical schema decoding inside migrations and recorded historical activity as data only. Fail on invalid persisted shapes. Do not rewrite prior conversations. The migration removes saved provider credentials. Test it only against disposable databases.
- [ ] **Decisions** Remove old provider order, keys, fetch limits, quota controls and route. Keep aggregate web usage, labeled as parent research requests. Delete `src/status-server/web-search-quota.ts` and `src/web-search/{tavily-search-provider,firecrawl-search-provider,web-search-provider,web-search-provider-base,web-search-service,web-fetch-service,url-safety}.ts`. Replace duplicated types in `src/web-search/types.ts:1` with the inferred contracts or remove the file. Remove unused extraction dependencies from `package.json` and its lockfile after checking other consumers. Retain DOM dependencies needed by dashboard tests. Replace obsolete provider tests with gateway and removed-route tests, including `tests/process/web-search.test.ts:1`.
- [ ] **Decisions** Replace URL parsing and retained-command seeding with current-turn evidence status from the fitted page result. Remove `retainedWebToolCalls` end to end. Keep web opt-in separate from a requirement to search every chat message. Ask for public keywords, dated first-party sources and citations. Avoid forced search retries on ordinary conversation, empty results, budget closure or outages. Previously saved text grants no new capabilities.
- [ ] **Acceptance** Rerun the named tests, `npm test -- web`, `npm test -- preset` and `npm run test:dashboard`. Validate fresh and upgraded stores, chat and non-chat presets, disabled tools, replay, metrics and historical upgrade chains. No live code path uses the retired providers.

## Task 6 — Screen other external results and write correlated audit events

**Files** Create `src/web-search/{screening.ts:1,screening-log.ts:1}` and `tests/web-screening.test.ts:1`. Update `src/planner-protocol/json-schema.ts:6`, `src/repo-search/planner-protocol.ts:101`, `src/repo-search/engine/{repo-tools.ts:1135,tool-action-processor.ts:1137}`, `src/web-search/{gateway-client.ts:1,research-tools.ts:1}`. Use `src/config/paths.ts:93` and `tests/status-server-chat-gmail.test.ts`.

- [ ] **Failing test** Return a unique sentinel from an external tool, including a Gmail read. Cover a passing scan, blocked verdict, invalid score, 413, 503, network loss, cancellation, a mismatched ID and an attempted forged pre-screened marker. Capture provider requests, activity, storage and logs. Run `npm test -- web-screening`.
- [ ] **Decisions** Resolve pending call identity first. Screen results marked external by definition or submission, including Gmail search, read and labels, even with web disabled. Keep existing mailbox permissions and private mode. Pass the actual text to `/scan` before any summarization, persistence, progress or provider use. Exempt only the internal gateway-validated evidence path. Never accept a model- or client-provided exemption. Leave local repo tools unchanged.
- [ ] **Decisions** Trust the validated `blocked` flag. Reject over 100,000 characters locally and let the server enforce 16,384 tokens. Replace blocked or unscreenable content with fixed notices under the original ID. Use the specified unavailable notice on failures. Never include original output in an exception or secondary result field. Preserve cancellation as cancellation.
- [ ] **Decisions** Write daily UTC NDJSON under the runtime logs directory with 30-day retention. Use a strict event allowlist for session or run ID, parent and inner call IDs, source ID, operation, status, timing, verdict, counts and `gatewayRequestId` from `X-Request-ID`, including non-200 replies. Only log score, backend and window count when provided by `/scan`. No prompts, queries, mail, page text, snippets, raw errors or inferred individual withheld IDs.
- [ ] **Acceptance** Rerun the test and `npm test -- status-server-chat-gmail`. Verify correct IDs on success and failure, no text in audit events, rotation across UTC midnight, retention limited to owned files, no duplicate scan of web pages and no bypass via mocked or submitted results.

## Task 7 — Gate chat web access and add Screen messages

**Files** Update `packages/contracts/src/{chat.ts:355,system.ts:77}`, `src/status-server/{routes/dashboard.ts:918,routes/chat.ts:509,routes/chat-session-operation-endpoint.ts:466,routes/chat-message-queue.ts:32,chat-message-queue.ts:86,chat-queue-successor.ts:72,chat-prompt-context.ts:37,new-chat-session.ts:33}`, `src/state/{runtime-schema.ts:410,runtime-db.ts:57,chat-sessions.ts:77,chat-message-queue.ts:123}` and `dashboard/src/{api.ts:147,hooks/useChatController.ts:109,hooks/useChatSessions.ts:501,tabs/ChatTab.tsx:460}`. Create `src/state/schema-upgrades/screen-messages.ts:1`, `tests/web-chat-admission.test.ts:1` and `dashboard/tests/chat-web-controls.test.tsx:1`. Update `dashboard/tests/chat-tab-fixture.ts:86`.

- [ ] **Failing test** Simulate pending, unavailable, wrong service, healthy and recovered health replies. Test launch with a previously enabled preference. Cover direct, streamed, queued, edited and forced messages, an overlong prompt, blocking and service failure. Run `npm test -- web-chat-admission` and `npm run test:dashboard -- chat-web-controls`.
- [ ] **Decisions** Provide a local GET `/dashboard/web-health` returning strict `{available: boolean}` from the gateway health probe. Check on chat mount, focus and manual retry. Disable the existing Web control while pending or unavailable and explain why. Preserve the saved intent and resolve effective availability on the server for both execution and prompt preview. Allow ordinary offline chat. Do not silently claim web research ran. Keep existing operation-specific restrictions.
- [ ] **Decisions** Add persisted session preference `screenMessages` default false, including a forward schema upgrade. Explain that enabling it sends prompt text to the home gateway. Keep it independent of Web. Screen enabled submissions before run journaling, opening streams, model admission or queue storage. Screen edited queue content again. Bind approval to the exact submitted text and enforce the effective setting before delivery so edited or previously unscreened queued items cannot bypass it. Do not rescan an unchanged admitted message on replay.
- [ ] **Decisions** Return 422 on flagged or unscreenable input and 503 on screening failure. Show a recoverable error and keep the user's draft. A failed probe must never turn off a requested scan. Disabling message screening cannot disable web or external-result screening.
- [ ] **Acceptance** Rerun the tests plus `npm test -- status-server-chat`. Verify persisted settings across restart, no provider request for blocked prompts, no browser requests to the LAN address, no browser-configurable target and no model lock held by a rejected submission.

## Task 8 — Suppress tool markup before display

**Files** Update `src/llm-protocol/{live-narration.ts:18,tool-call-parser.ts:43,inference-client.ts:420}`, `src/repo-search/{planner-protocol.ts:591,engine/task-loop.ts:784,engine/terminal-synthesizer.ts:115}`, `src/web-search/research-loop.ts:1` and `tests/llm-protocol.test.ts`. Create `tests/web-reply-stream.test.ts:1`.

- [ ] **Failing test** Split `<tool_call` at every position, including attributes, adjacent text, native tool deltas, incomplete endings, literal less-than comparisons, mock completions and a forced final containing both prose and a tool call. Inspect every emitted frame and the saved response. Run `npm test -- web-reply-stream`.
- [ ] **Decisions** Hold possible opener suffixes until disambiguated and suppress the tool segment before any live narration or answer callback. Preserve raw provider content privately for detection. Keep the existing non-web quoted-code behavior. Never stream inner tokens, arguments or selection text. Buffer a constrained final until verified, then publish only the allowed result or the fixed fallback. No repair loop on an invalid constrained final.
- [ ] **Acceptance** Rerun the test and `npm test -- llm-protocol`. No transient markup appears during streaming, stop, reconnect, replay or final rendering. Ordinary text, citations and native call correlation survive.

## Task 9 — Prove the whole boundary with offline fixtures

**Files** Create `tests/isolated-web-research.e2e.test.ts:1`. Reuse `tests/helpers/{fake-chat-server.ts:41,web-gateway.ts:1,server-context-fixture.ts:37}`. Update `README.md:42`.

- [ ] **Failing test** Run `npm test -- isolated-web-research` against a fake status-server session, model and gateway. Start with a private parent sentinel. The same model searches, gets one passing result and one withheld count, tries a guessed ID, opens the passing ID and selects it. The parent gets exactly one correlated result with only the final URL and exact text, then cites that URL. Check the captured inner request lacks the parent sentinel, and the outer continuation lacks inner IDs, snippets, private reasoning and rejected bodies.
- [ ] **Boundary tests** Repeat with a flagged page, scanner outage, malformed success and error bodies, stale IDs across turns, multiple searches sharing ten calls, 429, insufficient context, queued cancellation, duplicate IDs, unexpected final tool markup and unrelated tools in the parent batch. Check socket closure, parent lease release, no late frames, correct usage and joinable gateway IDs.
- [ ] **Decisions** Document the two contexts, fixed LAN requirements, privacy implications of remote screening, ten-call limit, queue delays, possible false positives, controls and safe failure behavior. Record that the gateway owns all upstream operations. Keep the fake suite independent of the owner's service.
- [ ] **Acceptance** Rerun the E2E test, then `npm test`, `npm run test:process -- web-search`, `npm run test:dashboard`, `npm run typecheck`, `npm run lint` and `git diff --check`. Review changed files, remove scratch artifacts and report any unverified scope. No live gateway test is part of this plan.
