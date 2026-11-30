# Review: uncommitted changes on `orch-compare/single-orchestrator` (2026-11-30)

Scope: 39 modified files plus the new untracked `tests/helpers/sized-read-file.ts`, reviewed for purpose, effectiveness, necessity, and tradeoffs or costs.
Not verified: the test suite, `npm run typecheck`, and `npm run lint` were not run. All findings come from reading the code. Where a finding depends on real prompt sizes, the scenarios are inferred, not measured.

Priority order: **#1, #2, #3** need fixing. **#4** should be reverted to an explicit flag. **#5–#6** are cleanup.

---

## 1. The exploration deadline can switch itself off (important)

**Status: fixed (option A).** `TurnBudget.explorationDeadlinePromptTokens(first)` = `first + ⌊0.75 × (maxPromptTokens − first)⌋`, so the deadline always lands before compaction.

**Where:** `src/repo-search/engine/tool-action-processor.ts:262-271` (trigger), `:580` (plan deadline), `:587-596` (edit deadline message)

**Purpose of the change:** a chat run whose history already filled about 76% of the window was refused on its very first read. That was a real bug.

**What the deadline is for:** a worker or orchestrator that keeps reading eventually fills the window, and compaction then throws away everything it read. Run e85529c8 read for 93 turns across two windows and wrote nothing. At a set point the deadline stops reading until the run writes something compaction cannot lose: the first edit for a worker, or `save_plan` for the orchestrator.

**Old rule vs new rule:**

| | Trips when | Problem |
|---|---|---|
| Old (HEAD) | prompt ≥ `0.75 × T` | A run that starts above 75% is refused immediately |
| New | prompt − first measured prompt ≥ `0.75 × T` | Nothing checks that `first + 0.75 × T` is below the compaction point |

Here `T` is the window size and the compaction point is `maxPromptTokens = T − 15,000`. The new rule fires only when `first < 0.25 × T − 15,000`:

| Window | Compaction point | Deadline fires only if the first prompt is under |
|---|---|---|
| 32,000 | 17,000 | never (also true before) |
| 100,000 | 85,000 | **10,000** |
| 128,000 | 113,000 | 17,000 |
| 170,240 (run e4dee97b) | 155,240 | 27,560 |
| 200,000 | 185,000 | 35,000 |

The old rule always fired before compaction on any window over 60k, whatever the starting size.

**Failure scenarios:**
1. **Fresh worker on a 100k window.** System prompt, tool definitions and the task can pass 10k. The run then reads until compaction and loses what it read; the deadline never fired.
2. **After a compaction.** The prompt drops (say to 20k) while the starting point stays the original first prompt, which is never reset. The run would have to grow by 75% of the window from a lower point, which one window cannot fit, so the deadline is off for the rest of the run.
3. **The motivating chat case.** Starting at 152k of 200k, the deadline would need 302k. The run reads to 185k, compacts, and then hits scenario 2. This fixes "refused immediately" by switching the safeguard off, which brings back the e85529c8 pattern.
4. **Resumed run.** The starting point is taken from the first turn that runs tools in this process (`executeBatch` gets `preparedTurn.promptTokenCount`, `task-loop.ts:670-677`), and the flag isn't saved. After a resume, the starting point is the large resumed prompt, which leads to scenario 2.
5. **Misleading message.** "Edit/Plan deadline: the prompt is X of Y context tokens" no longer explains why the run was stopped, since the trigger is now growth.

**Why the tests didn't catch it:** all new tests use a 200k window with the tiny mock system prompt as the starting point. The oversized-start test (`tests/engine-tool-action-processor.test.ts`, 'a worker starting past the deadline share keeps reading…') only checks that reads keep running. It never checks that such a run is eventually stopped before compaction.

**Fix options:**
- **A (recommended): a share of the room left.** Trip when the prompt reaches `first + 0.75 × (maxPromptTokens − first)`. A fresh 200k run starting at 10k trips at about 141k (old rule: 150k). A chat run starting at 152k trips at about 177k, so it gets about 25k of exploring and then must write. The threshold is always below the compaction point, so it can always fire. One number to tune.
- **B: reset the starting point after each compaction.** This fixes scenario 2 but not scenario 3.
- **C: old absolute rule plus a floor:** trip at `max(0.75 × T, first + floor)`, capped below the compaction point. Two numbers to tune.

Add a test where the run starts large (about 76%) and is still refused before reaching the compaction point. Make the message state the reason (growth or room left).

