import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import {
  GmailConnectResponseSchema,
  GmailConnectStatusSchema,
  GmailStatusResponseSchema,
  type GmailStatusResponse,
} from '@siftkit/contracts';
import { FixedClock } from '../src/assistant/clock.ts';
import { getConfigPath } from '../src/config/index.ts';
import { GMAIL_SETTINGS_PATH } from '../src/gmail/errors.ts';
import { GMAIL_READONLY_SCOPE } from '../src/gmail/oauth.ts';
import { GmailService } from '../src/gmail/service.ts';
import { getErrorMessage } from '../src/lib/errors.ts';
import { HttpClient } from '../src/lib/http-client.ts';
import { startStatusServer } from '../src/status-server/index.ts';
import { getRuntimeRoot } from '../src/status-server/paths.ts';
import { writeConfig } from '../src/status-server/config-store.ts';
import {
  getAddressInfo,
  requestBinary,
  requestJson,
  requestJsonWithHeaders,
  type JsonResponse,
} from './helpers/dashboard-http.ts';
import {
  configureDashboardTestEnv,
  enterDashboardTestRepo,
  restoreDashboardTestEnv,
  restoreDashboardTestRepo,
} from './helpers/dashboard-test-repo.ts';
import {
  assertNoSecrets,
  CLIENT,
  CODE,
  FIRST,
  SECOND,
  START_UTC,
  stateOf,
  startGmailStub,
  StubOAuthTransport,
} from './helpers/gmail-stub.ts';
import { InMemoryDataProtector } from './helpers/in-memory-data-protector.ts';
import { getDefaultServerConfig } from './helpers/mock-config.ts';
import { createManagedTempDir, removeDirectoryWithRetries } from './helpers/temp-dirs.ts';

/**
 * The Settings card's HTTP surface, driven over a real socket against a temp runtime root: the
 * consent exchange is the real flow and the real sealed store, with only Google replaced by the
 * shared `tests/helpers/gmail-stub.ts` fixture. `redirect_uri` is the point of the whole design — the
 * consent has to come back to the port the server actually got — so it is asserted against the port
 * this test really bound, never against 4765.
 *
 * Every case ends at `assertNoSecretMaterial`, because these routes are the one place a token, a
 * secret or an authorization code is ever in scope on a request.
 */

type GmailRoutes = {
  readonly baseUrl: string;
  /** The port the server actually listened on, which is what the consent must come back to. */
  readonly port: number;
  readonly transport: StubOAuthTransport;
};

type GmailRoutesInput = {
  /** `Gmail.CallbackPort` for the whole run: the port the consent is pointed at and received on. */
  readonly callbackPort?: number;
};

async function withGmailRoutes(
  run: (routes: GmailRoutes) => Promise<void>,
  input: GmailRoutesInput = {},
): Promise<void> {
  const tempRoot = createManagedTempDir('siftkit-status-server-gmail-');
  const previousCwd = enterDashboardTestRepo(tempRoot);
  const statusPath = path.join(tempRoot, '.siftkit', 'status', 'inference.txt');
  const configPath = path.join(tempRoot, '.siftkit', 'config.json');
  const envBackup = configureDashboardTestEnv(tempRoot, statusPath, configPath);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const config = getDefaultServerConfig();
  // One config object: what the file carries is what the injected service is built with, so the route's
  // own per-request config read and the service never disagree about `Gmail.CallbackPort`.
  const gmailConfig = { ...config.Gmail, Enabled: true, CallbackPort: input.callbackPort ?? null };
  writeConfig(getConfigPath(), { ...config, Gmail: gmailConfig });
  const stub = await startGmailStub();
  const transport = new StubOAuthTransport();
  // The one seam the suite needs: a service whose Google is the stub, over the temp repo's runtime
  // root, so the route and the test read the same sealed files, pending consent and access tokens.
  const gmail = new GmailService({
    config: gmailConfig,
    privateModeActive: false,
    runtimeRoot: getRuntimeRoot(),
    clock: new FixedClock(START_UTC),
    http: new HttpClient(),
    dataProtector: new InMemoryDataProtector(),
    transport,
    apiRoot: stub.apiRoot,
  });
  const server = startStatusServer({
    disableManagedEngineStartup: true,
    gmail,
    dataProtector: new InMemoryDataProtector(),
  });
  await server.startupPromise;
  const port = getAddressInfo(server).port;
  try {
    await run({ baseUrl: `http://127.0.0.1:${port}`, port, transport });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await stub.close();
    restoreDashboardTestEnv(envBackup);
    restoreDashboardTestRepo(previousCwd);
    await removeDirectoryWithRetries(tempRoot);
  }
}

