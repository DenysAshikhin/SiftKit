import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  GMAIL_API_ROOT,
  GmailClient,
  GmailRequestBudget,
  type GmailAccessSource,
  type GmailClientLimits,
} from '../src/gmail/client.ts';
import { GmailError } from '../src/gmail/errors.ts';
import { getErrorMessage } from '../src/lib/errors.ts';
import { HttpClient } from '../src/lib/http-client.ts';
import type { JsonSerializable } from '../src/lib/json-types.ts';
import { getAddressInfo } from './helpers/dashboard-http.ts';

/**
 * The client over real HTTP: a local `node:http` stub stands in for the Gmail API and records every
 * request it is given, so "GET-only, three endpoints, nothing else on the wire" is asserted as data
 * rather than read out of the source. `apiRoot` is injected, so the stub origin *is* the Gmail origin
 * here; the token source is a stub too, because renewal is `src/gmail/oauth.ts`'s own business.
 */

/** The production path the injected stub root mirrors, taken from the exported constant itself. */
const API_PATH = new URL(GMAIL_API_ROOT).pathname;
/** Only the query and path of a recorded request are asserted, so the origin here is a placeholder. */
const RECORDING_ORIGIN = 'http://gmail.stub.invalid';

const ACCOUNT = 'mailbox.owner@example.com';
const MESSAGE_ID = '18d4f2a0b9c7e6f5a0';
const THREAD_ID = '18d4f2a0b9c7e6f5a1';
const FIRST_TOKEN = 'ya29.first-token';
const REFRESHED_TOKEN = 'ya29.refreshed-token';
const BASE_LIMITS: GmailClientLimits = {
  maxBodyChars: 4000,
  maxMessages: 50,
  requestsPerRun: 60,
  backoffBaseMs: 1,
};

/** Every request every stub in this file served; the whole-suite GET assertion runs over it. */
const allRequests: RecordedRequest[] = [];

type RecordedRequest = {
  method: string;
  path: string;
  params: URLSearchParams;
  authorization: string;
  bodyBytes: number;
};

/** One queued answer. `holdOpen` leaves the response half-written so a request is truly in flight. */
type StubReply = { status: number; body: string; holdOpen?: boolean };

type GmailStub = {
  readonly apiRoot: string;
  readonly requests: readonly RecordedRequest[];
  /** Hands back the queued answers in order; a request that outruns the queue fails loudly. */
  enqueue: (...replies: StubReply[]) => void;
  close: () => Promise<void>;
};

const jsonReply = (body: JsonSerializable): StubReply => ({ status: 200, body: JSON.stringify(body) });
const statusReply = (status: number, error?: JsonSerializable): StubReply => ({
  status,
  body: error === undefined ? '' : JSON.stringify(error),
});

