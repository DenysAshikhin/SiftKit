import assert from 'node:assert/strict';
import http from 'node:http';

import { GMAIL_API_ROOT } from '../../src/gmail/client.ts';
import type { GmailClientCredentials } from '../../src/gmail/credential-store.ts';
import {
  GoogleTokenRefusedError,
  type OAuthCodeExchangeOptions,
  type OAuthProfile,
  type OAuthRefreshOptions,
  type OAuthTokenResponse,
  type OAuthTransport,
} from '../../src/gmail/oauth.ts';
import type { GmailService } from '../../src/gmail/service.ts';
import type { FixedClock } from '../../src/assistant/clock.ts';
import type { JsonSerializable } from '../../src/lib/json-types.ts';
import { getAddressInfo } from './dashboard-http.ts';

/**
 * The Gmail test fixture, shared by the service suite and the route suite so one secret value can
 * never be minted twice: Google is the only thing faked here — a stub `OAuthTransport` and a local
 * `node:http` Gmail API stub (the `tests/gmail-client.test.ts` style, kept out of `src/`).
 *
 * The fake Google mints one token pair per mailbox, so a leak is attributable, and
 * `assertNoSecrets` walks a whole serialized result against `SECRET_MATERIAL`.
 */

export const ORIGIN = 'http://localhost:4765';
export const CALLBACK_PATH = '/dashboard/gmail/callback';
export const START_UTC = '2026-12-09T12:00:00.000Z';
export const CODE = '4/01-google-authorization-code';
export const FIRST = 'ana@example.com';
export const SECOND = 'bo@example.com';
export const MESSAGE_ID = '18d4f2a0b9c7e6f5a0';
export const OTHER_MESSAGE_ID = '19c3e1b0a4d6f8c7b1';
export const THREAD_ID = '18d4f2a0b9c7e6f5a1';
export const ACCESS_TOKEN_LIFETIME_SECONDS = 3600;

export const CLIENT: GmailClientCredentials = {
  clientId: '1234567890-abcdefghijklmnop.apps.googleusercontent.com',
  clientSecret: 'GOCSPX-a-client-secret-value',
};

/** The fake Google mints one token pair per mailbox, so a leak would be attributable. */
export const accessTokenFor = (email: string): string => `ya29.access-token-for-${email}`;
export const refreshTokenFor = (email: string): string => `1//refresh-token-for-${email}`;
export const bearer = (email: string): string => `Bearer ${accessTokenFor(email)}`;

/** Everything secret this fixture can mint; none of it may appear in a status response or tool text. */
export const SECRET_MATERIAL: string[] = [FIRST, SECOND].flatMap((email) => [
  CLIENT.clientSecret,
  accessTokenFor(email),
  refreshTokenFor(email),
]);

/** The production path the injected stub root mirrors, taken from the exported constant itself. */
export const API_PATH = new URL(GMAIL_API_ROOT).pathname;
const RECORDING_ORIGIN = 'http://gmail.stub.invalid';

export type RecordedRequest = {
  method: string;
  path: string;
  params: URLSearchParams;
  authorization: string;
};

export type StubReply = { status: number; body: string };

export type GmailStub = {
  readonly apiRoot: string;
  readonly requests: readonly RecordedRequest[];
  /** Hands back the queued answers in order; a request that outruns the queue fails loudly. */
  enqueue: (...replies: StubReply[]) => void;
  close: () => Promise<void>;
};

export const jsonReply = (body: JsonSerializable): StubReply => ({ status: 200, body: JSON.stringify(body) });
export const statusReply = (status: number, error?: JsonSerializable): StubReply => ({
  status,
  body: error === undefined ? '' : JSON.stringify(error),
});

