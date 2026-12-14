import http from 'node:http';
import { tabbyTokenEncodeResponse } from './tabby-token-encode.ts';
import { parseJsonValueText } from '../../src/lib/json.ts';
import type { JsonObject } from '../../src/lib/json-types.ts';
import { asObject } from './dashboard-http.ts';
import { buildTabbyUsage } from './streaming-client.ts';

export type FakeChatServer = {
  baseUrl: string;
  requestCount: () => number;
  bodyAt: (index: number) => JsonObject;
  close: () => Promise<void>;
};

export type FakeChatServerOptions = {
  /** The content delta streamed on every request. */
  content: string;
  replies?: JsonObject[];
  /** Reasoning deltas streamed on request 1 only. Default none. */
  reasoningDeltas?: readonly string[];
};

/** Usage streamed on the first frame of request 1 and of every later request. */
export const FAKE_PROMPT_USAGE = {
  first: { promptTokens: 100, cachedTokens: 60, completionTokens: 8 },
  later: { promptTokens: 110, cachedTokens: 100, completionTokens: 4 },
} as const;

/** `count` reasoning deltas of `chars` characters each: `r00.....`, `r01.....`, ... */
export function buildReasoningDeltas(count: number, chars: number): string[] {
  return Array.from({ length: count }, (_unused, index) => `r${String(index).padStart(2, '0')}`.padEnd(chars, '.'));
}

/**
 * OpenAI-compatible SSE stub. Records every chat body, answers token-count probes with a
 * constant, streams request 1's reasoning deltas then the content, and streams only content
 * afterward.
 */
export function startFakeChatServer(options: FakeChatServerOptions): Promise<FakeChatServer> {
  return new Promise((resolve) => {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        // Token-count probes (loop preflight) get a plain JSON answer and stay
        // out of the chat body index the assertions rely on.
        if (req.url === '/v1/token/encode' || req.url === '/tokenize') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(tabbyTokenEncodeResponse(32)));
          return;
        }
        bodies.push(raw);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const writeDelta = (delta: JsonObject, usage?: JsonObject): void => {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }], object: 'chat.completion.chunk', ...(usage ? { usage } : {}) })}\n\n`);
        };
        // A complete usage block rides the first frame of every request, so each request's audit stays verifiable.
        writeDelta({}, buildTabbyUsage(bodies.length === 1 ? FAKE_PROMPT_USAGE.first : FAKE_PROMPT_USAGE.later));
        if (bodies.length === 1) {
          (options.reasoningDeltas ?? []).forEach((text) => writeDelta({ reasoning_content: text }));
        }
        writeDelta(options.replies?.[bodies.length - 1] ?? { content: options.content });
        res.write('data: [DONE]\n\n');
        res.end();
      });
      // The client may destroy the socket mid-stream (abort).
      res.on('error', () => {});
      req.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        requestCount: () => bodies.length,
        bodyAt: (index: number) => asObject(parseJsonValueText(bodies[index] ?? '{}')),
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
