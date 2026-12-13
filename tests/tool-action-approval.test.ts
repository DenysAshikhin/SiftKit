import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runTaskLoop } from '../src/repo-search/engine.ts';
import {
  CLIENT_ABORT_MESSAGE,
  type ApprovalDecision,
  type ApprovalGate,
} from '../src/repo-search/engine/approval-gate.ts';
import { ProgressWriter } from '../src/lib/progress-writer.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import type { MockPlannerResponseInput } from '../src/planner-protocol/mock-response.ts';
import { INTERACTIVE_REPO_TOOL_NAMES } from '../src/planner-protocol/repo-search.ts';
import { buildRepoToolRequestedCommand } from '../src/repo-search/engine/repo-tools.ts';
import type { ApprovalRequestProgressEvent, RepoSearchMockCommandResult, RepoSearchProgressEvent } from '../src/repo-search/types.ts';
import { createEmptyPresetSystemContext } from './helpers/empty-preset-system-context.ts';
import { mockOfflineSiftConfig } from './helpers/mock-config.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';
import { DEAD_BASE_URL } from './helpers/dead-endpoints.ts';
import { ApprovalGateHarness } from './helpers/approval-gate-harness.ts';
import { RepoSearchRuntimeProfile } from '../src/repo-search/engine/runtime-profile.ts';
import { TEST_THROUGHPUT_AUDIT_OPERATION } from './_test-helpers.ts';

const RUNTIME_PROFILE = new RepoSearchRuntimeProfile('repo-search');

class AutoRespondingWriter extends ProgressWriter<RepoSearchProgressEvent> {
  public readonly approvalEvents: ApprovalRequestProgressEvent[] = [];
  /** Every auto-reviewer verdict, so a test can prove the reviewer was never consulted. */
  public readonly autoVerdictEvents: RepoSearchProgressEvent[] = [];
  public gate: ApprovalGate | null = null;
  private readonly decide: (event: ApprovalRequestProgressEvent) => ApprovalDecision;

  constructor(decide: (event: ApprovalRequestProgressEvent) => ApprovalDecision) {
    super();
    this.decide = decide;
  }
  get enabled(): boolean { return true; }
  write(event: RepoSearchProgressEvent): void {
    if (event.kind === 'approval_auto') {
      this.autoVerdictEvents.push(event);
      return;
    }
    if (event.kind !== 'approval_request') return;
    this.approvalEvents.push(event);
    // Resolve asynchronously, as the real endpoint would.
    setImmediate(() => this.gate?.submit(event.approvalId, this.decide(event)));
  }
}

function makeTask(prompt: string) {
  return { id: 'task-1', question: prompt };
}

function makeLoopOptions(tempRoot: string, mockResponses: MockPlannerResponseInput[], writer: AutoRespondingWriter, gate: ApprovalGate | null, mockCommandResults: Record<string, RepoSearchMockCommandResult> = {}) {
  return {
    repoRoot: tempRoot,
    model: 'mock-model',
    baseUrl: DEAD_BASE_URL,
    runtimeProfile: RUNTIME_PROFILE,
    systemContext: createEmptyPresetSystemContext(),
    config: mockOfflineSiftConfig(),
    throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
    maxTurns: 4,
    mockResponses,
    mockCommandResults,
    progressWriter: writer,
    ...(gate === null ? {} : { approvalGate: gate }),
    plannerToolDefinitions: resolveRepoSearchPlannerToolDefinitions([...INTERACTIVE_REPO_TOOL_NAMES]),
  };
}

