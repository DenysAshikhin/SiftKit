import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import type { GmailConnectResponse, GmailConnectStatus } from '@siftkit/contracts';
import { FixedClock } from '../src/assistant/clock.ts';
import type { DataProtector } from '../src/assistant/crypto/dpapi.ts';
import { GmailCredentialStore, type GmailClientCredentials } from '../src/gmail/credential-store.ts';
import { GmailError } from '../src/gmail/errors.ts';
import {
  GMAIL_READONLY_SCOPE,
  GmailOAuthFlow,
  GoogleTokenRefusedError,
  type OAuthCodeExchangeOptions,
  type OAuthProfile,
  type OAuthRefreshOptions,
  type OAuthTokenResponse,
  type OAuthTransport,
} from '../src/gmail/oauth.ts';
import { getErrorMessage } from '../src/lib/errors.ts';
import { InMemoryDataProtector } from './helpers/in-memory-data-protector.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

/**
 * The flow is tested end to end over the real sealed credential store (unsealed, so the file bytes
 * are inspectable) with only Google replaced: a stub `OAuthTransport` and a `FixedClock`. The
 * consent URL, the store rows and the card's live state are all asserted, because those three are
 * everything this module is allowed to expose.
 */

const AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const ORIGIN = 'http://localhost:4765';
const CALLBACK_PATH = '/dashboard/gmail/callback';
const START_UTC = '2026-12-09T12:00:00.000Z';
const EMAIL = 'mailbox.owner@example.com';
const ACCESS_TOKEN = 'ya29.access-token-material';
const REFRESH_TOKEN = '1//refresh-token-material';
const CODE = '4/01-google-authorization-code';
const PENDING_LIFETIME_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_LIFETIME_SECONDS = 3600;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const CLIENT: GmailClientCredentials = {
  clientId: '1234567890-abcdefghijklmnop.apps.googleusercontent.com',
  clientSecret: 'GOCSPX-a-client-secret-value',
};

/** Everything secret in the fixture; none of it may surface in a message or a returned value. */
const SECRET_MATERIAL = [ACCESS_TOKEN, REFRESH_TOKEN, CLIENT.clientSecret];

const isoOf = (offsetMs: number): string => new Date(Date.parse(START_UTC) + offsetMs).toISOString();

function tokenResponse(overrides: Partial<OAuthTokenResponse> = {}): OAuthTokenResponse {
  return {
    access_token: ACCESS_TOKEN,
    expires_in: ACCESS_TOKEN_LIFETIME_SECONDS,
    refresh_token: REFRESH_TOKEN,
    ...overrides,
  };
}

/** The transport Google actually is: three calls, scripted by each test, with every call recorded. */
class StubOAuthTransport implements OAuthTransport {
  readonly exchangeCalls: OAuthCodeExchangeOptions[] = [];
  readonly refreshCalls: OAuthRefreshOptions[] = [];
  readonly profileCalls: string[] = [];
  exchangeResponse: OAuthTokenResponse = tokenResponse();
  refreshResponse: OAuthTokenResponse = tokenResponse();
  exchangeError: Error | null = null;
  refreshError: Error | null = null;
  profileEmail: string = EMAIL;

  async exchangeCode(options: OAuthCodeExchangeOptions): Promise<OAuthTokenResponse> {
    this.exchangeCalls.push(options);
    if (this.exchangeError !== null) {
      throw this.exchangeError;
    }
    return this.exchangeResponse;
  }

  async refreshToken(options: OAuthRefreshOptions): Promise<OAuthTokenResponse> {
    this.refreshCalls.push(options);
    if (this.refreshError !== null) {
      throw this.refreshError;
    }
    return this.refreshResponse;
  }

  async readProfile(accessToken: string): Promise<OAuthProfile> {
    this.profileCalls.push(accessToken);
    return { email: this.profileEmail };
  }
}

/**
 * A store that has stopped being able to seal: the flow must pass this refusal through untouched,
 * because it is the one failure whose fix the user can act on.
 */
class StoreThatRefusesToSave extends GmailCredentialStore {
  async saveAccount(): Promise<void> {
    throw new GmailError(424, 'Refused to save Gmail credentials (no OS secret protection is available).');
  }
}

