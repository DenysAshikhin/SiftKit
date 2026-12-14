import { mockWebGatewayForTests } from './helpers/mock-web-gateway.ts';

mockWebGatewayForTests();
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { CLI_REASONING_EFFORT, InteractiveApp } from '../src/cli/interactive/app.ts';
import { SessionClient } from '../src/cli/interactive/session-client.ts';
import { samePath } from '../src/cli/interactive/slash-commands.ts';
import type { MockPlannerResponseInput } from '../src/planner-protocol/mock-response.ts';
import type { RepoSearchExecutionRequest, RepoSearchExecutionResult } from '../src/repo-search/types.ts';
import { FakeTuiTerminal, KEYS } from './helpers/fake-tui-terminal.ts';
import { repoAgentFinishResponses } from './helpers/repo-agent-mock-responses.ts';
import { ESCALATING_VERDICTS, ScriptedEngineService } from './helpers/scripted-engine-service.ts';
import { writeSkill } from './helpers/skill-fixtures.ts';
import { startHarness } from './helpers/streamed-op-harness.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

const HELD_PROMPT = 'hold-run-7f3c';

class Deferred {
  readonly promise: Promise<void>;
  private settle: () => void = () => {};

  constructor() {
    this.promise = new Promise<void>((resolve) => { this.settle = resolve; });
  }

  resolve(): void {
    this.settle();
  }
}

/** Holds the run for HELD_PROMPT until the test releases it; an aborted held run fails like a stopped engine. */
class GatedEngineService extends ScriptedEngineService {
  readonly entered = new Deferred();
  readonly aborted = new Deferred();
  readonly gate = new Deferred();

  override async executeRepoSearch(request: RepoSearchExecutionRequest): Promise<RepoSearchExecutionResult> {
    if (!request.prompt.includes(HELD_PROMPT)) return await super.executeRepoSearch(request);
    request.abortSignal?.addEventListener('abort', () => this.aborted.resolve(), { once: true });
    this.entered.resolve();
    await this.gate.promise;
    if (request.abortSignal?.aborted === true) throw new Error('Chat request aborted.');
    return await super.executeRepoSearch(request);
  }
}

/**
 * Fails `createSession` / `updateSession` while `failCreate` / `failUpdate` is set, standing in for a server refusing it;
 * `send` throws `sendFailure` while set, and `attaches` counts reattach streams.
 */
class TestSessionClient extends SessionClient {
  failCreate = false;
  failUpdate = false;
  sendFailure: Error | null = null;
  attaches = 0;

  override async *send(...args: Parameters<SessionClient['send']>): ReturnType<SessionClient['send']> {
    if (this.sendFailure !== null) throw this.sendFailure;
    yield* super.send(...args);
  }

  override async *attach(...args: Parameters<SessionClient['attach']>): ReturnType<SessionClient['attach']> {
    this.attaches += 1;
    yield* super.attach(...args);
  }

  override async createSession(...args: Parameters<SessionClient['createSession']>): ReturnType<SessionClient['createSession']> {
    if (this.failCreate) throw new Error('create refused');
    return await super.createSession(...args);
  }

  override async updateSession(...args: Parameters<SessionClient['updateSession']>): ReturnType<SessionClient['updateSession']> {
    if (this.failUpdate) throw new Error('update refused');
    return await super.updateSession(...args);
  }
}

/** The run's stream has closed; timer polling also flushes the app's post-stream microtasks. */
async function waitForIdle(client: SessionClient): Promise<void> {
  while (client.activeOperationId !== null) await delay(10);
}

async function eventually(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition.');
    await delay(10);
  }
}

async function openApp(engineService: ScriptedEngineService, prefix: string, t: TestContext, repoRoot?: string) {
  const harness = await startHarness(prefix, t, { engineService });
  // Resolved after the harness enters its temp repo, so runs never touch the real checkout.
  const cwd = repoRoot ?? process.cwd();
  const client = new TestSessionClient(harness.baseUrl);
  const session = await client.createSession(cwd, 'agent', CLI_REASONING_EFFORT);
  const terminal = new FakeTuiTerminal();
  const app = new InteractiveApp({ terminal, client, cwd, ownership: 'attached', logPath: null, session });
  async function command(text: string, expected: string): Promise<void> {
    const from = terminal.text().length;
    terminal.type(text);
    terminal.press(KEYS.enter);
    await terminal.waitFor(expected, from);
  }
  return { client, sessionId: session.session.id, baseUrl: harness.baseUrl, cwd, terminal, command, run: app.run() };
}

