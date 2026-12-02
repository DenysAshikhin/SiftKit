import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentLoopFinishAction } from '../src/agent-loop/types.ts';
import { JsonObjectSchema, type JsonObject } from '../src/lib/json-types.ts';
import type { InferenceToolCall } from '../src/llm-protocol/types.ts';
import { completeLiveContent } from '../src/llm-protocol/live-narration.ts';
import { z } from '../src/lib/zod.ts';
import { buildPlannerJsonSchema, type PlannerToolDefinition } from '../src/planner-protocol/json-schema.ts';
import {
  formatRejectedCallCut,
  NativePlannerResponseError,
  NativePlannerToolCallError,
  parseNativePlannerActions as parseNativePlannerActionsFromResult,
  type NativePlannerActionOptions,
} from '../src/planner-protocol/native-actions.ts';
import { resolveRepoSearchPlannerToolDefinitions } from '../src/repo-search/planner-protocol.ts';

function parseNativePlannerActions(
  response: { text: string; toolCalls: InferenceToolCall[] },
  options: NativePlannerActionOptions,
) {
  return parseNativePlannerActionsFromResult({
    ...completeLiveContent(response.text, response.toolCalls.length > 0),
    toolCalls: response.toolCalls,
  }, options);
}

const GitStatusArgumentsSchema = z.strictObject({
  operation: z.literal('status'),
}).transform((value) => JsonObjectSchema.parse(value));

const FinishArgumentsSchema = z.strictObject({
  classification: z.enum(['summary', 'command_failure', 'unsupported_input']),
  raw_review_required: z.boolean(),
  output: z.string().trim().min(1),
  review_note: z.string().trim().min(1).optional(),
}).transform((value): AgentLoopFinishAction => ({
  kind: 'finish',
  text: value.output,
  classification: value.classification,
  rawReviewRequired: value.raw_review_required,
  rawAction: JsonObjectSchema.parse(value),
}));

function definition(
  name: string,
  argumentSchema: z.ZodType<JsonObject>,
  exampleArgs: JsonObject,
): PlannerToolDefinition {
  return {
    kind: 'tool',
    type: 'function',
    argumentSchema,
    exampleArgs,
    function: {
      name,
      description: `${name} test tool`,
      parameters: buildPlannerJsonSchema(argumentSchema),
    },
  };
}

function finishDefinition(
  name: string,
  argumentSchema: z.ZodType<AgentLoopFinishAction>,
  exampleArgs: JsonObject,
): PlannerToolDefinition {
  return {
    kind: 'finish',
    type: 'function',
    argumentSchema,
    exampleArgs,
    function: {
      name,
      description: `${name} test tool`,
      parameters: buildPlannerJsonSchema(argumentSchema),
    },
  };
}

const EditArgumentsSchema = z.strictObject({
  path: z.string().min(1),
  edits: z.array(z.strictObject({
    oldText: z.string().min(1),
    newText: z.string(),
  })).min(1),
}).transform((value) => JsonObjectSchema.parse(value));

const toolDefinitions = [
  definition('git', GitStatusArgumentsSchema, { operation: 'status' }),
  definition('edit', EditArgumentsSchema, {
    path: 'README.md',
    edits: [{ oldText: 'a', newText: 'b' }],
  }),
];
const summaryToolDefinitions = [
  ...toolDefinitions,
  finishDefinition('finish', FinishArgumentsSchema, {
    classification: 'summary',
    raw_review_required: false,
    output: 'done',
  }),
];

