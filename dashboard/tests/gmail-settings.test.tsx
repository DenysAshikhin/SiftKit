import './react-test-environment.ts';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import React from 'react';
import type { GmailAccountRow, GmailConnectStatus, GmailStatusResponse } from '@siftkit/contracts';
import { beforeEach, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from './react-test-environment.ts';
import { ExtensionsGmailCard, GMAIL_SETUP_STEPS } from '../src/settings/ExtensionsGmailCard.tsx';
import {
  getGmailConnectStatus,
  getGmailStatus,
  revokeGmailAccount,
  saveGmailClient,
  startGmailConnect,
  submitGmailCallbackUrl,
} from '../src/gmail-api.ts';

vi.mock('../src/gmail-api.ts');

const DAY_MS = 86_400_000;
const CLIENT_ID = '1234567890-abcdef.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-not-a-real-client-secret';
const REFRESH_TOKEN = '1//not-a-real-refresh-token';
const ACCESS_TOKEN = 'ya29.not-a-real-access-token';
const PASTED_CLIENT_JSON = `{"installed":{"client_id":"${CLIENT_ID}","client_secret":"${CLIENT_SECRET}"}}`;
/** Everything the machine holds that must never reach the page. */
const SECRETS = [CLIENT_SECRET, REFRESH_TOKEN, ACCESS_TOKEN];
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1234567890-abcdef';

function gmailStatus(overrides: Partial<GmailStatusResponse> = {}): GmailStatusResponse {
  return {
    enabled: true,
    allowInChat: true,
    sealing: 'sealed',
    sealingReason: null,
    client: null,
    accounts: [],
    ...overrides,
  };
}

function accountRow(overrides: Partial<GmailAccountRow> = {}): GmailAccountRow {
  return {
    email: 'me@example.com',
    scope: 'https://www.googleapis.com/auth/gmail.readonly',
    authorizedAtUtc: new Date(Date.now() - DAY_MS).toISOString(),
    lastRefreshUtc: new Date().toISOString(),
    expiresAtUtc: new Date(Date.now() + 6 * DAY_MS).toISOString(),
    expired: false,
    lastError: null,
    ...overrides,
  };
}

function connectStatus(overrides: Partial<GmailConnectStatus> = {}): GmailConnectStatus {
  return { state: 'idle', email: null, error: null, expiresAtUtc: null, ...overrides };
}

/**
 * What the card shows. jsdom mirrors a field's value into its text, so the user's own typing is
 * subtracted: an echo of that paste anywhere else on the card still counts as rendered.
 */
function renderedText(): string {
  const fields = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')];
  return fields.reduce(
    (text, field) => (field.value.length === 0 ? text : text.replace(field.value, '')),
    document.body.textContent ?? '',
  );
}

function fieldValues(): string {
  const fields = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')];
  return fields.map((field) => field.value).join('\n');
}

function assertNoSecrets(label: string): void {
  const rendered = renderedText();
  for (const secret of SECRETS) {
    assert.ok(!rendered.includes(secret), `${secret} was rendered (${label})`);
  }
}

/** A saved secret also has to leave the paste fields; a stale value is a leak of the same kind. */
function assertNoSecretFields(label: string): void {
  const values = fieldValues();
  for (const secret of SECRETS) {
    assert.ok(!values.includes(secret), `${secret} was left in a field (${label})`);
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getGmailStatus).mockResolvedValue(gmailStatus());
  vi.mocked(getGmailConnectStatus).mockResolvedValue(connectStatus());
  vi.mocked(startGmailConnect).mockResolvedValue({ authUrl: AUTH_URL });
});