/** Sends HELD_PROMPT from a second client, as another terminal or the dashboard would; resolves when that run ends. */
async function holdRunElsewhere(baseUrl: string, sessionId: string, repoRoot: string): Promise<void> {
  const request = { mode: 'agent', content: HELD_PROMPT, approval: 'auto', repoRoot } as const;
  const deliveries = new SessionClient(baseUrl).send(sessionId, request, AbortSignal.timeout(20_000));
  let next = await deliveries.next();
  while (next.done !== true) next = await deliveries.next();
}

/** A write the auto-reviewer cannot judge, so it escalates to the person, then a finish. */
function escalatedWrite(path: string): MockPlannerResponseInput[] {
  return [{ toolCalls: [{ name: 'write', arguments: { path, content: 'note' } }] }, ...ESCALATING_VERDICTS, ...repoAgentFinishResponses('wrote it')];
}

async function persistedApprovals(client: SessionClient, sessionId: string) {
  return (await client.getSession(sessionId)).session.messages.flatMap((message) => message.kind === 'repo_agent_approval'
    ? [{ decision: message.approvalDecision, reason: message.approvalReason }]
    : []);
}

test('interactive app sends, streams, refuses a send during a run, stops on Esc and exits on double Ctrl-C', { timeout: 30_000 }, async (t) => {
  const engineService = new GatedEngineService();
  engineService.children.push(repoAgentFinishResponses('agent done'));
  const { client, sessionId, terminal, run } = await openApp(engineService, 'siftkit-interactive-app-', t);

  terminal.type('do it');
  terminal.press(KEYS.enter);
  await terminal.waitFor('agent done');
  await terminal.waitFor('agent · approval:auto');
  await terminal.waitFor(' tok · prompt ');
  await waitForIdle(client);

  terminal.type(HELD_PROMPT);
  terminal.press(KEYS.enter);
  await engineService.entered.promise;
  terminal.type('/');
  await terminal.waitFor('Repo-agent mode');
  terminal.press(KEYS.escape);
  const stopped = engineService.aborted.promise.then(() => true);
  assert.equal(await Promise.race([stopped, delay(100, false)]), false, 'Esc closes the autocomplete menu without stopping the run');
  terminal.press(KEYS.ctrlC);
  terminal.type('again');
  terminal.press(KEYS.enter);
  await terminal.waitFor('A run is active — wait or press Esc or Ctrl-C to stop.');
  terminal.press(KEYS.escape);
  await engineService.aborted.promise;
  engineService.gate.resolve();
  await terminal.waitFor('Run ended: user_stop');
  const persisted = await client.getSession(sessionId);
  assert.ok(!persisted.session.messages.some((message) => message.content === 'again'), 'the refused prompt was never sent');
  assert.ok(persisted.session.messages.some((message) => message.content === HELD_PROMPT));

  terminal.press(KEYS.ctrlC);
  terminal.type('/nope');
  terminal.press(KEYS.enter);
  await terminal.waitFor('Unknown command /nope. Type /help.');
  assert.ok(!terminal.text().includes('Press Ctrl-C again'), 'Ctrl-C on a non-empty editor only clears it');

  terminal.press(KEYS.ctrlC);
  await terminal.waitFor('Press Ctrl-C again to exit');
  terminal.press(KEYS.ctrlC);
  await run;
});

test('interactive app stops the active run on Ctrl-C without arming the exit', { timeout: 30_000 }, async (t) => {
  const engineService = new GatedEngineService();
  engineService.children.push(repoAgentFinishResponses('agent done'));
  const { client, terminal, run } = await openApp(engineService, 'siftkit-interactive-app-ctrlc-', t);

  terminal.type(HELD_PROMPT);
  terminal.press(KEYS.enter);
  await engineService.entered.promise;
  terminal.press(KEYS.ctrlC);
  await engineService.aborted.promise;
  engineService.gate.resolve();
  await terminal.waitFor('Run ended: user_stop');
  await waitForIdle(client);
  assert.ok(!terminal.text().includes('Press Ctrl-C again'), 'the stopping Ctrl-C does not count toward exiting');
  terminal.press(KEYS.ctrlD);
  await run;
});

