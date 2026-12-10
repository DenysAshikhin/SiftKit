import React from 'react';
import type { GmailAccountRow, GmailClientPut, GmailConnectStatus, GmailStatusResponse } from '@siftkit/contracts';

import { getErrorMessage } from '../../../src/lib/errors.ts';
import { formatDate, plural } from '../lib/format.ts';
import { useNow } from '../hooks/useNow.ts';
import {
  getGmailConnectStatus,
  getGmailStatus,
  revokeGmailAccount,
  saveGmailClient,
  startGmailConnect,
  submitGmailCallbackUrl,
} from '../gmail-api.ts';
import { SettingsSectionField } from './SettingsFields.tsx';

const DAY_MS = 86_400_000;

/** Google's standing weekly window while the consent screen stays in Testing. */
export const GMAIL_TOKEN_WINDOW_DAYS = 7;
/** Inside this many days the card stops just counting down and asks for a reconnect. */
export const GMAIL_RECONNECT_SOON_DAYS = 2;
/** How often the card asks about the pending consent while it waits for the browser. */
export const GMAIL_CONNECT_POLL_MS = 1_000;
/** The one scope the consent ever asks for; read-only, so no write path exists to grant. */
export const GMAIL_READ_ONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

export type GmailSetupStep = { text: string; href?: string; copy?: string };