test('the unconfigured card shows the five setup steps with their console deep links', async () => {
  render(<ExtensionsGmailCard />);
  await screen.findByText(/Create a project/u);
  assert.equal(GMAIL_SETUP_STEPS.length, 5);
  assert.ok(screen.getByText(/Create a project/u));
  assert.ok(screen.getByText(/Enable the Gmail API/u));
  assert.ok(screen.getByText(/Test users/u));
  assert.ok(screen.getByText(/type Desktop app, download the JSON/u));
  assert.ok(screen.getByText(/Repeat for more mailboxes/u));
  assert.deepEqual(screen.getAllByRole('link').map((link) => link.getAttribute('href')), [
    'https://console.cloud.google.com/projectcreate',
    'https://console.cloud.google.com/apis/library/gmail.googleapis.com',
    'https://console.cloud.google.com/auth/overview',
    'https://console.cloud.google.com/apis/credentials',
  ]);
  assert.equal(screen.getAllByRole('button', { name: 'Copy' }).length, 4);
});

test('the card offers the OAuth client paste and never an API key field', async () => {
  render(<ExtensionsGmailCard />);
  await screen.findByText(/There is no API key for mail/u);
  assert.ok(screen.getByLabelText('Client JSON'));
  assert.ok(screen.getByRole('button', { name: 'Save client JSON' }));
  assert.ok(screen.getByLabelText('Client ID'));
  assert.ok(screen.getByLabelText('Client secret'));
  for (const label of ['API key', 'API token', 'Refresh token']) {
    assert.equal(screen.queryByLabelText(label), null, `${label} is not a field the card can offer`);
  }
});

test('pasting the downloaded client JSON saves it and reloads the status', async () => {
  vi.mocked(saveGmailClient).mockResolvedValue(gmailStatus({ client: { clientId: CLIENT_ID } }));
  render(<ExtensionsGmailCard />);
  fireEvent.change(await screen.findByLabelText('Client JSON'), { target: { value: PASTED_CLIENT_JSON } });
  assertNoSecrets('before the paste is saved');

  fireEvent.click(screen.getByRole('button', { name: 'Save client JSON' }));
  await waitFor(() => expect(saveGmailClient).toHaveBeenCalledWith({ clientJson: PASTED_CLIENT_JSON }));
  // The save answers with the fresh status, so that one response is the reload; no second fetch happens.
  expect(getGmailStatus).toHaveBeenCalledTimes(1);
  await screen.findByText('Client ready. No mailbox connected.');
  assert.equal(screen.queryByLabelText('Client JSON'), null, 'the pasted client JSON is not kept on the page');
  assertNoSecrets('after the client JSON paste');
  assertNoSecretFields('after the client JSON paste');
});

test('an id/secret pair saves as the split client', async () => {
  vi.mocked(saveGmailClient).mockResolvedValue(gmailStatus({ client: { clientId: CLIENT_ID } }));
  render(<ExtensionsGmailCard />);
  fireEvent.change(await screen.findByLabelText('Client ID'), { target: { value: CLIENT_ID } });
  fireEvent.change(screen.getByLabelText('Client secret'), { target: { value: CLIENT_SECRET } });
  fireEvent.click(screen.getByRole('button', { name: 'Save client pair' }));

  await waitFor(() => expect(saveGmailClient).toHaveBeenCalledWith({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }));
  await screen.findByText('Client ready. No mailbox connected.');
  assertNoSecrets('after the id/secret pair');
  assertNoSecretFields('after the id/secret pair');
});

test('a malformed paste shows the server message and reloads nothing', async () => {
  vi.mocked(saveGmailClient).mockRejectedValue(new Error('Gmail.Client: that file is not a desktop OAuth client.'));
  render(<ExtensionsGmailCard />);
  fireEvent.change(await screen.findByLabelText('Client JSON'), { target: { value: '{ "installed": ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save client JSON' }));

  assert.equal((await screen.findByRole('alert')).textContent, 'Gmail.Client: that file is not a desktop OAuth client.');
  expect(getGmailStatus).toHaveBeenCalledTimes(1);
});