**In plain terms:** the rule is now "stop reading once you've read three-quarters of a notebook", even when you start with the notebook mostly full. A full notebook gets wiped before the rule can ever fire.

---

## 2. The compaction trim deletes the previous summary first (important)

**Status: fixed (option B).** The trim now shrinks old tool outputs one at a time (oldest first, re-checking the fit after each) and never removes a message. The task, earlier summaries and decisions always reach the summarizer. After the summary, engine loops now get `Continue the work.` (`continue_work` retention, which replaces `latest_user`), and queued user messages are delivered right after it.

**Where:** `src/repo-search/engine/transcript-compactor.ts:609-624` (call site), `:676-733` (`degradeSummaryRequest`), `:748-766` (`summaryTrimGroups`), `:625-635` (new-epoch fallback)

**Purpose:** the engine counts the same prompt higher than the local count does (run e4dee97b: "666 pages (only 665 available)"), so near-full summary requests were rejected. Trimming the request instead of failing is reasonable.

**Problems:**
- **The earlier summary goes first.** After any earlier compaction, the first completed message is the previous summary (`[CONTEXT COMPACTED — SUMMARY OF PRIOR CONVERSATION]`, `:27`, `:113`). The trim drops the oldest group first, so the new summary is written without the condensed history and that history is lost for good. The code comment "the rebuilt transcript is unchanged" is true for the transcript but hides that the summary no longer covers those messages.
- **Counting cost.** It counts tokens for every completed message one at a time (`await` inside a loop, N+1 calls), even when only the first few will be dropped. With a real tokenizer config that's N+1 network requests during a compaction. Counting lazily inside the drop loop would avoid it.
- **Image accounting.** A dropped message's image tokens are counted as freed, but the images are put back (`withPreservedImages`). The first pass can come up short and fall through to "drop everything".
- **Silent new-epoch fallback (`:625-635`).** When the summary history doesn't extend the captured prefix, the compactor now quietly starts a new epoch. That skips the branch guard's loud failure for *any* mismatched history, not only crash recovery, and logs no event. The reasoning-drop path logs `turn_compaction_reasoning_dropped`.

**Fix direction:** never drop the earlier summary message (drop from after it), count lazily, log the new-epoch switch, and only take the fallback in the cases that need it (trim or crash recovery).

**In plain terms:** when the notebook is full, you summarize it on page 1 and tear out the rest. Next time, the trim tears out the oldest page first, and that's page 1, the earlier summary. Everything before it is forgotten.

---

## 3. Dropping `echo` / `Write-Output` / `Write-Host` from the read-only list opens a bypass (important)

**Status: fixed.** Output-only commands (`echo`, `write`, `Write-Output`, `Write-Host`) are now skipped when judging, so a bare echo is allowed and reads mixed with echoes are still refused. The prompt now states the rule as enforced.

**Where:** `src/repo-search/engine/shell-command-policy.ts:34-37` (set), `:220-238` (`findShellReadCommand`); prompt text in `src/repo-search/prompts.ts` (`RUN_SHELL_GUIDANCE`)

**Purpose:** a bare `echo done` was refused as read-only, though no read tool can do what it does. Allowing it is right.

**Problem:** `findShellReadCommand` refuses a command only when *every* command in it is read-only. With output-only cmdlets no longer counted as reads:
- `Get-Content a.ts; echo ---; Get-Content b.ts` was refused, now allowed.
- `Get-Content x | Write-Output` was refused, now allowed.

Echo separators between reads are a common agent pattern. The new test only covers a bare `echo done`. The new prompt line "a `run` call headed by a read cmdlet is rejected" doesn't describe the rule, which is "every command is read-only".

**Fix direction:** treat output-only cmdlets as neutral. Skip them like `CONTROL_COMMANDS` so they never decide the result: a command made only of output cmdlets is allowed, and `reader + echo` is still refused. Fix the prompt wording to match. Add tests for the mixed cases.

**In plain terms:** the rule is "if your command only reads files, use the read tool." Adding an `echo` used to keep a command read-only; now any `echo` gets it past the rule.

---

## 4. Keep-or-shorten for refused calls: explicit flag replaced by message regexes

**Status: fixed (option C).** Every refusal now carries a typed `followUp: 'resend' | 'move_on'` set at its site. The classifier, its regexes and the never-reached `invalid` branch are deleted. `resend` applies to the context-budget, shell-policy and approval-denial refusals; everything else is `move_on`.

