import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { CHAT_QUEUE_MAX_CONTENT_CHARS, ChatMessageQueueResponseSchema, ChatQueueMessageResponseSchema, ChatSessionSchema, renderSkillInvocation } from '@siftkit/contracts';

import type { VaultChatTurn } from '../src/vault/note-writer/chat-turn.ts';
import { EMPTY_RETRIEVAL, type VaultRetrieveResult } from '../src/vault/vault-retriever.ts';
import { getConfigPath } from '../src/config/index.ts';
import { writeConfig } from '../src/status-server/config-store.ts';
import { getDefaultServerConfig, mockModelPreset } from './helpers/mock-config.ts';
import { startFakeChatServer } from './helpers/fake-chat-server.ts';
import { InferenceChatMessageSchema } from '../src/llm-protocol/types.ts';
import { z } from '../src/lib/zod.ts';
import { startStatusServer } from '../src/status-server/index.ts';
import { getAddressInfo, requestJson, requestSse } from './helpers/dashboard-http.ts';
import { configureDashboardTestEnv, enterDashboardTestRepo, restoreDashboardTestRepo } from './helpers/dashboard-test-repo.ts';
import { createManagedTempDir, removeDirectoryWithRetries } from './helpers/temp-dirs.ts';

const REVIEW_SKILL = { name: 'review', description: 'Reviews the diff', body: 'Check the diff.', files: [] };

class RecordingAssistant {
  readonly enabled = true;
  readonly ownerId = 'own_test';
  readonly retrievedMessages: string[] = [];
  readonly ingestedTurns: VaultChatTurn[] = [];

  async retrieveMemoryContext(userMessage: string): Promise<VaultRetrieveResult> {
    this.retrievedMessages.push(userMessage);
    return EMPTY_RETRIEVAL;
  }

  ingestChatTurn(turn: VaultChatTurn): void {
    this.ingestedTurns.push(turn);
  }

  onInteractiveRequest(): void {}

  async drainJobs(): Promise<void> {}

  status() {
    return { available: true, enabled: true, ownerId: this.ownerId };
  }

  refreshConfig(): void {}
}

/** Starts a server whose skills root holds `/review`, then runs `body` against it. */
async function withSkillServer(assistant: RecordingAssistant, body: (baseUrl: string) => Promise<void>, config = getDefaultServerConfig()): Promise<void> {
  const tempRoot = createManagedTempDir('siftkit-chat-skills-');
  const previousCwd = enterDashboardTestRepo(tempRoot);
  const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
  const configPath = path.join(tempRoot, '.siftkit', 'config.json');
  const envBackup = configureDashboardTestEnv(tempRoot, statusPath, configPath);
  const skillDir = path.join(tempRoot, '.siftkit', 'skills', 'review');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: review\ndescription: ${REVIEW_SKILL.description}\n---\n${REVIEW_SKILL.body}\n`);
  writeConfig(getConfigPath(), config);
  const server = startStatusServer({ disableManagedEngineStartup: true, assistant });
  await server.startupPromise;
  try {
    await body(`http://127.0.0.1:${getAddressInfo(server).port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    restoreDashboardTestRepo(previousCwd);
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await removeDirectoryWithRetries(tempRoot);
  }
}

async function createSession(baseUrl: string): Promise<string> {
  const created = await requestJson(`${baseUrl}/dashboard/chat/sessions`, { method: 'POST', body: JSON.stringify({ title: 'Skills' }) });
  return ChatSessionSchema.parse(created.body?.session).id;
}

async function readSession(baseUrl: string, sessionId: string) {
  return ChatSessionSchema.parse((await requestJson(`${baseUrl}/dashboard/chat/sessions/${sessionId}`)).body?.session);
}

function streamMessage(baseUrl: string, sessionId: string, content: string, skill: string, mock: object = { availableModels: ['mock'], mockResponses: [{ content: 'ok' }] }) {
  return requestSse(`${baseUrl}/dashboard/chat/sessions/${sessionId}/messages/stream`, {
    method: 'POST',
    timeoutMs: 5_000,
    body: JSON.stringify({
      content,
      skill,
      operationId: randomUUID(),
      submissionId: randomUUID(),
      webSearchOverride: 'off',
      ...mock,
    }),
  });
}

