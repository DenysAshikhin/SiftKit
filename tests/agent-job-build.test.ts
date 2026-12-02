import test from 'node:test';
import assert from 'node:assert/strict';

import { hashFile, hashSources, readBuildRecord } from '../scripts/build-agent-job.ts';
import { AGENT_JOB_HELPER_PATH } from '../src/repo-search/engine/agent-job-helper.ts';

test('the committed agent job helper was built from the current sources and is unchanged since', () => {
  const build = readBuildRecord();
  assert.equal(hashSources(), build.sourceSha256, 'the helper sources changed: run npm run native:build-agent-job');
  assert.equal(hashFile(AGENT_JOB_HELPER_PATH), build.sha256);
});
