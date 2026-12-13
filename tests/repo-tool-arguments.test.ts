import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_RUN_TIMEOUT_MS,
  MAX_JOB_WAIT_MS,
  MAX_RUN_TIMEOUT_MS,
} from '../src/repo-search/engine/run-limits.ts';
import { JsonObjectSchema, type JsonValue } from '../src/lib/json-types.ts';
import { z } from '../src/lib/zod.ts';
import {
  GitToolArgsSchema,
  REPO_TOOL_ARGUMENT_SCHEMAS,
  RepoNativeToolCallSchema,
  resolveRunTimeoutMs,
} from '../src/repo-search/repo-tool-arguments.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';
import { INTERACTIVE_REPO_TOOL_NAMES } from '../src/planner-protocol/repo-search.ts';
import { asObject } from './helpers/dashboard-http.ts';

test('git schema accepts all supported typed read-only operations', () => {
  const cases = [
    { operation: 'status' },
    { operation: 'log', limit: 20, ref: 'main', path: 'src', patches: true },
    { operation: 'show', ref: 'HEAD', path: 'src/index.ts' },
    { operation: 'diff', base: 'main', target: 'HEAD', path: 'src' },
    { operation: 'blame', path: 'src/index.ts', startLine: 2, endLine: 8 },
    { operation: 'grep', pattern: '--fixed-looking-pattern', ref: 'HEAD', path: 'src', ignoreCase: true, limit: 5 },
    { operation: 'ls_files', path: 'src', limit: 50 },
  ];

  for (const args of cases) {
    assert.deepEqual(GitToolArgsSchema.parse(args), args);
    assert.deepEqual(RepoNativeToolCallSchema.parse({ toolName: 'git', args }), { toolName: 'git', args });
  }
});

// The escape hatch an agent uses when a command guard refuses the exact command its task needs.
test('run accepts escalate as a request for manual review', () => {
  for (const args of [{ command: 'ls $HOME', escalate: true }, { command: 'npm test', escalate: false }, { command: 'npm test' }]) {
    assert.deepEqual(REPO_TOOL_ARGUMENT_SCHEMAS.run.parse(args), args);
    assert.deepEqual(RepoNativeToolCallSchema.parse({ toolName: 'run', args }), { toolName: 'run', args });
  }
  assert.equal(REPO_TOOL_ARGUMENT_SCHEMAS.run.safeParse({ command: 'npm test', escalate: 'yes' }).success, false);
});

test('the run tool documents escalate as going to a person for approval', () => {
  const definition = resolveRepoSearchPlannerToolDefinitions(['run']).find((candidate) => candidate.function.name === 'run');
  if (!definition) {
    throw new Error('Missing planner definition for run.');
  }
  const escalate = asObject(asObject(definition.function.parameters).properties).escalate;
  assert.match(String(asObject(escalate).description), /a person/u);
  assert.match(String(asObject(escalate).description), /approve/u);
  assert.match(String(asObject(escalate).description), /ambiguous/u);
  assert.doesNotMatch(String(asObject(escalate).description), /skips the pre-approval command checks/u);
});

test('git schema rejects malformed and legacy arguments', () => {
  const cases = [
    { command: 'git status' },
    { operation: 'status', extra: true },
    { operation: 'log', limit: 0 },
    { operation: 'log', ref: '' },
    { operation: 'show' },
    { operation: 'show', ref: '-p' },
    { operation: 'show', ref: 'HEAD\u0000main' },
    { operation: 'diff', base: '\u001fmain' },
    { operation: 'blame', path: 'src/index.ts', startLine: 1 },
    { operation: 'blame', path: 'src/index.ts', endLine: 1 },
    { operation: 'blame', path: 'src/index.ts', startLine: 8, endLine: 2 },
    { operation: 'grep', pattern: '' },
    { operation: 'grep', pattern: 'x', limit: -1 },
    { operation: 'ls_files', limit: 0 },
  ];

  for (const args of cases) {
    assert.equal(GitToolArgsSchema.safeParse(args).success, false, JSON.stringify(args));
  }
});

test('every repo planner parameter schema is generated from its runtime Zod schema', () => {
  const definitions = resolveRepoSearchPlannerToolDefinitions(INTERACTIVE_REPO_TOOL_NAMES);

  for (const toolName of INTERACTIVE_REPO_TOOL_NAMES) {
    const definition = definitions.find((candidate) => candidate.function.name === toolName);
    if (!definition) {
      throw new Error(`Missing planner definition for ${toolName}.`);
    }
    const argsSchema = REPO_TOOL_ARGUMENT_SCHEMAS[toolName];
    // `$schema` is a document-root dialect key; provider `function.parameters` is a subschema,
    // so it is dropped rather than re-sent on every tool, every turn.
    const { $schema, ...expected } = z.toJSONSchema(argsSchema, { io: 'input' });
    assert.equal(typeof $schema, 'string');
    // Compare to Zod independently. The wire schema omits implicit safe integer bounds only.
    const wire = JSON.stringify(JsonObjectSchema.parse(expected), (key, value: JsonValue) => {
      if (key === 'maximum' && value === Number.MAX_SAFE_INTEGER) return undefined;
      if (key === 'minimum' && value === Number.MIN_SAFE_INTEGER) return undefined;
      return value;
    });
    assert.equal(JSON.stringify(definition.function.parameters), wire, toolName);
    assert.deepEqual(
      RepoNativeToolCallSchema.parse({ toolName, args: definition.exampleArgs }),
      { toolName, args: definition.exampleArgs },
      toolName,
    );
  }
});