test('a streamed message with a skill stores the expanded content while memory sees only the typed text', async () => {
  const assistant = new RecordingAssistant();
  await withSkillServer(assistant, async (baseUrl) => {
    const sessionId = await createSession(baseUrl);
    const response = await streamMessage(baseUrl, sessionId, 'only staged', 'review');
    assert.equal(response.statusCode, 200);
    assert.equal(response.events.some((event) => event.event === 'error'), false);
    const userMessage = (await readSession(baseUrl, sessionId)).messages.find((message) => message.kind === 'user_text');
    assert.equal(userMessage?.content, renderSkillInvocation(REVIEW_SKILL, 'only staged'));
    assert.deepEqual(assistant.retrievedMessages, ['only staged']);
    assert.equal(assistant.ingestedTurns[0]?.userText, 'only staged');

    const emptySessionId = await createSession(baseUrl);
    const empty = await streamMessage(baseUrl, emptySessionId, '', 'review');
    assert.equal(empty.statusCode, 200);
    const emptyUser = (await readSession(baseUrl, emptySessionId)).messages.find((message) => message.kind === 'user_text');
    assert.equal(emptyUser?.content.endsWith('</skill>'), true);

    const unknownSessionId = await createSession(baseUrl);
    const unknown = await requestJson(`${baseUrl}/dashboard/chat/sessions/${unknownSessionId}/messages/stream`, {
      method: 'POST',
      body: JSON.stringify({ content: 'hi', skill: 'nope', operationId: randomUUID(), submissionId: randomUUID() }),
    });
    assert.equal(unknown.statusCode, 400);
    assert.deepEqual(unknown.body, { error: 'Unknown skill /nope' });
    assert.deepEqual((await readSession(baseUrl, unknownSessionId)).messages, []);

    // A body field named `error` is just a field: without a skill it passes through untouched.
    const plainSessionId = await createSession(baseUrl);
    const plain = await requestJson(`${baseUrl}/dashboard/chat/sessions/${plainSessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'hi', error: 'x', assistantContent: 'ok' }),
    });
    assert.equal(plain.statusCode, 200);
    assert.equal((await readSession(baseUrl, plainSessionId)).messages.find((message) => message.kind === 'user_text')?.content, 'hi');

    const badName = await requestJson(`${baseUrl}/dashboard/chat/sessions/${plainSessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'hi', skill: 'Bad Name', assistantContent: 'ok' }),
    });
    assert.equal(badName.statusCode, 400);
    assert.deepEqual(badName.body, { error: 'Skill names use lowercase letters, digits and single dashes.' });
  });
});

test('an orchestrator start rejects a skill without a task and an unknown skill', async () => {
  await withSkillServer(new RecordingAssistant(), async (baseUrl) => {
    const start = (fields: object) => requestJson(`${baseUrl}/orchestrator`, {
      method: 'POST',
      body: JSON.stringify({
        submissionId: randomUUID(), sessionId: null, repoRoot: process.cwd(), presetId: 'chat', approval: 'auto',
        budget: { minutes: 1, dispatches: 1 }, task: 'do it', planPath: null, ...fields,
      }),
    });
    const noTask = await start({ skill: 'review', task: null, planPath: 'plan.md' });
    assert.equal(noTask.statusCode, 400);
    assert.deepEqual(noTask.body, { error: 'A skill needs a task.' });
    const unknown = await start({ skill: 'nope' });
    assert.equal(unknown.statusCode, 400);
    assert.deepEqual(unknown.body, { error: 'Unknown skill /nope' });
  });
});

test('an enqueued message with a skill is stored expanded and an unknown skill is rejected', async () => {
  await withSkillServer(new RecordingAssistant(), async (baseUrl) => {
    const sessionId = await createSession(baseUrl);
    const url = `${baseUrl}/dashboard/chat/sessions/${sessionId}/queue`;
    const id = randomUUID();
    const enqueue = await requestJson(url, {
      method: 'POST',
      body: JSON.stringify({ id, content: '', skill: 'review', images: [], options: { operationKind: 'message' } }),
    });
    assert.equal(enqueue.statusCode, 200);
    const detail = await requestJson(`${url}/${id}`);
    assert.equal(ChatQueueMessageResponseSchema.parse(detail.body).message.content, renderSkillInvocation(REVIEW_SKILL, ''));
    const typed = await requestJson(url, {
      method: 'POST',
      body: JSON.stringify({ id: randomUUID(), content: 'only staged', skill: 'review', images: [], options: { operationKind: 'message' } }),
    });
    assert.equal(typed.statusCode, 200);
    const previews = ChatMessageQueueResponseSchema.parse((await requestJson(url)).body).queue.messages.map((message) => message.preview);
    assert.deepEqual(previews, ['/review', '/review · only staged']);

    const unknown = await requestJson(url, {
      method: 'POST',
      body: JSON.stringify({ id: randomUUID(), content: 'x', skill: 'nope', images: [], options: { operationKind: 'message' } }),
    });
    assert.equal(unknown.statusCode, 400);
    assert.deepEqual(unknown.body, { error: 'Unknown skill /nope' });

    const oversized = await requestJson(url, {
      method: 'POST',
      body: JSON.stringify({ id: randomUUID(), content: 'x'.repeat(CHAT_QUEUE_MAX_CONTENT_CHARS), skill: 'review', images: [], options: { operationKind: 'message' } }),
    });
    assert.equal(oversized.statusCode, 400);
    assert.deepEqual(oversized.body, { error: `Message with skill /review exceeds the ${CHAT_QUEUE_MAX_CONTENT_CHARS}-character queue limit.` });
  });
});

test('the provider prompt carries the skill block before the typed text', async () => {
  const provider = await startFakeChatServer({ content: 'ok' });
  const config = getDefaultServerConfig();
  const preset = mockModelPreset({ id: 'skill-model', ExternalServerEnabled: true, BaseUrl: provider.baseUrl });
  config.Server.ModelPresets.Presets = [preset];
  config.Server.ModelPresets.ActivePresetId = preset.id;
  try {
    await withSkillServer(new RecordingAssistant(), async (baseUrl) => {
      const response = await streamMessage(baseUrl, await createSession(baseUrl), 'only staged', 'review', { availableModels: ['mock'] });
      assert.equal(response.events.some((event) => event.event === 'error'), false);
    }, config);
  } finally {
    await provider.close();
  }
  // Earlier requests are body-less health probes; the chat completion is the last one.
  const request = z.object({ messages: z.array(InferenceChatMessageSchema) }).parse(provider.bodyAt(provider.requestCount() - 1));
  const content = request.messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
  const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
  const blockAt = text.indexOf('<skill name="review">');
  assert.ok(blockAt >= 0);
  assert.ok(text.indexOf('only staged') > blockAt);
});