/** The Gmail API surface this client is allowed to touch, stubbed as a queue of canned answers. */
async function startGmailStub(): Promise<GmailStub> {
  const requests: RecordedRequest[] = [];
  const queued: StubReply[] = [];
  const held: http.ServerResponse[] = [];
  const server = http.createServer((req, res) => {
    let bodyBytes = 0;
    req.on('data', (chunk: Buffer) => { bodyBytes += chunk.length; });
    req.on('error', () => {});
    res.on('error', () => {});
    req.on('end', () => {
      const target = new URL(req.url ?? '/', RECORDING_ORIGIN);
      const record: RecordedRequest = {
        method: req.method ?? '',
        path: target.pathname,
        params: target.searchParams,
        authorization: String(req.headers.authorization ?? ''),
        bodyBytes,
      };
      requests.push(record);
      allRequests.push(record);
      const reply = queued.shift() ?? statusReply(500, { error: { message: 'the Gmail stub has no reply queued' } });
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      if (reply.holdOpen === true) {
        held.push(res);
        return;
      }
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', (error?: Error) => (error ? reject(error) : resolve()));
  });
  const origin = `http://127.0.0.1:${getAddressInfo(server).port}`;
  return {
    apiRoot: `${origin}${API_PATH}`,
    requests,
    enqueue: (...replies: StubReply[]) => { queued.push(...replies); },
    close: async () => {
      // The held responses belong to an aborted request; they go with their server.
      held.forEach((response) => { response.destroy(); });
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

/** The token source as the client sees it: an address it knows, a token it hands back, every call logged. */
class StubAccessSource implements GmailAccessSource {
  readonly calls: { email: string; forceRefresh: boolean }[] = [];
  private tokens = [FIRST_TOKEN, REFRESHED_TOKEN];

  async accessTokenFor(email: string, options: { forceRefresh: boolean }): Promise<string> {
    this.calls.push({ email, forceRefresh: options.forceRefresh });
    if (email !== ACCOUNT) {
      throw new GmailError(404, `No connected Gmail mailbox for ${email}. Connect it under Settings → Extensions → Gmail.`);
    }
    return this.tokens.shift() ?? REFRESHED_TOKEN;
  }
}

type Fixture = {
  readonly stub: GmailStub;
  readonly access: StubAccessSource;
  readonly client: GmailClient;
  readonly budget: (requestsPerRun?: number) => GmailRequestBudget;
  close: () => Promise<void>;
};

async function startFixture(limits: Partial<GmailClientLimits> = {}): Promise<Fixture> {
  const stub = await startGmailStub();
  const access = new StubAccessSource();
  const merged: GmailClientLimits = { ...BASE_LIMITS, ...limits };
  const client = new GmailClient({
    apiRoot: stub.apiRoot,
    http: new HttpClient(),
    access,
    limits: merged,
  });
  return {
    stub,
    access,
    client,
    budget: (requestsPerRun = merged.requestsPerRun) => new GmailRequestBudget(requestsPerRun),
    close: stub.close,
  };
}

/** Waits until the stub has taken `count` requests, so a test can act on a request in flight. */
async function waitForRequests(stub: GmailStub, count: number): Promise<void> {
  for (let attempt = 0; attempt < 200 && stub.requests.length < count; attempt += 1) {
    await sleep(5);
  }
  assert.ok(stub.requests.length >= count, `the stub never recorded ${count} request(s)`);
}

async function expectGmailError<T>(status: GmailError['status'], action: () => Promise<T>): Promise<GmailError> {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof GmailError, `expected a GmailError, got: ${getErrorMessage(error)}`);
    assert.equal(error.status, status, `expected HTTP ${status}, got HTTP ${error.status}: ${error.message}`);
    return error;
  }
  return assert.fail(`expected a loud HTTP ${status} GmailError, but the call succeeded`);
}

const base64url = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

type StubPart = {
  partId?: string;
  mimeType: string;
  filename?: string;
  body: { size: number; data?: string; attachmentId?: string };
  parts?: StubPart[];
};

/** A `messages.get` answer whose payload is the multipart message Gmail would send. */
function messageReply(input: { headers: { name: string; value: string }[]; parts: StubPart[] }): StubReply {
  return jsonReply({
    id: MESSAGE_ID,
    threadId: THREAD_ID,
    labelIds: ['INBOX', 'UNREAD'],
    snippet: 'the snippet Google sent',
    sizeEstimate: 4321,
    payload: { mimeType: 'multipart/mixed', headers: input.headers, body: { size: 0 }, parts: input.parts },
  });
}

const FULL_HEADERS = [
  { name: 'Date', value: 'Tue, 09 Dec 2026 12:00:00 +0000' },
  { name: 'From', value: 'Boss <boss@example.com>' },
  { name: 'To', value: 'me@example.com' },
  { name: 'Subject', value: 'Q4 numbers' },
];

test('listMessages sends only q, labelIds and maxResults, and returns the parsed page', async () => {
  const fixture = await startFixture();
  try {
    fixture.stub.enqueue(jsonReply({
      messages: [{ id: MESSAGE_ID, threadId: THREAD_ID }, { id: '18d5b0c1d2e3f4a5b6', threadId: '18d5b0c1d2e3f4a5b7' }],
      nextPageToken: 'page-token-2',
      resultSizeEstimate: 132,
    }));
    const page = await fixture.client.listMessages({
      account: ACCOUNT,
      query: 'from:boss@example.com has:attachment',
      labelIds: ['INBOX', 'IMPORTANT'],
      max: 5,
      budget: fixture.budget(),
    });

    const [request] = fixture.stub.requests;
    assert.ok(request !== undefined, 'the stub served one request');
    assert.equal(request.method, 'GET');
    assert.equal(request.path, `${API_PATH}/messages`);
    assert.deepEqual([...new Set(request.params.keys())].sort(), ['labelIds', 'maxResults', 'q']);
    assert.equal(request.params.get('q'), 'from:boss@example.com has:attachment');
    assert.deepEqual(request.params.getAll('labelIds'), ['INBOX', 'IMPORTANT']);
    assert.equal(request.params.get('maxResults'), '5');
    assert.equal(request.bodyBytes, 0, 'a Gmail read must never carry a request body');
    assert.equal(request.authorization, `Bearer ${FIRST_TOKEN}`);
    assert.deepEqual(fixture.access.calls, [{ email: ACCOUNT, forceRefresh: false }]);

    assert.deepEqual(page.messages.map((message) => message.id), [MESSAGE_ID, '18d5b0c1d2e3f4a5b6']);
    assert.deepEqual(page.messages.map((message) => message.threadId), [THREAD_ID, '18d5b0c1d2e3f4a5b7']);
    assert.equal(page.resultSizeEstimate, 132);
    assert.equal(page.nextPageToken, 'page-token-2');
  } finally {
    await fixture.close();
  }
});

test('maxResults is clamped to the injected Gmail.MaxMessages ceiling, never sent as 0', async () => {
  // Two different ceilings prove the clamp reads the injected limit rather than a baked-in 50.
  for (const ceiling of [7, 3]) {
    const fixture = await startFixture({ maxMessages: ceiling });
    try {
      fixture.stub.enqueue(jsonReply({ messages: [] }), jsonReply({ resultSizeEstimate: 0 }));
      await fixture.client.listMessages({ account: ACCOUNT, max: 50, budget: fixture.budget() });
      const page = await fixture.client.listMessages({ account: ACCOUNT, budget: fixture.budget() });

      assert.deepEqual(
        fixture.stub.requests.map((request) => request.params.get('maxResults')),
        [String(ceiling), String(ceiling)],
      );
      // With no query and no labels the ceiling is the only parameter the request carries.
      assert.deepEqual([...fixture.stub.requests[1].params.keys()], ['maxResults']);
      // Google omits `messages` entirely on an empty search; the client answers with an empty list.
      assert.deepEqual(page.messages, []);
    } finally {
      await fixture.close();
    }
  }
});

test('readMessage returns headers, plain text preferred over html, and attachment metadata only', async () => {
  const plain = 'Line one\nLine two & stuff';
  const html = '<p>Line <b>one</b></p><p>Line two &amp; stuff</p>';
  const fixture = await startFixture();
  try {
    fixture.stub.enqueue(messageReply({
      headers: FULL_HEADERS,
      parts: [
        {
          partId: '0',
          mimeType: 'multipart/alternative',
          body: { size: 0 },
          parts: [
            { partId: '0/0', mimeType: 'text/html', body: { size: 40, data: base64url(html) } },
            { partId: '0/1', mimeType: 'text/plain', body: { size: plain.length, data: base64url(plain) } },
          ],
        },
        { partId: '1', mimeType: 'application/pdf', filename: 'report.pdf', body: { size: 98765, attachmentId: 'AF-part-1' } },
        { partId: '2', mimeType: 'image/png', filename: '', body: { size: 12, data: base64url('inline bytes') } },
      ],
    }));
    const message = await fixture.client.readMessage({ account: ACCOUNT, id: MESSAGE_ID, budget: fixture.budget() });

    const [request] = fixture.stub.requests;
    assert.equal(request.path, `${API_PATH}/messages/${MESSAGE_ID}`);
    assert.deepEqual([...request.params.keys()], ['format']);
    assert.equal(request.params.get('format'), 'full');
    assert.equal(request.bodyBytes, 0);

    assert.equal(message.id, MESSAGE_ID);
    assert.equal(message.threadId, THREAD_ID);
    assert.deepEqual(message.labelIds, ['INBOX', 'UNREAD']);
    assert.equal(message.date, 'Tue, 09 Dec 2026 12:00:00 +0000');
    assert.equal(message.from, 'Boss <boss@example.com>');
    assert.equal(message.to, 'me@example.com');
    assert.equal(message.subject, 'Q4 numbers');
    // text/plain wins even though the html alternative came first in the tree.
    assert.deepEqual(message.body, { text: plain, truncated: false, fullLength: plain.length });
    // Metadata only: the part id Gmail sent, and not one extra request for the bytes behind it.
    assert.deepEqual(message.attachments, [{
      partId: '1',
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      size: 98765,
    }]);
    assert.equal(fixture.stub.requests.length, 1, 'attachment bytes are never fetched');
  } finally {
    await fixture.close();
  }
});

test('readMessageMetadata sends only format=metadata and answers with the headers and the snippet', async () => {
  const fixture = await startFixture();
  try {
    fixture.stub.enqueue(jsonReply({
      id: MESSAGE_ID,
      threadId: THREAD_ID,
      labelIds: ['INBOX', 'UNREAD'],
      snippet: 'the snippet Google sends with metadata',
      // `format=metadata` carries the headers and nothing else: no parts, no body, no attachment ids.
      payload: { mimeType: 'text/plain', headers: FULL_HEADERS, body: { size: 0 } },
      sizeEstimate: 4321,
    }));
    const metadata = await fixture.client.readMessageMetadata({ account: ACCOUNT, id: MESSAGE_ID, budget: fixture.budget() });

    const [request] = fixture.stub.requests;
    assert.equal(request.method, 'GET');
    assert.equal(request.path, `${API_PATH}/messages/${MESSAGE_ID}`);
    assert.deepEqual([...request.params.keys()], ['format'], 'format=metadata is the only parameter it sends');
    assert.equal(request.params.get('format'), 'metadata');
    assert.equal(request.bodyBytes, 0);
    assert.equal(fixture.stub.requests.length, 1, 'one metadata read is one request');
    assert.deepEqual(fixture.access.calls, [{ email: ACCOUNT, forceRefresh: false }]);

    assert.deepEqual(metadata, {
      id: MESSAGE_ID,
      threadId: THREAD_ID,
      labelIds: ['INBOX', 'UNREAD'],
      date: 'Tue, 09 Dec 2026 12:00:00 +0000',
      from: 'Boss <boss@example.com>',
      subject: 'Q4 numbers',
      snippet: 'the snippet Google sends with metadata',
    });
  } finally {
    await fixture.close();
  }
});

test('readMessageMetadata reports a header Gmail did not send as absent rather than inventing one', async () => {
  const fixture = await startFixture();
  try {
    fixture.stub.enqueue(jsonReply({
      id: MESSAGE_ID,
      threadId: THREAD_ID,
      snippet: '',
      payload: { mimeType: 'message/rfc822', headers: [{ name: 'From', value: 'Boss <boss@example.com>' }] },
    }));
    const metadata = await fixture.client.readMessageMetadata({ account: ACCOUNT, id: MESSAGE_ID, budget: fixture.budget() });

    // Absent `Date` and `Subject` stay null; absent `labelIds` stays an empty list, never `undefined`.
    assert.deepEqual([metadata.date, metadata.from, metadata.subject], [null, 'Boss <boss@example.com>', null]);
    assert.deepEqual(metadata.labelIds, []);
    assert.equal(metadata.snippet, '');
  } finally {
    await fixture.close();
  }
});

test('an html-only body is stripped to plain text, and a part without a partId gets the walk path', async () => {
  const fixture = await startFixture();
  try {
    fixture.stub.enqueue(messageReply({
      headers: [],
      parts: [
        {
          mimeType: 'text/html',
          body: { size: 60, data: base64url('<p>Hello <b>bold</b> &amp; &#39;quoted&#39;</p><p>line&nbsp;two</p>') },
        },
        { mimeType: 'text/csv', filename: 'data.csv', body: { size: 321, attachmentId: 'AF-part-1' } },
      ],
    }));
    const message = await fixture.client.readMessage({ account: ACCOUNT, id: MESSAGE_ID, budget: fixture.budget() });

    assert.equal(message.body.text, 'Hello bold & \'quoted\'\nline two');
    assert.equal(message.body.truncated, false);
    // A header Gmail did not send is reported as absent rather than invented.
    assert.deepEqual([message.date, message.from, message.to, message.subject], [null, null, null, null]);
    assert.deepEqual(message.attachments, [{
      partId: '1',
      filename: 'data.csv',
      mimeType: 'text/csv',
      size: 321,
    }]);
  } finally {
    await fixture.close();
  }
});

test('a body longer than Gmail.MaxBodyChars truncates and names its full length', async () => {
  const full = 'x'.repeat(20) + 'tail beyond the allowance';
  const fixture = await startFixture({ maxBodyChars: 20 });
  try {
    fixture.stub.enqueue(messageReply({
      headers: FULL_HEADERS,
      parts: [{ partId: '0', mimeType: 'text/plain', body: { size: full.length, data: base64url(full) } }],
    }));
    const message = await fixture.client.readMessage({ account: ACCOUNT, id: MESSAGE_ID, budget: fixture.budget() });

    assert.equal(message.body.text, 'x'.repeat(20));
    assert.equal(message.body.truncated, true);
    assert.equal(message.body.fullLength, full.length);
  } finally {
    await fixture.close();
  }
});

test('listLabels returns the parsed labels from a parameterless GET', async () => {
  const fixture = await startFixture();
  try {
    fixture.stub.enqueue(jsonReply({
      labels: [
        { id: 'INBOX', type: 'system', messagesTotal: 4120, messagesUnread: 12, threadTotal: 3100, threadUnread: 12 },
        { id: 'Label_7', type: 'user', labelListVisibility: 'labelShow', messageListVisibility: 'show' },
      ],
      unknownField: 'stripped by the schema',
    }));
    const labels = await fixture.client.listLabels({ account: ACCOUNT, budget: fixture.budget(), signal: null });

    const [request] = fixture.stub.requests;
    assert.equal(request.path, `${API_PATH}/labels`);
    assert.deepEqual([...request.params.keys()], []);
    assert.deepEqual(labels.labels.map((label) => [label.id, label.type]), [['INBOX', 'system'], ['Label_7', 'user']]);
    assert.equal(labels.labels[0].messagesTotal, 4120);
    assert.equal(labels.labels[1].messagesUnread, undefined);
  } finally {
    await fixture.close();
  }
});

test('the per-run budget spends N requests and refuses N+1 naming Gmail.RequestsPerRun', async () => {
  const fixture = await startFixture();
  try {
    const budget = fixture.budget(2);
    fixture.stub.enqueue(jsonReply({ messages: [{ id: MESSAGE_ID, threadId: THREAD_ID }] }), jsonReply({ messages: [] }));
    await fixture.client.listMessages({ account: ACCOUNT, budget });
    await fixture.client.listMessages({ account: ACCOUNT, budget });

    const error = await expectGmailError(400, () => fixture.client.listLabels({ account: ACCOUNT, budget }));
    assert.match(error.message, /Gmail\.RequestsPerRun/u);
    assert.match(error.message, /next run starts with a fresh budget/iu);
    assert.equal(fixture.stub.requests.length, 2, 'the refusal itself must never reach the network');
  } finally {
    await fixture.close();
  }
});

test('a 429 retries twice with backoff, and a Gmail that keeps answering 429 fails naming the status', async () => {
  const fixture = await startFixture();
  try {
    const limited = statusReply(429, { error: { code: 429, message: 'UserRateLimitExceeded' } });
    fixture.stub.enqueue(limited, limited, jsonReply({ messages: [] }));
    await fixture.client.listMessages({ account: ACCOUNT, budget: fixture.budget() });
    assert.equal(fixture.stub.requests.length, 3, 'two backoff attempts, then the answer');

    fixture.stub.enqueue(limited, limited, limited);
    const error = await expectGmailError(424, () => fixture.client.listMessages({ account: ACCOUNT, budget: fixture.budget() }));
    assert.match(error.message, /429/u);
    assert.match(error.message, /UserRateLimitExceeded/u);
    assert.equal(fixture.stub.requests.length, 6, 'the retry bound is two, not three');
  } finally {
    await fixture.close();
  }
});

test('a 5xx retries twice with exponential backoff from backoffBaseMs, and a 404 is never retried', async () => {
  const fixture = await startFixture({ backoffBaseMs: 20 });
  try {
    const broken = statusReply(503, { error: { code: 503, message: 'backendError' } });
    fixture.stub.enqueue(broken, broken, broken);
    const startedAt = Date.now();
    const error = await expectGmailError(424, () => fixture.client.listMessages({ account: ACCOUNT, budget: fixture.budget() }));
    assert.match(error.message, /503/u);
    // Two awaited sleeps: base, then double — the backoff is exponential, not fixed.
    assert.ok(Date.now() - startedAt >= 60, 'backoff waited 20ms then 40ms');
    assert.equal(fixture.stub.requests.length, 3);

    fixture.stub.enqueue(statusReply(404, { error: { code: 404, message: 'Not Found' } }));
    const missing = await expectGmailError(404, () => fixture.client.readMessage({
      account: ACCOUNT,
      id: MESSAGE_ID,
      budget: fixture.budget(),
    }));
    assert.match(missing.message, /404/u);
    assert.match(missing.message, /Not Found/u);
    assert.equal(fixture.stub.requests.length, 4, 'a 404 is a final answer, never a retry');
  } finally {
    await fixture.close();
  }
});

test('a 401 refreshes the access token once and retries with the new token', async () => {
  const fixture = await startFixture();
  try {
    fixture.stub.enqueue(statusReply(401, { error: { code: 401, message: 'Invalid Credentials' } }), jsonReply({ messages: [] }));
    await fixture.client.listMessages({ account: ACCOUNT, budget: fixture.budget() });

    assert.deepEqual(fixture.access.calls, [
      { email: ACCOUNT, forceRefresh: false },
      { email: ACCOUNT, forceRefresh: true },
    ]);
    assert.deepEqual(
      fixture.stub.requests.map((request) => request.authorization),
      [`Bearer ${FIRST_TOKEN}`, `Bearer ${REFRESHED_TOKEN}`],
    );
  } finally {
    await fixture.close();
  }
});

test('a 401 that survives the forced refresh fails after exactly one refresh', async () => {
  const fixture = await startFixture();
  try {
    const refused = statusReply(401, { error: { code: 401, message: 'Invalid Credentials' } });
    fixture.stub.enqueue(refused, refused);
    const error = await expectGmailError(424, () => fixture.client.listLabels({ account: ACCOUNT, budget: fixture.budget() }));
    assert.match(error.message, /401/u);
    assert.equal(fixture.access.calls.filter((call) => call.forceRefresh).length, 1, 'no refresh loop');
    assert.equal(fixture.stub.requests.length, 2);
  } finally {
    await fixture.close();
  }
});

test('a 403 whose body says accessNotConfigured names the enable-the-API step', async () => {
  const fixture = await startFixture();
  try {
    fixture.stub.enqueue(statusReply(403, {
      error: {
        code: 403,
        message: 'Gmail API has not been used in project 1234567890 or it is not enabled.',
        status: 'PERMISSION_DENIED',
        details: [{ reason: 'accessNotConfigured', domain: 'googleapis.com' }],
      },
    }));
    const error = await expectGmailError(424, () => fixture.client.listLabels({ account: ACCOUNT, budget: fixture.budget() }));
    assert.match(error.message, /403/u);
    assert.match(error.message, /enable the Gmail API in the Google Cloud console/iu);
    assert.equal(fixture.stub.requests.length, 1, 'a 403 is never retried');

    // Any other 403 names Gmail's own status and reason instead of the setup step.
    fixture.stub.enqueue(statusReply(403, { error: { code: 403, message: 'The user is not authorized', status: 'ACCESS_DENIED' } }));
    const denied = await expectGmailError(424, () => fixture.client.listLabels({ account: ACCOUNT, budget: fixture.budget() }));
    assert.match(denied.message, /403/u);
    assert.match(denied.message, /ACCESS_DENIED/u);
    assert.doesNotMatch(denied.message, /Google Cloud console/iu);
  } finally {
    await fixture.close();
  }
});

test('an abort signal cancels an in-flight request as a GmailError', async () => {
  const fixture = await startFixture();
  try {
    // The stub accepts the request and never answers, so only the caller's abort can end the call.
    fixture.stub.enqueue({ status: 200, body: '', holdOpen: true });
    const controller = new AbortController();
    const inFlight = fixture.client.listMessages({ account: ACCOUNT, budget: fixture.budget(), signal: controller.signal });
    await waitForRequests(fixture.stub, 1);
    controller.abort();

    const error = await expectGmailError(400, () => inFlight);
    assert.match(error.message, /cancelled/iu);
    assert.equal(fixture.stub.requests.length, 1);
  } finally {
    await fixture.close();
  }
});

test('an unsafe message id, a blank account and an unknown mailbox all fail before any request', async () => {
  const fixture = await startFixture();
  try {
    const unsafeIds = ['', '..', '18d4f2a0b9c7e6f5..', '18d4f2a0b9c7e6f5?format=full', '18d4f2a0b9c7e6f5/labels', '18d4f2a0b9c7e6f5#x', 'short', '18d4f2a0b9c7e6f5 id'];
    for (const id of unsafeIds) {
      const error = await expectGmailError(400, () => fixture.client.readMessage({ account: ACCOUNT, id, budget: fixture.budget() }));
      assert.match(error.message, /id/iu);
      // The metadata entry point puts the same id in the same URL, so it refuses on the same grounds.
      await expectGmailError(400, () => fixture.client.readMessageMetadata({ account: ACCOUNT, id, budget: fixture.budget() }));
    }
    await expectGmailError(400, () => fixture.client.listMessages({ account: '   ', budget: fixture.budget() }));
    await expectGmailError(404, () => fixture.client.listLabels({ account: 'stranger@example.com', budget: fixture.budget() }));
    assert.deepEqual(fixture.access.calls.map((call) => call.email).filter((email) => email === 'stranger@example.com').length, 1);
    assert.equal(fixture.stub.requests.length, 0, 'an id can never steer the URL: nothing was requested');
  } finally {
    await fixture.close();
  }
});

// Declared last on purpose: it judges every request the whole file made, so it must run after them.
test('every request this suite recorded to the Gmail origin is a GET', () => {
  assert.ok(allRequests.length >= 15, `the suite recorded only ${String(allRequests.length)} requests`);
  assert.deepEqual(
    allRequests.filter((request) => request.method !== 'GET').map((request) => `${request.method} ${request.path}`),
    [],
  );
});