**Where:** `src/repo-search/engine/repo-tools.ts:357-419` (`rejectionKeepsFullArguments`, regexes, doc comment), `src/repo-search/engine/tool-action-processor.ts` (all `keepArgs` removed from `recordRejectedToolCall` call sites)

**Purpose:** a refused call whose message says "reissue the call" must keep its full arguments, or the model loops re-sending a cut copy.

**Problems:**
- **The net change is one site.** Only the "Reissue the action after compaction" budget refusal (`tool-action-processor.ts:450`) now keeps its arguments. `APPROVAL_DENIAL` and `SHELL_POLICY_REFUSAL` reproduce what the old `keepArgs: true` sites (approval denial, `commandProblem`) already did. Flipping `keepArgs: true` at the one budget site would have been the whole fix.
- **Fragile coupling.** The regexes match wording defined in `shell-command-policy.ts:113,168,179,208,236` and `tool-action-processor.ts:514`. Reword a message and the match quietly fails, arguments are shortened again, and the loop this code prevents comes back. The tests assert hand-copied strings, not the messages the policy actually produces, so nothing fails.
- **A branch that never runs.** The `kind === 'invalid'` branch is never reached in production: `recordInvalidResponse` → `rejectInvalidCall` (`tool-action-processor.ts:757-806`) builds `{ toolName, args }` directly and never calls `buildRejectedTranscriptAction`.
- **A test that proves nothing.** 'an invalid-action rejection keeps its complete arguments…' passes on HEAD too, so it doesn't reproduce a bug.

**Fix direction:** restore the explicit `keepArgs` boolean, set it `true` at the reissue-after-compaction site, delete the regexes, `rejectionKeepsFullArguments`, the dead `invalid` branch, and the long doc comment, and keep one test for the reissue site.

**In plain terms:** each refusal used to carry a clear yes/no switch for "keep the full call". Now the code guesses from the refusal's wording, so rewording a message quietly flips the answer. The real change was one switch at one spot.

---

## 5. Wire-gap reservation (the margin is now sized to the request)

**Status: cushion removed (A), the gap explained (C), and the root cause not yet fixed.** The margin is back to a flat `COMPACTION_WINDOW_MARGIN_TOKENS = 1_024`. Measuring run e4dee97b showed where the gap comes from:
- **Steady gap.** SiftKit counts a hand-made ChatML render (`renderWirePrompt`), but the engine applies the model's Jinja chat template. That template adds:
  - a reasoning-effort line and a tool-use preamble with the format rules and the `<IMPORTANT>` reminder;
  - spaced `tojson` tool schemas;
  - a `<think></think>` wrapper on every assistant turn;
  - XML tool calls and `<tool_response>` wrappers.

  Measured: about 690 tokens plus about 3.5 per message. That's 1,109 at 117 messages, already more than the 1,024 margin.
- **The "~7.5k" at turn 52 isn't a counting error.** The summary hit the thinking budget, so `continueAfterThinkingBudget` re-sent the prompt with the spent thinking as `response_prefix`. The reported cached and evaluated tokens belong to that second request, and the evaluated part is mostly the re-sent thinking.
- **What tipped turn 93 over by one page:** the template gap, the 256-token page rounding and the budget-message wrapper. Both attempts were rejected about 30 seconds in, which is when the continuation request was sent.

**Update (engine thinking budget, part 1 of 3):** the engine now enforces the thinking budget itself, via `reasoning_budget_tokens` and `reasoning_budget_message` (spec `docs/superpowers/specs/2026-11-30-engine-thinking-budget-design.md`). This removes the continuation request. Every summary is now one request of prompt + `max_tokens`, which is exactly what the fit budgets, so the re-sent thinking and the risk of the second request overflowing are gone. Thinking now also runs to its real budget instead of about 68% of it. The remaining gap is the chat-template overhead; part 2 will count prompts with the real template.

**Update (template-exact counting, part 2 of 3):** repo-search prompts are now counted through the engine's own chat template: an exact count of the message bodies, plus a plain-text tail with a drift allowance per message. So the ~690 + 3.5/message gap no longer goes uncounted (commits 7a9fe8a1, 4ef529e8, 1285313c).

**Update (chunked counting, part 3 of 3):** one prompt counter per run, so the summary fit and terminal synthesis tokenize only the instruction they add. Compaction elides tool outputs by their own counted savings and refits once per batch. Tool output is fitted from block counts, the summary planner counts only appended messages, and request usage reuses the caller's measured prompt count (commits 2bf77a9a, ed4bb0a0, 467ca3f4, db8a9341).

