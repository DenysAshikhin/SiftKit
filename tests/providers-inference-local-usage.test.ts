import test, { before, after } from 'node:test';
import { tabbyTokenEncodeResponse } from './helpers/tabby-token-encode.ts';
import { IsolatedRuntime } from './helpers/isolated-runtime.ts';

const isolatedRuntime = new IsolatedRuntime();
before(() => isolatedRuntime.start());
after(() => isolatedRuntime.close());
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateInferenceChatResponse } from '../src/providers/inference.ts';
import { parseJsonValueText } from '../src/lib/json.ts';
import { asObject } from './helpers/dashboard-http.ts';
import { mockConfig } from './_runtime-helpers.ts';
import { buildTabbyUsage, sendChatCompletionSse } from './helpers/streaming-client.ts';
import { TEST_THROUGHPUT_AUDIT } from './_test-helpers.ts';

const CONTENT = 'x'.repeat(400);
const REASONING = 'y'.repeat(200);
const USER_MESSAGE = 'count me locally';

type FakeServer = { baseUrl: string; close: () => Promise<void>; encodedTexts: string[] };

// Non-streaming chat plus a tokenizer that bills every text at 2 chars/token, so
// locally counted values are distinguishable from the provider's usage numbers.
function startFakeServer(): Promise<FakeServer> {
  const encodedTexts: string[] = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.url === '/v1/token/encode') {
          res.writeHead(200, { 'content-type': 'application/json' });
          const content = String(asObject(parseJsonValueText(body || '{}')).text || '');
          encodedTexts.push(content);
          res.end(JSON.stringify(tabbyTokenEncodeResponse(Math.ceil(content.length / 2))));
          return;
        }
        sendChatCompletionSse(res, {
          choices: [{ message: { content: CONTENT, reasoning_content: REASONING } }],
          usage: buildTabbyUsage({ promptTokens: 999, completionTokens: 2 }),
        });
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
        encodedTexts,
      });
    });
  });
}

test('generateInferenceChatResponse reports locally counted tokens, not provider usage', async () => {
  const fake = await startFakeServer();
  try {
    const result = await generateInferenceChatResponse({
      throughputAudit: TEST_THROUGHPUT_AUDIT,
      config: mockConfig({ Server: { ModelPresets: { Presets: [{ BaseUrl: fake.baseUrl, NumCtx: 32000 }] } } }),
      model: 'mock',
      messages: [{ role: 'user', content: USER_MESSAGE }],
      idleTimeoutSeconds: 10,
    });

    assert.equal(result.usage?.completionTokens, 200);
    assert.equal(result.usage?.outputTokens, 200);
    assert.equal(result.usage?.thinkingTokens, 100);
    assert.equal(result.usage?.promptTokens, Math.ceil(USER_MESSAGE.length / 2));
  } finally {
    await fake.close();
  }
});

test('a caller-measured prompt count is the reported prompt usage, with no second prompt tokenization', async () => {
  const fake = await startFakeServer();
  try {
    const result = await generateInferenceChatResponse({
      throughputAudit: TEST_THROUGHPUT_AUDIT,
      config: mockConfig({ Server: { ModelPresets: { Presets: [{ BaseUrl: fake.baseUrl, NumCtx: 32000 }] } } }),
      model: 'mock',
      messages: [{ role: 'user', content: USER_MESSAGE }],
      idleTimeoutSeconds: 10,
      promptTokenCount: 777,
    });

    assert.equal(result.usage?.promptTokens, 777);
    assert.equal(fake.encodedTexts.includes(USER_MESSAGE), false);
  } finally {
    await fake.close();
  }
});