function send(baseUrl: string, method: string, route: string, body?: object): Promise<JsonResponse> {
  return requestJson(`${baseUrl}/dashboard/gmail${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The OAuth client the rest of the consent needs, saved over the route that saves it. */
async function saveClientOverHttp(baseUrl: string): Promise<void> {
  assert.equal((await send(baseUrl, 'PUT', '/client', {
    clientId: CLIENT.clientId,
    clientSecret: CLIENT.clientSecret,
  })).statusCode, 200);
}

async function authUrlOf(baseUrl: string): Promise<string> {
  const response = await send(baseUrl, 'GET', '/connect');
  assert.equal(response.statusCode, 200, `connect answered: ${JSON.stringify(response.body)}`);
  return GmailConnectResponseSchema.parse(response.body).authUrl;
}

/** One whole consent over HTTP: `connect`, then the callback the browser would have reached. */
async function connectOverHttp(routes: GmailRoutes, email: string): Promise<void> {
  const state = stateOf(await authUrlOf(routes.baseUrl));
  routes.transport.queueEmail(email);
  const page = await requestBinary(
    `${routes.baseUrl}/dashboard/gmail/callback?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(state)}`,
  );
  assert.equal(page.statusCode, 200);
}

const statusOf = async (baseUrl: string): Promise<GmailStatusResponse> =>
  GmailStatusResponseSchema.parse((await send(baseUrl, 'GET', '')).body);

const emailsOf = (status: GmailStatusResponse): string[] => status.accounts.map((row) => row.email);

/** Every case's last word: no response carries a refresh token, an access token, a secret or a code. */
function assertNoSecretMaterial(label: string, serialized: string): void {
  assertNoSecrets(serialized, label);
  assert.ok(!serialized.includes(CODE), `${label} carries the authorization code: ${serialized}`);
}

test('GET /dashboard/gmail reports an untouched setup, sealing included', async () => {
  await withGmailRoutes(async ({ baseUrl }) => {
    const response = await send(baseUrl, 'GET', '');
    assert.equal(response.statusCode, 200);
    const status = GmailStatusResponseSchema.parse(response.body);
    assert.equal(status.enabled, true, 'the card reports the config switch it is standing on');
    assert.equal(status.allowInChat, true);
    assert.equal(status.client, null, 'no OAuth client has been pasted yet');
    assert.deepEqual(status.accounts, []);
    assert.equal(status.sealing, 'sealed', 'the credential files are sealed by the injected protector');
    assert.equal(status.sealingReason, null);
    assertNoSecretMaterial('the status response', JSON.stringify(response.body));
  });
});

test('PUT /dashboard/gmail/client takes a pasted Google client file and an id/secret pair', async () => {
  await withGmailRoutes(async ({ baseUrl }) => {
    const pasted = await send(baseUrl, 'PUT', '/client', {
      clientJson: JSON.stringify({
        installed: {
          client_id: CLIENT.clientId,
          client_secret: CLIENT.clientSecret,
          redirect_uris: ['http://localhost'],
        },
      }),
    });
    assert.equal(pasted.statusCode, 200);
    assert.equal(GmailStatusResponseSchema.parse(pasted.body).client?.clientId, CLIENT.clientId);

    const typed = await send(baseUrl, 'PUT', '/client', {
      clientId: CLIENT.clientId,
      clientSecret: CLIENT.clientSecret,
    });
    assert.equal(typed.statusCode, 200);
    assert.equal(GmailStatusResponseSchema.parse(typed.body).client?.clientId, CLIENT.clientId);
    assert.equal((await statusOf(baseUrl)).client?.clientId, CLIENT.clientId, 'the client survived the request');
    assertNoSecretMaterial('the client save response', JSON.stringify([pasted.body, typed.body]));
  });
});

test('PUT /dashboard/gmail client refuses a paste that is not a Google client file and stores nothing', async () => {
  await withGmailRoutes(async ({ baseUrl }) => {
    const malformedPaste = await send(baseUrl, 'PUT', '/client', {
      clientJson: '{"installed":{"client_id":"only-an-id.apps.googleusercontent.com"}}',
    });
    assert.equal(malformedPaste.statusCode, 400);
    assert.match(JSON.stringify(malformedPaste.body), /not a Google client file/u);

    const ambiguous = await send(baseUrl, 'PUT', '/client', { clientId: CLIENT.clientId });
    assert.equal(ambiguous.statusCode, 400);
    assert.match(JSON.stringify(ambiguous.body), /clientJson, or both clientId and clientSecret/u);

    assert.equal((await statusOf(baseUrl)).client, null, 'a refused paste stores nothing');
    assertNoSecretMaterial('the refused paste response', JSON.stringify([malformedPaste.body, ambiguous.body]));
  });
});

test('GET /dashboard/gmail connect answers 412 without a client, then 409 while one flow waits', async () => {
  await withGmailRoutes(async ({ baseUrl, port }) => {
    const refusal = await send(baseUrl, 'GET', '/connect');
    assert.equal(refusal.statusCode, 412);
    assert.match(JSON.stringify(refusal.body), /Settings → Extensions → Gmail/u);

    await saveClientOverHttp(baseUrl);
    const connected = await send(baseUrl, 'GET', '/connect');
    assert.equal(connected.statusCode, 200);
    const { authUrl } = GmailConnectResponseSchema.parse(connected.body);
    assert.match(authUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/u);
    assert.equal(
      new URL(authUrl).searchParams.get('redirect_uri'),
      `http://127.0.0.1:${String(port)}/dashboard/gmail/callback`,
      'the consent comes back to the port this server actually listened on',
    );
    assert.equal(new URL(authUrl).searchParams.get('scope'), GMAIL_READONLY_SCOPE);

    const second = await send(baseUrl, 'GET', '/connect');
    assert.equal(second.statusCode, 409, 'one pending flow at a time');

    const waiting = await send(baseUrl, 'GET', '/connect/status');
    assert.equal(waiting.statusCode, 200);
    assert.deepEqual(GmailConnectStatusSchema.parse(waiting.body), {
      state: 'waiting',
      email: null,
      error: null,
      expiresAtUtc: '2026-12-09T12:05:00.000Z',
    });
    assertNoSecretMaterial(
      'the connect responses',
      JSON.stringify([refusal.body, connected.body, second.body, waiting.body]),
    );
  });
});

