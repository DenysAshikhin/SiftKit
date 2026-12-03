import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChatProjectionDelivery } from '@siftkit/contracts';

import {
  ChatClientHttpError,
  SessionClient,
  modeForSession,
  streamPathForMode,
} from '../src/cli/interactive/session-client.ts';
import { repoAgentFinishResponses } from './helpers/repo-agent-mock-responses.ts';
import { ScriptedEngineService } from './helpers/scripted-engine-service.ts';
import { writeSkill } from './helpers/skill-fixtures.ts';
import { startHarness } from './helpers/streamed-op-harness.ts';

test('session client creates, streams, renames and deletes a repo-agent session', async (t) => {
  const engineService = new ScriptedEngineService();
  engineService.children.push(repoAgentFinishResponses('agent done'));
  const harness = await startHarness('siftkit-interactive-client-', t, { engineService });
  const tmpRepo = process.cwd();
  const client = new SessionClient(harness.baseUrl);

  const created = await client.createSession(tmpRepo, 'agent');
  const sessionId = created.session.id;
  assert.equal(created.session.planRepoRoot, tmpRepo);
  assert.equal(created.session.presetId, 'repo-agent');
  assert.ok((await client.listSessions()).some((session) => session.id === sessionId));
  assert.equal(modeForSession(created.session), 'agent');
  assert.equal(modeForSession({ presetId: 'custom-x', mode: 'repo-search' }), 'search');
  assert.ok((await client.listModelPresets()).length > 0);
  writeSkill('review', 'Review the diff.');
  assert.deepEqual((await client.listSkills()).map((skill) => [skill.name, skill.description, skill.error]), [['review', 'Review the diff.', null]]);
  const status = await client.readStatus();
  assert.deepEqual(status.activeRuns, []);
  assert.equal(status.inference, null, 'the harness runs without an inference coordinator');

  const deliveries: ChatProjectionDelivery[] = [];
  const run = client.send(sessionId, { mode: 'agent', approval: 'off', content: 'do it', repoRoot: tmpRepo }, new AbortController().signal);
  for await (const delivery of run) {
    assert.match(client.activeOperationId ?? '', /^[0-9a-f-]{36}$/u);
    // Stop needs the client lease key, never the server-minted journal id.
    if (delivery.kind === 'view' && delivery.snapshot.controlOperationId !== null) {
      assert.equal(client.activeOperationId, delivery.snapshot.controlOperationId);
    }
    deliveries.push(delivery);
  }
  assert.equal(client.activeOperationId, null);
  assert.equal(deliveries.at(-1)?.kind, 'terminal');
  const lastView = deliveries.at(-2);
  if (lastView?.kind !== 'view') assert.fail('Expected the last view before the terminal delivery.');
  assert.ok(lastView.snapshot.messages.some((message) => message.kind === 'assistant_answer' && message.content === 'agent done'));

  const persisted = await client.getSession(sessionId);
  assert.ok(persisted.session.messages.some((message) => message.role === 'assistant' && message.content === 'agent done'));

  const renamed = await client.updateSession(sessionId, { title: 'Renamed' });
  assert.equal(renamed.session.title, 'Renamed');

  await client.deleteSession(sessionId);
  assert.ok(!(await client.listSessions()).some((session) => session.id === sessionId));

  await assert.rejects(client.getSession('missing'), (error) => error instanceof ChatClientHttpError && error.status === 404);
});

test('streamPathForMode routes every interactive mode to its stream endpoint', () => {
  const cases = [
    ['agent', 'repo-agent/stream'],
    ['chat', 'messages/stream'],
    ['plan', 'plan/stream'],
    ['search', 'repo-search/stream'],
  ] as const;
  for (const [mode, path] of cases) {
    assert.equal(streamPathForMode(mode), path);
  }
});