/** The Gmail API surface, stubbed as a queue of canned answers over a real socket. */
export async function startGmailStub(): Promise<GmailStub> {
  const requests: RecordedRequest[] = [];
  const queued: StubReply[] = [];
  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    const target = new URL(req.url ?? '/', RECORDING_ORIGIN);
    requests.push({
      method: req.method ?? '',
      path: target.pathname,
      params: target.searchParams,
      authorization: String(req.headers.authorization ?? ''),
    });
    // Answer on arrival: a GET carries no body, and reading one would stall the response.
    req.resume();
    const reply = queued.shift() ?? statusReply(500, { error: { message: 'the Gmail stub has no reply queued' } });
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(reply.body);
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
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

/** Google's OAuth surface: consent tokens per mailbox, and a refresh that can be told to refuse. */
export class StubOAuthTransport implements OAuthTransport {
  readonly exchangeCalls: OAuthCodeExchangeOptions[] = [];
  readonly refreshCalls: OAuthRefreshOptions[] = [];
  private readonly pendingEmails: string[] = [];
  private readonly emailsByToken = new Map<string, string>();
  private refreshError: Error | null = null;

  queueEmail(email: string): void {
    this.pendingEmails.push(email);
  }

  /** Google's own refusal shape, as the flow's `invalid_grant` path receives it. */
  refuseRefresh(googleError: string): void {
    this.refreshError = new GoogleTokenRefusedError(400, googleError);
  }

  async exchangeCode(options: OAuthCodeExchangeOptions): Promise<OAuthTokenResponse> {
    this.exchangeCalls.push(options);
    const email = this.pendingEmails.shift();
    if (email === undefined) {
      throw new Error('the Gmail consent stub has no mailbox queued for this consent');
    }
    return this.tokenFor(email);
  }

  async refreshToken(options: OAuthRefreshOptions): Promise<OAuthTokenResponse> {
    this.refreshCalls.push(options);
    if (this.refreshError !== null) {
      throw this.refreshError;
    }
    const email = this.emailsByToken.get(options.refreshToken);
    if (email === undefined) {
      throw new Error('the Gmail consent stub was asked to refresh a token it never issued');
    }
    return this.tokenFor(email);
  }

  async readProfile(accessToken: string): Promise<OAuthProfile> {
    const email = this.emailsByToken.get(accessToken);
    if (email === undefined) {
      throw new Error('the Gmail consent stub was asked who an access token it never issued belongs to');
    }
    return { email };
  }

  private tokenFor(email: string): OAuthTokenResponse {
    const access = accessTokenFor(email);
    const refresh = refreshTokenFor(email);
    // Both directions of the lookup: the profile call follows an exchange, a refresh stands alone.
    this.emailsByToken.set(access, email);
    this.emailsByToken.set(refresh, email);
    return {
      access_token: access,
      expires_in: ACCESS_TOKEN_LIFETIME_SECONDS,
      refresh_token: refresh,
    };
  }
}

export type Fixture = {
  readonly service: GmailService;
  readonly stub: GmailStub;
  readonly transport: StubOAuthTransport;
  readonly clock: FixedClock;
  /** The runtime root the service's credential files live under, so a test can reopen it. */
  readonly root: string;
  close: () => Promise<void>;
};

export async function saveClient(service: GmailService): Promise<void> {
  await service.saveClient({ clientId: CLIENT.clientId, clientSecret: CLIENT.clientSecret });
}

/** The `state` the flow put in the consent URL — the only way a test can learn it. */
export function stateOf(authUrl: string): string {
  const state = new URL(authUrl).searchParams.get('state');
  assert.ok(state !== null, 'the consent URL carries a state parameter');
  return state;
}

/** One whole consent: `connect`, then the callback the browser would have reached. */
export async function connectMailbox(fixture: Fixture, email: string): Promise<void> {
  fixture.transport.queueEmail(email);
  const { authUrl } = await fixture.service.connect(ORIGIN);
  await fixture.service.completeCallback({ code: CODE, state: stateOf(authUrl) });
}

export function assertNoSecrets(value: string, label: string): void {
  for (const material of SECRET_MATERIAL) {
    assert.ok(!value.includes(material), `${label} carries secret material ${material}: ${value}`);
  }
}

export const base64url = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

const BODY_LINES = Array.from({ length: 40 }, (_, index) => `line ${String(index)}: ${'x'.repeat(20)}`);
export const MESSAGE_BODY = BODY_LINES.join('\n');

/** A `GET /messages/{id}` answer with four headers, a long plain-text body and one attachment. */
export const messageReply = (): StubReply => jsonReply({
  id: MESSAGE_ID,
  threadId: THREAD_ID,
  labelIds: ['INBOX', 'UNREAD'],
  snippet: 'a snippet the service must not need',
  payload: {
    mimeType: 'multipart/mixed',
    headers: [
      { name: 'Date', value: 'Mon, 09 Dec 2026 12:00:00 +0000' },
      { name: 'From', value: 'Sender One <sender@example.com>' },
      { name: 'To', value: FIRST },
      { name: 'Subject', value: 'Weekly report' },
    ],
    body: { size: 0 },
    parts: [
      {
        partId: '1',
        mimeType: 'text/plain',
        filename: '',
        headers: [],
        body: { size: MESSAGE_BODY.length, data: base64url(MESSAGE_BODY) },
      },
      {
        partId: '2',
        mimeType: 'application/pdf',
        filename: 'weekly-report.pdf',
        headers: [],
        body: { size: 12345, attachmentId: 'attachment-bytes-that-must-never-be-fetched' },
      },
    ],
  },
});

export const listReply = (ids: readonly string[], estimate: number): StubReply => jsonReply({
  messages: ids.map((id, index) => ({ id, threadId: `${THREAD_ID}-${String(index)}` })),
  resultSizeEstimate: estimate,
});

export const METADATA_DATE = 'Mon, 09 Dec 2026 12:00:00 +0000';
export const METADATA_FROM = 'Sender One <sender@example.com>';

/** A `GET /messages/{id}` answer with `format=metadata`: one hit's headers and snippet, no body. */
export const metadataReply = (id: string, subject: string): StubReply => jsonReply({
  id,
  threadId: THREAD_ID,
  labelIds: ['INBOX'],
  snippet: 'a snippet the search row never renders',
  payload: {
    mimeType: 'text/plain',
    headers: [
      { name: 'Date', value: METADATA_DATE },
      { name: 'From', value: METADATA_FROM },
      { name: 'Subject', value: subject },
    ],
  },
});
export const metadataFor = (ids: readonly string[], subject: string): StubReply[] => {
  return ids.map((id) => metadataReply(id, subject));
};

/** A mailbox with one system label plus `count` user labels, enough to outrun the per-call ceiling. */
export const labelsReply = (count: number): StubReply => jsonReply({
  labels: [
    { id: 'INBOX', type: 'system', messagesTotal: 12, messagesUnread: 3, threadTotal: 9, threadUnread: 2 },
    ...Array.from({ length: count }, (_, index) => ({
      id: `label-${String(index)}-${'x'.repeat(60)}`,
      type: 'user',
      messagesTotal: index,
      messagesUnread: 0,
      threadTotal: index,
      threadUnread: 0,
    })),
  ],
});