type Fixture = {
  readonly flow: GmailOAuthFlow;
  readonly store: GmailCredentialStore;
  readonly transport: StubOAuthTransport;
  readonly clock: FixedClock;
  readonly root: string;
  /** The store's sealing half: `null` leaves `accounts.json` as plaintext bytes the test can read. */
  readonly protector: DataProtector | null;
};

/** Every test owns its runtime root, so no test can see another's gmail directory. */
function createFixture(protector: DataProtector | null = null): Fixture {
  const root = createManagedTempDir('siftkit-gmail-oauth-');
  const store = new GmailCredentialStore({ runtimeRoot: root, dataProtector: protector, allowUnsealed: true });
  const clock = new FixedClock(START_UTC);
  const transport = new StubOAuthTransport();
  return { flow: new GmailOAuthFlow({ store, transport, clock }), store, transport, clock, root, protector };
}

async function fixtureWithClient(protector: DataProtector | null = null): Promise<Fixture> {
  const fixture = createFixture(protector);
  await fixture.store.writeClient(CLIENT);
  return fixture;
}

function begin(fixture: Fixture, callbackUrl: string | null = null): Promise<GmailConnectResponse> {
  return fixture.flow.begin({ originUrl: ORIGIN, callbackUrl });
}

function accountsFile(fixture: Fixture): string {
  return path.join(fixture.root, 'gmail', 'accounts.json');
}

/** The accounts file's payload: the raw bytes when unsealed, the unsealed payload when sealed. */
async function accountsPayload(fixture: Fixture): Promise<string> {
  const bytes = fs.readFileSync(accountsFile(fixture));
  return fixture.protector === null
    ? bytes.toString('utf8')
    : (await fixture.protector.unprotect(bytes)).toString('utf8');
}

/**
 * What "access tokens are held in memory only" means on disk: `accounts.json` keeps the refresh
 * token it was built for — or an honest `null` — and never an access token or the client secret,
 * neither in the stored bytes nor in the payload they unseal to.
 */
async function assertNoAccessTokenOnDisk(fixture: Fixture): Promise<void> {
  const bytes = fs.readFileSync(accountsFile(fixture));
  // latin1 maps bytes to characters one-to-one, so no ASCII secret hides inside a decode.
  const storedBytes = bytes.toString('latin1');
  const payload = await accountsPayload(fixture);
  for (const secret of [ACCESS_TOKEN, CLIENT.clientSecret]) {
    assert.ok(!storedBytes.includes(secret), `accounts.json holds ${secret}: ${storedBytes}`);
    assert.ok(!payload.includes(secret), `the accounts payload holds ${secret}: ${payload}`);
  }
}

/** The `state` the flow put in the consent URL — the only way a test can learn it. */
function stateOf(response: GmailConnectResponse): string {
  const state = new URL(response.authUrl).searchParams.get('state');
  assert.ok(state !== null, 'the consent URL carries a state parameter');
  return state;
}

/** A whole consent: begin, then complete with the matching `state` from the consent URL. */
async function connect(fixture: Fixture): Promise<GmailConnectResponse> {
  const response = await begin(fixture);
  await fixture.flow.complete({ code: CODE, state: stateOf(response) });
  return response;
}

/** The assertion behind "token material never leaves the module". */
function assertNoTokenMaterial(value: string | object, label: string): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const material of SECRET_MATERIAL) {
    assert.ok(!text.includes(material), `${label} contains token material: ${text}`);
  }
}

/** Runs an action that must fail loudly and hands back the `GmailError` for inspection. */
async function expectGmailError<T>(status: GmailError['status'], action: () => Promise<T>): Promise<GmailError> {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof GmailError, `expected a GmailError, got: ${getErrorMessage(error)}`);
    assert.equal(error.status, status, `expected HTTP ${status}, got HTTP ${error.status}: ${error.message}`);
    assertNoTokenMaterial(error.message, `the HTTP ${status} message`);
    return error;
  }
  return assert.fail(`expected a loud HTTP ${status} GmailError, but the call succeeded`);
}