function call(id: string, name: string, args: JsonObject): InferenceToolCall {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

test('content without tool calls is a repo-search finish', () => {
  assert.deepEqual(
    parseNativePlannerActions(
      { text: 'final answer', toolCalls: [] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    [{ kind: 'finish', text: 'final answer' }],
  );
});

test('content with tool calls maps only the native batch', () => {
  assert.deepEqual(
    parseNativePlannerActions(
      {
        text: 'Checking both facts.',
        toolCalls: [
          call('provider-1', 'git', { operation: 'status' }),
          call('provider-2', 'git', { operation: 'status' }),
        ],
      },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    [
      { kind: 'tool', callId: 'provider-1', toolName: 'git', args: { operation: 'status' } },
      { kind: 'tool', callId: 'provider-2', toolName: 'git', args: { operation: 'status' } },
    ],
  );
});

test('empty responses are invalid', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: '  ', toolCalls: [] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    NativePlannerResponseError,
  );
});

test('a response whose narration is empty after classification is invalid, not an empty finish', () => {
  // A nameless native tool delta yields no call but ends narration before any content.
  assert.throws(
    () => parseNativePlannerActionsFromResult(
      { text: '', narrationText: '', rawText: 'trailing', toolCalls: [] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerResponseError && /no answer content/u.test(error.message),
  );
});

test('unknown tools fail on their provider call id', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: '', toolCalls: [call('unknown-1', 'shell', { command: 'dir' })] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerToolCallError
      && error.callId === 'unknown-1'
      && error.toolName === 'shell'
      && /Allowed tools: git/u.test(error.message),
  );
});

test('invalid arguments fail on their provider call id and field', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: '', toolCalls: [call('invalid-1', 'git', { operation: 'log' })] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerToolCallError
      && error.callId === 'invalid-1'
      && error.toolName === 'git'
      && /operation/u.test(error.message),
  );
});

test('a call re-sending the shortened copy of a rejected call is refused with a re-send instruction', () => {
  const shortened = { path: 'README.md', edits: [{ oldText: `const answer = 42;${formatRejectedCallCut(900)}`, newText: 'b' }] };
  assert.throws(
    () => parseNativePlannerActions(
      { text: '', toolCalls: [call('copied-1', 'edit', shortened)] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerToolCallError
      && error.callId === 'copied-1'
      && error.message === 'Tool "edit" was called with the shortened copy SiftKit keeps of a rejected call; re-send the call with its complete arguments.',
  );
});

test('an edit whose text only mentions a cut is parsed normally', () => {
  const args = { path: 'README.md', edits: [{ oldText: 'chars cut from this rejected call', newText: '…[+12 chars]' }] };
  const [action] = parseNativePlannerActions(
    { text: '', toolCalls: [call('plain-1', 'edit', args)] },
    { toolDefinitions, contentWithoutTools: 'finish' },
  );
  assert.deepEqual(action, { kind: 'tool', callId: 'plain-1', toolName: 'edit', args });
});

test('valid tool-call markup in content without native tool calls is rejected as malformed markup', () => {
  const text = '<tool_call><function=git><parameter=operation>status</parameter></function></tool_call>';
  assert.throws(
    () => parseNativePlannerActions({ text, toolCalls: [] }, { toolDefinitions, contentWithoutTools: 'finish' }),
    (error) => error instanceof NativePlannerResponseError
      && error.message === 'Planner returned malformed tool-call markup that could not be parsed. Re-emit the tool call as valid markup, '
        + 'or finish by returning the answer with any markup examples quoted in backticks.',
  );
  assert.throws(
    () => parseNativePlannerActions({ text, toolCalls: [] }, { toolDefinitions: summaryToolDefinitions, contentWithoutTools: 'invalid' }),
    (error) => error instanceof NativePlannerResponseError
      && error.message === 'Planner returned malformed tool-call markup that could not be parsed. Re-emit the tool call as valid markup.',
  );
});

test('summary finish tool preserves every field accepted by its authoritative schema', () => {
  assert.deepEqual(
    parseNativePlannerActions(
      {
        text: '',
        toolCalls: [call('finish-1', 'finish', {
          classification: 'command_failure',
          raw_review_required: true,
          output: 'build failed',
          review_note: 'captured by the authoritative schema',
        })],
      },
      {
        toolDefinitions: summaryToolDefinitions,
        contentWithoutTools: 'invalid',
      },
    ),
    [{
      kind: 'finish',
      text: 'build failed',
      classification: 'command_failure',
      rawReviewRequired: true,
      rawAction: {
        classification: 'command_failure',
        raw_review_required: true,
        output: 'build failed',
        review_note: 'captured by the authoritative schema',
      },
    }],
  );
});

test('summary content without a finish tool is invalid', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: 'unstructured answer', toolCalls: [] },
      {
        toolDefinitions: summaryToolDefinitions,
        contentWithoutTools: 'invalid',
      },
    ),
    NativePlannerResponseError,
  );
});