test('Connect mailbox opens the consent and polls until the mailbox lands', async () => {
  const connected = gmailStatus({ client: { clientId: CLIENT_ID }, accounts: [accountRow()] });
  vi.mocked(getGmailStatus).mockResolvedValueOnce(gmailStatus({ client: { clientId: CLIENT_ID } })).mockResolvedValue(connected);
  vi.mocked(getGmailConnectStatus)
    .mockResolvedValueOnce(connectStatus({ state: 'waiting', expiresAtUtc: new Date(Date.now() + 300_000).toISOString() }))
    .mockResolvedValue(connectStatus({ state: 'authorized', email: 'me@example.com' }));
  const open = vi.spyOn(window, 'open').mockReturnValue(null);

  render(<ExtensionsGmailCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Connect mailbox' }));
  await waitFor(() => expect(open).toHaveBeenCalledWith(AUTH_URL, '_blank'));
  await screen.findByText(/Finish in the Google tab/u);
  assert.ok(screen.getByLabelText('Paste the final URL'));

  await waitFor(() => expect(getGmailStatus).toHaveBeenCalledTimes(2), { timeout: 5000 });
  await screen.findByText(/token expires in 6 days/u);
  expect(getGmailConnectStatus).toHaveBeenCalled();
  expect(submitGmailCallbackUrl).not.toHaveBeenCalled();
  assertNoSecrets('while the consent runs');
});

test('a dropped consent shows the timeout the server reported', async () => {
  vi.mocked(getGmailStatus).mockResolvedValue(gmailStatus({ client: { clientId: CLIENT_ID } }));
  vi.mocked(getGmailConnectStatus).mockResolvedValue(connectStatus({ state: 'waiting', expiresAtUtc: new Date(Date.now() + 300_000).toISOString() }));
  vi.spyOn(window, 'open').mockReturnValue(null);
  render(<ExtensionsGmailCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Connect mailbox' }));
  await screen.findByText(/Finish in the Google tab/u);

  vi.mocked(getGmailConnectStatus).mockResolvedValue(connectStatus({ state: 'failed', error: 'The consent expired after 5 minutes.' }));
  assert.match((await screen.findByRole('alert', {}, { timeout: 5000 })).textContent ?? '', /consent expired after 5 minutes/u);
  expect(getGmailStatus).toHaveBeenCalledTimes(1);
});

test('a browser that could not reach the daemon completes on the pasted URL', async () => {
  const connected = gmailStatus({ client: { clientId: CLIENT_ID }, accounts: [accountRow()] });
  vi.mocked(getGmailStatus).mockResolvedValueOnce(gmailStatus({ client: { clientId: CLIENT_ID } })).mockResolvedValue(connected);
  vi.mocked(getGmailConnectStatus).mockResolvedValue(connectStatus({ state: 'waiting' }));
  vi.mocked(submitGmailCallbackUrl).mockResolvedValue(connectStatus({ state: 'authorized', email: 'me@example.com' }));
  vi.spyOn(window, 'open').mockReturnValue(null);

  render(<ExtensionsGmailCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Connect mailbox' }));
  await screen.findByText(/Finish in the Google tab/u);
  fireEvent.change(screen.getByLabelText('Paste the final URL'), {
    target: { value: 'http://localhost:4765/dashboard/gmail/callback?code=not-a-code&state=not-a-state' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Complete' }));

  await waitFor(() => expect(submitGmailCallbackUrl).toHaveBeenCalledWith('http://localhost:4765/dashboard/gmail/callback?code=not-a-code&state=not-a-state'));
  await waitFor(() => expect(getGmailStatus).toHaveBeenCalledTimes(2), { timeout: 5000 });
  await screen.findByText(/token expires in 6 days/u);
});

test('the countdown names the days left and a short one asks to reconnect', async () => {
  vi.mocked(getGmailStatus).mockResolvedValue(gmailStatus({
    client: { clientId: CLIENT_ID },
    accounts: [accountRow({ expiresAtUtc: new Date(Date.now() + 2 * DAY_MS).toISOString() })],
  }));
  render(<ExtensionsGmailCard />);
  await screen.findByText('token expires in 2 days');
  assert.ok(screen.getByText(/Google expires the consent for this mailbox in 2 days/u));
  assert.ok(screen.getByRole('button', { name: 'Connect another mailbox' }));
  assert.ok(screen.getByRole('button', { name: 'Re-run status' }));
});

test('a consent Google expired shows the amber reconnect row, not a healthy countdown', async () => {
  vi.mocked(getGmailStatus).mockResolvedValue(gmailStatus({
    client: { clientId: CLIENT_ID },
    accounts: [accountRow({ expired: true, expiresAtUtc: null, lastError: 'Google no longer accepts this consent.' })],
  }));
  render(<ExtensionsGmailCard />);
  const row = await screen.findByText('Google expired this consent - reconnect');
  assert.equal(row.parentElement?.className, 'gmail-account-row gmail-account-row-expired');
  assert.ok(screen.getByText('Google no longer accepts this consent.'));
  assert.ok(screen.getByRole('button', { name: 'Reconnect me@example.com' }));
  assert.equal(screen.queryByText(/token expires in/u), null, 'an expired consent never reports a working countdown');
  expect(getGmailConnectStatus).not.toHaveBeenCalled();
});

test('revoke asks before deleting the mailbox and reloads the status', async () => {
  vi.mocked(getGmailStatus).mockResolvedValue(gmailStatus({ client: { clientId: CLIENT_ID }, accounts: [accountRow()] }));
  vi.mocked(revokeGmailAccount).mockResolvedValue(gmailStatus({ client: { clientId: CLIENT_ID } }));
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);

  render(<ExtensionsGmailCard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke me@example.com' }));
  expect(confirm).toHaveBeenCalledWith('Revoke me@example.com?');
  expect(revokeGmailAccount).not.toHaveBeenCalled();

  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole('button', { name: 'Revoke me@example.com' }));
  await waitFor(() => expect(revokeGmailAccount).toHaveBeenCalledWith('me@example.com'));
  await screen.findByText('Client ready. No mailbox connected.');
});

test('an unsealed credential store is a red badge and an unavailable one names why', async () => {
  vi.mocked(getGmailStatus).mockResolvedValue(gmailStatus({
    client: { clientId: CLIENT_ID },
    accounts: [accountRow()],
    sealing: 'unsealed',
  }));
  const card = render(<ExtensionsGmailCard />);
  assert.equal((await screen.findByText('unsealed on disk')).className, 'gmail-badge gmail-badge-danger');
  card.unmount();

  vi.mocked(getGmailStatus).mockResolvedValue(gmailStatus({
    client: { clientId: CLIENT_ID },
    sealing: 'unavailable',
    sealingReason: 'This machine cannot seal credentials.',
  }));
  render(<ExtensionsGmailCard />);
  assert.match((await screen.findByRole('alert')).textContent ?? '', /This machine cannot seal credentials/u);
});

test('a status request that fails reports the server message', async () => {
  vi.mocked(getGmailStatus).mockRejectedValue(new Error('Gmail store is unreadable.'));
  render(<ExtensionsGmailCard />);
  assert.equal((await screen.findByRole('alert')).textContent, 'Gmail store is unreadable.');
});

test('the settings tab renders this card for the extensions section', () => {
  const source = fs.readFileSync('dashboard/src/tabs/SettingsTab.tsx', 'utf8');
  assert.ok(
    source.includes("if (activeSettingsSection === 'extensions') return <ExtensionsGmailCard />;"),
    'the settings tab renders the Gmail card for the extensions section',
  );
  assert.ok(
    source.includes("import { ExtensionsGmailCard } from '../settings/ExtensionsGmailCard.tsx';"),
    'the settings tab imports the Gmail card',
  );
});
