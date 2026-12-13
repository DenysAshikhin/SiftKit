import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { parseJsonValueText } from '../src/lib/json.ts';
import { isJsonObject, type JsonObject } from '../src/lib/json-types.ts';
import {
  buildCacheHandoffSequence,
  runCacheHandoffBenchmark,
  type CacheHandoffBenchmarkOptions,
} from '../bench/repro/exl3-cache-handoff.ts';

type FakeEngineOptions = {
  failEncode?: boolean;
  omitUsage?: boolean;
};

async function readBody(request: http.IncomingMessage): Promise<JsonObject> {
  let text = '';
  for await (const chunk of request) text += String(chunk);
  const value = parseJsonValueText(text);
  assert.ok(isJsonObject(value));
  return value;
}

async function startFakeEngine(options: FakeEngineOptions = {}): Promise<{
  baseUrl: string;
  chatLabels: string[];
  close: () => Promise<void>;
}> {
  const chatLabels: string[] = [];
  const server = http.createServer(async (request, response) => {
    const body = await readBody(request);
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    if (request.url === '/v1/token/encode') {
      if (options.failEncode) {
        response.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"tokenizer unavailable"}');
        return;
      }
      const text = JSON.stringify(body.text);
      const length = Math.max(1, Math.ceil(text.length / 4));
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tokens: [], length }));
      return;
    }
    if (request.url === '/v1/chat/completions') {
      const messages = body.messages;
      assert.ok(Array.isArray(messages));
      const first = messages[0];
      assert.ok(isJsonObject(first));
      const content = first.content;
      if (typeof content !== 'string') throw new Error('expected a string user message');
      const label = content.includes('label=A') ? 'A' : 'B';
      chatLabels.push(label);
      assert.deepEqual(body.stream_options, { include_usage: true });
      if (options.omitUsage) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [] }));
        return;
      }
      const promptTokens = Math.max(1, Math.ceil(content.length / 4));
      const cachedTokens = chatLabels.length > 1 && chatLabels[chatLabels.length - 2] === label ? promptTokens : 0;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: 'ok' } }],
        usage: {
          prompt_tokens: promptTokens,
          prompt_tokens_details: { cached_tokens: cachedTokens },
          prompt_time: 0.25,
          prompt_tokens_per_sec: promptTokens / 0.25,
          completion_tokens: 2,
          completion_time: 0.1,
          completion_tokens_per_sec: 20,
        },
      }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    chatLabels,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function options(baseUrl: string): CacheHandoffBenchmarkOptions {
  return {
    baseUrl,
    model: 'fake-model',
    contextTokens: 2_000,
    generationTokens: 8,
    headroomTokens: 128,
    alternations: 2,
  };
}

test('builds warm baselines followed by at least two A/B alternations', () => {
  assert.deepEqual(buildCacheHandoffSequence(2), ['A', 'A', 'B', 'B', 'A', 'B', 'A', 'B']);
  assert.deepEqual(buildCacheHandoffSequence(3), ['A', 'A', 'B', 'B', 'A', 'B', 'A', 'B', 'A', 'B']);
  assert.throws(() => buildCacheHandoffSequence(1), /at least two alternations/u);
});

test('runs two measured synthetic contexts and records exact cache/prefill usage', async () => {
  const engine = await startFakeEngine();
  try {
    const report = await runCacheHandoffBenchmark(options(engine.baseUrl));

    assert.deepEqual(engine.chatLabels, ['A', 'A', 'B', 'B', 'A', 'B', 'A', 'B']);
    assert.deepEqual(report.configuration.sequence, engine.chatLabels);
    assert.equal(report.contexts.A.promptTokens, report.contexts.B.promptTokens);
    assert.equal(report.observations[0]?.cachedPromptTokens, 0);
    assert.equal(report.observations[1]?.evaluatedPromptTokens, 0);
    assert.equal(report.observations[1]?.promptEvalDurationMs, 250);
    assert.ok(report.missingMeasurements.includes('ramDiskUsedBytes'));
    assert.ok(report.missingMeasurements.includes('restoredPages'));
    assert.match(report.observations[0]?.startedAtUtc ?? '', /Z$/u);
    assert.match(report.observations[0]?.finishedAtUtc ?? '', /Z$/u);
  } finally {
    await engine.close();
  }
});

test('reports missing provider usage without inventing zero measurements', async () => {
  const engine = await startFakeEngine({ omitUsage: true });
  try {
    const report = await runCacheHandoffBenchmark(options(engine.baseUrl));
    const first = report.observations[0];
    assert.ok(first);
    assert.equal(first.promptTokens, null);
    assert.equal(first.cachedPromptTokens, null);
    assert.equal(first.evaluatedPromptTokens, null);
    assert.ok(first.missingMeasurements.includes('promptTokens'));
    assert.ok(first.missingMeasurements.includes('promptEvalDurationMs'));
  } finally {
    await engine.close();
  }
});

test('fails closed when token counting fails', async () => {
  const engine = await startFakeEngine({ failEncode: true });
  try {
    await assert.rejects(
      runCacheHandoffBenchmark(options(engine.baseUrl)),
      /token encode failed: HTTP 503/u,
    );
    assert.deepEqual(engine.chatLabels, []);
  } finally {
    await engine.close();
  }
});

test('rejects non-loopback endpoints before making a request', async () => {
  await assert.rejects(
    runCacheHandoffBenchmark(options('https://example.invalid')),
    /loopback HTTP endpoint/u,
  );
});
