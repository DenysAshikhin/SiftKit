import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRepeatedToolCallSummary,
  buildGitPromptToolResult,
  buildPromptToolResult,
  buildRunPromptToolResult,
  buildToolReplayFingerprint,
  classifyToolOutputNovelty,
  evaluateFinishAttempt,
  fingerprintGitToolCall,
  fingerprintToolCall,
} from '../src/tool-loop-governor.ts';

test('fingerprintGitToolCall canonicalizes typed Git arguments', () => {
  const first = fingerprintGitToolCall({ operation: 'log', limit: 5, path: 'src' });
  const second = fingerprintGitToolCall({ path: 'src', limit: 5, operation: 'log' });

  assert.equal(first, second);
});

test('Git governor paths fail loudly when typed arguments were lost', () => {
  assert.throws(
    () => fingerprintToolCall({ toolName: 'git', args: { command: 'git status' } }),
    /operation|invalid/iu,
  );
  assert.throws(
    () => buildPromptToolResult({
      toolName: 'git', args: { command: 'git status' }, output: '',
    }),
    /operation|invalid/iu,
  );
});

test('fingerprintToolCall normalizes planner json_filter filter ordering', () => {
  const first = fingerprintToolCall({
    toolName: 'json_filter',
    args: {
      filters: [
        { path: 'from.worldX', op: 'gte', value: 3200 },
        { path: 'from.worldX', op: 'lte', value: 3215 },
      ],
      select: ['id', 'label'],
      limit: 20,
    },
  });
  const second = fingerprintToolCall({
    toolName: 'json_filter',
    args: {
      filters: [
        { path: 'from.worldX', op: 'lte', value: 3215 },
        { path: 'from.worldX', op: 'gte', value: 3200 },
      ],
      select: ['id', 'label'],
      limit: 5,
    },
  });

  assert.equal(first, second);
});

test('evaluateFinishAttempt allows corroborated repo-search evidence before five tool calls', () => {
  const evaluation = evaluateFinishAttempt({
    loopKind: 'repo-search',
    finalOutput: 'apps/runner/src/server.ts:203 and apps/runner/.env.example:2',
    successfulToolCalls: [
      {
        toolName: 'git',
        promptResultText: 'apps/runner/src/server.ts:203: const port = options.port ?? Number(process.env.RUNNER_PORT ?? "4319");',
      },
      {
        toolName: 'git',
        promptResultText: '203: const port = options.port ?? Number(process.env.RUNNER_PORT ?? "4319");',
      },
    ],
  });

  assert.equal(evaluation.allowed, true);
  assert.equal(evaluation.warning, null);
});

test('evaluateFinishAttempt rejects repo-search finish without corroborating evidence', () => {
  const evaluation = evaluateFinishAttempt({
    loopKind: 'repo-search',
    finalOutput: 'apps/runner/src/server.ts:203',
    successfulToolCalls: [
      {
        toolName: 'git',
        promptResultText: 'apps/runner/src/server.ts:203: const port = options.port ?? Number(process.env.RUNNER_PORT ?? "4319");',
      },
    ],
  });

  assert.equal(evaluation.allowed, false);
  assert.match(String(evaluation.warning || ''), /Need one corroborating read or second supporting search/u);
});

test('evaluateFinishAttempt allows a finish whose output cites no file:line anchors', () => {
  const evaluation = evaluateFinishAttempt({
    loopKind: 'repo-search',
    finalOutput: 'The build passes and no change is required.',
    successfulToolCalls: [
      {
        toolName: 'read',
        promptResultText: 'src/foo.ts:42 export const x = 1;',
      },
    ],
  });

  assert.equal(evaluation.allowed, true);
  assert.equal(evaluation.warning, null);
});

test('evaluateFinishAttempt allows an anchored finish with no evidence-bearing calls; the dead rejection text is gone', () => {
  const evaluation = evaluateFinishAttempt({
    loopKind: 'repo-search',
    finalOutput: 'apps/runner/src/server.ts:203',
    successfulToolCalls: [],
  });

  assert.equal(evaluation.allowed, true);
  assert.equal(evaluation.warning, null);
  assert.doesNotMatch(String(evaluation.warning ?? ''), /No repository evidence yet/u);
});

test('buildPromptToolResult keeps non-zero exit code but strips exit_code=0', () => {
  const okResult = buildPromptToolResult({
    toolName: 'find_text',
    output: 'hitCount=0',
  });
  const errorResult = buildGitPromptToolResult({
    args: { operation: 'status' },
    exitCode: 1,
    output: 'pattern not found',
  });

  assert.equal(okResult, 'hitCount=0');
  assert.match(errorResult, /^exit_code=1/mu);
});

