# Agent commands run in bash

## Goal

Every command a model writes (repo-search/repo-agent `run` and `run_check`, background jobs, orchestrator verification checks and their preflight) runs in Git Bash instead of Windows PowerShell 5.1. No model-facing prompt, tool description, rule, or error message mentions PowerShell, and prompts do not teach bash.

Out of scope: SiftKit's internal PowerShell (RAM-disk driver, DPAPI, file picker, process-tree snapshot), `siftkit run --shell`, non-Windows hosts (agent commands stay Windows-only because containment is a Windows job object), and stored transcripts.

## 1. Containment helper: `siftkit-agent-job.exe`

Rust project at `native/agent-job/` (`Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `src/main.rs`). No crate dependencies: it declares `CreateJobObjectW`, `SetInformationJobObject`, `AssignProcessToJobObject`, and `GetCurrentProcess` itself.

```
siftkit-agent-job.exe --memory-gib <n> --processes <n> -- <program> [args...]
```

1. Create an unnamed, non-inheritable job: `KILL_ON_JOB_CLOSE | JOB_MEMORY | ACTIVE_PROCESS`, the given limits, `BREAKAWAY_OK` never set.
2. Assign itself to the job, then start `<program>` with inherited stdin, stdout, and stderr; the child inherits the job.
3. Exit with the child's exit code. On any containment failure, write `Command not run: it could not be contained. <reason>` to stderr and exit 125 before starting the child. Bad arguments also exit 125.

The helper holds the only job handle, so when it exits or Node terminates it (`termination: 'process'`), the kernel ends everything left in the job. Limits stay 16 GiB and 128 processes.

The prebuilt exe is committed at `native/agent-job/bin/siftkit-agent-job.exe` with `native/agent-job/bin/build.json` (`sourceSha256` over `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, and `src/main.rs` with line endings normalized; rustc version; target; exe `sha256`). `npm run native:build-agent-job` runs `cargo build --release --locked` with a static C runtime, copies the exe, and rewrites `build.json`. Users never need Rust. Tests fail if the committed exe's SHA-256 or the current sources' hash differs from `build.json`, so a source change without a rebuild fails loudly.

## 2. Bash resolution and invocation

`resolveGitBash()` takes the first `git.exe` on PATH (`<root>\cmd\git.exe`, `<root>\bin\git.exe`, or `<root>\mingw64\bin\git.exe`, which Git Bash puts first on its own PATH) and returns `<root>\bin\bash.exe`. PATH entries may be quoted. If git or that file is missing, it throws `Git Bash not found: <reason>`. `C:\Windows\System32\bash.exe` (the WSL launcher) is never used. The result is cached per process.

`startContainedCommand(command, limits, options)` (`src/repo-search/engine/agent-command.ts`) spawns the following; `startAgentCommand` calls it with `AGENT_JOB_LIMITS` and logs a command whose pipes stayed open:

```
siftkit-agent-job.exe --memory-gib 16 --processes 128 -- <bash.exe> --noprofile --norc -c 'c=$SIFTKIT_AGENT_COMMAND; unset SIFTKIT_AGENT_COMMAND; eval "$c"'
```

with `SIFTKIT_AGENT_COMMAND` set to the command text, merged over the inherited environment and any caller `env`. Passing the command through the environment avoids Windows argv quoting and MSYS argument globbing. A command longer than 32,767 characters (the Windows limit for one environment value) is refused with an error before spawning; one of exactly 32,767 runs.

Bash runs unmodified: no encoding prelude, no exit guard, no `pipefail`. `stdinData` is written to the command's stdin. Output policy, the `pipesClosed` warning, and exit code 125 (`CONTAINMENT_FAILED_EXIT_CODE`) are unchanged. `buildJobPrelude`, the C# job code, `startPowerShell`, and `RUN_SHELL_LABEL` are removed; `src/lib/powershell.ts` keeps only the synchronous and captured PowerShell spawns internal callers use.

## 3. Shell policy for bash (`src/repo-search/engine/shell-command-policy.ts`)

`splitStatements` parses bash:

- Single quotes are literal. Inside double quotes, backslash escapes `"`, `\`, `$`, and a backtick. Outside quotes, backslash escapes the next character.
- Statements split on `;`, newline, `&&`, `||`, and a lone `&`.
- A command starts at the statement start and after `|`, `(`, `{`, `$(`, and an opening backtick. Leading `NAME=value` assignments and the reserved words `if`, `then`, `elif`, `else`, `do`, `while`, `until`, `!` are skipped when finding a command start.
- A command's head is the token it runs, past wrappers and their flags or counts. A head that is `fi`, `done`, `esac`, `for`, `case`, `select`, or `function` is not a command.
- Every rule, `commandNames`, and `commandTexts` (each command's words joined by spaces) walk commands through this one iterator. The validation-output classifier and the head-first output rule match `commandTexts`, so assignments, `if` blocks, subshells, and pipes do not hide a command.

Rules:

| Rule | Bash form |
|---|---|
| Location commands | `cd`, `pushd`; `popd` makes the cwd unknown |
| Outside-repo paths | drive paths `C:\…`, `C:/…`, `/c/…`; `..` climbs; `~`, `$HOME`, `$USERPROFILE`, `$APPDATA`, `$LOCALAPPDATA`, `$TEMP`, `$TMP`, `$TMPDIR` (bare or `${…}`); `/tmp`. Other absolute POSIX paths are not judged. |
| Cut check output | a check piped into `tail`, `head`, `grep`, `egrep`, `fgrep`, `sed`, `awk`, `tee`, `cut`, `sort`, `uniq`, `wc`, `less`, `more`, or redirected to a file (`>`, `>>`, `&>`, including `/dev/null`); `2>&1` is allowed |
| Read-only commands (refused in `run`) | `cat`, `head`, `tail`, `less`, `more`, `grep`, `egrep`, `fgrep`, `rg`, `find`, `ls`, `tree`, `wc`, `sort`, `uniq`, `cut`, `nl`, `stat`, `file`, `realpath`, `readlink`, `basename`, `dirname`, `test`, `[`; read-only git subcommands as today; output-only `echo`, `printf`; control `exit`, `true`, `false` |
| Command wrappers | `npx`, `pnpx`, `bunx`, `env`, `exec`, `command`, `time`, `nice`, `timeout`, `xargs`, `nohup`, `cmd`, `cmd.exe`, `start` |
| Script hosts / files | `node`, `tsx`, `python`, `python3`, `py`, `bun`, `deno`, `bash`, `sh`; files `.js .cjs .mjs .ts .cts .mts .tsx .py .sh` |
| Escape forms | `schtasks /create`, `wmic process call create`, `sc create … binpath=`, `docker run -d`, `docker compose up -d`, `docker-compose up -d` |

Commands inside a quoted `bash -c "…"` are not inspected (as `powershell -Command "…"` is not today).

## 4. Model-facing text

- `RUN_SHELL_LABEL` is deleted. The `run` tool description says "Execute a bash command in the repository root; …".
- `RUN_SHELL_GUIDANCE` (`src/repo-search/prompts.ts`) keeps only SiftKit's own rules: use `run` for validation and actions the structured tools cannot express; a `run` whose every command only reads is refused; long output arrives as its tail, with a digest for recognised check output; everything a command leaves running is killed when it ends. It drops the Unix/cmd-unavailable, PowerShell-wrapping, UTF-8 `$input`, and CRLF guidance.
- `CHECK_SHELL_RULE` (`src/orchestrator/prompts.ts`): command checks run in bash from their cwd, using programs on PATH.
- `UNFILTERED_CHECK_OUTPUT_RULE` (`src/output-digest/types.ts`): examples become `| tail`, `| head`, `| grep`, and redirection.
- `HEAD_FIRST_COMMAND` (`src/repo-search/engine/repo-tools.ts`) matches a command text starting `cat`, `head`, `git log`, or `git show` instead of `Get-Content`, `gc`, `type`.
- Model-facing text names the shell through `AGENT_SHELL` (`src/repo-search/engine/git-bash.ts`).

## 5. Check preflight (`src/orchestrator/check-preflight.ts`)

One agent command reads NUL-separated records from stdin: `S<command>` asks for `bash -n -c "$command"`, `N<name>` asks for `command -v "$name"`. Command names come from the policy parser's command heads (path-like names excluded). The script reads the marker and done line from `SIFTKIT_PREFLIGHT_MARKER` and `SIFTKIT_PREFLIGHT_DONE`, and prints one marker-prefixed record per problem: `S <i> <error>` for the i-th command, `N <j>` for the j-th name. TypeScript maps indexes back, so no command text is echoed; a missing done line, an unreadable record, or an index past the list throws. Messages: `does not parse as bash: <first error line>` and `'<name>' is not a command or a program on PATH`. Each becomes `Check \`<command>\` cannot run in bash: <problem>.`

## 6. Removals and docs

- Delete `isLineBoundGetContentCommand` and `getRepoSearchLineReadStats` (`src/line-read-guidance.ts`) and the fallback in `tool-action-processor.ts`: read-only runs are refused, so nothing reaches them. The dashboard's historical `get-content` tool type stays.
- README and agent docs say agent commands run in Git Bash, found from `git.exe` on PATH.

## Testing

TDD, process-level where practical:

- Helper: exits with the child's code; passes stdin and both output streams; a grandchild left running is killed when the helper exits or is terminated; the process limit refuses the 129th process; bad arguments, and a job with no room to start bash, exit 125 (`CONTAINMENT_FAILED_EXIT_CODE`); committed exe and sources match `build.json`.
- `resolveGitBash`: derives `bin\bash.exe` from `cmd\git.exe`; accepts a quoted PATH entry; throws when git or bash is missing; never returns `System32\bash.exe`.
- `startAgentCommand`: runs a bash command (`echo a && echo b | tr a-z A-Z`), exit code, stdin, env merge, a 32,767-character command runs and a longer one is refused.
- Policy: existing cases rewritten in bash syntax, plus quoting, `$(…)`, backticks, assignments, `&`, reserved words, `/c/` and `/tmp` paths, `> /dev/null` cuts.
- Prompts: no model-facing text contains "PowerShell", "pwsh", or a cmdlet name.
- Preflight: a syntax error and an unknown command are reported against their own check, whatever characters checks contain; valid checks pass.
- Existing process and e2e tests (`tests/process/repo-tools.test.ts`, orchestrator e2e) use bash commands.