test('interactive app switches modes and navigates sessions with slash commands', { timeout: 30_000 }, async (t) => {
  const { client, sessionId, cwd, terminal, command, run } = await openApp(new ScriptedEngineService(), 'siftkit-interactive-app-slash-', t);

  await command('/stop', 'No active run to stop.');
  await command('/chat', 'chat · approval:auto');
  await terminal.waitFor('Mode: chat');
  assert.equal((await client.getSession(sessionId)).session.presetId, 'chat');

  await command('/rename', 'Usage: /rename <title>');
  await command('/rename Alpha', 'SiftKit · Alpha');
  assert.equal((await client.getSession(sessionId)).session.title, 'Alpha');

  const before = (await client.listSessions()).length;
  await command('/new', 'SiftKit · New Session');
  assert.equal((await client.listSessions()).length, before + 1);
  assert.equal(CLI_REASONING_EFFORT, 'xhigh');
  assert.ok((await client.listSessions()).filter((session) => session.title === 'New Session').every((session) => session.reasoningEffortOverride === 'xhigh'),
    'a CLI-made session thinks at xhigh whatever its preset says');

  await command('/resume', 'Alpha');
  const picked = terminal.text().length;
  terminal.press(KEYS.enter);
  await terminal.waitFor('SiftKit · Alpha', picked);
  await terminal.waitFor('Resumed "Alpha".', picked);

  await command('/delete', 'Delete "Alpha"?');
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  await command('/help', '/resume');
  assert.ok((await client.listSessions()).some((session) => session.title === 'Alpha'), 'No keeps the session');

  await command('/delete', 'Delete "Alpha"?');
  const confirmed = terminal.text().length;
  terminal.press(KEYS.enter);
  await terminal.waitFor('SiftKit · New Session', confirmed);
  assert.ok(!(await client.listSessions()).some((session) => session.title === 'Alpha'), 'the deleted session is gone');

  await command('/rename Beta', 'SiftKit · Beta');
  client.failCreate = true;
  await command('/delete', 'Delete "Beta"?');
  terminal.press(KEYS.enter);
  await terminal.waitFor('Run /new to start one.');
  await command('hello', 'This session was deleted — run /new or /resume.');
  terminal.press(KEYS.ctrlC);
  await command('/skill review do it', 'This session was deleted — run /new or /resume.');
  terminal.press(KEYS.ctrlC);
  client.failCreate = false;
  await command('/new', 'SiftKit · New Session');
  await command('/rename Gamma', 'SiftKit · Gamma');

  // A directory change starts a fresh session there, by typed path or by browsing.
  const target = join(cwd, 'cd-target');
  const browsedTarget = join(cwd, 'cd-other');
  mkdirSync(target);
  mkdirSync(browsedTarget);
  const inFolder = (sessions: { planRepoRoot: string }[], folder: string) =>
    sessions.some((session) => samePath(session.planRepoRoot, folder, process.platform));
  await command('/cd missing-dir', 'Not a directory:');
  terminal.type('/cd cd-t');
  terminal.press(KEYS.tab);
  await terminal.waitFor('/cd cd-target/');
  const changed = terminal.text().length;
  terminal.press(KEYS.enter);
  await terminal.waitFor('SiftKit · New Session', changed);
  assert.ok(inFolder(await client.listSessions(), target), 'the new session belongs to the target');
  await command('/rename Delta', 'SiftKit · Delta');

  await command('/cd', 'Change directory');
  terminal.press(KEYS.backspace);
  terminal.type('cd-o');
  terminal.press(KEYS.enter);
  const browsed = terminal.text().length;
  terminal.press(KEYS.enter);
  await terminal.waitFor('SiftKit · New Session', browsed);
  const sessions = await client.listSessions();
  assert.ok(inFolder(sessions, browsedTarget), 'bare /cd browses up and into the folder picked');
  assert.ok(sessions.some((session) => session.title === 'Gamma') && sessions.some((session) => session.title === 'Delta'), 'the previous sessions are kept');
  terminal.press(KEYS.ctrlD);
  await run;
});