test('the consent URL carries PKCE S256, access_type=offline, prompt=consent and only the read-only scope', async () => {
  const fixture = await fixtureWithClient();
  const response = await begin(fixture);
  assertNoTokenMaterial(response, 'the connect response');

  const url = new URL(response.authUrl);
  assert.equal(`${url.origin}${url.pathname}`, AUTHORIZATION_ENDPOINT);
  const params = url.searchParams;
  assert.equal(params.get('client_id'), CLIENT.clientId);
  assert.equal(params.get('redirect_uri'), `${ORIGIN}${CALLBACK_PATH}`);
  assert.equal(params.get('response_type'), 'code');
  assert.deepEqual((params.get('scope') ?? '').split(' '), [GMAIL_READONLY_SCOPE]);
  assert.equal(params.get('access_type'), 'offline');
  assert.equal(params.get('prompt'), 'consent');
  assert.equal(params.get('code_challenge_method'), 'S256');

  const challenge = params.get('code_challenge');
  const state = params.get('state');
  assert.ok(challenge !== null && /^[A-Za-z0-9_-]{43}$/.test(challenge), `S256 challenge: ${String(challenge)}`);
  assert.ok(state !== null && state.length >= 16, `state is unguessable: ${String(state)}`);

  // The challenge is only verifiable against the verifier, which lives in memory and travels with
  // the exchange — so completing the flow is what proves the URL's S256 was the real one.
  await fixture.flow.complete({ code: CODE, state: stateOf(response) });
  const exchange = fixture.transport.exchangeCalls[0];
  assert.equal(exchange.codeVerifier.length >= 43 && exchange.codeVerifier.length <= 128, true);
  assert.match(exchange.codeVerifier, /^[A-Za-z0-9_-]+$/);
  assert.equal(challenge, createHash('sha256').update(exchange.codeVerifier).digest('base64url'));
  assert.equal(exchange.redirectUri, `${ORIGIN}${CALLBACK_PATH}`);
  assert.equal(exchange.clientId, CLIENT.clientId);
  assert.equal(exchange.code, CODE);
});

test('a configured loopback callback url replaces the dashboard origin', async () => {
  const fixture = await fixtureWithClient();
  const callbackUrl = 'http://127.0.0.1:8899/dashboard/gmail/callback';
  const response = await begin(fixture, callbackUrl);
  assert.equal(new URL(response.authUrl).searchParams.get('redirect_uri'), callbackUrl);

  await fixture.flow.complete({ code: CODE, state: stateOf(response) });
  assert.equal(fixture.transport.exchangeCalls[0].redirectUri, callbackUrl);
});

test('begin refuses with 412 naming Settings → Extensions → Gmail while no client is stored', async () => {
  const fixture = createFixture();
  const error = await expectGmailError(412, () => begin(fixture));
  assert.match(error.message, /Settings → Extensions → Gmail/);
  assert.deepEqual(fixture.transport.exchangeCalls, []);
  assert.deepEqual(fixture.flow.pending(), { state: 'idle', email: null, error: null, expiresAtUtc: null });
});

test('a state mismatch is refused and drops the pending flow', async () => {
  const fixture = await fixtureWithClient();
  const response = await begin(fixture);

  const error = await expectGmailError(400, () => fixture.flow.complete({ code: CODE, state: 'state-from-somewhere-else' }));
  assert.match(error.message, /state/i);
  assert.deepEqual(fixture.transport.exchangeCalls, [], 'a mismatched state never reaches Google');
  assert.deepEqual(fixture.transport.profileCalls, []);
  assert.deepEqual(fixture.flow.pending(), { state: 'idle', email: null, error: null, expiresAtUtc: null });
  assert.deepEqual(await fixture.store.listAccounts(), {});

  // Dropped means dropped: a fresh consent can start immediately, with a fresh state and verifier.
  const retry = await begin(fixture);
  assert.notEqual(stateOf(retry), stateOf(response));
});