test('finish content quoting the tool-call opener in inline code finishes', () => {
  const text = 'Fallback parses `<tool_call>` markup from text.';
  assert.deepEqual(
    parseNativePlannerActions(
      { text, toolCalls: [] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    [{ kind: 'finish', text }],
  );
});

test('finish content quoting partial markup in a fenced block finishes', () => {
  const text = 'The textual dialect looks like:\n```\n<tool_call><function=read>\n```\nand is parsed as a fallback.';
  assert.deepEqual(
    parseNativePlannerActions(
      { text, toolCalls: [] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    [{ kind: 'finish', text }],
  );
});

test('finish content mentioning function and parameter tags without the opener finishes', () => {
  const text = 'Markup uses <function=name> and <parameter=key> tags inside the call block.';
  assert.deepEqual(
    parseNativePlannerActions(
      { text, toolCalls: [] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    [{ kind: 'finish', text }],
  );
});

test('bare unclosed tool-call opener is rejected as malformed markup with finish guidance', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: 'Let me call <tool_call><function=git>', toolCalls: [] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerResponseError
      && /malformed tool-call markup/u.test(error.message)
      && /finish by returning/u.test(error.message),
  );
});

test('bare tool-call block without a function tag is rejected as malformed markup', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: '<tool_call>not a function</tool_call>', toolCalls: [] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerResponseError
      && /malformed tool-call markup/u.test(error.message)
      && /finish by returning/u.test(error.message),
  );
});

test('summary content quoting the opener in inline code keeps the content-without-tools message', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: 'The fallback scans for `<tool_call>` markers.', toolCalls: [] },
      { toolDefinitions: summaryToolDefinitions, contentWithoutTools: 'invalid' },
    ),
    (error) => error instanceof NativePlannerResponseError
      && /content without a valid tool call/u.test(error.message),
  );
});

test('summary bare malformed markup is rejected without finish guidance', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: '<tool_call>not a function</tool_call>', toolCalls: [] },
      { toolDefinitions: summaryToolDefinitions, contentWithoutTools: 'invalid' },
    ),
    (error) => error instanceof NativePlannerResponseError
      && /malformed tool-call markup/u.test(error.message)
      && !/finish by returning/u.test(error.message),
  );
});

