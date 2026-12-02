import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildAgentSystemPrompt as buildAgentSystemPromptForTools,
  buildCompactionSummaryInstruction,
  buildTaskInitialUserPrompt,
  buildTaskSystemPrompt as buildTaskSystemPromptForTools,
} from '../src/repo-search/prompts.ts';
import {
  EXPOSED_REPO_TOOL_NAMES,
  INTERACTIVE_REPO_TOOL_NAMES,
} from '../src/planner-protocol/repo-search.ts';
import { APPROVAL_REVIEW_REQUEST_MARKER } from '../src/repo-search/approval-review-policy.ts';
import { AGENT_SHELL } from '../src/repo-search/engine/git-bash.ts';
import { REPO_AGENT_VALIDATION_OUTPUT_LINE_LIMIT } from '../src/repo-search/engine/runtime-profile.ts';
import { DIGEST_TOOLS, UNFILTERED_CHECK_OUTPUT_RULE } from '../src/output-digest/types.ts';
import {
  PresetSystemContextBuilder,
  type PresetSystemContext,
} from '../src/preset-system-context.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { resolveRunSystemPrompt } from '../src/repo-search/run-system-prompt.ts';
import { usableWebSearchConfig } from './helpers/mock-config.ts';

function withTempRepo(fn: (repoRoot: string) => void): void {
  const repoRoot = createManagedTempDir('siftkit-repo-prompt-');
  try {
    fn(repoRoot);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
}

function buildTestContext(
  repoRoot: string,
  includeAgentsMd = false,
  includeRepoFileListing = false,
): PresetSystemContext {
  return new PresetSystemContextBuilder(repoRoot).build({
    includeAgentsMd,
    includeRepoFileListing,
    autoloadFiles: [],
  });
}

function buildTaskSystemPrompt(context: PresetSystemContext): string {
  return buildTaskSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(EXPOSED_REPO_TOOL_NAMES));
}

function buildAgentSystemPrompt(context: PresetSystemContext): string {
  return buildAgentSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(INTERACTIVE_REPO_TOOL_NAMES));
}

const POWERSHELL_TEXT = /PowerShell|pwsh|powershell|cmdlet|Write-Host|Get-Content|Select-String|\$input|-split/u;

const SPARSE_PROGRESS_POLICY =
  'You may include concise progress narration alongside tool calls.';

function countOccurrences(text: string, search: string): number {
  return text.split(search).length - 1;
}

test('system prompt action instructions match the request tool surface', () => {
  const context = buildTestContext(process.cwd());
  const reduced = buildTaskSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(['read']));
  const empty = buildTaskSystemPromptForTools(context, []);

  assert.match(reduced, /Use only the request tools listed above: read/u);
  assert.doesNotMatch(reduced, /Use only the request tools listed above:.*grep/u);
  assert.doesNotMatch(empty, /Use only the request tools listed above|multiple independent tools/u);
});

test('restricted and empty agent prompts preserve the completion review instruction', () => {
  const context = buildTestContext(process.cwd());
  const reduced = buildAgentSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(['read']));
  const empty = buildAgentSystemPromptForTools(context, []);

  for (const prompt of [reduced, empty]) {
    assert.match(prompt, /Before finishing, re-read the original task and any referenced spec or plan/u);
  }
  assert.match(reduced, /Use only the request tools listed above: read/u);
  assert.doesNotMatch(reduced, /Use only the request tools listed above:.*grep/u);
  assert.doesNotMatch(empty, /Use only the request tools listed above|multiple independent tools/u);
});

test('repo prompts render one canonical sparse-progress policy', () => {
  const context = buildTestContext(process.cwd());
  const prompts = [
    { prompt: buildAgentSystemPrompt(context), expectedCount: 1 },
    {
      prompt: buildAgentSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(['read'])),
      expectedCount: 1,
    },
    { prompt: buildAgentSystemPromptForTools(context, []), expectedCount: 0 },
    { prompt: buildTaskSystemPrompt(context), expectedCount: 1 },
  ];

  for (const { prompt, expectedCount } of prompts) {
    assert.equal(countOccurrences(prompt, SPARSE_PROGRESS_POLICY), expectedCount);
    assert.doesNotMatch(prompt, /scanning scripts next|genuine non-terminal status/u);
  }
});