test('a second begin returns 409 naming the pending connection and when it is dropped', async () => {
  const fixture = await fixtureWithClient();
  const response = await begin(fixture);
  const pending = fixture.flow.pending();
  assert.deepEqual(pending, { state: 'waiting', email: null, error: null, expiresAtUtc: isoOf(PENDING_LIFETIME_MS) });

  const error = await expectGmailError(409, () => begin(fixture));
  assert.match(error.message, /already waiting/i);
  // The mailbox address only exists after `complete`, so the message must not claim one.
  assert.ok(!error.message.includes('example.com'), error.message);
  assert.ok(pending.expiresAtUtc !== null && error.message.includes(pending.expiresAtUtc), error.message);

  // The refusal left the first flow alone: it still completes normally.
  const status = await fixture.flow.complete({ code: CODE, state: stateOf(response) });
  assert.deepEqual(status, { state: 'authorized', email: EMAIL, error: null, expiresAtUtc: null });
});

test('complete stores the account keyed by the address from users/me/profile', async () => {
  const fixture = await fixtureWithClient();
  fixture.transport.profileEmail = 'someone-else@example.com';
  const response = await begin(fixture);

  const status = await fixture.flow.complete({ code: CODE, state: stateOf(response) });
  assert.deepEqual(status, { state: 'authorized', email: 'someone-else@example.com', error: null, expiresAtUtc: null });
  assert.deepEqual(fixture.flow.pending(), status);

  const accounts = await fixture.store.listAccounts();
  assert.deepEqual(Object.keys(accounts), ['someone-else@example.com']);
  assert.equal(accounts[EMAIL], undefined, 'the profile address, never the requested one, keys the row');
  assert.deepEqual(accounts['someone-else@example.com'], {
    refreshToken: REFRESH_TOKEN,
    scope: GMAIL_READONLY_SCOPE,
    authorizedAtUtc: START_UTC,
    lastRefreshUtc: START_UTC,
  });

  // The address came from the profile call, made with the access token just exchanged.
  assert.deepEqual(fixture.transport.profileCalls, [ACCESS_TOKEN]);

  // The exchanged access token is served from memory — no refresh, and it is not on disk.
  assert.equal(await fixture.flow.accessTokenFor('someone-else@example.com', { forceRefresh: false }), ACCESS_TOKEN);
  assert.equal(fixture.transport.refreshCalls.length, 0);
  assert.ok(fs.existsSync(accountsFile(fixture)));
  await assertNoAccessTokenOnDisk(fixture);

  // An address the store has never heard of is a 404 naming it, not a silent refresh attempt.
  await expectGmailError(404, () => fixture.flow.accessTokenFor('stranger@example.com', { forceRefresh: false }));
  assert.equal(fixture.transport.refreshCalls.length, 0);
});

test('a missing refresh token stores an honest null and a mailbox that cannot be renewed', async () => {
  const fixture = await fixtureWithClient();
  fixture.transport.exchangeResponse = tokenResponse({ refresh_token: null });
  await connect(fixture);

  // The sealed entry says exactly what Google issued. No refresh token means `null`, never the
  // access token standing in for one — an access token has no business being on disk at all.
  assert.deepEqual((await fixture.store.listAccounts())[EMAIL], {
    refreshToken: null,
    scope: GMAIL_READONLY_SCOPE,
    authorizedAtUtc: START_UTC,
    lastRefreshUtc: START_UTC,
  });

  // The consent is still stored, and it carries the short expiry Google's own `expires_in` named
  // rather than the standing seven-day assumption.
  const live = await fixture.flow.runtimeState();
  assert.deepEqual(live[EMAIL], {
    expiresAtUtc: isoOf(ACCESS_TOKEN_LIFETIME_SECONDS * 1000),
    expired: false,
    lastError: null,
  });
  assert.deepEqual(fixture.flow.pending(), { state: 'authorized', email: EMAIL, error: null, expiresAtUtc: null });
  assert.deepEqual(Object.keys(await fixture.store.listAccounts()), [EMAIL]);

  // The stored `null` is what answers the renewal: trading a credential the store says does not
  // exist would be a request against a consent that cannot be, so the token endpoint is never called.
  fixture.clock.advanceSeconds(ACCESS_TOKEN_LIFETIME_SECONDS + 1);
  const error = await expectGmailError(424, () => fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }));
  assert.match(error.message, /Google issued no refresh token/i);
  assert.match(error.message, /reconnect/i);
  assert.equal(fixture.transport.refreshCalls.length, 0);
  assert.equal((await fixture.flow.runtimeState())[EMAIL].expired, true);

  // Sealed by a protector rather than left as plaintext, the same consent still leaves the access
  // token nowhere in the file — neither in the stored bytes nor in what they unseal to.
  const sealed = await fixtureWithClient(new InMemoryDataProtector());
  sealed.transport.exchangeResponse = tokenResponse({ refresh_token: null });
  await connect(sealed);
  assert.match(await accountsPayload(sealed), /"refreshToken":null/u);
  await assertNoAccessTokenOnDisk(sealed);
});