test('buildPromptToolResult preserves headed grep whitespace', () => {
  const output = '\nalpha.ts\n1:match\n\n2:next\n\n beta.ts \n1:other\n\n';

  assert.equal(buildPromptToolResult({ toolName: 'grep', output }), output);
});

test('a run result shows a failing exit code and says what an empty result means', () => {
  assert.equal(buildRunPromptToolResult({ exitCode: 0, output: 'ok\n' }), 'ok');
  assert.equal(buildRunPromptToolResult({ exitCode: 2, output: 'boom\r\n' }), 'exit_code=2\nboom');
  assert.equal(buildRunPromptToolResult({ exitCode: 0, output: ' \n' }), 'exit_code=0 (no output: the command succeeded silently)');
  assert.equal(
    buildRunPromptToolResult({ exitCode: 1, output: '' }),
    'exit_code=1 (no output: usually a missing path, or an error hidden by -ErrorAction SilentlyContinue or 2>$null)',
  );
  assert.throws(() => buildPromptToolResult({ toolName: 'run', output: 'ok' }), /use buildRunPromptToolResult/u);
});

test('buildPromptToolResult strips http_client stderr logs from repo-search output', () => {
  const promptResult = buildGitPromptToolResult({
    args: { operation: 'status' },
    exitCode: 0,
    output: [
      'PASS: command exit code was 0 and the captured output contains no obvious error',
      '2026-05-05 21:38:42 http_client enqueue_intent task=summary method=POST path=/summary body_chars=123',
      'Daemon will be stopped at the end of the build',
      '2026-05-05 21:38:42 http_client response_done task=summary method=POST path=/summary status=200 elapsed_ms=25',
    ].join('\n'),
  });

  assert.equal(
    promptResult,
    [
      'PASS: command exit code was 0 and the captured output contains no obvious error',
      'Daemon will be stopped at the end of the build',
    ].join('\n'),
  );
});

test('buildToolReplayFingerprint normalizes equivalent replay text', () => {
  const first = buildToolReplayFingerprint({
    toolName: 'read',
    promptResultText: 'src\\app.ts:10: hello world',
  });
  const second = buildToolReplayFingerprint({
    toolName: 'read',
    promptResultText: 'src/app.ts:10:   hello   world',
  });

  assert.equal(first, second);
});

test('buildRepeatedToolCallSummary renders expected repeat text', () => {
  assert.equal(buildRepeatedToolCallSummary('git', 2), 'duplicate command requested x2. Issue a different/unique tool call');
  assert.equal(buildRepeatedToolCallSummary('read_lines', 3), 'duplicate command requested x3. Issue a different/unique tool call');
});

test('classifyToolOutputNovelty detects repeated evidence with no new anchors', () => {
  const novelty = classifyToolOutputNovelty({
    baseOutput: 'apps/runner/src\\server.ts:203:  const port = options.port ?? Number(process.env.RUNNER_PORT ?? "4319");',
    promptResultText: 'apps/runner/src\\server.ts:203:  const port = options.port ?? Number(process.env.RUNNER_PORT ?? "4319");',
    recentEvidenceKeys: new Set([
      'apps/runner/src/server.ts:203: const port = options.port ?? Number(process.env.RUNNER_PORT ?? "4319");',
    ]),
  });

  assert.equal(novelty.hasNewEvidence, false);
  assert.equal(novelty.evidenceKeys.length, 1);
});

test('classifyToolOutputNovelty treats an empty tool output as no new evidence', () => {
  const novelty = classifyToolOutputNovelty({
    baseOutput: '',
    promptResultText: 'exit_code=0',
    recentEvidenceKeys: new Set<string>(),
  });
  assert.deepEqual(novelty.evidenceKeys, []);
  assert.equal(novelty.hasNewEvidence, false);
});

test('classifyToolOutputNovelty defers to the evidence keys when output is present', () => {
  const recentEvidenceKeys = new Set<string>();
  const first = classifyToolOutputNovelty({
    baseOutput: 'src/a.ts:2:alpha',
    promptResultText: 'exit_code=0\nsrc/a.ts:2:alpha',
    recentEvidenceKeys,
  });
  assert.equal(first.hasNewEvidence, true);
  for (const key of first.evidenceKeys) {
    recentEvidenceKeys.add(key);
  }
  const repeat = classifyToolOutputNovelty({
    baseOutput: 'src/a.ts:2:alpha',
    promptResultText: 'exit_code=0\nsrc/a.ts:2:alpha',
    recentEvidenceKeys,
  });
  assert.equal(repeat.hasNewEvidence, false);
});