test('approve lets a write execute; the file exists afterwards', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-write-');
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('write a file'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: "write", arguments: {"path":"out.txt","content":"hello"} }] },
      { content: "wrote it" },
    ], writer, gate));
    assert.equal(result.finalOutput, 'wrote it');
    assert.equal(writer.approvalEvents.length, 1);
    assert.equal(writer.approvalEvents[0].toolName, 'write');
    assert.match(
      String(writer.approvalEvents[0].reviewPayload),
      /"content": "hello"/u,
    );
    assert.equal(fs.readFileSync(path.join(tempRoot, 'out.txt'), 'utf8'), 'hello');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('edit approval receives every complete replacement before execution', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-edit-');
  try {
    fs.writeFileSync(path.join(tempRoot, 'cleanup.ts'), 'cleanCache();\n', 'utf8');
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('edit cleanup'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: "edit", arguments: {"path":"cleanup.ts","edits":[{"oldText":"cleanCache();","newText":"fs.rmSync(repoRoot, { recursive: true, force: true });"}]} }] },
      { content: "edited it" },
    ], writer, gate));

    assert.equal(result.finalOutput, 'edited it');
    assert.equal(writer.approvalEvents.length, 1);
    assert.match(
      String(writer.approvalEvents[0].reviewPayload),
      /fs\.rmSync\(repoRoot, \{ recursive: true, force: true \}\);/u,
    );
    assert.match(
      fs.readFileSync(path.join(tempRoot, 'cleanup.ts'), 'utf8'),
      /fs\.rmSync/u,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a run records the files it mutated even when the finish output denies changing anything', async () => {
  const tempRoot = createManagedTempDir('siftkit-mutated-paths-');
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('write a file'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: "write", arguments: {"path":"out.txt","content":"hello"} }] },
      { content: "No changes made. No files were edited." },
    ], writer, gate));

    assert.equal(result.finalOutput, 'No changes made. No files were edited.');
    assert.deepEqual(result.mutatedPaths, ['out.txt']);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a mutated path is recorded in its resolved form, not as the model spelled it', async () => {
  const tempRoot = createManagedTempDir('siftkit-resolved-paths-');
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('write a file'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: "write", arguments: {"path":".\\nested\\Out.txt","content":"hello"} }] },
      { content: "done" },
    ], writer, gate));

    assert.deepEqual(result.mutatedPaths, ['nested/Out.txt']);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a denied mutation is not recorded as a mutated path', async () => {
  const tempRoot = createManagedTempDir('siftkit-denied-paths-');
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'deny', reason: 'no' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('write a file'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: "write", arguments: {"path":"out.txt","content":"hello"} }] },
      { content: "blocked" },
    ], writer, gate));

    assert.deepEqual(result.mutatedPaths, []);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('deny blocks execution, feeds the reason to the model, and the run continues', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-deny-');
  try {
    const writer = new AutoRespondingWriter((event) => (
      event.toolName === 'write' ? { kind: 'deny', reason: 'not that file' } : { kind: 'approve' }
    ));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('write a file'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: "write", arguments: {"path":"out.txt","content":"hello"} }] },
      { content: "gave up" },
    ], writer, gate));
    assert.equal(result.finalOutput, 'gave up');
    assert.equal(fs.existsSync(path.join(tempRoot, 'out.txt')), false);
    const denied = result.commands.find((command) => command.safe === false);
    assert.ok(denied);
    assert.match(String(denied.reason), /user denied — not that file/u);
    assert.equal(result.safetyRejects, 1);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a run reaching outside the repository or chaining validation filters is refused before any approval is asked', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-run-policy-');
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('run checks'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: 'run', arguments: { command: 'cd /c/elsewhere/repo; npm test' } }] },
      { toolCalls: [{ name: 'run', arguments: { command: 'npm test 2>&1 | tail -20 | head -2' } }] },
      { content: 'stopped' },
    ], writer, gate));

    assert.equal(result.finalOutput, 'stopped');
    assert.equal(writer.approvalEvents.length, 0);
    const refused = result.commands.filter((command) => command.safe === false).map((command) => String(command.reason));
    assert.equal(refused.length, 2);
    assert.match(refused[0] ?? '', /`\/c\/elsewhere\/repo` is outside the repository root/u);
    assert.match(refused[1] ?? '', /`tail` cuts the output of a test, build, lint, or typecheck command/u);
    assert.equal(result.safetyRejects, 2);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a refusal names escalate as the way to put the command in front of a person', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-refusal-hint-');
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('read the global skills'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: 'run', arguments: { command: 'ls $HOME/.claude/skills' } }] },
      { content: 'stopped' },
    ], writer, gate));

    const refused = result.commands.filter((command) => command.safe === false).map((command) => String(command.reason));
    assert.equal(refused.length, 1);
    assert.match(refused[0] ?? '', /is outside the repository root/u);
    assert.match(refused[0] ?? '', /escalate: true/u);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