test('base task prompt and initial user message exclude autoload content', () => {
  const context = {
    content: '--- Autoloaded file: docs/policy.md ---\n\npolicy text',
    warnings: [],
    hasAgentsMd: false,
    hasRepoFileListing: false,
    loadedFiles: ['docs/policy.md'],
  } satisfies PresetSystemContext;

  const system = buildTaskSystemPrompt(context);
  const user = buildTaskInitialUserPrompt('locate policy use');

  assert.doesNotMatch(system, /Autoloaded file|policy text/u);
  assert.doesNotMatch(user, /Autoloaded file|policy text/u);
  assert.equal(user, 'Task: locate policy use');
});

test('buildTaskSystemPrompt omits agents.md block when disabled', () => {
  withTempRepo((repoRoot) => {
    fs.writeFileSync(path.join(repoRoot, 'agents.md'), 'repo policy', 'utf8');

    const prompt = buildTaskSystemPrompt(buildTestContext(repoRoot));

    assert.doesNotMatch(prompt, /agents\.md \(project-specific instructions\)/u);
    assert.doesNotMatch(prompt, /repo policy/u);
  });
});

test('buildTaskInitialUserPrompt omits repository file listing when disabled', () => {
  const prompt = buildTaskInitialUserPrompt('Find planner code');

  assert.equal(prompt, 'Task: Find planner code');
});

test('buildTaskInitialUserPrompt never contains the repository file listing', () => {
  assert.equal(buildTaskInitialUserPrompt('Find planner code'), 'Task: Find planner code');
});

test('buildTaskSystemPrompt advertises the native tool surface and no shell commands', () => {
  withTempRepo((repoRoot) => {
    const prompt = buildTaskSystemPrompt(buildTestContext(repoRoot));

    assert.match(prompt, /Use only the request tools listed above: read, grep, find, ls, git/u);
    assert.match(prompt, /multiple independent tools in one response/u);
    assert.match(prompt, /final answer as content without tool calls/u);
    assert.doesNotMatch(prompt, /"action":"tool"|"toolName"|tool_batch/u);
    // `git` is the only tool that still takes a command string.
    assert.doesNotMatch(prompt, POWERSHELL_TEXT);
    assert.doesNotMatch(prompt, /Get-ChildItem/u);
    assert.doesNotMatch(prompt, /\brg\b/u);
    assert.doesNotMatch(prompt, /repo_[a-z_]+/u);
  });
});

test('buildTaskSystemPrompt preserves load-bearing planner rules after compression', () => {
  withTempRepo((repoRoot) => {
    const prompt = buildTaskSystemPrompt(buildTestContext(repoRoot));

    // Header / output contract
    assert.match(prompt, /You are a repo-search planner\./u);
    assert.match(prompt, /multiple independent tools/u);
    assert.match(prompt, /final answer as content without tool calls/u);

    // Anchor-before-read (a method, not a mandated call mix)
    assert.match(prompt, /Anchor with grep before reading/u);
    assert.match(prompt, /batch independent greps in one turn/u);
    assert.match(prompt, /5 keywords/u);
    assert.match(prompt, /500 lines/u);

    // Finish gate: the only enforced rule — one evidence-bearing call is not enough
    assert.match(prompt, /exactly one evidence-bearing successful call/u);
    assert.match(prompt, /corroborating read or a second search/u);
    assert.match(prompt, /no minimum tool-call turn count/iu);
    assert.match(prompt, /anchor/u);
    assert.doesNotMatch(prompt, /Minimum 5 tool-call turns/u);
    assert.doesNotMatch(prompt, /shallow search/u);
    assert.doesNotMatch(prompt, /MUST be grep/u);
    assert.doesNotMatch(prompt, /Token-budget error on a read/u);

    // Output style
    assert.match(prompt, /<=20-line window/u);

    // Tool discipline
    assert.match(prompt, /read-only/u);
    assert.match(prompt, /`git` for history, diff, and blame/u);
    assert.match(prompt, /tiny|small/u); // do-not-tiny-slice rule survives in some form
    assert.match(prompt, /duplicate/iu);

    // Native-arg contract: the non-git tools take structured fields, not shell strings
    assert.match(prompt, /Shell syntax in tool args/u);
    assert.match(prompt, /there is no `command` key on them/u);
  });
});

test('buildTaskSystemPrompt compression keeps prompt under 6000 chars (no agents.md)', () => {
  withTempRepo((repoRoot) => {
    const prompt = buildTaskSystemPrompt(buildTestContext(repoRoot));
    assert.ok(
      prompt.length <= 6000,
      `expected compressed prompt <= 6000 chars, got ${prompt.length}`,
    );
  });
});

