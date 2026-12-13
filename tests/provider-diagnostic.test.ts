import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatProviderDiagnostic,
  formatProviderResponse,
  readProviderDiagnostic,
} from '../src/llm-protocol/provider-diagnostic.ts';

test('preserves OS error codes and strips quoted paths, identifiers and echoed prompt fields', () => {
  const detail = formatProviderResponse(JSON.stringify({ error: {
    code: 'vision_decode', request_id: 'sk-secretcredential', message: 'Cannot read "C:\\private folder\\hidden.png".',
    cause: '[WinError 1450] Insufficient resources', input: 'hidden-prompt',
  } }), { code: 'generation_failed', requestId: 'local-5' });
  assert.match(detail, /WinError 1450/u);
  assert.match(detail, /request_id=local-5/u);
  assert.doesNotMatch(detail, /private|folder|hidden|secretcredential/u);
});

test('reads a nested provider error without echoing unrelated fields', () => {
  const diagnostic = readProviderDiagnostic({
    status: 500,
    error: {
      message: 'model failed to load',
      code: 'model_load_failed',
      request_id: 'req-123',
      metadata: { prompt: 'do not forward this' },
    },
  });

  assert.deepEqual(diagnostic, {
    message: 'model failed to load',
    code: 'model_load_failed',
    requestId: 'req-123',
  });
});

test('retains a specific code when a response includes a nested detail and a null error', () => {
  const diagnostic = readProviderDiagnostic({ error: null, detail: { code: 'invalid_image', message: 'Image decoding failed' } });
  assert.equal(diagnostic.code, 'invalid_image');
  assert.equal(diagnostic.message, 'Image decoding failed');
});

test('extracts safe Tabby traceback metadata from an unfamiliar exception', () => {
  const diagnostic = readProviderDiagnostic({
    detail: {
      trace: [
        'Traceback (most recent call last):',
        '  File "C:\\secrets\\service\\loader.py", line 22, in load',
        '  File "/srv/tabby/draft_confidence.py", line 103, in check',
        'OverflowError: prompt=private words token=top-secret',
      ],
    },
  });

  assert.equal(diagnostic.message, 'OverflowError');
  assert.equal(diagnostic.code, null);
  assert.equal(diagnostic.exception, 'OverflowError');
  assert.equal(diagnostic.source, 'draft_confidence.py:103');
  assert.equal(diagnostic.cause, 'prompt=[redacted] token=[redacted]');
  assert.doesNotMatch(JSON.stringify(diagnostic), /C:\\secrets|\/srv\/tabby|top-secret|private words/u);
});

test('formats provider diagnostics with sanitized context fallbacks', () => {
  const formatted = formatProviderDiagnostic(
    {
      message: 'request failed',
      code: null,
      requestId: 'bad request id',
      exception: 'RuntimeError',
      source: 'C:\\service\\worker.py:9',
      cause: 'authorization: Bearer secret-value',
    },
    { code: 'provider_stream_error', requestId: 'req-456', instanceId: 'tabby-main' },
  );

  assert.match(formatted, /code=provider_stream_error/u);
  assert.match(formatted, /request_id=req-456/u);
  assert.match(formatted, /instance=tabby-main/u);
  assert.match(formatted, /exception=RuntimeError/u);
  assert.match(formatted, /source=worker\.py:9/u);
  assert.doesNotMatch(formatted, /bad request id|secret-value|C:\\service/u);
});

test('formats malformed provider responses with a stable placeholder', () => {
  const formatted = formatProviderResponse(
    '{ definitely not json }',
    { code: 'transport_error', requestId: 'req-789' },
  );

  assert.equal(formatted, 'provider reported an unspecified stream error (code=transport_error, request_id=req-789)');
});

test('keeps a safe message when a provider sends a null trace', () => {
  const diagnostic = readProviderDiagnostic({ error: { message: 'safe backend message', trace: null } });

  assert.equal(diagnostic.message, 'safe backend message');
  assert.equal(diagnostic.code, null);
  assert.equal(diagnostic.exception, undefined);
  assert.equal(diagnostic.source, undefined);
});

test('uses the stable placeholder when a provider has no diagnostic details', () => {
  const formatted = formatProviderResponse('{"detail":null}', { code: 'backend_failure' });

  assert.equal(formatted, 'provider reported an unspecified stream error (code=backend_failure)');
});

test('redacts bearer credentials from diagnostic messages', () => {
  const diagnostic = readProviderDiagnostic({ message: 'authorization: Bearer super-secret-value' });

  assert.equal(diagnostic.message, 'authorization: [redacted]');
  assert.doesNotMatch(diagnostic.message, /super-secret-value/u);
});

test('reports only the basename and line from arbitrary traceback paths', () => {
  const diagnostic = readProviderDiagnostic({
    trace: 'Traceback (most recent call last):\n  File "/arbitrary/private/worker.py", line 7, in run\nUnrecognizedProviderThing: failed',
  });

  assert.equal(diagnostic.exception, 'UnrecognizedProviderThing');
  assert.equal(diagnostic.source, 'worker.py:7');
  assert.equal(diagnostic.cause, 'failed');
  assert.doesNotMatch(JSON.stringify(diagnostic), /\/arbitrary\/private/u);
});

test('extracts traceback metadata when the stack is embedded in the message', () => {
  const diagnostic = readProviderDiagnostic({
    message: 'Traceback (most recent call last): File "/tmp/worker.py", line 19, in run UnknownProviderFailure: stopped',
  });

  assert.equal(diagnostic.message, 'UnknownProviderFailure');
  assert.equal(diagnostic.exception, 'UnknownProviderFailure');
  assert.equal(diagnostic.source, 'worker.py:19');
  assert.equal(diagnostic.cause, 'stopped');
});

test('keeps FastAPI validation messages without forwarding input fields', () => {
  const diagnostic = readProviderDiagnostic({
    detail: [{ type: 'value_error', loc: ['body'], msg: 'invalid request', input: 'secret prompt' }],
  });

  assert.equal(diagnostic.message, 'invalid request');
  assert.doesNotMatch(JSON.stringify(diagnostic), /secret prompt|input/u);
});