test('the pending flow expires after five minutes and answers 410 with a start-again instruction', async () => {
  const fixture = await fixtureWithClient();
  const response = await begin(fixture);
  const state = stateOf(response);

  fixture.clock.advanceSeconds(PENDING_LIFETIME_MS / 1000 - 1);
  assert.equal(fixture.flow.pending().state, 'waiting');

  fixture.clock.advanceSeconds(1);
  assert.deepEqual(fixture.flow.pending(), { state: 'idle', email: null, error: null, expiresAtUtc: null });

  const error = await expectGmailError(410, () => fixture.flow.complete({ code: CODE, state }));
  assert.match(error.message, /start the connection again/i);
  assert.deepEqual(fixture.transport.exchangeCalls, [], 'an expired flow is never exchanged');
  assert.deepEqual(await fixture.store.listAccounts(), {});

  // Nothing is stuck: the next begin starts a fresh five-minute flow.
  const retry = await begin(fixture);
  assert.notEqual(stateOf(retry), state);
  assert.equal(fixture.flow.pending().state, 'waiting');
});

test('completeFromUrl accepts a pasted redirect url and rejects one without a code', async () => {
  const fixture = await fixtureWithClient();
  const response = await begin(fixture);
  const status = await fixture.flow.completeFromUrl(
    `${ORIGIN}${CALLBACK_PATH}?state=${encodeURIComponent(stateOf(response))}&code=${encodeURIComponent(CODE)}`,
  );

  assert.deepEqual(status, { state: 'authorized', email: EMAIL, error: null, expiresAtUtc: null });
  assert.equal(fixture.transport.exchangeCalls.length, 1, 'one exchange path, driven by the URL');
  assert.equal(fixture.transport.exchangeCalls[0].code, CODE);
  assert.deepEqual(Object.keys(await fixture.store.listAccounts()), [EMAIL]);

  const fresh = await fixtureWithClient();
  await begin(fresh);
  const missing = await expectGmailError(400, () => fresh.flow.completeFromUrl(`${ORIGIN}${CALLBACK_PATH}?state=whatever`));
  assert.match(missing.message, /code/);
  assert.deepEqual(fresh.transport.exchangeCalls, []);

  // The URL a browser shows after the user clicks "Cancel" carries Google's own reason.
  const denied = await expectGmailError(400, () => fresh.flow.completeFromUrl(
    `${ORIGIN}${CALLBACK_PATH}?state=whatever&error=access_denied&error_description=hello`,
  ));
  assert.match(denied.message, /access_denied/);
  assert.deepEqual(fresh.transport.exchangeCalls, []);

  await expectGmailError(400, () => fresh.flow.completeFromUrl('not a url at all'));
});

test('a refusal from the credential store keeps its own instruction', async () => {
  const store = new StoreThatRefusesToSave({
    runtimeRoot: createManagedTempDir('siftkit-gmail-oauth-'),
    dataProtector: null,
    allowUnsealed: true,
  });
  await store.writeClient(CLIENT);
  const transport = new StubOAuthTransport();
  const flow = new GmailOAuthFlow({ store, transport, clock: new FixedClock(START_UTC) });

  const response = await flow.begin({ originUrl: ORIGIN, callbackUrl: null });
  const error = await expectGmailError(424, () => flow.complete({ code: CODE, state: stateOf(response) }));
  assert.match(error.message, /Refused to save Gmail credentials/);
  assert.equal(flow.pending().state, 'failed');
  // Nothing was cached from a consent that could not be stored.
  await expectGmailError(404, () => flow.accessTokenFor(EMAIL, { forceRefresh: false }));
});