test('buildTaskSystemPrompt turn-1 directive searches from the repository root', () => {
  withTempRepo((repoRoot) => {
    const prompt = buildTaskSystemPrompt(buildTestContext(repoRoot));

    // The turn-1 grep recipe must not blind-guess a top-level "src" folder —
    // many repos use apps/runner/src, packages/*/src, etc. The model should
    // search from the repo root with no path so the ignore policy filters noise.
    assert.doesNotMatch(prompt, /"k1\|k2\|k3\|k4\|k5"[^\n]*\bsrc\b/u);

    // The 5-keyword turn-1 rule itself must survive.
    assert.match(prompt, /Turn 1: pick 5 keywords/u);
    assert.match(prompt, /k1\|k2\|k3\|k4\|k5/u);
  });
});

test('buildTaskSystemPrompt leaves native tool schemas to the request', () => {
  withTempRepo((repoRoot) => {
    const prompt = buildTaskSystemPrompt(buildTestContext(repoRoot));

    assert.doesNotMatch(prompt, /"action":"tool"|"toolName"|"args":/u);
    assert.match(prompt, /\bdir\/foo\.ts:45-60\b/u);
  });
});

// F14 (A10): prompt-text guidance assertions extracted from runTaskLoop loop cases.
test('buildTaskSystemPrompt includes anti-loop and larger single-file read guidance', () => {
  withTempRepo((repoRoot) => {
    const prompt = buildTaskSystemPrompt(buildTestContext(repoRoot));
    assert.match(prompt, /Anchor-before-read/u);
    assert.match(prompt, /grep.*anchor|anchor.*grep/iu);
    assert.match(prompt, /`read`/u);
    assert.match(prompt, /one large window per anchor|larger window/u);
    assert.match(prompt, /never tiny|tiny-slice/u);
    assert.match(prompt, /strengthen the anchor/u);
  });
});

test('buildTaskSystemPrompt instructs larger reads and anchor-first flow without envelope examples', () => {
  withTempRepo((repoRoot) => {
    const prompt = buildTaskSystemPrompt(buildTestContext(repoRoot));
    assert.match(prompt, /Turn 1: pick 5 keywords/u);
    assert.match(prompt, /one large window per anchor/u);
    assert.doesNotMatch(prompt, /"action":"tool"|"toolName"/u);
    assert.match(prompt, /tiny-slice/u);
  });
});

test('buildTaskSystemPrompt states ignored paths are auto-filtered by runtime policy', () => {
  withTempRepo((repoRoot) => {
    const prompt = buildTaskSystemPrompt(buildTestContext(repoRoot));
    assert.match(prompt, /Ignored paths \(node_modules, dist, \.git, …\) are excluded from grep\/find\/ls automatically\./u);
  });
});

test('buildAgentSystemPrompt has persona, full tool list, edit-first guideline, and no search-discipline lines', () => {
  const prompt = buildAgentSystemPrompt(buildTestContext(process.cwd(), false, true));
  assert.match(prompt, /repository coding agent/iu);
  for (const tool of ['read', 'grep', 'find', 'ls', 'git', 'web_search', 'web_fetch', 'write', 'edit', 'run']) {
    assert.ok(prompt.includes(tool), `expected tool ${tool} in prompt`);
  }
  assert.match(prompt, /final answer as content without tool calls/u);
  assert.match(prompt, /Prefer `edit`/u);
  // Must NOT carry the read-only search-discipline persona.
  assert.doesNotMatch(prompt, /repo-search planner/u);
  assert.doesNotMatch(prompt, /anchor-bullets/u);
  assert.doesNotMatch(prompt, /Minimum 5 tool-call turns/u);
});

test('buildAgentSystemPrompt says find and ls report line counts', () => {
  const prompt = buildAgentSystemPrompt(buildTestContext(process.cwd(), false, true));

  assert.ok(prompt.includes('- find: locate files by glob, each with its line count.'));
  assert.ok(prompt.includes('- ls: list a directory one level deep, with each file\'s line count.'));
});

test('buildAgentSystemPrompt keeps the agent out of node_modules unless the task asks', () => {
  const prompt = buildAgentSystemPrompt(buildTestContext(process.cwd(), false, true));

  assert.ok(prompt.includes('- Do not read, search, or edit anything under node_modules, including through `run`, unless the task explicitly asks for it.'));
  assert.doesNotMatch(prompt, /`dashboard\/node_modules`/u);
});

