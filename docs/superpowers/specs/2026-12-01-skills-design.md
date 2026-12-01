# Skills — design

Date: 2026-12-01. Mockup: `docs/mockups/skills/index.html`.

## Goal

User-authored prompt skills, managed in the dashboard or by dropping folders on disk, invoked only manually with `/name` in the chat composer. The model never sees a skill list; it sees a skill's content only on the message that invokes it.

## Skill format

- Location: `<getRuntimeRoot()>/skills/<name>/` (normally `~/.siftkit/skills/`). Created on first write or list.
- `SKILL.md` is required: frontmatter, then a markdown body.
  - Frontmatter is delimited by `---` lines and parsed as single-line `key: value` pairs. Values may be wrapped in matching `"` or `'`, which are stripped. Only `name` and `description` are used; other keys are ignored so skills written for other tools still load.
  - A value that is empty, or that uses a YAML block scalar (`>` or `|`), is invalid.
- Other files: any depth inside the folder.
- Validity rules (all must hold):
  - `name` matches `^[a-z0-9]+(-[a-z0-9]+)*$` and equals the folder name.
  - `description` is non-empty and a single line.
  - Every file decodes as UTF-8 and contains no NUL byte.
  - No file has a line that is exactly `</skill>`, because that line closes the invocation block (see Invocation).
  - Total size of all files ≤ 128 KiB, so an expanded message fits the 200,000-character queue limit.
- An invalid skill is listed with its error string and cannot be invoked.

## Discovery

No watcher. The server rescans the folder on every list request and on every invocation. The dashboard fetches the list when the Skills tab opens and when the `/` menu opens.

## Server

New module `src/skills/` (scan, parse, validate, write, delete). Zod schemas, the invocation renderer and the invocation parser live in `packages/contracts/src/skills.ts`, so the server and the dashboard share one format. All types come from `z.infer`.

Routes sit under the dashboard prefix, like the chat routes:

| Route | Request | Response / errors |
|---|---|---|
| `GET /dashboard/skills` | — | `{ root, skills: SkillSummary[] }`: name, description, files (relative path + bytes), `error: string \| null` |
| `GET /dashboard/skills/:name` | — | `SkillDocument`: name, description, body, files `{ path, content }[]` (excluding `SKILL.md`); 404 if missing; 400 if the skill is invalid |
| `POST /dashboard/skills/import` | `{ files: { path, content }[], overwrite: boolean }` | Raw import of what was dropped. Exactly one `SKILL.md` must exist, either at the root or under a single top-level folder, which is then stripped. The server parses the frontmatter. 409 if the name exists and `overwrite` is false; with `overwrite`, it replaces the folder's contents. 400 on validation failure. |
| `PUT /dashboard/skills/:name` | `SkillDocument` | Edit. Writes `SKILL.md` (frontmatter generated from the fields) and the other files, replacing the folder's contents. If `name` differs from `:name`, the folder is renamed. 404 if `:name` is missing; 409 if renaming onto an existing skill; 400 on validation failure. |
| `DELETE /dashboard/skills/:name` | — | Removes the folder; 404 if missing |

File paths must be relative, must resolve inside the skill folder after normalisation, and must not be `SKILL.md` in a `SkillDocument`'s `files`. Any other path is rejected with 400.

## Invocation

The skill is expanded into the message text itself. The journal, queue, replay, recovery and repo runners are unchanged, because they already carry and replay `content`.

- Send requests gain an optional `skill: string` field: `ChatMessageStreamRequestSchema`, `ChatRepoStreamRequestSchema`, `ChatRepoAgentStreamRequestSchema`, `ChatQueueEnqueueRequestSchema` and `OrchestratorStartRequestSchema`.
- On admission (direct send, enqueue, orchestrator start), the server resolves the skill and replaces the typed content with `renderSkillInvocation(skill, typed)`. A missing or invalid skill, or an expanded queue message over the content limit, is rejected with 400, naming the skill and the reason.
- Rendered format: the `SKILL.md` body, then every other file in path order. Each file is labelled with its path and wrapped in a fence one backtick longer than the longest backtick run in the file (at least 3).

  ```
  <skill name="review-diff">
  <SKILL.md body>

  checklist.md
  ````
  <file text>
  ````
  </skill>

  <typed text>
  ```

- `splitSkillInvocation(content)` returns `{ skill: { name, content } | null, text }`. It matches only a leading `<skill name="…">` line, closed by the first line that is exactly `</skill>`. Two places use it:
  - the dashboard transcript, to show the block collapsed;
  - assistant memory, so retrieval (`routes/chat.ts:355`) and ingest (`routes/chat.ts:688`) see only the typed text.
- Because the skill's content is snapshotted into the message, editing or deleting a skill later doesn't change past turns or invalidate their prompt cache.
- Nothing about skills is added to any system prompt.

## Dashboard

- **Rail:** a new `skills` tab between Memory and Settings.
- **Skills tab** (matches the mockup, minus the watcher label and `.zip`):
  - **Drop zone** for `.md` files and folders (folders via `webkitGetAsEntry`).
    - A lone `.md` file is imported as `SKILL.md`, so it needs frontmatter or it's rejected with the parser's message.
    - A folder is imported with its relative paths.
    - A 409 asks before retrying with `overwrite: true`.
  - **New skill** imports a template `SKILL.md`.
  - **List:** filter box; shows name, description, file count and error.
  - **Editor:** name, description and body fields; the other files, each editable in a textarea and removable; Save (`PUT`), Revert and Delete, with an unsaved-changes marker.
  - **Folder panel:** shows `root` and says the folder is rescanned whenever the list opens.
- **Composer:**
  - Typing `/` at the start of the draft or after whitespace opens a menu of valid skills, filtered by the text after the slash. ↑/↓ move, Enter/Tab pick, Esc closes.
  - Picking a skill removes the typed `/query` and sets a single skill chip per session; picking again replaces it; × clears it.
  - The chip is sent as `skill` and cleared on submit.
- **Transcript:** a user message whose content starts with a skill block renders a collapsible "skill · /name" block (closed by default) above the typed text.

## Errors

All failures are explicit, with no silent fallbacks:
- an invalid or unknown skill on invocation is rejected with 400
- invalid uploads are rejected with 400 and the validation messages
- a name clash returns 409
- filesystem errors propagate as 500 with the path

## Testing

- **Contracts:**
  - Render and split round-trip, including empty typed text and files containing backtick runs.
  - Text without a leading block isn't treated as a skill.
- **Server end-to-end** (HTTP against a temp runtime root):
  - A folder written on disk appears in the list, with errors for a bad name, a folder/name mismatch, a binary file, an oversized skill, a `</skill>` line and a block-scalar description.
  - Import creates, returns 409 without `overwrite` and replaces with it.
  - PUT rewrites, renames, returns 409 when renaming onto an existing skill, and returns 404 for a missing skill.
  - Import and PUT both reject path escapes.
  - DELETE removes; a missing skill returns 404.
- **Chat end-to-end** (mock provider):
  - A send with `skill` stores the expanded content on the user message, and the provider prompt contains the block before the typed text.
  - Memory retrieval and ingest get the typed text only.
  - An unknown skill returns 400 and stores no message.
  - An enqueue with `skill` stores the expanded content.
- **Dashboard** (vitest + testing-library):
  - The `/` menu opens only at the start or after whitespace, filters, navigates with the keyboard and picks.
  - The chip is serialised into the request.
  - The transcript renders the skill block.
  - The Skills tab handles list, save, delete and the 409 confirmation.

## Out of scope

- `.zip` import
- automatic or model-initiated skill use
- skill arguments or templating
- per-mode skill restrictions
