import { mockWebGatewayForTests } from './helpers/mock-web-gateway.ts';

mockWebGatewayForTests();
import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChatProjectionDelivery } from '@siftkit/contracts';

import { getActiveModelPreset } from '../src/config/getters.ts';
import type { RepoSearchExecutionRequest, RepoSearchExecutionResult } from '../src/repo-search/types.ts';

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

/** Records the reasoning effort each engine request was built with. */
class EffortRecordingEngineService extends ScriptedEngineService {
  readonly efforts: string[] = [];

  override async executeRepoSearch(request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    if (request.config === undefined) throw new Error('The engine request carries no config.');
    this.efforts.push(getActiveModelPreset(request.config).ReasoningEffort);
    return await super.executeRepoSearch(request);
  }
}

test('session client creates, streams, renames and deletes a repo-agent session', async (t) => {
  const engineService = new EffortRecordingEngineService();
  engineService.children.push(repoAgentFinishResponses('agent done'));
  const harness = await startHarness('siftkit-interactive-client-', t, { engineService });
  const tmpRepo = process.cwd();
  const client = new SessionClient(harness.baseUrl);

  const created = await client.createSession(tmpRepo, 'agent', 'xhigh');
  const sessionId = created.session.id;
  assert.equal(created.session.planRepoRoot, tmpRepo);
  assert.equal(created.session.presetId, 'repo-agent');
  assert.equal(created.session.reasoningEffortOverride, 'xhigh', 'the session starts at the level it was created with');
  assert.equal(created.session.reasoningEffort, 'xhigh');
  assert.equal((await client.updateSession(created.session.id, { reasoningEffortOverride: 'low' })).session.reasoningEffort, 'low');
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
  assert.ok(engineService.efforts.length > 0 && engineService.efforts.every((effort) => effort === 'low'), 'the agent run asks the model for the session level');
  assert.equal(deliveries.at(-1)?.kind, 'terminal');
  const lastView = deliveries.at(-2);
  if (lastView?.kind !== 'view') assert.fail('Expected the last view before the terminal delivery.');
  assert.ok(lastView.snapshot.messages.some((message) => message.kind === 'assistant_answer' && message.content === 'agent done'));

  const persisted = await client.getSession(sessionId);
  assert.ok(persisted.session.messages.some((message) => message.role === 'assistant' && message.content === 'agent done'));

  const renamed = await client.updateSession(sessionId, { title: 'Renamed' });
  assert.equal(renamed.session.title, 'Renamed');
  assert.equal(renamed.session.reasoningEffortOverride, 'low', 'an unrelated update keeps the effort');
  await client.updateSession(sessionId, { reasoningEffortOverride: null });
  const inherited = (await client.getSession(sessionId)).session;
  assert.equal(inherited.reasoningEffortOverride, null, 'null hands the effort back to the preset');
  const preset = (await client.listModelPresets()).find((candidate) => candidate.id === inherited.defaultModelPreset.id);
  assert.equal(inherited.reasoningEffort, preset?.ReasoningEffort, 'and the session reports the level of its preset');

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