test('GET /dashboard/gmail/callback drops a state mismatch, then connects the mailbox it exchanged', async () => {
  await withGmailRoutes(async ({ baseUrl, port, transport }) => {
    await saveClientOverHttp(baseUrl);
    const pendingState = stateOf(await authUrlOf(baseUrl));
    const mismatch = await send(baseUrl, 'GET', `/callback?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(`${pendingState}-tampered`)}`);
    assert.equal(mismatch.statusCode, 400);
    assert.match(JSON.stringify(mismatch.body), /state did not match/u);
    assert.equal(
      GmailConnectStatusSchema.parse((await send(baseUrl, 'GET', '/connect/status')).body).state,
      'idle',
      'a callback that is not ours leaves nothing pending',
    );

    const state = stateOf(await authUrlOf(baseUrl));
    transport.queueEmail(FIRST);
    const page = await requestBinary(
      `${baseUrl}/dashboard/gmail/callback?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(state)}`,
    );
    assert.equal(page.statusCode, 200);
    assert.match(page.contentType, /^text\/html/u);
    const html = page.body.toString('utf8');
    assert.match(html, /close this tab/u);
    assert.ok(!html.includes(state), 'the page never echoes the state back');
    assert.ok(!html.includes(CODE), 'the page never echoes the authorization code back');

    assert.deepEqual(emailsOf(await statusOf(baseUrl)), [FIRST], 'the completed exchange connected the mailbox');
    assert.equal(
      GmailConnectStatusSchema.parse((await send(baseUrl, 'GET', '/connect/status')).body).state,
      'authorized',
    );

    const missingCode = await send(baseUrl, 'GET', `/callback?state=${encodeURIComponent(state)}`);
    assert.equal(missingCode.statusCode, 400);
    assert.match(JSON.stringify(missingCode.body), /no authorization code/u);
    const replay = await requestJson(
      `${baseUrl}/dashboard/gmail/callback?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(state)}`,
    );
    assert.equal(replay.statusCode, 410, 'a replay of a finished consent is refused, never re-exchanged');

    assertNoSecretMaterial('the callback page', html);
    assertNoSecretMaterial(
      'the callback refusals',
      JSON.stringify([mismatch.body, missingCode.body, replay.body, await statusOf(baseUrl)]),
    );
  });
});