/** The five setup steps, in order, with the literal console deep links so they work from a cold start. */
export const GMAIL_SETUP_STEPS: readonly GmailSetupStep[] = [
  { text: 'Create a project.', href: 'https://console.cloud.google.com/projectcreate' },
  { text: 'Enable the Gmail API.', href: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com' },
  {
    text: `Google Auth Platform, OAuth consent screen: External, app name, support email; add the scope `
      + `${GMAIL_READ_ONLY_SCOPE}; then add every Gmail address to read under Test users.`,
    href: 'https://console.cloud.google.com/auth/overview',
    copy: GMAIL_READ_ONLY_SCOPE,
  },
  {
    text: 'Credentials, Create credentials, OAuth client ID, type Desktop app, download the JSON, then paste it below.',
    href: 'https://console.cloud.google.com/apis/credentials',
  },
  {
    text: 'Connect mailbox, approve in the browser, and the card flips to connected. Repeat for more mailboxes '
      + '(same client; each address needs listing as a test user).',
  },
];

/** The link or value a step asks the user to carry over; `Copy` copies exactly that. */
function setupStepCopyValue(step: GmailSetupStep): string | null {
  return step.copy ?? step.href ?? null;
}

/** Clipboard access is a browser nicety; a blocked one leaves the text selectable instead of failing. */
function copyText(value: string): void {
  void navigator.clipboard?.writeText(value);
}

/** Days left on this mailbox's consent: Google's own expiry when it sent one, else the seven-day window. */
function tokenDaysLeft(row: GmailAccountRow, now: number): number | null {
  const deadlineUtc = row.expiresAtUtc ?? new Date(Date.parse(row.authorizedAtUtc) + GMAIL_TOKEN_WINDOW_DAYS * DAY_MS).toISOString();
  const deadline = Date.parse(deadlineUtc);
  return Number.isNaN(deadline) ? null : Math.ceil((deadline - now) / DAY_MS);
}

function GmailSetupStepRow({ step }: { step: GmailSetupStep }): React.ReactElement {
  const copyValue = setupStepCopyValue(step);
  return (
    <li>
      <span>{step.text}</span>
      {step.href !== undefined ? <a className="mono" href={step.href} target="_blank" rel="noreferrer">{step.href}</a> : null}
      {copyValue !== null ? (
        <button type="button" className="ghost-btn" onClick={() => { copyText(copyValue); }}>Copy</button>
      ) : null}
    </li>
  );
}

export type GmailAccountRowViewProps = {
  row: GmailAccountRow;
  now: number;
  onRevoke(email: string): void;
  onReconnect(email: string): void;
};

/** One mailbox: address, scope, when it was authorized, the countdown, the last error, and the two actions. */
function GmailAccountRowView({ row, now, onRevoke, onReconnect }: GmailAccountRowViewProps): React.ReactElement {
  const days = tokenDaysLeft(row, now);
  const expired = row.expired || (days !== null && days <= 0);
  const soon = !expired && days !== null && days <= GMAIL_RECONNECT_SOON_DAYS;
  return (
    <div className={expired ? 'gmail-account-row gmail-account-row-expired' : 'gmail-account-row'}>
      <span className="mono">{row.email}</span>
      <span>{row.scope}</span>
      <span>authorized {formatDate(row.authorizedAtUtc)}</span>
      {expired ? <span>Google expired this consent - reconnect</span> : null}
      {!expired && days !== null ? <span>{`token expires in ${plural(days, 'day')}`}</span> : null}
      {!expired && days === null ? <span>token expiry unreported</span> : null}
      {row.lastError !== null ? <span className="error">{row.lastError}</span> : null}
      {expired || soon ? (
        <button type="button" className="ghost-btn" onClick={() => { onReconnect(row.email); }}>Reconnect {row.email}</button>
      ) : null}
      <button type="button" className="ghost-btn" onClick={() => { onRevoke(row.email); }}>Revoke {row.email}</button>
    </div>
  );
}

/**
 * The Extensions card for Gmail: a state machine over `GET /dashboard/gmail`, never a form dump.
 *
 * The five setup steps, the one paste (the downloaded `client_secret_*.json`), the consent that runs in
 * the browser, the mailbox rows with their expiry countdown, and the sealing badge. There is no API-key
 * field because Google has no API key that reads a mailbox — the copy says so where a user would look.
 *
 * No secret is ever held here: the status payload's schemas have no secret field, the pasted client
 * leaves the page as soon as the server has it, and the pending consent is polled rather than stored.
 */
export function ExtensionsGmailCard(): React.ReactElement {
  const [status, setStatus] = React.useState<GmailStatusResponse | null>(null);
  const [pending, setPending] = React.useState<GmailConnectStatus | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [clientJson, setClientJson] = React.useState('');
  const [clientId, setClientId] = React.useState('');
  const [clientSecret, setClientSecret] = React.useState('');
  const [callbackUrl, setCallbackUrl] = React.useState('');

  const reload = React.useCallback(async (): Promise<void> => {
    setStatus(await getGmailStatus());
  }, []);

  React.useEffect(() => {
    reload().catch((caught) => { setError(getErrorMessage(caught)); });
  }, [reload]);

  const pollOnce = React.useCallback(async (): Promise<void> => {
    const next = await getGmailConnectStatus();
    setPending(next);
    if (next.state === 'authorized') await reload();
  }, [reload]);

  const waiting = pending?.state === 'waiting';

  React.useEffect(() => {
    if (!waiting) return undefined;
    const timer = window.setInterval(() => {
      pollOnce().catch((caught) => { setError(getErrorMessage(caught)); });
    }, GMAIL_CONNECT_POLL_MS);
    return () => { window.clearInterval(timer); };
  }, [waiting, pollOnce]);

  const accounts = status?.accounts ?? [];
  const now = useNow(60_000, accounts.length > 0);
  const soonDays = accounts.reduce<number | null>((soonest, row) => {
    if (row.expired) return soonest;
    const days = tokenDaysLeft(row, now);
    if (days === null || days > GMAIL_RECONNECT_SOON_DAYS || days <= 0) return soonest;
    return soonest === null ? days : Math.min(soonest, days);
  }, null);

  const saveClient = async (put: GmailClientPut): Promise<void> => {
    setError(null);
    try {
      // The save answers with the fresh status, so that response is the reload; no second round trip.
      setStatus(await saveGmailClient(put));
      setClientJson('');
      setClientId('');
      setClientSecret('');
    } catch (caught) { setError(getErrorMessage(caught)); }
  };

  const connect = async (): Promise<void> => {
    setError(null);
    try {
      const { authUrl } = await startGmailConnect();
      window.open(authUrl, '_blank');
      await pollOnce();
    } catch (caught) { setError(getErrorMessage(caught)); }
  };

  const complete = async (): Promise<void> => {
    setError(null);
    try {
      const next = await submitGmailCallbackUrl(callbackUrl);
      setCallbackUrl('');
      setPending(next);
      if (next.state === 'authorized') await reload();
    } catch (caught) { setError(getErrorMessage(caught)); }
  };

  const revoke = async (email: string): Promise<void> => {
    if (!window.confirm(`Revoke ${email}?`)) return;
    setError(null);
    try {
      setStatus(await revokeGmailAccount(email));
    } catch (caught) { setError(getErrorMessage(caught)); }
  };

  if (status === null) {
    return (
      <section className="gmail-extension-card">
        <h3>Gmail</h3>
        {error !== null ? <p className="error" role="alert">{error}</p> : null}
        {error === null ? <p className="hint" role="status">Loading Gmail status...</p> : null}
      </section>
    );
  }

  const client = status.client;

  return (
    <section className="gmail-extension-card">
      <h3>Gmail</h3>
      {error !== null ? <p className="error" role="alert">{error}</p> : null}
      {!status.enabled ? (
        <p className="hint" role="status">
          Gmail is switched off (<code className="mono">Gmail.Enabled</code>), so no chat or agent run reads mail
          even while a mailbox stays connected here.
        </p>
      ) : null}

      {client === null ? (
        <>
          <SettingsSectionField sectionId="extensions" label="Gmail setup steps">
            <ol className="gmail-setup-steps">
              {GMAIL_SETUP_STEPS.map((step) => <GmailSetupStepRow key={step.text} step={step} />)}
            </ol>
          </SettingsSectionField>

          <SettingsSectionField sectionId="extensions" label="OAuth client">
            <p className="hint">
              There is no API key for mail: Google has no API key that reads a mailbox, only OAuth consent to a
              scope. So the artifact to save is the OAuth client Google issues — the downloaded
              {' '}<code>client_secret_*.json</code>, pasted whole below, and then the consent this card runs.
              The refresh token it produces stays sealed on this machine and is never shown here.
            </p>
            <textarea
              aria-label="Client JSON"
              className="mono"
              rows={5}
              value={clientJson}
              placeholder='{"installed":{"client_id":"...","client_secret":"..."}}'
              onChange={(event) => { setClientJson(event.target.value); }}
            />
            <button
              type="button"
              className="save"
              disabled={clientJson.trim().length === 0}
              onClick={() => { void saveClient({ clientJson }); }}
            >
              Save client JSON
            </button>
            <span className="hint">Or the two fields, if the downloaded file is gone:</span>
            <input
              aria-label="Client ID"
              value={clientId}
              placeholder="1234567890-abcdef.apps.googleusercontent.com"
              onChange={(event) => { setClientId(event.target.value); }}
            />
            <input
              aria-label="Client secret"
              type="password"
              value={clientSecret}
              onChange={(event) => { setClientSecret(event.target.value); }}
            />
            <button
              type="button"
              className="ghost-btn"
              disabled={clientId.trim().length === 0 || clientSecret.trim().length === 0}
              onClick={() => { void saveClient({ clientId, clientSecret }); }}
            >
              Save client pair
            </button>
          </SettingsSectionField>
        </>
      ) : (
        <SettingsSectionField sectionId="extensions" label="OAuth client">
          <p className="hint">
            Saved client <code className="mono">{client.clientId}</code>. The client secret itself never leaves
            the sealed file it was saved into.
          </p>
        </SettingsSectionField>
      )}

      {client !== null ? (
        <SettingsSectionField sectionId="extensions" label="Mailboxes">
          {waiting ? (
            <div className="gmail-waiting">
              <p role="status">
                Finish in the Google tab...
                {pending?.expiresAtUtc ? ` This attempt is dropped at ${formatDate(pending.expiresAtUtc)}.` : ''}
              </p>
              <input
                aria-label="Paste the final URL"
                className="mono"
                value={callbackUrl}
                placeholder="http://localhost:4765/dashboard/gmail/callback?code=...&state=..."
                onChange={(event) => { setCallbackUrl(event.target.value); }}
              />
              <button
                type="button"
                className="save"
                disabled={callbackUrl.trim().length === 0}
                onClick={() => { void complete(); }}
              >
                Complete
              </button>
            </div>
          ) : null}

          {pending?.state === 'failed' ? (
            <p className="error" role="alert">{pending.error}</p>
          ) : null}

          {accounts.length === 0 && !waiting ? (
            <div className="gmail-no-account">
              <p>Client ready. No mailbox connected.</p>
              <p className="hint">
                The consent asks for one scope only: <code className="mono">{GMAIL_READ_ONLY_SCOPE}</code>.
              </p>
              <button type="button" className="save" onClick={() => { void connect(); }}>Connect mailbox</button>
            </div>
          ) : null}

          {accounts.map((row) => (
            <GmailAccountRowView
              key={row.email}
              row={row}
              now={now}
              onRevoke={(email) => { void revoke(email); }}
              onReconnect={() => { void connect(); }}
            />
          ))}

          {accounts.length > 0 && !waiting ? (
            <div className="gmail-actions">
              <button type="button" className="ghost-btn" onClick={() => { void connect(); }}>Connect another mailbox</button>
              <button
                type="button"
                className="ghost-btn"
                onClick={() => { reload().catch((caught) => { setError(getErrorMessage(caught)); }); }}
              >
                Re-run status
              </button>
            </div>
          ) : null}
        </SettingsSectionField>
      ) : null}

      {accounts.length > 0 ? (
        <SettingsSectionField sectionId="extensions" label="Token expiry">
          <p className="hint">
            While the consent screen stays in Testing, Google expires the refresh token {GMAIL_TOKEN_WINDOW_DAYS} days
            after consent, so reconnecting weekly is normal until the app is published to In production.
          </p>
          {soonDays !== null ? (
            <p className="gmail-reconnect-banner">
              Google expires the consent for this mailbox in {plural(soonDays, 'day')} - reconnect now.
            </p>
          ) : null}
        </SettingsSectionField>
      ) : null}

      <SettingsSectionField sectionId="extensions" label="Credential sealing">
        {status.sealing === 'unsealed' ? (
          <span className="gmail-badge gmail-badge-danger">unsealed on disk</span>
        ) : null}
        {status.sealing === 'unavailable' ? (
          <p className="error" role="alert">Gmail cannot save its credentials: {status.sealingReason}</p>
        ) : null}
        {status.sealing === 'sealed' ? <span className="gmail-badge">credentials sealed on this machine</span> : null}
      </SettingsSectionField>
    </section>
  );
}