test('buildPromptToolResult preserves blank lines for git show file content', () => {
  const fileContent = [
    "import { z } from 'zod';",
    '',
    'export const schema = z.object({',
    '  port: z.number(),',
    '});',
    '',
    'export type Config = z.infer<typeof schema>;',
  ].join('\n');
  const promptResult = buildGitPromptToolResult({
    args: { operation: 'show', ref: 'HEAD', path: 'src/config.ts' },
    exitCode: 0,
    output: fileContent,
  });

  assert.equal(promptResult, fileContent);
});

test('buildPromptToolResult still strips blank lines from git log output', () => {
  const promptResult = buildGitPromptToolResult({
    args: { operation: 'log', limit: 3 },
    exitCode: 0,
    output: 'commit abc123\n\n    fix the thing\n\ncommit def456',
  });

  assert.equal(promptResult, 'commit abc123\n    fix the thing\ncommit def456');
});

test('buildPromptToolResult keeps the filtered error shape for a failed git show', () => {
  const promptResult = buildGitPromptToolResult({
    args: { operation: 'show', ref: 'HEAD', path: 'missing.ts' },
    exitCode: 128,
    output: "\nfatal: path 'missing.ts' does not exist in 'HEAD'",
  });

  assert.equal(promptResult, "exit_code=128\nfatal: path 'missing.ts' does not exist in 'HEAD'");
});

test('buildPromptToolResult does not strip an exit_code=0 line that is real file content', () => {
  const promptResult = buildGitPromptToolResult({
    args: { operation: 'show', ref: 'HEAD', path: 'scripts/expected-output.txt' },
    exitCode: 0,
    output: 'exit_code=0\nreal first line',
  });

  assert.equal(promptResult, 'exit_code=0\nreal first line');
});

test('buildPromptToolResult preserves blank lines when a content-bearing command fails', () => {
  const promptResult = buildGitPromptToolResult({
    args: { operation: 'show', ref: 'HEAD', path: 'src/config.ts' },
    exitCode: 128,
    output: 'alpha\n\nbeta',
  });

  assert.equal(promptResult, 'exit_code=128\nalpha\n\nbeta');
});

test('buildPromptToolResult preserves blank context lines in git diff output', () => {
  const diff = [
    'diff --git a/util/memory.py b/util/memory.py',
    'index 25f6208..5479d59 100644',
    '--- a/util/memory.py',
    '+++ b/util/memory.py',
    '@@ -30,5 +30,6 @@ def set_memory_fraction_reserve(',
    '     touch_device(device)',
    ' ',
    '-    fraction = (free - reserve) / total',
    '+    fraction = (free - reserve - already_reserved) / total',
    ' ',
    '     return fraction',
  ].join('\n');
  const promptResult = buildGitPromptToolResult({
    args: { operation: 'diff', base: 'origin/dev', target: 'siftkit', path: 'util/memory.py' },
    exitCode: 0,
    output: diff,
  });

  assert.equal(promptResult, diff);
});

test('buildPromptToolResult preserves diff hunks inside git log -p output', () => {
  const output = [
    'commit abc123',
    '',
    '    fix the thing',
    '',
    'diff --git a/a.py b/a.py',
    '@@ -1,4 +1,4 @@',
    ' import os',
    ' ',
    '-x = 1',
    '+x = 2',
  ].join('\n');
  const promptResult = buildGitPromptToolResult({
    args: { operation: 'log', limit: 1, patches: true, path: 'a.py' },
    exitCode: 0,
    output,
  });

  assert.equal(promptResult, output);
});

test('buildGitPromptToolResult reports an explicit no-output result for an empty successful command', () => {
  const promptResult = buildGitPromptToolResult({
    args: { operation: 'log', ref: 'origin/dev' },
    exitCode: 0,
    output: '',
  });

  assert.equal(promptResult, 'exit_code=0 (no output)');
});

test('classifyToolOutputNovelty treats the no-output marker as carrying no evidence', () => {
  const novelty = classifyToolOutputNovelty({
    baseOutput: '\n\n',
    promptResultText: 'exit_code=0 (no output)',
    recentEvidenceKeys: new Set<string>(),
  });

  assert.deepEqual(novelty.evidenceKeys, []);
  assert.equal(novelty.hasNewEvidence, false);
  for (const exitCode of [0, 1]) {
    const runNovelty = classifyToolOutputNovelty({
      baseOutput: '',
      promptResultText: buildRunPromptToolResult({ exitCode, output: '' }),
      recentEvidenceKeys: new Set<string>(),
    });
    assert.deepEqual(runNovelty.evidenceKeys, [], `exit ${String(exitCode)}`);
  }
});
