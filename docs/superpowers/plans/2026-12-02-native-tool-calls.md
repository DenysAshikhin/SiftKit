# Native tool calls Implementation Plan

> **For agentic workers:** implement one task at a time, test first. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Tabby's own tool-call parser is the only one. Each model preset names its Tabby `tool_format`; SiftKit's hand-rolled Qwen text parser is removed.

**Architecture:** A preset field `ToolFormat` reaches managed TabbyAPI as `TABBY_MODEL_TOOL_FORMAT`. Tabby turns the model's tool markup into OpenAI `tool_calls`, typed by each tool's JSON schema. SiftKit reads only `tool_calls`. Leftover `<tool_call>` markup in content means Tabby could not parse a call, and the turn is rejected.

**Tech stack:** TypeScript (Node 26, `node:test`), zod, React dashboard, SQLite schema upgrades.

---

## Facts

- Tabby reads `TABBY_<SECTION>_<KEY>` env overrides (`TabbyAPI/common/tabby_config.py:230-238`). `model.tool_format` defaults to `"auto"`; a name such as `qwen3_coder` forces a parser; an unknown name logs a warning and disables parsing (`TabbyAPI/backends/exllamav3/model.py:720-746`). `auto` fails to detect this user's Qwen 27B, which is why the field is needed.
- Tabby's format names come from `TabbyAPI/endpoints/OAI/utils/toolcall_formats/*.py` and change over time, so `ToolFormat` is a free string, not an enum.
- SiftKit already sends `tools` and reads `delta.tool_calls` (`src/llm-protocol/inference-request-builder.ts:57`, `src/llm-protocol/inference-client.ts:405-417`). It falls back to scanning content text in two places: `src/llm-protocol/inference-client.ts:461` and `src/planner-protocol/native-actions.ts:315-320`.
- Preset fields live in `packages/contracts/src/config.ts:61-108` (`ModelPresetSettingsShape`, `ModelPresetFieldSchema`).
- A new preset field needs a schema upgrade, so stored presets (config, session snapshots, admitted runs) gain it. The template is `src/state/schema-upgrades/model-preset-draft-max-rows.ts`, registered at `src/state/runtime-db.ts:99` (`CURRENT_SCHEMA_VERSION = 103` at line 52), and tested by `tests/runtime-db-schema-draft-max-rows.test.ts`.

## Conventions

- Run tests:
  - one file: `node ./src/test-runner/run-tests.ts <basename-without-.test.ts>`;
  - whole unit suite: `npm test`;
  - dashboard: `npm run test:dashboard`;
  - types and lint: `npm run typecheck` (includes lint).
- No `any`, no `as` casts (only `as const`), no `!`, no namespace imports. Validate IO with zod and derive types with `z.infer`. Comments are 1-2 lines.
- No compatibility shims or parallel paths. Remove what is replaced.
- Do not commit. Do not use SiftKit.
- The Bash tool strips `\\` from heredocs and inline scripts, so make backslash edits with the Edit tool.

---

### Task 1: Preset `ToolFormat` reaches Tabby

**Goal:** Every model preset has `ToolFormat` (default `'auto'`). Managed TabbyAPI is launched with `TABBY_MODEL_TOOL_FORMAT=<ToolFormat>`. Stored presets are upgraded.

