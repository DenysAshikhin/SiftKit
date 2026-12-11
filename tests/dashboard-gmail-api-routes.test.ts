import test from 'node:test';
import assert from 'node:assert/strict';

import type { GmailConnectResponse, GmailConnectStatus, GmailStatusResponse } from '@siftkit/contracts';
import {
  getGmailConnectStatus,
  getGmailStatus,
  revokeGmailAccount,
  saveGmailClient,
  startGmailConnect,
  submitGmailCallbackUrl,
} from '../dashboard/src/gmail-api.ts';
import { GMAIL_ROUTES } from '../src/status-server/routes/gmail.ts';
import { RouteTable } from '../src/status-server/route-table.ts';

/**
 * Every request `dashboard/src/gmail-api.ts` makes has to land on a route the status server registers.
 * A drifted method is otherwise silent on the card: `POST /dashboard/gmail/connect` sat beside a route
 * registered as GET, so the Settings → Extensions Gmail card answered the Connect button with the route
 * table's own 404 body (`Not found`) and never opened the consent tab. So the client's real calls are
 * matched against the real `GMAIL_ROUTES` table instead of a restated list of paths and methods.
 */
const NEVER_ANSWERS = new Error('gmail-api request captured');

const ROUTES = new RouteTable(GMAIL_ROUTES);

type CapturedRequest = { method: string; pathname: string };
type GmailApiCall = () => Promise<GmailStatusResponse | GmailConnectResponse | GmailConnectStatus>;

/** Runs one api call with a fetch that records the request it was given and then refuses to answer. */
async function captureRequest(run: GmailApiCall): Promise<CapturedRequest> {
  const request: CapturedRequest = { method: 'GET', pathname: '' };
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    request.method = String(init?.method ?? 'GET').toUpperCase();
    request.pathname = new URL(String(input), 'http://127.0.0.1').pathname;
    throw NEVER_ANSWERS;
  };
  try {
    await run();
    throw new Error(`${request.method} ${request.pathname} resolved even though the stub never answered`);
  } catch (error) {
    if (error !== NEVER_ANSWERS) throw error;
    return request;
  } finally {
    globalThis.fetch = original;
  }
}

async function assertRouteRegistered(name: string, run: GmailApiCall): Promise<void> {
  const request = await captureRequest(run);
  assert.notEqual(
    ROUTES.match(request.method, request.pathname),
    null,
    `${name} calls ${request.method} ${request.pathname}, which no Gmail route registers`,
  );
}

test('every Gmail call the Settings card makes matches a route the status server registers', async () => {
  await assertRouteRegistered('getGmailStatus', () => getGmailStatus());
  await assertRouteRegistered('saveGmailClient', () => saveGmailClient({ clientId: 'id', clientSecret: 'secret' }));
  await assertRouteRegistered('revokeGmailAccount', () => revokeGmailAccount('someone@example.com'));
  await assertRouteRegistered('startGmailConnect', () => startGmailConnect());
  await assertRouteRegistered('getGmailConnectStatus', () => getGmailConnectStatus());
  await assertRouteRegistered(
    'submitGmailCallbackUrl',
    () => submitGmailCallbackUrl('http://localhost:4765/dashboard/gmail/callback?code=code&state=state'),
  );
});