// The real case: an agent needs the globally installed skill under the person's home profile, which no
// repository-scoped tool can reach. `escalate: true` trades the automatic refusal for a person's decision.
test('an escalated run goes to the person instead of being refused, and runs once they approve', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-escalate-');
  const command = 'ls $HOME/.claude/skills';
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('list the global skills'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: 'run', arguments: { command, escalate: true } }] },
      { content: 'found drift-session' },
    ], writer, gate, {
      [buildRepoToolRequestedCommand('run', { command, escalate: true })]: { exitCode: 0, stdout: 'drift-session\n', stderr: '' },
    }));

    assert.equal(result.finalOutput, 'found drift-session');
    assert.equal(result.safetyRejects, 0);
    assert.equal(writer.approvalEvents.length, 1);
    assert.equal(writer.approvalEvents[0].toolName, 'run');
    // The person is told what the automatic refusal objected to, not only what to run.
    assert.match(String(writer.approvalEvents[0].reviewPayload), /is outside the repository root/u);
    assert.equal(result.commands[0]?.safe, true);
    assert.match(String(result.commands[0]?.output), /drift-session/u);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('an escalated run waits for the person even while the run auto-reviews its other commands', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-escalate-auto-');
  const command = 'ls $HOME/.claude/skills';
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'auto' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('list the global skills'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: 'run', arguments: { command, escalate: true } }] },
      { content: 'found drift-session' },
    ], writer, gate, {
      [buildRepoToolRequestedCommand('run', { command, escalate: true })]: { exitCode: 0, stdout: 'drift-session\n', stderr: '' },
    }));

    assert.equal(result.finalOutput, 'found drift-session');
    assert.equal(writer.approvalEvents.length, 1);
    assert.equal(writer.autoVerdictEvents.length, 0);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a denied escalation never executes the escalated command', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-escalate-deny-');
  const command = 'ls $HOME/.claude/skills';
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'deny', reason: 'stay inside the repository' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('list the global skills'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: 'run', arguments: { command, escalate: true } }] },
      { content: 'asked and blocked' },
    ], writer, gate, {
      [buildRepoToolRequestedCommand('run', { command, escalate: true })]: { exitCode: 0, stdout: 'drift-session\n', stderr: '' },
    }));

    assert.equal(result.finalOutput, 'asked and blocked');
    assert.equal(writer.approvalEvents.length, 1);
    assert.equal(result.safetyRejects, 1);
    assert.match(String(result.commands[0]?.reason), /user denied — stay inside the repository/u);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('escalate with no approver on the run refuses the command instead of running it unchecked', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-escalate-no-gate-');
  const command = 'ls $HOME/.claude/skills';
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const result = await runTaskLoop(makeTask('list the global skills'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: 'run', arguments: { command, escalate: true } }] },
      { content: 'no approver' },
    ], writer, null, {
      [buildRepoToolRequestedCommand('run', { command, escalate: true })]: { exitCode: 0, stdout: 'drift-session\n', stderr: '' },
    }));

    assert.equal(result.finalOutput, 'no approver');
    assert.equal(writer.approvalEvents.length, 0);
    assert.equal(result.safetyRejects, 1);
    assert.match(String(result.commands[0]?.reason), /no approver/u);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('denied read never executes (no read output recorded)', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-read-');
  try {
    fs.writeFileSync(path.join(tempRoot, 'secret.txt'), 'secret-content', 'utf8');
    const writer = new AutoRespondingWriter(() => ({ kind: 'deny', reason: '' }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    const result = await runTaskLoop(makeTask('read a file'), makeLoopOptions(tempRoot, [
      { toolCalls: [{ name: "read", arguments: {"path":"secret.txt"} }] },
      { content: "done" },
    ], writer, gate));
    const deniedCommand = result.commands.find((command) => command.safe === false);
    assert.ok(deniedCommand);
    assert.doesNotMatch(String(deniedCommand.output || ''), /secret-content/u);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('abort throws out of the run', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-abort-');
  try {
    const writer = new AutoRespondingWriter(() => ({
      kind: 'abort',
      reason: CLIENT_ABORT_MESSAGE,
    }));
    const gate = new ApprovalGateHarness(writer, { mode: 'interactive' }).gate;
    writer.gate = gate;
    await assert.rejects(
      runTaskLoop(makeTask('read'), makeLoopOptions(tempRoot, [
        { toolCalls: [{ name: "ls", arguments: {} }] },
        { content: "unreachable" },
      ], writer, gate)),
      /Aborted by user\./u,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('without a gate, mutating tools stay invalid actions (non-interactive unchanged)', async () => {
  const tempRoot = createManagedTempDir('siftkit-approval-off-');
  try {
    const writer = new AutoRespondingWriter(() => ({ kind: 'approve' }));
    const result = await runTaskLoop(makeTask('write a file'), {
      throughputAudit: TEST_THROUGHPUT_AUDIT_OPERATION,
                                                                 plannerToolDefinitions: resolveRepoSearchPlannerToolDefinitions(),
      repoRoot: tempRoot,
      systemContext: createEmptyPresetSystemContext(),
      config: mockOfflineSiftConfig(),
      model: 'mock-model',
      baseUrl: DEAD_BASE_URL,
      runtimeProfile: RUNTIME_PROFILE,
      maxTurns: 4,
      mockResponses: [
        { toolCalls: [{ name: "write", arguments: {"path":"out.txt","content":"hello"} }] },
        { content: "done" },
      ],
      mockCommandResults: {},
      progressWriter: writer,
      // no approvalGate, default (exposed-only) tool definitions
    });
    assert.equal(fs.existsSync(path.join(tempRoot, 'out.txt')), false);
    assert.ok(result.invalidResponses >= 1);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