test('POST /dashboard/gmail/callback-url finishes a consent the browser could not deliver', async () => {
  await withGmailRoutes(async ({ baseUrl, port, transport }) => {
    await saveClientOverHttp(baseUrl);
    const state = stateOf(await authUrlOf(baseUrl));
    transport.queueEmail(SECOND);
    const pastedUrl = `http://127.0.0.1:${String(port)}/dashboard/gmail/callback`
      + `?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(state)}`;

    const done = await send(baseUrl, 'POST', '/callback-url', { url: pastedUrl });
    assert.equal(done.statusCode, 200);
    assert.deepEqual(GmailConnectStatusSchema.parse(done.body), {
      state: 'authorized',
      email: SECOND,
      error: null,
      expiresAtUtc: null,
    });
    assert.deepEqual(emailsOf(await statusOf(baseUrl)), [SECOND]);

    const noCode = await send(baseUrl, 'POST', '/callback-url', {
      url: `http://127.0.0.1:${String(port)}/dashboard/gmail/callback?state=${encodeURIComponent(state)}`,
    });
    assert.equal(noCode.statusCode, 400);
    assert.match(JSON.stringify(noCode.body), /callback URL has no .*code.* parameter/u);

    assert.equal((await send(baseUrl, 'POST', '/callback-url', {})).statusCode, 400);
    assertNoSecretMaterial(
      'the pasted-url responses',
      JSON.stringify([done.body, noCode.body, await statusOf(baseUrl)]),
    );
  });
});

test('DELETE /dashboard/gmail accounts revokes one mailbox, and deleting the client clears every one', async () => {
  await withGmailRoutes(async (routes) => {
    const { baseUrl } = routes;
    await saveClientOverHttp(baseUrl);
    await connectOverHttp(routes, FIRST);
    await connectOverHttp(routes, SECOND);
    assert.deepEqual(emailsOf(await statusOf(baseUrl)), [FIRST, SECOND]);

    const unknown = await send(baseUrl, 'DELETE', `/accounts/${encodeURIComponent('nobody@example.com')}`);
    assert.equal(unknown.statusCode, 404, 'a mailbox that is not connected is named, not silently ignored');
    assert.match(JSON.stringify(unknown.body), /nobody@example\.com/u);

    const revoked = await send(baseUrl, 'DELETE', `/accounts/${encodeURIComponent(FIRST)}`);
    assert.equal(revoked.statusCode, 200);
    assert.deepEqual(emailsOf(GmailStatusResponseSchema.parse(revoked.body)), [SECOND]);

    const clientGone = await send(baseUrl, 'DELETE', '/client');
    assert.equal(clientGone.statusCode, 200);
    const after = GmailStatusResponseSchema.parse(clientGone.body);
    assert.equal(after.client, null);
    assert.deepEqual(after.accounts, [], 'a refresh token without its client is worthless, so it goes too');
    assert.deepEqual(emailsOf(await statusOf(baseUrl)), []);

    assertNoSecretMaterial(
      'the revoke responses',
      JSON.stringify([unknown.body, revoked.body, clientGone.body]),
    );
  });
});