test('JSON-stringified array argument is repaired to a real array', () => {
  const edits = [
    { oldText: 'Verified: 161/161 unit tests', newText: 'Verified: 167/167 unit tests' },
    { oldText: 'TabbyAPI: 161/161 tests', newText: 'TabbyAPI: 167/167 tests' },
  ];
  assert.deepEqual(
    parseNativePlannerActions(
      {
        text: '',
        toolCalls: [call('edit-1', 'edit', { path: 'docs/handoff.md', edits: JSON.stringify(edits) })],
      },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    [{ kind: 'tool', callId: 'edit-1', toolName: 'edit', args: { path: 'docs/handoff.md', edits } }],
  );
});

test('JSON-stringified object argument is repaired to a real object', () => {
  const inner = { oldText: 'a', newText: 'b' };
  assert.deepEqual(
    parseNativePlannerActions(
      {
        text: '',
        toolCalls: [call('edit-2', 'edit', { path: 'README.md', edits: [JSON.stringify(inner)] })],
      },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    [{ kind: 'tool', callId: 'edit-2', toolName: 'edit', args: { path: 'README.md', edits: [inner] } }],
  );
});

const FlagArgumentsSchema = z.strictObject({
  command: z.string().min(1),
  background: z.boolean().optional(),
}).transform((value) => JsonObjectSchema.parse(value));
const flagDefinitions = [definition('flag', FlagArgumentsSchema, { command: 'npm test', background: false })];

// Real case (audit finding): run.background arrived as the JSON string 'true' or 'false'.
test('a stringified boolean literal is repaired to a real boolean', () => {
  for (const [sent, expected] of [['true', true], ['false', false]] as const) {
    assert.deepEqual(
      parseNativePlannerActions(
        { text: '', toolCalls: [call('flag-1', 'flag', { command: 'npm test', background: sent })] },
        { toolDefinitions: flagDefinitions, contentWithoutTools: 'finish' },
      ),
      [{ kind: 'tool', callId: 'flag-1', toolName: 'flag', args: { command: 'npm test', background: expected } }],
    );
  }
});

// Real case (audit finding): record_review.criteria.0.met arrived as the string 'true'.
test('a stringified boolean inside an array item is repaired in place', () => {
  const CriteriaSchema = z.strictObject({
    criteria: z.array(z.strictObject({ index: z.number().int(), met: z.boolean() })).min(1),
  }).transform((value) => JsonObjectSchema.parse(value));
  assert.deepEqual(
    parseNativePlannerActions(
      { text: '', toolCalls: [call('flag-2', 'flag2', { criteria: [{ index: 0, met: 'true' }, { index: 1, met: 'false' }] })] },
      { toolDefinitions: [definition('flag2', CriteriaSchema, { criteria: [{ index: 0, met: true }] })], contentWithoutTools: 'finish' },
    ),
    [{ kind: 'tool', callId: 'flag-2', toolName: 'flag2', args: { criteria: [{ index: 0, met: true }, { index: 1, met: false }] } }],
  );
});

const CapSchema = z.strictObject({
  n0: z.strictObject({ n1: z.strictObject({ n2: z.strictObject({ n3: z.strictObject({ n4: z.boolean() }) }) }) }),
}).transform((value) => JsonObjectSchema.parse(value));

test('a stringified boolean inside a stringified object is repaired across rounds', () => {
  const within = { n0: JSON.stringify({ n1: { n2: { n3: { n4: 'true' } } } }) };
  assert.deepEqual(
    parseNativePlannerActions({ text: '', toolCalls: [call('cap-2', 'cap', within)] },
      { toolDefinitions: [definition('cap', CapSchema, { n0: { n1: { n2: { n3: { n4: false } } } } })], contentWithoutTools: 'finish' }),
    [{ kind: 'tool', callId: 'cap-2', toolName: 'cap', args: { n0: { n1: { n2: { n3: { n4: true } } } } } }],
  );
});

test('the repair cap still bounds the rounds, for booleans as for objects', () => {
  let inner = 'true';
  for (let level = 4; level >= 1; level -= 1) inner = JSON.stringify({ [`n${String(level)}`]: inner });
  assert.throws(
    () => parseNativePlannerActions({ text: '', toolCalls: [call('cap-1', 'cap', { n0: inner })] },
      { toolDefinitions: [definition('cap', CapSchema, { n0: { n1: { n2: { n3: { n4: false } } } } })], contentWithoutTools: 'finish' }),
    (error) => error instanceof NativePlannerToolCallError && /invalid "n0\.n1\.n2\.n3\.n4"/u.test(error.message),
  );
});

test('unparseable junk where a boolean is expected still fails on the field', () => {
  for (const junk of ['maybe', 'TRUE', '1']) {
    assert.throws(
      () => parseNativePlannerActions(
        { text: '', toolCalls: [call('flag-3', 'flag', { command: 'npm test', background: junk })] },
        { toolDefinitions: flagDefinitions, contentWithoutTools: 'finish' },
      ),
      (error) => error instanceof NativePlannerToolCallError
        && error.callId === 'flag-3'
        && /invalid "background"/u.test(error.message),
    );
  }
});

test('non-JSON string where an array is expected still fails on the field', () => {
  assert.throws(
    () => parseNativePlannerActions(
      {
        text: '',
        toolCalls: [call('edit-3', 'edit', { path: 'README.md', edits: 'replace 161 with 167' })],
      },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerToolCallError
      && error.callId === 'edit-3'
      && /edits/u.test(error.message),
  );
});

test('malformed JSON where an array is expected names the parse error so the model can repair it', () => {
  assert.throws(
    () => parseNativePlannerActions(
      {
        text: '',
        toolCalls: [call('edit-4', 'edit', { path: 'README.md', edits: '[{"oldText": "a", "newText": "b"}}]' })],
      },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerToolCallError
      && /invalid "edits": Invalid input: expected array, received string; the string is not valid JSON: Expected ',' or '\]' after array element in JSON at position 33 \(line 1 column 34\), near: "a", "newText": "b"\}\}\]; expected shape: \[\{"oldText": "…", "newText": "…"\}\]$/u
        .test(error.message),
  );
});

test('arguments sent whole inside their only argument, as a JSON string or an object, are read from it', () => {
  const args = { path: 'README.md', edits: [{ oldText: 'a', newText: 'b' }] };
  for (const wrapped of [JSON.stringify(args), args]) {
    assert.deepEqual(
      parseNativePlannerActions(
        { text: '', toolCalls: [call('edit-5', 'edit', { edits: wrapped })] },
        { toolDefinitions, contentWithoutTools: 'finish' },
      ),
      [{ kind: 'tool', callId: 'edit-5', toolName: 'edit', args }],
    );
  }
});

test('an object under the only argument is not read as the arguments when it names fields the tool lacks', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: '', toolCalls: [call('edit-6', 'edit', { edits: JSON.stringify({ path: 'README.md', unrelated: 1 }) })] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerToolCallError && /invalid "path"/u.test(error.message),
  );
});