test('buildAgentSystemPrompt excludes the approval-review policy', () => {
  const prompt = buildAgentSystemPrompt(buildTestContext(process.cwd(), false, true));

  assert.doesNotMatch(prompt, /Approval review policy/u);
  assert.equal(prompt.includes(APPROVAL_REVIEW_REQUEST_MARKER), false);
  assert.doesNotMatch(prompt, /"verdict":"approve"\|"deny"\|"unsure"/u);
});

test('buildTaskSystemPrompt excludes repo-agent approval-review policy', () => {
  const prompt = buildTaskSystemPrompt(buildTestContext(process.cwd(), false, true));

  assert.doesNotMatch(prompt, /Approval review policy/u);
  assert.equal(prompt.includes(APPROVAL_REVIEW_REQUEST_MARKER), false);
});

test('buildAgentSystemPrompt tells the run tool it is bash with tail-truncated output', () => {
  const prompt = buildAgentSystemPrompt(buildTestContext(process.cwd(), false, true));
  assert.match(prompt, /execute a bash command/u);
  assert.match(prompt, /File reading and searching go through the read, grep, find, and ls tools/u, 'reading and searching are steered to the structured tools');
  assert.match(prompt, /a `run` call whose every command only reads is rejected\./u, 'the prompt states the read-only rule as enforced');
  assert.match(prompt, /Long output reaches you as its tail/u, 'must say long output is truncated to the tail');
  assert.equal(prompt.match(/truncated to its tail|reaches you as its tail/gu)?.length, 1, 'the tail is stated once');
  assert.ok(prompt.includes(`(${DIGEST_TOOLS.join(', ')})`), 'the digest tools are listed from the parsers');
});

test('buildAgentSystemPrompt says recognised test output leads with a digest, and never steers to trimming or filtering it', () => {
  const prompt = buildAgentSystemPrompt(buildTestContext(process.cwd(), false, true));
  // A digest of output dropped mid-stream covers only what was kept, so the prompt never promises the whole output.
  assert.match(prompt, /starts with a digest of the output: each tool's verdict, then every failure with its file:line and message/u);
  assert.doesNotMatch(prompt, /whole output/u);
  assert.equal(prompt.includes(UNFILTERED_CHECK_OUTPUT_RULE), false, 'the unfiltered-output rule is stated once, in the run tool');
});

test('no prompt variant or tool description mentions PowerShell or teaches the shell', () => {
  const context = buildTestContext(process.cwd(), false, true);
  const prompts = {
    agent: buildAgentSystemPrompt(context),
    task: buildTaskSystemPrompt(context),
    restrictedAgentWithRun: buildAgentSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(['read', 'run'])),
    restrictedAgentWithoutRun: buildAgentSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(['read'])),
    restrictedPlannerWithRun: buildTaskSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(['read', 'grep', 'run'])),
    toolDescriptions: resolveRepoSearchPlannerToolDefinitions([...INTERACTIVE_REPO_TOOL_NAMES, 'job'])
      .map((definition) => definition.function.description).join('\n'),
  };
  for (const [name, prompt] of Object.entries(prompts)) assert.doesNotMatch(prompt, POWERSHELL_TEXT, name);
  assert.doesNotMatch(prompts.agent, /UTF-8|CRLF|Unix \(tail\/head\/grep\)/u);
});

// A backslash inside a JSON string is an escape, so `dashboard\node_modules` arrives as a real
// newline plus `ode_modules`. Inside a run command that is indistinguishable from an intended
// statement separator and cannot be repaired, so the prompt has to prevent it. Native executables
// may still require backslashes, which must be escaped in the JSON string rather than forbidden.
test('buildAgentSystemPrompt gives safe forward-slash and escaped-backslash path guidance', () => {
  const prompt = buildAgentSystemPrompt(buildTestContext(process.cwd(), false, true));

  assert.match(prompt, /prefer forward slashes for paths/iu);
  assert.match(prompt, /including inside `run` commands/iu);
  assert.match(prompt, /native executable requires backslashes/iu);
  assert.match(prompt, /JSON-escape each one as `\\\\`/u);
  assert.match(prompt, /unescaped backslash in JSON.*corrupt the argument/iu);
});