test('unknown gmail route shapes keep the dispatcher 404 and a broken body stays a 400', async () => {
  await withGmailRoutes(async ({ baseUrl }) => {
    const postToClient = await send(baseUrl, 'POST', '/client', {
      clientId: CLIENT.clientId,
      clientSecret: CLIENT.clientSecret,
    });
    assert.equal(postToClient.statusCode, 404);
    assert.deepEqual(postToClient.body, { error: 'Not found' });
    assert.equal((await send(baseUrl, 'GET', '/settings')).statusCode, 404);
    assert.equal((await send(baseUrl, 'POST', '/callback')).statusCode, 404);
    assert.equal((await send(baseUrl, 'DELETE', '/accounts')).statusCode, 404);
    assert.equal((await send(baseUrl, 'PUT', '/connect')).statusCode, 404);

    const brokenBody = await requestJson(`${baseUrl}/dashboard/gmail/client`, { method: 'PUT', body: '{"clientId":' });
    assert.equal(brokenBody.statusCode, 400, 'an unreadable body is the readJsonBody 400, never a 500');
    assert.deepEqual(brokenBody.body, { error: 'Expected valid JSON object.' });

    assertNoSecretMaterial('the dispatcher refusals', JSON.stringify([postToClient.body, brokenBody.body]));
  });
});

/**
 * The `Gmail.CallbackPort` these cases bind. Every server this suite starts listens on port 0 (an
 * ephemeral port) and the only fixed ports named anywhere under `tests/` are 4765, 4777, 4778, 4779 and
 * 4800, so 4790 can only ever be held by the listener under test or by this file's own holder.
 */
const CALLBACK_PORT = 4790;
/** The origin the consent is pointed at: what a Google desktop client accepts for a loopback redirect. */
const LOOPBACK_ORIGIN = `http://localhost:${String(CALLBACK_PORT)}`;
/** That same listener addressed over IPv4, which is how the arrival below reaches it. */
const LOOPBACK_ADDRESS = `http://127.0.0.1:${String(CALLBACK_PORT)}`;

/** The address the browser is redirected to for one pending `state`. */
const arrivalUrlOf = (state: string): string =>
  `${LOOPBACK_ADDRESS}/?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(state)}`;

/** Whether the loopback port answers at all. A bare TCP connect, so it never burns the one-shot arrival. */
function isCallbackPortBound(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(CALLBACK_PORT, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
  });
}

/** Holds the callback port the way another program would, and hands back the way to let go of it. */
async function holdCallbackPort(): Promise<() => Promise<void>> {
  const holder = net.createServer();
  await new Promise<void>((resolve, reject) => {
    holder.once('error', reject);
    holder.listen(CALLBACK_PORT, '127.0.0.1', () => { resolve(); });
  });
  return async () => {
    await new Promise<void>((resolve) => { holder.close(() => { resolve(); }); });
  };
}

/** What an arrival at a listener that has already served its one arrival gets: a socket-level refusal. */
async function arrivalRefusal(url: string): Promise<string> {
  try {
    const response = await requestJson(url);
    return assert.fail(`the one-shot listener answered an arrival after serving one: ${JSON.stringify(response.body)}`);
  } catch (error) {
    return getErrorMessage(error);
  }
}