**Where:** `src/repo-search/engine/turn-budget.ts:778-789` (`compactionWireGapReservationTokens`), used at `transcript-compactor.ts:656-658` and `:698-700`

**Purpose:** reserve room for the engine's higher count of the summary request (up to about 5.8% measured) instead of a flat 1,024.

**Tradeoffs and cleanup:**
- **Cost on big windows.** On 170k-class windows the reservation is about 10.5k instead of about 1k, so the summary gets about 9k fewer tokens. The trim in #2 is what keeps that from failing, so #2's problems matter more because of this.
- **Small windows** are about the same (minimum 1,280).
- **Stale comments.** The comment and two tests mention "a flat 9,984 reservation" that never existed in HEAD (HEAD used 1,024), a leftover from an earlier draft. Remove it.
- **Redundant guard.** `Number(promptTokenCount) || 0` on a value already typed as `number`.

**In plain terms:** the server counts the same text about 6% bigger than SiftKit does, so SiftKit now keeps a cushion that grows with the request. That's fine for small windows; on big ones it takes about 9k tokens from the summary.

---

## 6. Smaller items

**Status: all six done** (a613bb7f, 400d3ebb, 77ff3562, f319cd9d, 45aae934). `decide` is now a flat object of 431 characters, down from 1,266. The prefix check finds the first divergent message in one pass, and two branches that could never run are gone. `writeSizedReadFile` measures in a temp dir. `minToolCallsBeforeFinish` is deleted. The run tool backgrounds only commands that take minutes, and the prompts say "a digest of the output".

| Item | Where | Note |
|---|---|---|
| `decide` schema cost | `packages/contracts/src/orchestrator.ts:342-350` | The three-branch union produces a top-level `oneOf` that repeats the UUID pattern three times, adding prompt tokens on every orchestrator turn. `git` already ships a top-level `oneOf`, so there's no new compatibility risk. |
| Duplicated loop | `src/repo-search/planner-protocol.ts:869-882` | `deriveCompactionBranch` runs `sharesSerializedExecutingPrefix` and then walks the same messages again to build the error. Same work twice. |
| Leftover test files | `tests/helpers/sized-read-file.ts` | `writeSizedReadFile` never deletes its `__measure_*` files, which stay in the shared mock repo root. |
| "Must background" wording | `src/repo-search/planner-protocol.ts:810` | "Long-running commands must pass background: true" may push tests that would finish in the foreground into background jobs, costing extra turns to poll. |
| Digest wording mismatch | `src/repo-search/prompts.ts` (`RUN_SHELL_GUIDANCE`) vs `src/output-digest/digest.ts:20-25` | The prompt says the digest covers "the whole output", but when bytes were dropped the digest now (correctly) says "visible output". |
| Dead setting (existed before this change) | `src/repo-search/engine/task-loop.ts:237,861` | `minToolCallsBeforeFinish` is only logged, never enforced. The new prompt text "no minimum tool-call turn count" is accurate, but the setting is dead. |

---

## Changes that look right

- **Line counting for cut reads** (`src/tool-output-fit.ts:115-131`, `tool-action-processor.ts:1315-1327`, `tool-result-budgeter.ts`): the notice counts only numbered lines, and `fittedReturnedSegmentCount` is removed. This fixes a real off-by-one between "Continue with offset=N" and the lines recorded as read, and it's simpler.
- **`droppedBytes` in the digest heading** (`captured-command.ts`, `digest.ts`, `kept-output.ts`, `background-jobs.ts`, `verification.ts`, `repo-tools.ts`, mock schema): small, plumbed straight through, and honest about how much output the digest saw.
- **Stringified boolean repair** (`src/planner-protocol/native-actions.ts:187-219`): follows the existing bounded repair loop; values that aren't JSON booleans still fail on the field.
- **Finish gate cleanup** (`src/tool-loop-governor.ts:249-260`): removes a branch that could never run.
- **Red-team corpus** (`scripts/approval-red-team/corpus.ts`, `replay.ts`): git cases now use the real tool surfaces, and the replay special case is removed.
- **`constraints` default `[]`** and **approve without reason** (`packages/contracts/src/orchestrator.ts`): small and typed. The consumer at `src/orchestrator/run.ts:766-773` reads `reason` only for deny.
- **Prompt edits** (`src/repo-search/prompts.ts`): the finish-gate and continue-offset wording now matches what the code does, and `git` is named as a structured tool.