test('buildAgentSystemPrompt documents automatic validation trimming and full output mode', () => {
  const prompt = buildAgentSystemPrompt(buildTestContext(process.cwd(), false, true));

  assert.match(
    prompt,
    new RegExp(`final ${REPO_AGENT_VALIDATION_OUTPUT_LINE_LIMIT} lines`, 'u'),
  );
  assert.match(prompt, /test, build, lint, and typecheck/u);
  assert.match(prompt, /outputMode.*"full"/u);
  assert.match(prompt, /raw log streams.*untrimmed text.*required/u);
  assert.match(prompt, /repeat the identical run.*immediately/u);
});

test('buildAgentSystemPrompt requires a completion review against the task and referenced plans', () => {
  const prompt = buildAgentSystemPrompt(buildTestContext(process.cwd(), false, true));

  assert.match(prompt, /Before finishing/u);
  assert.match(prompt, /re-read the original task/u);
  assert.match(prompt, /referenced spec or plan/u);
  assert.match(prompt, /every requirement/u);
  assert.match(prompt, /verify nothing was missed/u);
});

test('buildAgentSystemPrompt uses context metadata without injecting context content', () => {
  const dir = createManagedTempDir('siftkit-agent-prompt-');
  try {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'PROJECT RULE: use tabs.');
    const prompt = buildAgentSystemPrompt(buildTestContext(dir, true, true));
    assert.match(prompt, /repository file listing is provided/u);
    assert.doesNotMatch(prompt, /PROJECT RULE: use tabs\./u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildCompactionSummaryInstruction requests the complete resumable summary without embedding history', () => {
  const instruction = buildCompactionSummaryInstruction();

  assert.match(instruction, /Task and goal/u);
  assert.match(instruction, /Current state/u);
  assert.match(instruction, /Key findings/u);
  assert.match(instruction, /Decisions made/u);
  assert.match(instruction, /Tool results that still matter/u);
  assert.match(instruction, /In-flight work/u);
  assert.match(instruction, /7\. Checks — each test, typecheck and lint command run, its latest result \(passed or failed, with counts\), and whether a file was edited after it ran/u);
  assert.doesNotMatch(instruction, /BEGIN CONVERSATION TO COMPACT/u);
});

test('buildCompactionSummaryInstruction preserves system instructions outside the replaced history', () => {
  const instruction = buildCompactionSummaryInstruction();

  assert.match(
    instruction,
    /The system instructions above remain active after compaction and must not be repeated in the summary\./u,
  );
  assert.match(
    instruction,
    /Only the completed conversation history above will be replaced by what you write\./u,
  );
  assert.doesNotMatch(instruction, /Nothing else survives\./u);
});

test('restricted agent prompt carries the run rules only when run is offered', () => {
  const context = buildTestContext(process.cwd(), false, true);
  const withRun = buildAgentSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(['read', 'run']));
  assert.match(withRun, /a `run` call whose every command only reads is rejected\./u);
  assert.ok(withRun.includes(`(${DIGEST_TOOLS.join(', ')}) also starts with a digest of the output`), withRun);
  const withoutRun = buildAgentSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(['read']));
  assert.doesNotMatch(withoutRun, /only reads is rejected|starts with a digest/u);
});

test('restricted repo-search planner prompt prefers structured tools over run', () => {
  const context = buildTestContext(process.cwd(), false, true);
  const prompt = buildTaskSystemPromptForTools(context, resolveRepoSearchPlannerToolDefinitions(['read', 'grep', 'run']));

  assert.match(prompt, /Prefer the structured repository tools over `run` for repository discovery/u);
  assert.match(prompt, /use `grep` for content search, `find` for filenames, `ls` for directory structure, `read` for anchored file content, and `git` for history, diff, and blame/u);
  assert.match(prompt, /Do not use `run` for these operations when the corresponding structured tool is available/u);
  assert.match(prompt, /do not run `git` subcommands through `run`/iu);
  assert.match(prompt, /Use `run` only for validation or operations that the structured tools cannot express/u);
});

test('run tool description names bash and steers long-running commands to background', () => {
  const definition = resolveRepoSearchPlannerToolDefinitions(['run']).find((item) => item.function.name === 'run');
  assert.ok(definition, 'the run tool must resolve');
  // The shell is named from the constant the spawn's shell module owns, so the prompt cannot drift from it.
  assert.equal(AGENT_SHELL, 'bash');
  assert.ok(definition.function.description.startsWith(`Execute a ${AGENT_SHELL} command in the repository root; returns stdout and stderr. `),
    definition.function.description);
  assert.ok(definition.function.description.endsWith(UNFILTERED_CHECK_OUTPUT_RULE), definition.function.description);
  assert.match(definition.function.description, /background: true/u, 'long-running commands are steered to background: true');
});