test('canonical schema accepts and normalizes every native repo-tool call', () => {
  const cases = [
    {
      input: { toolName: 'read', args: { path: '  src\tests  ', offset: 1, limit: 20 } },
      output: { toolName: 'read', args: { path: String.raw`src\tests`, offset: 1, limit: 20 } },
    },
    {
      input: { toolName: 'grep', args: {
        pattern: '  needle  ',
        path: '  src  ',
        glob: '  **/*.ts  ',
        ignoreCase: false,
        literal: true,
        context: 0,
        limit: 10,
      } },
      output: { toolName: 'grep', args: {
        pattern: 'needle', path: 'src', glob: '**/*.ts', ignoreCase: false, literal: true, context: 0, limit: 10,
      } },
    },
    {
      input: { toolName: 'find', args: { pattern: '  **/*.ts  ', path: '  src  ', limit: 10 } },
      output: { toolName: 'find', args: { pattern: '**/*.ts', path: 'src', limit: 10 } },
    },
    {
      input: { toolName: 'ls', args: { path: '  .  ', limit: 10 } },
      output: { toolName: 'ls', args: { path: '.', limit: 10 } },
    },
    {
      // An empty or blank ls path names the repository root, as an omitted one does.
      input: { toolName: 'ls', args: { path: '' } },
      output: { toolName: 'ls', args: { path: '.' } },
    },
    {
      input: { toolName: 'ls', args: { path: '   ' } },
      output: { toolName: 'ls', args: { path: '.' } },
    },
    {
      input: { toolName: 'write', args: { path: '  out.txt  ', content: '\n' } },
      output: { toolName: 'write', args: { path: 'out.txt', content: '\n' } },
    },
    {
      input: {
        toolName: 'edit',
        args: { path: '  out.txt  ', edits: [{ oldText: ' before\n', newText: '\tafter\n' }] },
      },
      output: {
        toolName: 'edit',
        args: { path: 'out.txt', edits: [{ oldText: ' before\n', newText: '\tafter\n' }] },
      },
    },
    {
      input: { toolName: 'run', args: { command: '  npm test  ', timeoutMs: 60 } },
      output: { toolName: 'run', args: { command: 'npm test', timeoutMs: 60 } },
    },
    {
      input: { toolName: 'web_search', args: { query: '  current docs  ', timeFilter: 'month' } },
      output: { toolName: 'web_search', args: { query: 'current docs', timeFilter: 'month' } },
    },
    {
      input: { toolName: 'web_fetch', args: { url: '  https://example.com  ' } },
      output: { toolName: 'web_fetch', args: { url: 'https://example.com' } },
    },
  ];

  for (const fixture of cases) {
    assert.deepEqual(RepoNativeToolCallSchema.parse(fixture.input), fixture.output);
  }
});

test('canonical schema repairs path controls and recoverable command controls only', () => {
  assert.deepEqual(
    RepoNativeToolCallSchema.parse({ toolName: 'read', args: { path: 'dashboard\tests\react-env.ts' } }),
    { toolName: 'read', args: { path: String.raw`dashboard\tests\react-env.ts` } },
  );
  assert.deepEqual(
    RepoNativeToolCallSchema.parse({
      toolName: 'run',
      args: { command: 'grep -n x dashboard\tests\test.ts\necho done' },
    }),
    {
      toolName: 'run',
      args: { command: String.raw`grep -n x dashboard\tests\test.ts` + '\necho done' },
    },
  );
});

test('canonical schema preserves write and edit payloads verbatim', () => {
  const content = '\n\twrite payload\n';
  const oldText = '\n\told payload\n';
  const newText = '\n\tnew payload\n';

  assert.deepEqual(
    RepoNativeToolCallSchema.parse({ toolName: 'write', args: { path: 'out.txt', content } }),
    { toolName: 'write', args: { path: 'out.txt', content } },
  );
  assert.deepEqual(
    RepoNativeToolCallSchema.parse({
      toolName: 'edit',
      args: { path: 'out.txt', edits: [{ oldText, newText }] },
    }),
    { toolName: 'edit', args: { path: 'out.txt', edits: [{ oldText, newText }] } },
  );
});

