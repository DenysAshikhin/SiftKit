import test from 'node:test';
import assert from 'node:assert/strict';

import { readStreamErrorFrame } from '../src/llm-protocol/stream-error-frame.ts';
import {
  buildStreamErrorFrameError,
  ProviderContextLengthError,
  ProviderStreamErrorFrameError,
} from '../src/llm-protocol/stream-errors.ts';

test('reads an object error frame carrying a message and a code', () => {
  assert.deepEqual(
    readStreamErrorFrame({
      error: {
        message: 'Request length 210000 exceeds the context window',
        type: 'invalid_request_error',
        param: null,
        code: 'context_length_exceeded',
      },
    }),
    { message: 'Request length 210000 exceeds the context window', code: 'context_length_exceeded' },
  );
});

test('preserves safe diagnostic fields and the packet request id', () => {
  assert.deepEqual(
    readStreamErrorFrame({
      request_id: 'req-stream-42',
      error: {
        message: 'upstream rejected generation',
        code: 'upstream_failure',
        source: 'tabbyapi',
        exception: 'RuntimeError',
        cause: 'worker stopped',
      },
    }),
    {
      message: 'upstream rejected generation',
      code: 'upstream_failure',
      source: 'tabbyapi',
      exception: 'RuntimeError',
      cause: 'worker stopped',
      requestId: 'req-stream-42',
    },
  );
});

test('reads a TabbyAPI abort frame that has no code', () => {
  assert.deepEqual(
    readStreamErrorFrame({
      error: { message: 'Chat completion aborted. Please check the server console.', trace: null },
    }),
    { message: 'Chat completion aborted. Please check the server console.', code: null },
  );
});

test('reads a bare string error frame', () => {
  assert.deepEqual(
    readStreamErrorFrame({ error: 'upstream connection reset' }),
    { message: 'upstream connection reset', code: null },
  );
});

test('falls back to a placeholder when the frame carries no usable message', () => {
  assert.deepEqual(
    readStreamErrorFrame({ error: {} }),
    { message: 'provider reported an unspecified stream error', code: null },
  );
  assert.deepEqual(
    readStreamErrorFrame({ error: '   ' }),
    { message: 'provider reported an unspecified stream error', code: null },
  );
});

test('returns null for ordinary delta frames', () => {
  assert.equal(readStreamErrorFrame({ choices: [{ delta: { content: 'hello' } }] }), null);
  assert.equal(readStreamErrorFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }), null);
});

test('returns null only when the error key is absent or null', () => {
  assert.equal(readStreamErrorFrame({}), null);
  assert.equal(readStreamErrorFrame({ error: null }), null);
  assert.equal(readStreamErrorFrame({ choices: [{ delta: { content: 'hi' } }], error: null }), null);
});

test('renders an error frame whose payload is not the documented shape', () => {
  const frame = readStreamErrorFrame({
    error: { message: { detail: 'secret context overflow' }, code: 7, trace: 'private trace' },
  });
  assert.ok(frame);
  assert.equal(frame.code, null);
  assert.equal(frame.message, 'provider reported an unspecified stream error');
  assert.doesNotMatch(frame.message, /secret|private/u);
});

const TEST_URL = 'http://user:secret@127.0.0.1:8098/v1/chat/completions?token=private';

test('a generic error frame becomes a ProviderStreamErrorFrameError carrying the server text', () => {
  const error = buildStreamErrorFrameError(TEST_URL, {
    message: 'Chat completion aborted. Please check the server console.',
    code: null,
  }, 'req-generic-7');

  assert.ok(error instanceof ProviderStreamErrorFrameError);
  assert.equal(error.serverMessage, 'Chat completion aborted. Please check the server console.');
  assert.equal(error.serverCode, null);
  assert.equal(error.url, TEST_URL);
  assert.equal(error.requestId, 'req-generic-7');
  assert.equal(error.retryMessage, error.serverMessage);
  assert.match(error.message, /Chat completion aborted\. Please check the server console\./u);
  assert.equal(error.name, 'ProviderStreamErrorFrameError');
  assert.match(error.message, /code=generation_failed/u);
  assert.match(error.message, /request_id=req-generic-7/u);
  assert.doesNotMatch(error.message, /code=none|127\.0\.0\.1|secret|private/u);
  assert.doesNotMatch(error.message, /\[DONE\] sentinel/u);
});

test('a context_length_exceeded frame becomes a ProviderContextLengthError', () => {
  const error = buildStreamErrorFrameError(TEST_URL, {
    message: 'Request length 210000 exceeds the context window',
    code: 'context_length_exceeded',
  }, 'req-context-8');

  assert.ok(error instanceof ProviderContextLengthError);
  assert.equal(error.serverMessage, 'Request length 210000 exceeds the context window');
  assert.equal(error.serverCode, 'context_length_exceeded');
  assert.equal(error.url, TEST_URL);
  assert.equal(error.requestId, 'req-context-8');
  assert.equal(error.retryMessage, error.serverMessage);
  assert.match(error.message, /rejected the prompt as too long/u);
  assert.match(error.message, /request_id=req-context-8/u);
  assert.doesNotMatch(error.message, /127\.0\.0\.1|secret|private/u);
});

test('an unrecognised code stays a generic stream error and keeps the code', () => {
  const error = buildStreamErrorFrameError(TEST_URL, {
    message: 'nope',
    code: 'rate_limit_exceeded',
    source: 'provider',
  });

  assert.ok(error instanceof ProviderStreamErrorFrameError);
  assert.equal(error.serverCode, 'rate_limit_exceeded');
  assert.equal(error.retryMessage, 'nope');
  assert.match(error.message, /source=provider/u);
  assert.match(error.message, /code=rate_limit_exceeded/u);
});