test('a refused exchange reports the flow as failed, stores nothing, and does not block a retry', async () => {
  const fixture = await fixtureWithClient();
  fixture.transport.exchangeError = new GoogleTokenRefusedError(400, 'invalid_grant');
  const response = await begin(fixture);

  const error = await expectGmailError(400, () => fixture.flow.complete({ code: CODE, state: stateOf(response) }));
  assert.match(error.message, /invalid_grant/);
  assert.deepEqual(await fixture.store.listAccounts(), {});

  const pending = fixture.flow.pending();
  assert.equal(pending.state, 'failed');
  assert.match(String(pending.error), /invalid_grant/);

  // `failed` is not `waiting`: the next begin is allowed immediately.
  await begin(fixture);
  assert.equal(fixture.flow.pending().state, 'waiting');
});

test('refresh refused with invalid_grant marks the account expired instead of retrying', async () => {
  const fixture = await fixtureWithClient();
  await connect(fixture);
  fixture.clock.advanceSeconds(ACCESS_TOKEN_LIFETIME_SECONDS + 1);
  fixture.transport.refreshError = new GoogleTokenRefusedError(400, 'invalid_grant');

  const error = await expectGmailError(424, () => fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }));
  assert.match(error.message, /reconnect/i);
  assert.match(error.message, /Settings → Extensions → Gmail/);

  const live = await fixture.flow.runtimeState();
  assert.equal(live[EMAIL].expired, true);
  assert.ok(live[EMAIL].lastError !== null);
  assertNoTokenMaterial(live, 'runtimeState() after invalid_grant');

  // No retry loop against a dead consent: later calls answer the same way without asking Google.
  await expectGmailError(424, () => fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }));
  await expectGmailError(424, () => fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }));
  assert.equal(fixture.transport.refreshCalls.length, 1);
});

test('a refresh failure that is not invalid_grant keeps the account retryable', async () => {
  const fixture = await fixtureWithClient();
  await connect(fixture);
  fixture.clock.advanceSeconds(ACCESS_TOKEN_LIFETIME_SECONDS + 1);
  fixture.transport.refreshError = new Error('HTTP 503: upstream unavailable');

  await expectGmailError(424, () => fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }));
  let live = await fixture.flow.runtimeState();
  assert.equal(live[EMAIL].expired, false);
  assert.match(String(live[EMAIL].lastError), /503/);
  assertNoTokenMaterial(live, 'runtimeState() after a transient refresh failure');

  fixture.transport.refreshError = null;
  assert.equal(await fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }), ACCESS_TOKEN);
  assert.equal(fixture.transport.refreshCalls.length, 2);
  live = await fixture.flow.runtimeState();
  assert.equal(live[EMAIL].lastError, null);
});

test('an access token is refreshed inside the 60-second window and the refresh is recorded', async () => {
  const fixture = await fixtureWithClient();
  await connect(fixture);
  const refreshed = 'ya29.rotated-access-token';
  fixture.transport.refreshResponse = tokenResponse({ access_token: refreshed });

  // One second short of the window: the cached token is still good, so Google is not asked.
  fixture.clock.advanceSeconds(ACCESS_TOKEN_LIFETIME_SECONDS - 61);
  assert.equal(await fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }), ACCESS_TOKEN);
  assert.equal(fixture.transport.refreshCalls.length, 0);

  // Inside the window: one refresh, from memory, with the stored credentials.
  fixture.clock.advanceSeconds(1);
  assert.equal(await fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }), refreshed);
  assert.equal(fixture.transport.refreshCalls.length, 1);
  assert.deepEqual(fixture.transport.refreshCalls[0], {
    clientId: CLIENT.clientId,
    clientSecret: CLIENT.clientSecret,
    refreshToken: REFRESH_TOKEN,
  });

  // The store learns only that a refresh happened: the access token stays in memory, and the
  // authorize time and the refresh token itself stay as they were.
  const stored = (await fixture.store.listAccounts())[EMAIL];
  assert.equal(stored.lastRefreshUtc, fixture.clock.nowUtc());
  assert.equal(stored.authorizedAtUtc, START_UTC);
  assert.equal(stored.refreshToken, REFRESH_TOKEN);
  assertNoTokenMaterial(fs.readFileSync(accountsFile(fixture), 'utf8').replace(REFRESH_TOKEN, ''), 'accounts.json');

  // The stored refresh token is the only credential the file may hold.
  await assertNoAccessTokenOnDisk(fixture);
});