test('web chat tools ride on top of the full agent surface without restricting the prompt', () => {
  withTempRepo((repoRoot) => {
    const base = { promptPrefix: '', systemContext: buildTestContext(repoRoot), allowedTools: [...INTERACTIVE_REPO_TOOL_NAMES],
      webSearch: usableWebSearchConfig(), webToolsEnabled: true, visionEnabled: false, backgroundJobs: false, promptKind: 'repo-agent' as const };
    const web = resolveRunSystemPrompt({ ...base, webChatTools: true, orchestratorTools: false });
    const cli = resolveRunSystemPrompt({ ...base, webChatTools: false, orchestratorTools: false });
    assert.deepEqual(web.toolDefinitions.map((tool) => tool.function.name).slice(-2), ['ask_user', 'show_image']);
    assert.equal(cli.toolDefinitions.some((tool) => tool.function.name === 'ask_user'), false);
    assert.match(web.systemPrompt, /You are an expert coding assistant/u);
    assert.match(web.systemPrompt, /- show_image: /u);
  });
});

test('every web run kind gets the web chat tools and one shared guidance block; other runs get neither', () => {
  withTempRepo((repoRoot) => {
    const base = { promptPrefix: '', systemContext: buildTestContext(repoRoot), webSearch: usableWebSearchConfig(), webToolsEnabled: false, visionEnabled: false, backgroundJobs: false };
    const kinds = [
      { ...base, promptKind: 'repo-agent' as const, allowedTools: [...INTERACTIVE_REPO_TOOL_NAMES] },
      { ...base, promptKind: 'planner' as const, allowedTools: ['read', 'grep'] },
      { ...base, promptKind: 'chat' as const, chatSystemPrompt: 'plain chat', allowedTools: [] },
    ];
    for (const request of kinds) {
      const web = resolveRunSystemPrompt({ ...request, webChatTools: true, orchestratorTools: false });
      assert.deepEqual(web.toolDefinitions.map((tool) => tool.function.name).slice(-2), ['ask_user', 'show_image'], request.promptKind);
      assert.equal(web.systemPrompt.split('Web chat tools:').length, 2, request.promptKind);
      assert.match(web.systemPrompt, /- ask_user: .*only when you cannot proceed/u);
      assert.match(web.systemPrompt, /- show_image: .*not added to your context/u);
      const cli = resolveRunSystemPrompt({ ...request, webChatTools: false, orchestratorTools: false });
      assert.doesNotMatch(cli.systemPrompt, /Web chat tools:|ask_user|show_image/u, request.promptKind);
    }
  });
});

test('only a run that owns background jobs is offered job and told how to use it, and keeps the full agent prompt', () => {
  const resolve = (backgroundJobs: boolean, allowedTools: readonly string[]) => resolveRunSystemPrompt({
    promptKind: 'repo-agent', allowedTools, promptPrefix: '', systemContext: buildTestContext(process.cwd()), webSearch: usableWebSearchConfig(),
    webToolsEnabled: false, visionEnabled: false, webChatTools: false, backgroundJobs, orchestratorTools: false,
  });
  const names = (tools: ReturnType<typeof resolve>['toolDefinitions']): string[] => tools.map((tool) => tool.function.name);
  const withJobs = resolve(true, INTERACTIVE_REPO_TOOL_NAMES);
  const without = resolve(false, INTERACTIVE_REPO_TOOL_NAMES);
  assert.ok(names(withJobs.toolDefinitions).includes('job'));
  assert.match(withJobs.systemPrompt, /Background commands: start a command that takes minutes with `run`/u);
  assert.match(withJobs.systemPrompt, /Run independent checks together: lint, typecheck and small targeted tests can overlap/u);
  assert.match(withJobs.systemPrompt, /Run only one full test suite at a time\./u);
  const missing = without.systemPrompt.split('\n').filter((line) => !withJobs.systemPrompt.includes(line.replace(/run\.$/u, 'run, job.')));
  assert.deepEqual(missing, [], 'job adds guidance and takes nothing away');
  assert.equal(names(without.toolDefinitions).includes('job'), false);
  assert.doesNotMatch(without.systemPrompt, /Background commands/u);
  assert.equal(names(resolve(true, ['read', 'grep']).toolDefinitions).includes('job'), false, 'job needs run');
  assert.match(buildAgentSystemPrompt(buildTestContext(process.cwd())), /Everything a command leaves running is killed when the command ends/u);
});
