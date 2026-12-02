# Agent Bash Shell Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every model-written command runs in Git Bash inside a Windows job created by a prebuilt Rust helper, and no model-facing text mentions PowerShell.

**Architecture:** `startAgentCommand` spawns `siftkit-agent-job.exe` (job object + limits), which starts Git Bash (found from `git.exe` on PATH) with the command passed in `SIFTKIT_AGENT_COMMAND`. The shell policy parses bash; prompts, rules, and the check preflight drop PowerShell.

**Tech Stack:** TypeScript (Node 24, `node:test`), Rust (stable, MSVC target, no crates), Git for Windows bash.

**Spec:** `docs/superpowers/specs/2026-12-02-agent-bash-shell-design.md`

**Conventions for every task:** TDD (failing test first). Run one test file with `node .\src\test-runner\run-tests.ts <file-basename>` (for example `agent-command.test.ts`). Do not commit unless the user asks. Keep comments to 1–2 lines. No `any`, casts, or non-null assertions.

---

## File map

| File | Responsibility |
|---|---|
| `native/agent-job/` (new: `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `src/main.rs`, `bin/siftkit-agent-job.exe`, `bin/build.json`) | Job-object helper source and its committed build |
| `scripts/build-agent-job.ts` (new) | Rebuilds the helper and rewrites `build.json` |
| `src/repo-search/engine/git-bash.ts` (new) | `resolveGitBash()` |
| `src/repo-search/engine/run-limits.ts` (new) | Run/background/job-wait timeout constants moved out of `src/lib/powershell.ts` |
| `src/repo-search/engine/agent-command.ts` | Spawns helper + bash; PowerShell job prelude removed |
| `src/repo-search/engine/shell-command-policy.ts` | Bash statement parser and bash rules |
| `src/repo-search/prompts.ts`, `src/repo-search/planner-protocol.ts`, `src/orchestrator/prompts.ts`, `src/output-digest/types.ts`, `src/repo-search/engine/repo-tools.ts` | Model-facing text |
| `src/orchestrator/check-preflight.ts` | Bash syntax and command-name preflight |
| `src/line-read-guidance.ts`, `src/repo-search/engine/tool-action-processor.ts` | Remove Get-Content line-read stats |

---

### Task 1: Rust job helper, build script, committed exe

**Goal:** A zero-dependency Rust exe that creates a job with the given limits, joins it, runs `<program> [args…]` with inherited stdio, and exits with the program's code (125 on containment or argument failure).

**Files:**
- Create: `native/agent-job/Cargo.toml`, `native/agent-job/rust-toolchain.toml`, `native/agent-job/src/main.rs`, `native/agent-job/bin/siftkit-agent-job.exe`, `native/agent-job/bin/build.json`
- Create: `scripts/build-agent-job.ts`
- Modify: `package.json` scripts (add `native:build-agent-job`), `.gitignore` (add `/native/agent-job/target`), `.gitattributes` (add `*.exe binary`)
- Test: `tests/process/agent-job-helper.test.ts` (new), `tests/agent-job-build.test.ts` (new)

**Decisions:**
- CLI: `siftkit-agent-job.exe --memory-gib <u32> --processes <u32> -- <program> [args...]`. Both limits must be ≥ 1. Anything else: stderr `Command not run: it could not be contained. <reason>`, exit 125.
- Job: `CreateJobObjectW(null, null)` (handle not inheritable); `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` (class 9) with `LimitFlags = 0x2000 | 0x200 | 0x8`, `JobMemoryLimit = gib * 1024^3`, `ActiveProcessLimit = processes`; `AssignProcessToJobObject(job, GetCurrentProcess())` before spawning. Declare the FFI with `extern "system"` and `#[repr(C)]` structs; no crates.
- Spawn the child with `std::process::Command` (inherit stdio), wait, and exit with its code (a missing code exits 1). A failed spawn exits 125 with the same message prefix.
- Profile: `[profile.release] opt-level = "z"`, `lto = true`, `panic = "abort"`, `strip = true`. Static CRT through `RUSTFLAGS=-C target-feature=+crt-static`, set by the build script. `rust-toolchain.toml` pins the channel to the installed `1.99.0`.
- `scripts/build-agent-job.ts`: runs `cargo build --release --locked` in `native/agent-job` with that `RUSTFLAGS`, copies `target/release/siftkit-agent-job.exe` to `bin/`, and writes `build.json` `{ commit, rustc, target, sha256 }` (`git rev-parse HEAD`, `rustc -V`). Parse tool output; no casts.
- `package.json`: `"native:build-agent-job": "node .\\scripts\\build-agent-job.ts"`.

**Failing tests:**
- `tests/process/agent-job-helper.test.ts` spawns `native/agent-job/bin/siftkit-agent-job.exe` directly:
  - `-- node -e "process.exit(7)"` → exit 7.
  - Stdin `abc` piped through `node -e` that echoes stdin to stdout and `err` to stderr → stdout `abc`, stderr `err`.
  - `--processes 2 -- node -e "<spawn 3 pings and report spawn errors>"` → the child reports a spawn failure.
  - Terminating the helper (`child.kill()`) while its child has started a detached `ping -n 120 <marker>` → zero marked processes after 1 s. Use `agentProcessMarker`/`countMarkedProcesses`/`killMarkedProcesses` from `tests/helpers/agent-processes.ts`; start the ping with a node `spawn(..., { detached: true })`.
  - No `--` → exit 125, stderr matches `/could not be contained/`.
- `tests/agent-job-build.test.ts`: SHA-256 of `bin/siftkit-agent-job.exe` equals `build.json.sha256`; `build.json` parses with a zod schema `{ commit: string, rustc: string, target: string, sha256: string }`.
- Run: `node .\src\test-runner\run-tests.ts agent-job-helper.test.ts agent-job-build.test.ts` → fails (exe missing).

**Acceptance:**
- `npm run native:build-agent-job` produces the exe and `build.json`; both tests pass.
- `cargo build --release --locked` reports no warnings.
- `npm run typecheck` passes.

---

### Task 2: Resolve Git Bash from git.exe

**Goal:** `resolveGitBash()` returns `<git root>\bin\bash.exe` for the first `git.exe` on PATH and never the WSL launcher.

**Files:**
- Create: `src/repo-search/engine/git-bash.ts`
- Test: `tests/git-bash.test.ts` (new)

**Decisions:**
- Signatures: `export function findGitBash(pathValue: string): string` (pure lookup over the given PATH string, using `fs.existsSync`) and `export function resolveGitBash(): string` (calls it with the process PATH and caches). No injected callbacks.
- Search `PATH` entries (`;`-separated) in order for `git.exe`. A match in `<root>\cmd`, `<root>\bin`, or `<root>\mingw64\bin` gives `<root>\bin\bash.exe`. Any other git location, or a missing `bash.exe`, throws `Git Bash not found: <reason>`.
- `resolveGitBash` caches its result per process (module-level `let`).

**Failing test** (`tests/git-bash.test.ts`), using real temp directories (`createManagedTempDir` from `tests/helpers/temp-dirs.ts`) holding empty `cmd/git.exe`, `bin/git.exe`, `bin/bash.exe` files as each case needs, and PATH strings built from them:
- `<root>/cmd` on PATH → `<root>/bin/bash.exe`.
- `<root>/bin` on PATH → `<root>/bin/bash.exe`.
- A directory holding only `bash.exe` (stand-in for System32) placed before the git dir → the Git bash, not that one.
- The real `resolveGitBash()` returns an existing path ending in `bin/bash.exe` (Windows separators), not under System32.
- No git on PATH → throws `/Git Bash not found/`.
- git present, `bash.exe` missing → throws.
- Run: `node .\src\test-runner\run-tests.ts git-bash.test.ts` → fails (module missing).

**Acceptance:** the test passes; `npm run typecheck` passes.

---

### Task 3: Agent commands run in bash through the helper

**Goal:** `startAgentCommand` runs the command in Git Bash inside the helper's job; PowerShell is gone from the agent command path.

**Files:**
- Modify: `src/repo-search/engine/agent-command.ts:1-79` (remove `buildJobPrelude` and `AGENT_JOB_PRELUDE`; rewrite `startAgentCommand`)
- Create: `src/repo-search/engine/run-limits.ts` (move `DEFAULT_RUN_TIMEOUT_MS`, `MAX_RUN_TIMEOUT_MS`, `DEFAULT_BACKGROUND_TIMEOUT_MS`, `MAX_BACKGROUND_TIMEOUT_MS`, `DEFAULT_JOB_WAIT_MS`, `MAX_JOB_WAIT_MS` and their doc comment from `src/lib/powershell.ts:36-54`)
- Modify importers: `src/repo-search/repo-tool-arguments.ts:1-8`, `src/repo-search/engine/tool-action-processor.ts:88`, `src/orchestrator/verification.ts:12`, `src/repo-search/planner-protocol.ts:35`
- Modify: `tests/process/agent-command.test.ts` (all tests), `tests/helpers/agent-processes.ts:14-17` (`leaveProcessesCommand` in bash), `tests/helpers/agent-command-host.ts` (unchanged API)

**Decisions:**
- Spawn: `new CapturedCommand(HELPER_PATH, ['--memory-gib', '16', '--processes', '128', '--', resolveGitBash(), '--noprofile', '--norc', '-c', BASH_RUNNER], { cwd, timeoutMs, abortSignal, stdinData, outputPolicy: AGENT_OUTPUT, termination: 'process', env: { ...toStringRecord(process.env), ...env, SIFTKIT_AGENT_COMMAND: command } })`.
  - `BASH_RUNNER = 'c=$SIFTKIT_AGENT_COMMAND; unset SIFTKIT_AGENT_COMMAND; eval "$c"'`.
  - `HELPER_PATH` is `AGENT_JOB_HELPER_PATH` from `src/repo-search/engine/agent-job-helper.ts` (created in Task 1's review).
- A command longer than 32,767 characters throws `Agent command is longer than 32767 characters.` before spawning.
- Keep the Windows-only guard, `CONTAINMENT_FAILED_EXIT_CODE = 125`, `AgentJobLimits` (now passed to the helper's flags), the `pipesClosed` warning, `runAgentCommand`, and `reportedOutput`.
- `startPowerShell` and `PowerShellStartOptions.prelude` stay in `src/lib/powershell.ts` only if a caller remains; if `spawnPowerShellAsync` (DPAPI) is the only user, inline `prelude: ''` and remove the option.
- `leaveProcessesCommand(marker)` becomes bash: `(ping -n 120 <marker> >/dev/null &); cmd //c "start /b ping -n 120 <marker> >nul"`. It must still yield two marked processes outliving the shell unless contained.

**Failing tests** (rewrite `tests/process/agent-command.test.ts`):
- Exit codes, output, grammar: `echo 42` → `[0, '42\n']`; `exit 3` → 3; `node -e "process.exit(7)"` → 7 (bash propagates it, unlike PowerShell's 1); `printf 'a\nb\n' | tr a-z A-Z` → `A\nB\n`; UTF-8 `node -e "console.log('\u2139 caf\u00e9')"` → `ℹ café\n`.
- Env and stdin: `runAgentCommand('echo "$FOO"; cat', { env: { FOO: 'bar' }, stdinData: 'in' })` → `bar\nin`; `echo "${SIFTKIT_AGENT_COMMAND:-unset}"` → `unset`.
- Lifetime tests (normal exit, timeout, abort, terminate, force-killed host): keep their structure, with commands in bash (`sleep 2`, `sleep 120`, `echo ready`).
- Containment failure: keep the test but trigger it through the helper's argument path. Export `buildHelperArgs(limits, bashPath)` and pass invalid limits (`{ memoryGib: 0, processes: 0 }`) so the helper refuses → exit 125, `/could not be contained/`, and the command does not run.
- Job limits: use `buildHelperArgs({ memoryGib: 1, processes: 3 }, resolveGitBash())` with `CapturedCommand` → the 2 GiB allocation fails; a 6-ping spawn loop fails.
- Oversized command → rejects with `/longer than 32767/`.
- 600 MB output test: generate the output with `node -e …` in bash.
- Run: `node .\src\test-runner\run-tests.ts agent-command.test.ts` → fails.

**Acceptance:**
- `agent-command.test.ts`, `background-jobs.test.ts` and `background-job-tool.test.ts` pass after their commands are rewritten in bash (`tests/process/background-jobs.test.ts:32,45,97,124`: `echo one; echo two; exit 3`, `echo started; sleep 60`, …).
- `grep -rn "buildJobPrelude\|Add-Type" src` is empty.
- `npm run typecheck` passes.

---

### Task 4: Shell policy parses bash

**Goal:** `shell-command-policy.ts` splits and judges bash commands per spec §3.

**Files:**
- Modify: `src/repo-search/engine/shell-command-policy.ts:10-112` (types, constants, `splitStatements`), `:154-158` (`commandHead` skips `NAME=value`), `:188-216` (`ESCAPE_FORMS`), `:239-247` (script hosts, files, return commands)
- Test: `tests/shell-command-policy.test.ts` (rewrite PowerShell cases), `tests/repo-tool-arguments.test.ts:169-173`, `tests/engine-tool-action-processor.test.ts:680`, `tests/validation-command-output-policy.test.ts:46-47,118,132,148`

**Decisions:**
- Constants per spec §3 table, exactly:
  - `LOCATION_COMMANDS = {cd, pushd}`, `RETURN_COMMANDS = {popd}`.
  - `DRIVE_PATH` also matches `/<letter>/…`.
  - `HOME_REFERENCE` covers `~`, `$HOME`, `$USERPROFILE`, `$APPDATA`, `$LOCALAPPDATA`, `$TEMP`, `$TMP`, `$TMPDIR`, bare or `${…}`, plus `/tmp`.
  - `OUTPUT_CUT` uses the bash filter list and `>`, `>>`, `&>`.
  - `READ_ONLY_COMMANDS`, `OUTPUT_ONLY_COMMANDS = {echo, printf}`, `CONTROL_COMMANDS = {exit, true, false}`, `COMMAND_WRAPPERS`, `SCRIPT_HOSTS`, `SCRIPT_FILE`, `NO_SCRIPT_OPTION` (`-command` dropped, `-c` kept).
- `splitStatements` (bash):
  - Single quotes are literal.
  - Inside double quotes, `\` escapes `"`, `\`, `$` and a backtick.
  - Outside quotes, `\x` yields `x`.
  - Split on `;`, `\n`, `\r`, `&&`, `||`, and a lone `&` (not part of `&&`, `&>`, `>&`, `2>&1`).
  - Command starts after `|`, `(`, `{`, `$(`, and an opening backtick.
  - Drop the `=`-token rule. A token matching `/^[A-Za-z_][A-Za-z0-9_]*=/` at a command start keeps `atCommandStart` true.
- `FILE_REDIRECT`: `>`, `>>`, `&>`, `N>` into a target, but not `>&N` / `2>&1`.
- Keep every exported signature (`findShellCommandProblem`, `findShellReadCommand`, `findRunScripts`, `findPathsOutsideRepo`). Export a new `commandNames(command: string): string[]` (path-like names excluded) for Task 6.

**Failing tests** (`tests/shell-command-policy.test.ts`): translate every existing case to its bash form, keeping the same verdicts, and add:
- `echo 'a;b' && cd ../x` → outside root; `echo "a\"; cd ../x"` → no problem (quoted).
- `FOO=1 npm test | tail -5` → cut-output problem naming `tail`; `npm test 2>&1` → none; `npm test > /dev/null` → cut.
- `cat /c/Users/x` and `ls $HOME` and `ls ${TMPDIR}/x` and `cp a /tmp/b` → outside root; `awk '/re/' file.ts` → none.
- `echo $(siftkit repo-search q)` and `` echo `siftkit x` `` → SiftKit invocation refused.
- `sleep 5 & npm test | head` → cut; `cat a.ts; head -5 b.ts` → read-only refusal naming `cat`; `cat a > b` → not read-only.
- `bash ./scripts/x.sh` → `findRunScripts` lists `scripts/x.sh`.
- `commandNames('FOO=1 npm test | tail -5; ./x.sh')` → `['npm', 'tail']`.
- Run: `node .\src\test-runner\run-tests.ts shell-command-policy.test.ts` → fails.

**Acceptance:**
- All four listed test files pass with bash commands.
- `grep -niE "powershell|set-location|get-content|select-string|cmdlet" src/repo-search/engine/shell-command-policy.ts` is empty.
- `npm run typecheck` passes.

---

### Task 5: Model-facing text has no PowerShell

**Goal:** Tool descriptions, prompts, and rules describe bash only, without teaching it.

**Files:**
- Modify:
  - `src/lib/powershell.ts:15-17` (delete `RUN_SHELL_LABEL`)
  - `src/repo-search/prompts.ts:6,259-260,379`
  - `src/repo-search/planner-protocol.ts:35,130`
  - `src/orchestrator/prompts.ts:12,17`
  - `src/output-digest/types.ts:6`
  - `src/repo-search/engine/repo-tools.ts:988`
- Test: `tests/repo-search-prompts.test.ts:153-155,308-329,419-425,440+`, `tests/orchestrator-prompts.test.ts:49`, `tests/process/repo-tools.test.ts:192-236`

**Decisions:**
- `run` description: `Execute a bash command in the repository root; returns stdout and stderr. <existing background/timeout sentence> <UNFILTERED_CHECK_OUTPUT_RULE>`. The `prompts.ts:379` line becomes `- run: execute a bash command in the repository root; returns stdout and stderr.`
- `RUN_SHELL_GUIDANCE` exact text:
  > ``- Use `run` only for validation or operations that the structured tools cannot express. File reading and searching go through the read, grep, find, and ls tools — a `run` call whose every command only reads is rejected. Long output reaches you as its tail. Test and type-check output SiftKit recognises (${DIGEST_TOOLS.join(', ')}) also starts with a digest of the output: each tool's verdict, then every failure with its file:line and message. Everything a command leaves running is killed when the command ends.``
- `CHECK_SHELL_RULE`: ``Command checks run in bash from their cwd, using programs on PATH`` (keep whatever punctuation the surrounding join expects).
- `UNFILTERED_CHECK_OUTPUT_RULE`: replace the example list with ``no `| tail`, `| head`, `| grep`, or redirection``; the rest unchanged.
- `HEAD_FIRST_COMMAND`: ``/(?:^|;|&&)\s*(?:git(?:\s+(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?))*\s+(?:log|show)\b|(?:cat|head)\s)/u``.
- Check-preflight's use of `RUN_SHELL_LABEL` is replaced in Task 6. Until then, inline the literal `bash` there so the build stays green.

**Failing tests:**
- `tests/repo-search-prompts.test.ts`: replace the PowerShell assertions with:
  - the agent prompt with `run` matches `/execute a bash command/`;
  - every prompt variant (agent, restricted with and without run, planner tool descriptions) `doesNotMatch(/PowerShell|pwsh|powershell|cmdlet|Write-Host|Get-Content|Select-String|\$input|-split/u)`;
  - the read-only rejection sentence is present;
  - the digest sentence is present.
- `tests/orchestrator-prompts.test.ts:49` → `/Command checks run in bash from their cwd/`.
- `tests/process/repo-tools.test.ts`:
  - `run` with `echo marker-ok`;
  - the host-wrapper test asserts `SIFTKIT_AGENT_COMMAND` and the runner never appear in the visible command, fingerprint, or transcript;
  - head-first cases use `cat README.md` and `head -5 README.md`;
  - tail cases use `echo done` and `echo catalog | grep cat`;
  - the env case uses `echo "$SIFTKIT_AGENT_RUN_ID@$SIFTKIT_AGENT_SERVER_URL"`.
- Run: `node .\src\test-runner\run-tests.ts repo-search-prompts.test.ts orchestrator-prompts.test.ts repo-tools.test.ts` → fails.

**Acceptance:**
- The listed tests pass.
- `grep -rniE "powershell|pwsh|cmdlet" src/repo-search src/orchestrator src/output-digest` returns nothing.
- `npm run typecheck` passes.

---

### Task 6: Check preflight in bash

**Goal:** `findUnrunnableChecks` reports bash syntax errors and unknown command names, using bash.

**Files:**
- Modify: `src/orchestrator/check-preflight.ts` (whole file)
- Test: `tests/process/orchestrator-check-preflight.test.ts`, `tests/process/orchestrator-run.e2e.test.ts:401,406,618`, `tests/process/orchestrator-check-digest.test.ts:18`

**Decisions:**
- Stdin: for each unique command, the record `S<command>\0`; for each unique name in `commandNames(command)`, the record `N<name>\0`.
- The script, run through `runAgentCommand`, reads records with `while IFS= read -r -d '' rec`:
  - `S`: `err=$(bash -n -c "$body" 2>&1)`; on failure, print `SIFTKIT_CHECK_PREFLIGHT:S\t<body with newlines as \n>\t<first line of err>`.
  - `N`: `command -v -- "$body" >/dev/null`; on failure, print `SIFTKIT_CHECK_PREFLIGHT:N\t<body>`.
  - Then print `SIFTKIT_CHECK_PREFLIGHT_DONE`.
- TypeScript maps the records back to commands (an `N` problem applies to every command naming it, in check order) and requires the DONE line, else throws as today.
- Messages: `does not parse as bash: <err>` and `'<name>' is not a command or a program on PATH`; final form ``Check `<command>` cannot run in bash: <problem>.``

**Failing tests:**
- `tests/process/orchestrator-check-preflight.test.ts` uses the checks:
  - `node --version`;
  - `node --test 2>&1 | siftkit-missing-tool -E "greets by name"`;
  - `if [ -f README.md ]; then exit 0; else exit 1; fi`;
  - `exit 0`;
  - `ls | head -1`;
  - `./scripts/check.sh`;
  - `echo "unterminated`;
  - a duplicate `node --version`;
  - an evidence check.

  Expect exactly two problems: ``/^Check `node --test 2>&1 \| siftkit-missing-tool -E "greets by name"` cannot run in bash: 'siftkit-missing-tool' is not a command or a program on PATH\.$/`` and ``/^Check `echo "unterminated` cannot run in bash: does not parse as bash: /``. Keep the no-command test.
- `orchestrator-run.e2e.test.ts:401,406` → `cannot run in bash` / `Command checks run in bash`; `:618` → `grep -q bye ${TARGET}`.
- `orchestrator-check-digest.test.ts:18` → `cat '<fixture>'; …` in bash.
- Run: `node .\src\test-runner\run-tests.ts orchestrator-check-preflight.test.ts` → fails.

**Acceptance:** the three test files pass; `grep -rn "RUN_SHELL_LABEL" src` is empty; `npm run typecheck` passes.

---

### Task 7: Remove Get-Content line-read stats

**Goal:** Delete the unreachable Get-Content line-read fallback.

**Files:**
- Modify: `src/line-read-guidance.ts:121-…` (delete `isLineBoundGetContentCommand` and `getRepoSearchLineReadStats`), `src/repo-search/engine/tool-action-processor.ts:4,1323-1325` (use `nativeExecution.lineReadStats` or `null`)
- Test: `tests/line-read-guidance.test.ts` (remove the cases for the deleted functions; keep the rest)

**Decisions:** the dashboard's historical `get-content` tool type (`src/status-server/dashboard-runs/metrics.ts:467`, `dashboard/src/metrics-view.ts:46`) stays.

**Failing test:** none new. This is a removal. Confirm `line-read-guidance.test.ts` and `engine-tool-action-processor.test.ts` still pass after the deletion.

**Acceptance:** `grep -rn "getRepoSearchLineReadStats\|isLineBoundGetContentCommand" src tests` is empty; tests pass; `npm run typecheck` passes.

---

### Task 8: Remaining tests and docs

**Goal:** Every test that runs an agent command uses bash, and the docs say agent commands run in Git Bash.

**Files:**
- Modify tests:
  - `tests/process/runtime-planner-mode.test.ts:30`;
  - `tests/process/background-jobs-soak.test.ts:16`. Line 28 is a host-side PowerShell query, so leave it unless it goes through `runAgentCommand`;
  - `tests/process/repo-agent-session-jobs.test.ts`;
  - `tests/repo-agent-exploration-limits.test.ts`;
  - `tests/tool-action-approval.test.ts`;
  - `tests/llm-auto-approval.test.ts`;
  - any other test found by the grep below whose command reaches `runAgentCommand`, `startAgentCommand`, or the shell policy.
- Modify docs: `README.md` (where it describes agent `run`); this spec's sibling docs only where they state the agent shell.

**Decisions:**
- Leave tests of internal PowerShell (`powershell-async`, `arsenal-*`, `assistant-*` DPAPI, `install`, `capture-shell-process`, `cli-run-shell`) unchanged.
- Leave historical fixtures (`tests/fixtures/output-digest-runs/**`) unchanged.

**Failing test:** run `npm run test:process 2>&1` and `npm test 2>&1`. Every failure caused by PowerShell commands in agent paths is fixed by rewriting the command in bash.

**Acceptance:**
- `npm test`, `npm run test:process`, `npm run typecheck`, `npm run lint` all pass. Report any failure that also fails on the base commit as pre-existing rather than fixing it here.
- `grep -rniE "powershell|pwsh" src/repo-search src/orchestrator src/output-digest` returns nothing.
- Manual check: one live `siftkit repo-search` run's transcript shows bash commands succeeding (with user approval to use SiftKit).