test('interactive app applies settings, approval, model, skill and status commands', { timeout: 30_000 }, async (t) => {
  const { client, sessionId, terminal, command, run } = await openApp(new ScriptedEngineService(), 'siftkit-interactive-app-settings-', t);
  const session = async () => (await client.getSession(sessionId)).session;

  await command('/approval off', 'agent · approval:off');
  await command('/approval bogus', 'Usage: /approval interactive|auto|off');

  // Each setting opens its values; Esc there goes back to the settings list, so the next Enter reopens them.
  const thinking = (await session()).thinkingEnabled !== false;
  await command('/settings', 'Thinking');
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  terminal.press(KEYS.escape);
  terminal.press(KEYS.enter);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  await eventually(async () => ((await session()).thinkingEnabled !== false) !== thinking);
  // The level opens on the session's xhigh, so one step down is max.
  assert.equal((await session()).reasoningEffortOverride, 'xhigh');
  await terminal.waitFor(' · think:xhigh · ');
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  await eventually(async () => (await session()).reasoningEffortOverride === 'max');
  await terminal.waitFor(' · think:max · ');
  const webSearch = (await session()).webSearchEnabled === true;
  terminal.press(KEYS.down);
  client.failUpdate = true;
  terminal.press(KEYS.enter);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  await terminal.waitFor('update refused');
  client.failUpdate = false;
  // The failed change reverted the item, so the same pick flips web search.
  terminal.press(KEYS.enter);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  await eventually(async () => ((await session()).webSearchEnabled === true) !== webSearch);

  const [preset] = await client.listModelPresets();
  if (preset === undefined) throw new Error('The harness has no model presets.');
  terminal.press(KEYS.down);
  const picker = terminal.text().length;
  terminal.press(KEYS.enter);
  await terminal.waitFor(preset.label, picker);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  await eventually(async () => (await session()).modelPresetOverrideId === preset.id);
  terminal.press(KEYS.escape);
  await command('/model', 'Default');
  terminal.press(KEYS.enter);
  await eventually(async () => (await session()).modelPresetOverrideId === null);

  writeSkill('review', 'Review the diff.');
  terminal.type('/skill rev');
  terminal.press(KEYS.tab);
  await terminal.waitFor('/skill review');
  terminal.press(KEYS.ctrlC);

  await command('/skill', 'Usage: /skill <name> <prompt>');
  await command('/skill Bad_Name do it', 'Skill names use lowercase letters');
  await command('/status', 'server: attached');
  terminal.press(KEYS.ctrlD);
  await run;
});

test('interactive app exits on Ctrl-D in an empty editor', async (t) => {
  const { run, terminal } = await openApp(new ScriptedEngineService(), 'siftkit-interactive-app-ctrl-d-', t);
  terminal.press(KEYS.ctrlD);
  await run;
});

test('interactive app restarts the Ctrl-C exit window when Ctrl-C clears the editor', async (t) => {
  const { run, terminal } = await openApp(new ScriptedEngineService(), 'siftkit-interactive-app-ctrl-c-', t);
  const exited = run.then(() => true);
  terminal.press(KEYS.ctrlC);
  await terminal.waitFor('Press Ctrl-C again to exit');
  terminal.type('draft');
  terminal.press(KEYS.ctrlC);
  terminal.press(KEYS.ctrlC);
  assert.equal(await Promise.race([exited, delay(100, false)]), false, 'the clearing Ctrl-C restarts the exit window');
  terminal.press(KEYS.ctrlC);
  await run;
});

test('interactive app answers escalated approvals from the overlay: approve, deny with a reason, Esc denies', { timeout: 30_000 }, async (t) => {
  const engineService = new ScriptedEngineService();
  engineService.children.push(escalatedWrite('approved-note.txt'), escalatedWrite('denied-note.txt'), escalatedWrite('escaped-note.txt'));
  const cwd = createManagedTempDir('siftkit-interactive-app-approval-cwd-');
  const { client, sessionId, terminal, run } = await openApp(engineService, 'siftkit-interactive-app-approval-', t, cwd);

  terminal.type('write a note');
  terminal.press(KEYS.enter);
  await terminal.waitFor('Approve');
  terminal.press(KEYS.enter);
  await terminal.waitFor('✔ approved');
  await waitForIdle(client);
  assert.equal(readFileSync(join(cwd, 'approved-note.txt'), 'utf8'), 'note');

  const secondRun = terminal.text().length;
  terminal.type('write another');
  terminal.press(KEYS.enter);
  await terminal.waitFor('Approve', secondRun);
  terminal.press(KEYS.down);
  terminal.press(KEYS.enter);
  terminal.type('out of scope');
  terminal.press(KEYS.enter);
  await terminal.waitFor('denied: out of scope');
  await waitForIdle(client);
  assert.ok(!existsSync(join(cwd, 'denied-note.txt')), 'a denied write never runs');

  const thirdRun = terminal.text().length;
  terminal.type('and one more');
  terminal.press(KEYS.enter);
  await terminal.waitFor('Approve', thirdRun);
  terminal.press(KEYS.escape);
  await terminal.waitFor('denied: Denied by the user.');
  await waitForIdle(client);
  assert.deepEqual(await persistedApprovals(client, sessionId), [
    { decision: 'approve', reason: null },
    { decision: 'deny', reason: 'out of scope' },
    { decision: 'deny', reason: 'Denied by the user.' },
  ]);

  terminal.press(KEYS.ctrlD);
  await run;
});