**Files:**
- `packages/contracts/src/config.ts:61-108`: add `ToolFormat: z.string().min(1)` to `ModelPresetSettingsShape` (doc comment: Tabby's tool-call parser name, or `auto`), and add `'ToolFormat'` to `ModelPresetFieldSchema`.
- `src/config/constants.ts:57` area: `export const SIFT_DEFAULT_TOOL_FORMAT = 'auto';`.
- `src/config/defaults.ts:100` area: `ToolFormat: SIFT_DEFAULT_TOOL_FORMAT`.
- `src/config/normalization.ts:522` area: read `ToolFormat`. A missing or blank value takes the default; use the existing string helper beside it.
- `src/inference-presets/preset-compatibility.ts:117` area: `ToolFormat: 'managed-only'`.
- `src/inference-presets/exl3-preset-adapter.ts`: add `TABBY_MODEL_TOOL_FORMAT: z.string().min(1)` to `Exl3LaunchEnvironmentSchema` (lines 33-95), and set it from `preset.ToolFormat` in `buildLaunchEnvironment` (lines 167-197).
- `dashboard/src/tabs/settings/ModelPresetsSection.tsx:289-310` area: a text input in a `ModelPresetControl field="ToolFormat" label="Tool call format"`, next to the `NgramRam` control.
  - Placeholder `auto`.
  - A blank input stores `'auto'`.
  - Use the existing `setString` preset action if one exists for preset fields; otherwise add a `setString` beside `setNullableString`, following its pattern.
- `dashboard/tests/fixtures.ts:129`: add `ToolFormat: 'auto'`.
- New `src/state/schema-upgrades/model-preset-tool-format.ts`:
  - `upgradeModelPresetToolFormat` calls `addMissingModelPresetFields(database, { ToolFormat: 'auto' })`, with a one-line doc like the DraftMaxRows one: "Schema 103 -> 104: … presets stored without one let Tabby detect the format (auto)."
  - Register `{ from: 103, apply: upgradeModelPresetToolFormat }` in `src/state/runtime-db.ts`, and set `CURRENT_SCHEMA_VERSION = 104`.
- Tests:
  - `tests/model-preset-adapters.test.ts`;
  - `tests/config-normalization.test.ts`;
  - new `tests/runtime-db-schema-tool-format.test.ts`, modelled on `tests/runtime-db-schema-draft-max-rows.test.ts`;
  - any frozen preset expectations that now need `ToolFormat`, such as `tests/runtime-db-schema-admitted-preset-fields.test.ts` and `tests/runtime-db-schema-draft-max-rows.test.ts`. Update their expected results only; never weaken an assertion.

**Decisions:**
- The field name is `ToolFormat`, and its value is passed to Tabby unchanged.
- No SiftKit-side list of format names.
- An external server (`ExternalServerEnabled`) ignores it, as `managed-only` already implies.

**Failing tests first:**
1. Adapter: `buildLaunchEnvironment` on a preset with `ToolFormat: 'qwen3_coder'` gives `TABBY_MODEL_TOOL_FORMAT === 'qwen3_coder'`, and the default preset gives `'auto'`.
2. Normalization: a preset without `ToolFormat`, or with `''`, normalizes to `'auto'`; `'hermes'` is kept.
3. Schema upgrade: a version-103 file whose config presets, session snapshot, and `model_admitted` event lack `ToolFormat` gains `ToolFormat: 'auto'` everywhere after opening. A preset that already stores `'qwen3_coder'` keeps it, and event digests still validate (read the run through `ChatJournalStore`).

**Acceptance:**
- The three tests above pass.
- `npm test`, `npm run test:dashboard`, and `npm run typecheck` pass.

---

### Task 2: Read only Tabby's tool calls

**Goal:** Tool calls come only from the response's `tool_calls`. The Qwen text parser and its stream projection are removed. Content that still holds bare `<tool_call>` markup outside markdown code, with no tool calls, is rejected with the existing malformed-markup message.

**Files:**
- `src/llm-protocol/tool-call-parser.ts`:
  - Delete `scanFromText`, `projectStreamText`, `TextToolCallScan`, `TextToolCallProjection`, the `QWEN_*` patterns, `parseQwenParameterValue`, `decodeXmlText`, and `getTrailingOpenTagPrefixLength`.
  - Keep `parseFromChoice`, `parseToolCall`, the legacy `function_call` reader, and `buildReplayToolCall` (replay of stored commands, unrelated).
  - Keep the markdown-code scan only to serve a new export: `export function containsToolCallMarkup(text: string): boolean`, true when `<tool_call>` appears outside markdown code. Doc: "Markup Tabby could not parse into a tool call; quoted examples in code don't count."
- `src/llm-protocol/inference-client.ts:461-462`: drop the dialect fallback, so `toolCalls` is `protocolToolCalls`.
- `src/planner-protocol/native-actions.ts:308-340`:
  - No text parsing: `toolCalls` is `response.toolCalls`.
  - When there are none and `containsToolCallMarkup(rawContent)`, throw the existing malformed-markup `NativePlannerResponseError`. Keep its wording, including the `contentWithoutTools === 'finish'` variant.
- `src/llm-protocol/live-content-classifier.ts`:
  - Content is `narration` until the first native tool-call delta. After that the classification is `tool_control`, and the narration is the content before that delta.
  - Remove `'undecided'` from `LiveContentClassification` (`src/llm-protocol/types.ts:111`) and from every use, including test helpers such as `tests/agent-loop.test.ts:43` and `tests/summary-agent-loop-adapter.test.ts:48`. Empty content is `narration` with `''`.
- Tests that feed Qwen markup as content and expect a parsed call must instead feed native `tool_calls` (streaming `delta.tool_calls` or `message.tool_calls`), or assert the rejection:
  - `tests/mock-repo-search-loop.test.ts:290-320`;
  - `tests/native-narration.e2e.test.ts:40-52`;
  - `tests/repo-search-planner-protocol.test.ts:658`;
  - `tests/llm-protocol-streaming.test.ts:200-225`;
  - `tests/llm-protocol.test.ts`;
  - `tests/live-content-classifier.test.ts`;
  - `tests/native-planner-actions.test.ts`;
  - `tests/status-updates.test.ts`.
  
  Leave tests where `<tool_call>` is only stored text (`chat-transcript-reducer`, `contracts-chat`, `runtime-db-schema-chat-progress-removal`).

**Decisions:**
- No text-to-tool-call parsing anywhere.
- `containsToolCallMarkup` is the only remnant, and it only rejects.
- Replay (`buildReplayToolCall`) is unchanged.

**Failing tests first:**
1. Streaming: a response whose content is a complete, valid `<tool_call><function=git>…</function></tool_call>` with no `delta.tool_calls` yields `toolCalls` of `[]`.
2. Native actions:
   - that same content with no tool calls throws the malformed-markup error;
   - the same markup inside a markdown code fence is treated as content (finish/narration as today);
   - a response with native `toolCalls` and no markup parses as before.
3. Classifier: `'a'` then `'ab'` gives `narration` twice; after a native tool delta, `tool_control` with narration `'ab'`; empty content gives `narration` with `''`.

**Acceptance:**
- `grep -rn "scanFromText\|projectStreamText\|'undecided'" src tests` finds nothing.
- `npm test` and `npm run typecheck` pass.

---

## Outcome after review

The drift reviews changed these decisions; the code follows this section where it differs from the tasks above.

- **`ToolFormat` fails loudly when missing.** Upgrade 104 adds `ToolFormat` to every stored preset, so normalization reads it with `getUpgradedPresetField`; missing or blank throws. The contract schema trims (`z.string().trim().min(1)`), and `TOOL_FORMAT_AUTO` (contracts) replaces `SIFT_DEFAULT_TOOL_FORMAT`. The Tabby env schema reuses `ModelPresetSettingsSchema.shape.ToolFormat`.
- **The dashboard control** sits in "Identity & launch", after Base URL, and stores a trimmed name or `TOOL_FORMAT_AUTO`.
- **No classification.** `LiveContentClassification` and every `classification` field are gone: nothing read them. `live-content-classifier.ts` is now `src/llm-protocol/live-narration.ts` (`LiveNarration`, with `snapshot()`), and `completeLiveContent(text)` takes only the text.
- **No parser class.** `InferenceToolCallParser`, `parseFromChoice`, and the legacy `function_call` reader are deleted. `inference-client.ts` builds each streamed call directly. A call streamed without a name is kept and rejected by the planner as a call to no tool, so the old "no answer content" branch is gone.
- **Known limit:** `containsToolCallMarkup` knows only the `<tool_call>` tag (`qwen3_coder`, `hermes`).
