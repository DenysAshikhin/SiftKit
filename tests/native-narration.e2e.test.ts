import test from 'node:test';
import assert from 'node:assert/strict';

import { executeRepoSearchRequest } from '../src/repo-search/index.ts';
import type { RepoSearchProgressEvent } from '../src/repo-search/types.ts';
import { CollectingProgressWriter } from './helpers/collecting-progress-writer.ts';
import { withTestEnvAndServer } from './_test-helpers.ts';

const GIT_STATUS_RESULT = { "git operation=\"status\"": { exitCode: 0, stdout: '', stderr: '' } };

test('content alongside a native tool call streams as narration and the run continues to finish', async () => {
  await withTestEnvAndServer(async ({ tempRoot }) => {
    const progressWriter = new CollectingProgressWriter<RepoSearchProgressEvent>();
    const result = await executeRepoSearchRequest({
      presetId: 'repo-search',
      prompt: 'find build scripts',
      repoRoot: tempRoot,
      maxTurns: 2,
      progressWriter,
      mockResponses: [
        { content: 'scanning scripts next', toolCalls: [{ name: 'git', arguments: { operation: 'status' } }] },
        { content: 'Found scripts' },
      ],
      mockCommandResults: GIT_STATUS_RESULT,
    });

    assert.equal(result.scorecard.verdict, 'pass');
    const narration = progressWriter.events.flatMap((event) => event.kind === 'narration' ? [[event.turn, event.narrationText]] : []);
    assert.deepEqual(narration, [[1, 'scanning scripts next'], [2, 'Found scripts']]);
  });
});

test('a tool call the model writes as text reaches the run as a tool, never as streamed markup', async () => {
  await withTestEnvAndServer(async ({ tempRoot }) => {
    const progressWriter = new CollectingProgressWriter<RepoSearchProgressEvent>();
    const result = await executeRepoSearchRequest({
      presetId: 'repo-search',
      prompt: 'find build scripts',
      repoRoot: tempRoot,
      maxTurns: 2,
      progressWriter,
      mockResponses: [
        { content: 'Checking status.\n\n<tool_call>\n<function=git>\n<parameter=operation>\nstatus\n</parameter>\n</function>\n</tool_call>' },
        { content: 'Found scripts' },
      ],
      mockCommandResults: GIT_STATUS_RESULT,
    });

    assert.equal(result.scorecard.verdict, 'pass');
    assert.ok(progressWriter.events.some((event) => event.kind === 'tool_start' && event.command === 'git operation="status"'));
    assert.equal(JSON.stringify(progressWriter.events).includes('<tool_call>'), false);
  });
});