test('ordinary and background runs share the maximum timeout, and every job action parses', () => {
  for (const call of [
    { toolName: 'run', args: { command: 'npm test', timeoutMs: MAX_RUN_TIMEOUT_MS } },
    { toolName: 'run', args: { command: 'npm test', background: true } },
    { toolName: 'run', args: { command: 'npm test', background: true, timeoutMs: MAX_RUN_TIMEOUT_MS } },
    { toolName: 'job', args: { action: 'wait', jobId: 'j1' } },
    { toolName: 'job', args: { action: 'wait', jobId: 'j1', waitMs: MAX_JOB_WAIT_MS } },
    { toolName: 'job', args: { action: 'output', jobId: 'j1' } },
    { toolName: 'job', args: { action: 'stop', jobId: 'j1' } },
    { toolName: 'job', args: { action: 'list' } },
  ]) {
    assert.equal(RepoNativeToolCallSchema.safeParse(call).success, true, JSON.stringify(call));
  }
});

test('canonical schema rejects malformed native arguments at the model boundary', () => {
  const calls = [
    { toolName: 'read', args: {} },
    { toolName: 'read', args: { path: 'x', offset: 0 } },
    { toolName: 'grep', args: { pattern: '   ' } },
    { toolName: 'grep', args: { pattern: 'x', ignoreCase: 'yes' } },
    { toolName: 'find', args: { pattern: '', limit: 1 } },
    { toolName: 'ls', args: { path: 7 } },
    { toolName: 'write', args: { path: 'x', content: '' } },
    { toolName: 'edit', args: { path: 'x', edits: [] } },
    { toolName: 'edit', args: { path: 'x', edits: [{ oldText: '', newText: '' }] } },
    { toolName: 'run', args: { command: 'npm test', timeout: 60 } },
    { toolName: 'run', args: { command: 'npm test', timeoutMs: 0 } },
    { toolName: 'run', args: { command: 'npm test', timeoutMs: MAX_RUN_TIMEOUT_MS + 1 } },
    { toolName: 'run', args: { command: 'npm test', outputMode: 'verbose' } },
    { toolName: 'run', args: { command: 'npm test', outputMode: 'full' } },
    { toolName: 'run', args: { command: 'npm test', background: true, timeoutMs: MAX_RUN_TIMEOUT_MS + 1 } },
    { toolName: 'run', args: { command: 'npm test', background: false, timeoutMs: MAX_RUN_TIMEOUT_MS + 1 } },
    { toolName: 'job', args: { action: 'wait' } },
    { toolName: 'job', args: { action: 'wait', jobId: 'j1', waitMs: MAX_JOB_WAIT_MS + 1 } },
    { toolName: 'job', args: { action: 'list', jobId: 'j1' } },
    { toolName: 'job', args: { action: 'restart', jobId: 'j1' } },
    { toolName: 'web_search', args: { query: 'x', timeFilter: 'decade' } },
    { toolName: 'web_fetch', args: { url: '   ' } },
    { toolName: 'unknown', args: {} },
    { toolName: 'read', args: { path: 'x', extra: true } },
  ];

  for (const call of calls) {
    assert.equal(RepoNativeToolCallSchema.safeParse(call).success, false, call.toolName);
  }
});

test('ls, grep, and find planner metadata describe path as repository-root relative', () => {
  for (const toolName of ['ls', 'grep', 'find'] as const) {
    const parameters = resolveRepoSearchPlannerToolDefinitions([toolName])[0]?.function.parameters;
    if (!parameters) {
      throw new Error(`Expected ${toolName} tool parameters.`);
    }
    const pathDescription = z.string().parse(asObject(asObject(parameters.properties).path).description);
    assert.match(pathDescription, /relative to the repository root/u, toolName);
  }
});

test('a run resolves one timeout from its own limit, else the common default', () => {
  assert.equal(resolveRunTimeoutMs({}), DEFAULT_RUN_TIMEOUT_MS);
  assert.equal(resolveRunTimeoutMs({ timeoutMs: 60_000 }), 60_000);
  assert.equal(resolveRunTimeoutMs({ timeoutMs: 600_000 }), 600_000);
});

test('run planner metadata documents automatic validation formatting and timeout', () => {
  const definition = resolveRepoSearchPlannerToolDefinitions(['run'])[0];
  if (!definition) {
    throw new Error('Expected the run tool definition.');
  }
  const parameters = definition.function.parameters;
  if (!parameters) {
    throw new Error('Expected run tool parameters.');
  }
  const properties = asObject(parameters.properties);
  assert.equal(properties.outputMode, undefined);
  const timeoutDescription = z.string().parse(asObject(properties.timeoutMs).description);
  assert.match(timeoutDescription, new RegExp(`default ${DEFAULT_RUN_TIMEOUT_MS}`, 'u'));
  assert.match(timeoutDescription, new RegExp(`max ${MAX_RUN_TIMEOUT_MS}`, 'u'));
  const runDescription = z.string().parse(definition.function.description);
  assert.match(runDescription, /automatically formatted.*digest.*final output lines/u);
});