test('interactive app dismisses an open approval overlay when the run is stopped elsewhere', { timeout: 30_000 }, async (t) => {
  const engineService = new ScriptedEngineService();
  engineService.children.push(escalatedWrite('stopped-note.txt'));
  const { client, sessionId, terminal, run } = await openApp(engineService, 'siftkit-interactive-app-dismiss-', t);

  terminal.type('write a note');
  terminal.press(KEYS.enter);
  await terminal.waitFor('Approve');
  const operationId = client.activeOperationId;
  assert.ok(operationId !== null, 'the run is active while its approval waits');
  await client.stop(sessionId, operationId);
  await terminal.waitFor('Run ended: user_stop');
  await waitForIdle(client);
  terminal.press(KEYS.ctrlD);
  await run;
  assert.deepEqual(await persistedApprovals(client, sessionId), [], 'a dismissed overlay posts no decision');
});

test('interactive app opened to follow its session streams the run another client holds', { timeout: 30_000 }, async (t) => {
  const engineService = new GatedEngineService();
  engineService.children.push(repoAgentFinishResponses('held answer'));
  const harness = await startHarness('siftkit-interactive-app-follow-', t, { engineService });
  const cwd = process.cwd();
  const client = new SessionClient(harness.baseUrl);
  const session = await client.createSession(cwd, 'agent', CLI_REASONING_EFFORT);
  const held = holdRunElsewhere(harness.baseUrl, session.session.id, cwd);
  await engineService.entered.promise;

  const terminal = new FakeTuiTerminal();
  const run = new InteractiveApp({ terminal, client, cwd, ownership: 'attached', logPath: null, session, followActiveRun: true }).run();
  // The session was read before the run started, so its prompt can only come from the followed live view.
  await terminal.waitFor(HELD_PROMPT);
  engineService.gate.resolve();
  await terminal.waitFor('held answer');
  await held;
  await waitForIdle(client);
  terminal.press(KEYS.ctrlD);
  await run;
});

test('interactive app follows the run another client holds after a busy send', { timeout: 30_000 }, async (t) => {
  const engineService = new GatedEngineService();
  engineService.children.push(repoAgentFinishResponses('held answer'));
  const { client, sessionId, baseUrl, cwd, terminal, command, run } = await openApp(engineService, 'siftkit-interactive-app-busy-', t);
  const held = holdRunElsewhere(baseUrl, sessionId, cwd);
  await engineService.entered.promise;

  await command('hello', 'This session is busy in another client — following its run…');
  await terminal.waitFor(HELD_PROMPT);
  engineService.gate.resolve();
  await terminal.waitFor('held answer');
  await held;
  await waitForIdle(client);
  assert.equal(client.attaches, 1);
  assert.ok(!(await client.getSession(sessionId)).session.messages.some((message) => message.content === 'hello'), 'the busy send was refused');
  terminal.press(KEYS.ctrlD);
  await run;
});

test('interactive app fails loudly on a malformed stream and reattaches only after a network drop', { timeout: 30_000 }, async (t) => {
  const { client, terminal, command, run } = await openApp(new ScriptedEngineService(), 'siftkit-interactive-app-stream-errors-', t);

  client.sendFailure = new Error('Malformed chat stream frame. Reconnect to recover the conversation.');
  await command('first', 'Malformed chat stream frame');
  assert.equal(client.attaches, 0, 'a parser error never reattaches');
  assert.ok(!terminal.text().includes('Connection lost'));

  client.sendFailure = new TypeError('terminated');
  await command('second', 'Connection lost — reattaching…');
  await eventually(async () => client.attaches === 1);
  await waitForIdle(client);
  terminal.press(KEYS.ctrlD);
  await run;
});