test('Gmail.CallbackPort binds a one-shot loopback listener that receives the consent itself', async () => {
  await withGmailRoutes(async ({ baseUrl, transport }) => {
    await saveClientOverHttp(baseUrl);
    assert.equal(await isCallbackPortBound(), false, 'no listener exists before a connect asks for one');

    // The consent is pointed at the configured port, and that port is really bound before the URL is answered.
    transport.queueEmail(FIRST);
    const firstAuthUrl = await authUrlOf(baseUrl);
    assert.equal(
      new URL(firstAuthUrl).searchParams.get('redirect_uri'),
      LOOPBACK_ORIGIN,
      'the consent returns to the loopback origin on exactly Gmail.CallbackPort',
    );
    assert.equal(await isCallbackPortBound(), true, 'the listener is bound before the consent URL is answered');

    // A consent the paste-URL route finishes leaves that listener standing for the next connect.
    assert.equal(
      (await send(baseUrl, 'POST', '/callback-url', { url: arrivalUrlOf(stateOf(firstAuthUrl)) })).statusCode,
      200,
    );
    assert.deepEqual(emailsOf(await statusOf(baseUrl)), [FIRST], 'the pasted URL completed the consent');
    assert.equal(await isCallbackPortBound(), true, 'a listener nobody arrived at stays bound');

    // The next connect replaces that listener instead of colliding with it on its own port.
    transport.queueEmail(SECOND);
    const secondAuthUrl = await authUrlOf(baseUrl);
    assert.equal(new URL(secondAuthUrl).searchParams.get('redirect_uri'), LOOPBACK_ORIGIN);

    // The real arrival on the listener: the close-this-tab page a browser is answered, and the mailbox
    // its code exchanged.
    const secondState = stateOf(secondAuthUrl);
    const arrival = await requestBinary(arrivalUrlOf(secondState));
    assert.equal(arrival.statusCode, 200);
    assert.match(arrival.contentType, /^text\/html/u, 'a browser arrived, so a browser gets the page');
    const arrivalPage = arrival.body.toString('utf8');
    assert.match(arrivalPage, /close this tab/u);
    assert.ok(!arrivalPage.includes(CODE) && !arrivalPage.includes(secondState), `the page echoes nothing: ${arrivalPage}`);
    assert.deepEqual(emailsOf(await statusOf(baseUrl)), [FIRST, SECOND], 'the loopback arrival connected the mailbox');
    assert.equal(await isCallbackPortBound(), false, 'the listener let go of the port once it had served that arrival');

    // One arrival is the whole service.
    assert.match(await arrivalRefusal(arrivalUrlOf(secondState)), /ECONNREFUSED/u,
      'the listener is one-shot: nothing listens once it has served its arrival');

    // An arrival whose state is not ours gets the plain JSON refusal the card would have shown, not the
    // page — and it is that listener's one arrival too.
    const tamperedState = stateOf(await authUrlOf(baseUrl));
    const tampered = await requestJsonWithHeaders(arrivalUrlOf(`${tamperedState}-tampered`));
    assert.equal(tampered.statusCode, 400);
    assert.match(tampered.headers['content-type'] ?? '', /^application\/json/u, 'a refusal is not a page');
    assert.match(JSON.stringify(tampered.body), /state did not match/u);
    assert.equal(await isCallbackPortBound(), false, 'a refusal is an arrival the listener served');
    assert.match(await arrivalRefusal(arrivalUrlOf(tamperedState)), /ECONNREFUSED/u);

    // A port another program holds is refused by name, before there is a consent that nobody could deliver.
    const release = await holdCallbackPort();
    const held = await send(baseUrl, 'GET', '/connect').finally(release);
    assert.equal(held.statusCode, 409, 'a held callback port is a conflict this card can answer, not a 500');
    assert.match(JSON.stringify(held.body), /Gmail\.CallbackPort/u, 'the refusal names the setting');
    assert.ok(JSON.stringify(held.body).includes(GMAIL_SETTINGS_PATH), `the refusal names where to fix it: ${JSON.stringify(held.body)}`);
    assert.equal(
      GmailConnectStatusSchema.parse((await send(baseUrl, 'GET', '/connect/status')).body).state,
      'idle',
      'a connect that could not bind its port leaves nothing waiting',
    );

    // The last connect leaves its listener live, so it is the server close below that has to let go.
    transport.queueEmail(FIRST);
    const lastState = stateOf(await authUrlOf(baseUrl));
    const page = await requestBinary(
      `${baseUrl}/dashboard/gmail/callback?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(lastState)}`,
    );
    assert.equal(page.statusCode, 200);
    assert.equal(page.body.toString('utf8'), arrivalPage, 'the port listener answers the page the dashboard callback answers');
    assert.equal(await isCallbackPortBound(), true, 'this consent left its listener bound');

    assertNoSecretMaterial(
      'the callback-port responses',
      JSON.stringify([firstAuthUrl, secondAuthUrl, held.body, tampered.body, await statusOf(baseUrl)])
        + arrivalPage + page.body.toString('utf8'),
    );
  }, { callbackPort: CALLBACK_PORT });

  assert.equal(await isCallbackPortBound(), false, 'server.close() released the listener that was still live');
});