test('forceRefresh skips a still-valid cached token and renews exactly once', async () => {
  const fixture = await fixtureWithClient();
  await connect(fixture);
  const refreshed = 'ya29.rotated-access-token';
  fixture.transport.refreshResponse = tokenResponse({ access_token: refreshed });

  // The clock has not moved since the exchange, so the cached token is nowhere near its window and
  // an ordinary read (what the dashboard and the service do) keeps taking it from memory.
  assert.equal(await fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }), ACCESS_TOKEN);
  assert.equal(fixture.transport.refreshCalls.length, 0);

  // A forced renewal — the client's HTTP 401 path — ignores that cache and asks Google once, with
  // the stored credentials, whatever Google's own expiry said.
  assert.equal(await fixture.flow.accessTokenFor(EMAIL, { forceRefresh: true }), refreshed);
  assert.equal(fixture.transport.refreshCalls.length, 1);
  assert.deepEqual(fixture.transport.refreshCalls[0], {
    clientId: CLIENT.clientId,
    clientSecret: CLIENT.clientSecret,
    refreshToken: REFRESH_TOKEN,
  });

  // The renewed token lands back in the memory cache, so the next ordinary read asks Google again
  // for nothing — and the access token still never reaches the sealed file.
  assert.equal(await fixture.flow.accessTokenFor(EMAIL, { forceRefresh: false }), refreshed);
  assert.equal(fixture.transport.refreshCalls.length, 1);
  await assertNoAccessTokenOnDisk(fixture);
});

test('the seven-day testing-mode expiry window is computed from the authorize time', async () => {
  const fixture = await fixtureWithClient();
  await connect(fixture);
  const sevenDaysOut = isoOf(SEVEN_DAYS_MS);

  assert.equal((await fixture.flow.runtimeState())[EMAIL].expiresAtUtc, sevenDaysOut);

  // A flow instance built later over the same store — a status-server restart — answers the same:
  // the window is derived from the stored authorize time, not from process memory.
  const reopened = new GmailOAuthFlow({ store: fixture.store, transport: fixture.transport, clock: fixture.clock });
  assert.deepEqual(await reopened.runtimeState(), {
    [EMAIL]: { expiresAtUtc: sevenDaysOut, expired: false, lastError: null },
  });

  // The row keeps the same standing assumption after the window passes; only Google's own answer
  // (`invalid_grant`, or an expiry it actually sends) turns it into `expired`.
  fixture.clock.advanceDays(8);
  assert.equal((await fixture.flow.runtimeState())[EMAIL].expiresAtUtc, sevenDaysOut);
});

test('no token material reaches pending(), runtimeState() or a returned status', async () => {
  const fixture = await fixtureWithClient();
  assertNoTokenMaterial(fixture.flow.pending(), 'pending() before begin');
  assertNoTokenMaterial(await fixture.flow.runtimeState(), 'runtimeState() before any account');

  const response = await begin(fixture);
  assertNoTokenMaterial(response, 'the connect response');
  assertNoTokenMaterial(fixture.flow.pending(), 'pending() while waiting');

  const status: GmailConnectStatus = await fixture.flow.complete({ code: CODE, state: stateOf(response) });
  assertNoTokenMaterial(status, 'the authorized status');
  assertNoTokenMaterial(fixture.flow.pending(), 'pending() after authorization');
  assertNoTokenMaterial(await fixture.flow.runtimeState(), 'runtimeState() after authorization');
  await assertNoAccessTokenOnDisk(fixture);
});