test('a field of the wrong structure names the shape it expects', () => {
  assert.throws(
    () => parseNativePlannerActions(
      { text: '', toolCalls: [call('edit-7', 'edit', { path: 'README.md', edits: 'replace 161 with 167' })] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerToolCallError
      && /invalid "edits": Invalid input: expected array, received string; .*; expected shape: \[\{"oldText": "…", "newText": "…"\}\]$/u
        .test(error.message),
  );
});

test('the expected shape stops two levels down', () => {
  const NestedSchema = z.strictObject({
    update: z.array(z.strictObject({ taskId: z.string(), set: z.strictObject({ title: z.string() }).partial() })),
  }).transform((value) => JsonObjectSchema.parse(value));
  assert.throws(
    () => parseNativePlannerActions(
      { text: '', toolCalls: [call('nested-1', 'nested', { update: 'none' })] },
      { toolDefinitions: [definition('nested', NestedSchema, { update: [] })], contentWithoutTools: 'finish' },
    ),
    (error) => error instanceof NativePlannerToolCallError
      && error.message.endsWith('expected shape: [{"taskId": "…", "set": {…}}]'),
  );
});

const ChildrenSchema = z.strictObject({ children: z.array(z.strictObject({ taskId: z.string(), purpose: z.string() })) })
  .transform((value) => JsonObjectSchema.parse(value));
const UpdateSchema = z.strictObject({
  update: z.array(z.strictObject({ taskId: z.string(), set: z.strictObject({ title: z.string() }).partial() })),
}).transform((value) => JsonObjectSchema.parse(value));

function nestedError(schema: z.ZodType<JsonObject>, example: JsonObject, args: JsonObject): string {
  try {
    parseNativePlannerActions({ text: '', toolCalls: [call('nested-2', 'nested', args)] },
      { toolDefinitions: [definition('nested', schema, example)], contentWithoutTools: 'finish' });
  } catch (error) {
    if (error instanceof NativePlannerToolCallError) return error.message;
    throw error;
  }
  throw new Error('The arguments were accepted.');
}

test('an unknown key names where that key belongs and the shape around it, down to its fields', () => {
  const child = { taskId: 'a', purpose: 'p' };
  assert.equal(nestedError(ChildrenSchema, { children: [] }, { children: [child], taskId: 'a' }),
    'Tool "nested" has invalid "arguments": Unrecognized key: "taskId"; "taskId" belongs at children[].taskId; '
      + 'expected shape: {"children": [{"taskId": "…", "purpose": "…"}]}');
  assert.equal(nestedError(ChildrenSchema, { children: [] }, { children: [child], bogus: 1 }),
    'Tool "nested" has invalid "arguments": Unrecognized key: "bogus"; expected shape: {"children": [{"taskId": "…", "purpose": "…"}]}',
    'a key the tool has nowhere still gets the shape');
  assert.equal(nestedError(UpdateSchema, { update: [] }, { update: [{ taskId: 'a', set: {}, title: 'x' }] }),
    'Tool "nested" has invalid "update.0": Unrecognized key: "title"; "title" belongs at update[].set.title; '
      + 'expected shape: {"taskId": "…", "set": {"title": "…"}}');
});

test('a command sent with raw Windows backslashes reaches the tool with them intact', () => {
  const CommandSchema = z.strictObject({ command: z.string() }).transform((value) => JsonObjectSchema.parse(value));
  const raw: InferenceToolCall = { id: 'raw-1', type: 'function',
    function: { name: 'check', arguments: String.raw`{"command":"node .\src\test-runner\run-tests.ts orchestrator"}` } };
  const [action] = parseNativePlannerActions({ text: '', toolCalls: [raw] },
    { toolDefinitions: [definition('check', CommandSchema, { command: 'npm test' })], contentWithoutTools: 'finish' });
  assert.equal(action?.kind === 'tool' ? action.args.command : null, String.raw`node .\src\test-runner\run-tests.ts orchestrator`);
});

test('an error inside an array item names the shape of the item around it', () => {
  assert.equal(nestedError(UpdateSchema, { update: [] }, { update: [{ set: { title: 'x' } }] }),
    'Tool "nested" has invalid "update.0.taskId": Invalid input: expected string, received undefined; '
      + 'expected shape of "update.0": {"taskId": "…", "set": {"title": "…"}}');
});

test('JSON-looking text in a string-typed argument is left untouched', () => {
  assert.deepEqual(
    parseNativePlannerActions(
      {
        text: '',
        toolCalls: [call('edit-4', 'edit', {
          path: '[not-json].md',
          edits: [{ oldText: '["x"]', newText: '{"y":1}' }],
        })],
      },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    [{
      kind: 'tool',
      callId: 'edit-4',
      toolName: 'edit',
      args: { path: '[not-json].md', edits: [{ oldText: '["x"]', newText: '{"y":1}' }] },
    }],
  );
});

test('finish content quoting a complete tool-call example in a fenced block finishes', () => {
  const text = [
    'A full example of the textual dialect:',
    '```',
    '<tool_call><function=git><parameter=operation>status</parameter></function></tool_call>',
    '```',
    'It is parsed as a fallback.',
  ].join('\n');
  assert.deepEqual(
    parseNativePlannerActions(
      { text, toolCalls: [] },
      { toolDefinitions, contentWithoutTools: 'finish' },
    ),
    [{ kind: 'finish', text }],
  );
});

// Real case (run 774d7a22, turn 51): the orchestrator sent its whole plan as a JSON string that stopped after tasks.
test('save_plan accepts a plan sent as a JSON string, and a truncated one names where it broke and the full shape', () => {
  const definitions = resolveRepoSearchPlannerToolDefinitions(['save_plan']);
  const [savePlan] = definitions;
  if (savePlan === undefined) assert.fail('save_plan has no definition.');
  const plan = JsonObjectSchema.parse(savePlan.exampleArgs.plan);
  assert.deepEqual(
    parseNativePlannerActions({ text: '', toolCalls: [call('plan-1', 'save_plan', { plan: JSON.stringify(plan) })] }, { toolDefinitions: definitions, contentWithoutTools: 'finish' }),
    [{ kind: 'tool', callId: 'plan-1', toolName: 'save_plan', args: { plan } }],
  );
  const truncated = JSON.stringify({ goal: plan.goal, constraints: plan.constraints, tasks: plan.tasks }).slice(0, -1);
  assert.throws(
    () => parseNativePlannerActions({ text: '', toolCalls: [call('plan-2', 'save_plan', { plan: truncated })] }, { toolDefinitions: definitions, contentWithoutTools: 'finish' }),
    (error) => error instanceof NativePlannerToolCallError
      && error.message.includes(`the string is not valid JSON: Expected ',' or '}' after property value in JSON at position ${String(truncated.length)}`)
      && error.message.endsWith('expected shape: {"goal": "…", "constraints": ["…"], "tasks": [{…}], "finalVerification": […]}'),
  );
});
