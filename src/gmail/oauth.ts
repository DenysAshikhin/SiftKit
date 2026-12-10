import { createHash, randomBytes } from 'node:crypto';

import {
  GmailConnectResponseSchema,
  GmailConnectStatusSchema,
  type GmailAccountRow,
  type GmailCallbackUrl,
  type GmailConnectResponse,
  type GmailConnectStatus,
} from '@siftkit/contracts';
import type { Clock } from '../assistant/clock.ts';
import { getErrorMessage } from '../lib/errors.ts';
import type { HttpClient } from '../lib/http-client.ts';
import { parseJsonText } from '../lib/json.ts';
import { z } from '../lib/zod.ts';
import type { GmailTokenRefreshOptions } from './client.ts';
import type { GmailAccountCredentials, GmailClientCredentials, GmailCredentialStore } from './credential-store.ts';
import { GMAIL_SETTINGS_PATH, GmailError } from './errors.ts';

/**
 * Loopback authorization-code + PKCE consent, one mailbox at a time.
 *
 * Three things shape this module. The consent URL asks for exactly one scope, offline access and a
 * fresh consent screen, because anything less costs a refresh token. The `state` and the PKCE
 * verifier live only in this instance's memory, together with the access tokens, so the sealed
 * credential store stays the only thing that persists a secret. And every failure the user can act
 * on is a `GmailError` naming the Gmail settings path, with no token material in it — Google's own
 * `error` code is quoted, its free-text descriptions are not.
 *
 * Expiry is evaluated on read from the injected clock, so no timer keeps the process alive. And no HTTP
 * is served from here either: the one-shot `Gmail.CallbackPort` consent listener lives in the routes
 * (`src/status-server/routes/gmail-callback-listener.ts`), which hands the arrival back to this flow.
 */

/** The only scope this extension ever asks for, and the only scope literal under `src/gmail`. */
export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

/** Google's answer for a consent that no longer exists; the one refusal that means "reconnect". */
export const GOOGLE_INVALID_GRANT = 'invalid_grant';

const AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const PROFILE_ENDPOINT = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';
/** The status server's own callback route: where a consent comes back to when nothing else named an address. */
export const DASHBOARD_CALLBACK_PATH = '/dashboard/gmail/callback';

/** How long an unfinished consent waits before it is dropped. */
const PENDING_LIFETIME_MS = 5 * 60 * 1000;
/** An access token is renewed this close to its own expiry, so a request never races it. */
const REFRESH_SKEW_MS = 60 * 1000;
/**
 * Google expires the refresh tokens an unverified ("Testing") consent screen issues weekly. While
 * Google has sent no stronger signal, that window is what the card shows as the expiry.
 */
const REFRESH_TOKEN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_VERIFIER_BYTES = 32;
const STATE_BYTES = 24;
const REQUEST_TIMEOUT_MS = 30_000;
const MILLISECONDS_PER_SECOND = 1000;

/** Google's token response, with unknown fields stripped and a missing `refresh_token` made explicit. */
const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1).nullable().default(null),
});

/** All this module reads out of a token-endpoint failure: Google's own code, and nothing else. */
const TokenErrorSchema = z.object({ error: z.string().min(1) });

/** `users/me/profile` is read for one field: the address the account gets keyed by. */
const ProfileSchema = z.object({ email_address: z.string().min(1) });

export type OAuthTokenResponse = z.infer<typeof TokenResponseSchema>;
export type OAuthCodeExchangeOptions = {
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
};
export type OAuthRefreshOptions = { clientId: string; clientSecret: string; refreshToken: string };
export type OAuthProfile = { email: string };

/**
 * Everything Google's OAuth surface does, as three calls: exchange an authorization code, refresh
 * it, and ask who the consent belongs to. Both token calls answer the parsed token response and
 * throw `GoogleTokenRefusedError` when Google quotes an error code, which is how the flow can tell
 * a dead consent (`invalid_grant`) from a Google that is merely unreachable.
 */
export interface OAuthTransport {
  exchangeCode(options: OAuthCodeExchangeOptions): Promise<OAuthTokenResponse>;
  refreshToken(options: OAuthRefreshOptions): Promise<OAuthTokenResponse>;
  readProfile(accessToken: string): Promise<OAuthProfile>;
}

/**
 * The token endpoint refused the request. Google's `error` code travels with it because that code
 * is the only actionable part of the answer; neither the request body nor Google's
 * `error_description` is kept, so no token material can ride out of this error's message.
 */
export class GoogleTokenRefusedError extends Error {
  readonly httpStatus: number;
  readonly googleError: string;

  constructor(httpStatus: number, googleError: string) {
    super(`Google's OAuth token endpoint refused the request (HTTP ${httpStatus}, ${googleError}).`);
    this.name = 'GoogleTokenRefusedError';
    this.httpStatus = httpStatus;
    this.googleError = googleError;
  }
}

/**
 * The one concrete transport, over the repo's `HttpClient` (`src/lib/http-client.ts`) so timeouts
 * and log redaction stay in one place. Exactly two endpoints are ever reached: the documented POST
 * of form fields to Google's token endpoint, and a GET of the profile. Nothing here writes a
 * non-GET request to `gmail.googleapis.com`.
 */
export class GoogleOAuthTransport implements OAuthTransport {
  private readonly http: HttpClient;

  constructor(http: HttpClient) {
    this.http = http;
  }

  async exchangeCode(options: OAuthCodeExchangeOptions): Promise<OAuthTokenResponse> {
    return await this.requestToken({
      client_id: options.clientId,
      client_secret: options.clientSecret,
      grant_type: 'authorization_code',
      code: options.code,
      code_verifier: options.codeVerifier,
      redirect_uri: options.redirectUri,
    });
  }

  async refreshToken(options: OAuthRefreshOptions): Promise<OAuthTokenResponse> {
    return await this.requestToken({
      client_id: options.clientId,
      client_secret: options.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: options.refreshToken,
    });
  }

  async readProfile(accessToken: string): Promise<OAuthProfile> {
    const response = await this.http.fetch(PROFILE_ENDPOINT, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`The Gmail profile request answered HTTP ${response.status}.`);
    }
    return { email: parseJsonText(text, ProfileSchema).email_address };
  }

  private async requestToken(fields: Record<string, string>): Promise<OAuthTokenResponse> {
    const response = await this.http.fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(fields).toString(),
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    const text = await response.text();
    if (!response.ok) {
      throw this.refusal(response.status, text);
    }
    return parseJsonText(text, TokenResponseSchema);
  }

  private refusal(status: number, text: string): Error {
    try {
      return new GoogleTokenRefusedError(status, parseJsonText(text, TokenErrorSchema).error);
    } catch {
      return new Error(`Google's OAuth token endpoint answered HTTP ${status}.`);
    }
  }
}

/** The card's secret-free live view of one mailbox: the three fields the sealed file cannot hold. */
export type GmailAccountLiveState = Pick<GmailAccountRow, 'expiresAtUtc' | 'expired' | 'lastError'>;

export type GmailOAuthFlowOptions = {
  store: GmailCredentialStore;
  transport: OAuthTransport;
  clock: Clock;
};

/**
 * The single consent flow this instance holds. `state` (`nonce`) and the PKCE verifier exist only
 * here, and only until the flow resolves: once it is `authorized` or `failed` it is no longer
 * pending, so another mailbox may begin.
 */
type ConsentFlow = {
  status: 'waiting' | 'authorized' | 'failed';
  codeVerifier: string;
  nonce: string;
  redirectUri: string;
  /** `begin` + 5 minutes on the injected clock; compared on read, never by a timer. */
  droppedAtMs: number;
  email: string | null;
  error: string | null;
};

/** What only this instance knows about a mailbox: whether its consent still works, and until when. */
type AccountLiveState = {
  /** Google's own expiry when it sent one; `null` leaves the standing seven-day assumption. */
  expiresAtUtc: string | null;
  expired: boolean;
  lastError: string | null;
};

type CachedAccessToken = { accessToken: string; expiresAtMs: number };

/** One line, and never empty: a failure always has something for the card to name. */
const failureReason = (message: string): string => {
  const reason = message.replace(/\s+/gu, ' ').trim();
  return reason === '' ? 'no reason given' : reason;
};

const noClientStored = (): GmailError => new GmailError(
  412,
  `Gmail is not connected: no OAuth client is stored yet. Add the Google OAuth client under ${GMAIL_SETTINGS_PATH}.`,
);
const notConnected = (email: string): GmailError => new GmailError(
  404,
  `No connected Gmail mailbox for ${email}. Connect it under ${GMAIL_SETTINGS_PATH}.`,
);
const reconnectNeeded = (email: string, reason: string): string =>
  `Gmail could not refresh the access token for ${email} (${reason}). Reconnect the mailbox under ${GMAIL_SETTINGS_PATH}.`;
const idleStatus = (): GmailConnectStatus => GmailConnectStatusSchema.parse({
  state: 'idle',
  email: null,
  error: null,
  expiresAtUtc: null,
});

/**
 * The 409 the second `connect` answers. It names the address only once one is known — which needs
 * a completed exchange — and otherwise names when the waiting flow is dropped, because that is the
 * honest answer for a consent whose mailbox Google has not told us about yet.
 */
const alreadyWaiting = (status: GmailConnectStatus): GmailError => new GmailError(
  409,
  `A Gmail mailbox connection${status.email === null ? '' : ` for ${status.email}`} is already waiting for consent`
  + `${status.expiresAtUtc === null ? '.' : ` and is dropped at ${status.expiresAtUtc}.`}`
  + ' Finish it in the browser, or start a new connection once it is dropped.',
);

/** Google's weekly window from the stored authorize time; an unparseable one reports no expiry. */
function standingExpiryUtc(authorizedAtUtc: string): string | null {
  const authorizedAtMs = Date.parse(authorizedAtUtc);
  return Number.isNaN(authorizedAtMs)
    ? null
    : new Date(authorizedAtMs + REFRESH_TOKEN_LIFETIME_MS).toISOString();
}

export class GmailOAuthFlow {
  private readonly store: GmailCredentialStore;
  private readonly transport: OAuthTransport;
  private readonly clock: Clock;
  private flow: ConsentFlow | null = null;
  private readonly accessTokens = new Map<string, CachedAccessToken>();
  private readonly liveStates = new Map<string, AccountLiveState>();

  constructor(options: GmailOAuthFlowOptions) {
    this.store = options.store;
    this.transport = options.transport;
    this.clock = options.clock;
  }

  /**
   * Builds the consent URL and makes it the one pending flow. `callbackUrl` is the address the caller
   * resolved for this consent — `resolveGmailRedirect` in `service.ts` is where the `Gmail` fields turn
   * into it — and with none resolved the consent comes back to the dashboard callback route on the
   * caller's own origin, which is the default that keeps a second port from being punched.
   */
  async begin(options: { originUrl: string; callbackUrl: GmailCallbackUrl }): Promise<GmailConnectResponse> {
    const client = await this.store.readClient();
    if (client === null) {
      throw noClientStored();
    }
    const waiting = this.waitingFlow();
    if (waiting !== null) {
      throw alreadyWaiting(this.statusOf(waiting));
    }

    const codeVerifier = randomBytes(CODE_VERIFIER_BYTES).toString('base64url');
    const nonce = randomBytes(STATE_BYTES).toString('base64url');
    const redirectUri = options.callbackUrl ?? `${options.originUrl}${DASHBOARD_CALLBACK_PATH}`;
    const authUrl = new URL(AUTHORIZATION_ENDPOINT);
    authUrl.searchParams.set('client_id', client.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', GMAIL_READONLY_SCOPE);
    // Offline plus a forced consent screen: without `prompt=consent` Google may answer no refresh
    // token at all, and the whole "one consent per mailbox" model depends on getting one.
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');
    authUrl.searchParams.set('state', nonce);
    authUrl.searchParams.set('code_challenge', createHash('sha256').update(codeVerifier).digest('base64url'));
    authUrl.searchParams.set('code_challenge_method', 'S256');

    this.flow = {
      status: 'waiting',
      codeVerifier,
      nonce,
      redirectUri,
      droppedAtMs: this.clock.nowEpochMs() + PENDING_LIFETIME_MS,
      email: null,
      error: null,
    };
    return GmailConnectResponseSchema.parse({ authUrl: authUrl.toString() });
  }

  /** What the Settings card polls: the one flow's state, or `idle` once it expired or never began. */
  pending(): GmailConnectStatus {
    const flow = this.flow;
    if (flow === null || (flow.status === 'waiting' && this.clock.nowEpochMs() >= flow.droppedAtMs)) {
      return idleStatus();
    }
    return this.statusOf(flow);
  }

  /** The callback the browser reached: check `state`, exchange, ask who it is, store the mailbox. */
  async complete(options: { code: string; state: string }): Promise<GmailConnectStatus> {
    const code = options.code.trim();
    if (code === '') {
      throw new GmailError(
        400,
        'The Gmail connection request carried no authorization code. Open the consent URL again from the Gmail card.',
      );
    }
    const waiting = this.requireWaiting();
    if (options.state !== waiting.nonce) {
      // Proof the callback is not ours, or a replay of one that is: nothing may be exchanged with
      // this flow again, so it is dropped rather than remembered as the user's own failure.
      this.flow = null;
      throw new GmailError(
        400,
        `The Gmail callback state did not match the connection waiting for consent, so that connection was dropped. Start the connection again under ${GMAIL_SETTINGS_PATH}.`,
      );
    }
    const client = await this.store.readClient();
    if (client === null) {
      throw noClientStored();
    }

    let email: string | null = null;
    try {
      const token = await this.transport.exchangeCode({
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        code,
        codeVerifier: waiting.codeVerifier,
        redirectUri: waiting.redirectUri,
      });
      email = (await this.transport.readProfile(token.access_token)).email;
      const nowUtc = this.clock.nowUtc();
      await this.store.saveAccount(email, {
        // Stored exactly as Google answered: a consent that issued no refresh token is stored with
        // `null`, because an access token is memory-only and must never reach the file. The mailbox
        // stays listed so the card can show its short expiry, and `accessTokenFor` reads that `null`
        // as "this mailbox cannot be renewed".
        refreshToken: token.refresh_token,
        scope: GMAIL_READONLY_SCOPE,
        authorizedAtUtc: nowUtc,
        lastRefreshUtc: nowUtc,
      });
      this.cacheAccessToken(email, token);
      const live = this.liveState(email);
      // Google's own expiry is the stronger signal: without a refresh token this mailbox ends when
      // its access token does, weeks before the seven-day assumption would have said.
      live.expiresAtUtc = token.refresh_token === null
        ? new Date(this.clock.nowEpochMs() + token.expires_in * MILLISECONDS_PER_SECOND).toISOString()
        : null;
      live.expired = false;
      live.lastError = null;
      const authorized: ConsentFlow = { ...waiting, status: 'authorized', email, error: null };
      this.flow = authorized;
      return this.statusOf(authorized);
    } catch (error) {
      const reason = failureReason(getErrorMessage(error));
      this.flow = { ...waiting, status: 'failed', email, error: reason };
      if (error instanceof GmailError) {
        // A refusal from our own store (sealing unavailable, an unreadable blob) already names the
        // fix; it stays as it is.
        throw error;
      }
      throw new GmailError(400, `Gmail authorization failed (${reason}). Start the connection again under ${GMAIL_SETTINGS_PATH}.`);
    }
  }

  /**
   * The same exchange driven by a URL the user pastes, for a browser that could not reach the
   * daemon. There is one completion path: this parses and hands over.
   */
  async completeFromUrl(url: string): Promise<GmailConnectStatus> {
    let params: URLSearchParams;
    try {
      params = new URL(url).searchParams;
    } catch {
      throw new GmailError(
        400,
        `The pasted Gmail callback URL is not a URL. Paste the whole address the browser landed on, starting with ${DASHBOARD_CALLBACK_PATH}.`,
      );
    }
    const code = params.get('code');
    if (code === null || code.trim() === '') {
      const googleError = params.get('error');
      if (googleError !== null) {
        // The user clicked "Cancel", or Google refused the consent: that flow is over.
        const reason = failureReason(googleError);
        this.endWaitingFlow(`Google reported ${reason} for the Gmail connection`);
        throw new GmailError(400, `Google reported ${reason} for the Gmail connection. Start the connection again under ${GMAIL_SETTINGS_PATH}.`);
      }
      throw new GmailError(
        400,
        'The pasted Gmail callback URL has no "code" parameter. Paste the whole address the browser landed on after consenting, including its ?code=… part.',
      );
    }
    return await this.complete({ code, state: params.get('state') ?? '' });
  }

  /**
   * A usable access token for one connected mailbox, from memory, refreshed inside the 60-second
   * window. What can be renewed at all is read from the stored credential: an address whose entry
   * holds no refresh token is refused without a request. A consent Google refused stays refused: the
   * first `invalid_grant` marks the address expired and every later call answers the same way.
   *
   * `forceRefresh` is the client's HTTP 401 path: Google rejected a token this instance still
   * believed in, so the cache is skipped and the stored refresh token is traded again. Every other
   * rule is unchanged — a stored `null` still refuses renewal, `invalid_grant` still expires the
   * mailbox permanently, and the new token is cached in memory only.
   */
  async accessTokenFor(email: string, options: GmailTokenRefreshOptions): Promise<string> {
    const known = this.liveStates.get(email);
    if (known !== undefined && known.expired) {
      throw new GmailError(424, known.lastError ?? reconnectNeeded(email, 'Google no longer accepts the stored consent'));
    }
    const cached = this.accessTokens.get(email);
    if (!options.forceRefresh && cached !== undefined && this.clock.nowEpochMs() < cached.expiresAtMs - REFRESH_SKEW_MS) {
      return cached.accessToken;
    }
    const { client, account } = await this.credentialsFor(email);
    const refreshToken = account.refreshToken;
    if (refreshToken === null) {
      // Google never gave this mailbox a refresh token, so there is no credential to trade: asking
      // anyway would be a request against a consent that cannot exist.
      throw this.refuseConsent(email, 'Google issued no refresh token for it, so its access token cannot be renewed');
    }
    let token: OAuthTokenResponse;
    try {
      token = await this.transport.refreshToken({
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        refreshToken,
      });
    } catch (error) {
      if (error instanceof GoogleTokenRefusedError && error.googleError === GOOGLE_INVALID_GRANT) {
        throw this.refuseConsent(email, `Google refused the stored consent: ${error.googleError}`);
      }
      // Any other refusal is Google being unreachable rather than the consent being dead: the card
      // shows why, and the next call is allowed to try again.
      const live = this.liveState(email);
      live.lastError = reconnectNeeded(email, failureReason(getErrorMessage(error)));
      throw new GmailError(424, live.lastError);
    }
    this.cacheAccessToken(email, token);
    // One path, always: the store learns a refresh happened, and a rotated refresh token if Google
    // issued one. The access token itself never leaves this instance.
    await this.store.saveAccount(email, {
      ...account,
      refreshToken: token.refresh_token ?? refreshToken,
      lastRefreshUtc: this.clock.nowUtc(),
    });
    this.liveState(email).lastError = null;
    return token.access_token;
  }

  /**
   * Live expiry and health for the card, keyed by address and derived from the stored accounts —
   * the three fields `accounts.json` deliberately does not hold. Secret-free by construction: it
   * only ever answers with the contract row's own fields.
   */
  async runtimeState(): Promise<Readonly<Record<string, GmailAccountLiveState>>> {
    const rows: [string, GmailAccountLiveState][] = Object.entries(await this.store.listAccounts()).map(
      ([email, stored]) => {
        const live = this.liveStates.get(email);
        return [email, {
          expiresAtUtc: live?.expiresAtUtc ?? standingExpiryUtc(stored.authorizedAtUtc),
          expired: live?.expired ?? false,
          lastError: live?.lastError ?? null,
        }];
      },
    );
    return Object.fromEntries(rows);
  }

  /** The pending flow while it is unexpired; expiry is a read-time answer, not a timer. */
  private waitingFlow(): ConsentFlow | null {
    const flow = this.flow;
    if (flow === null || flow.status !== 'waiting') {
      return null;
    }
    return this.clock.nowEpochMs() < flow.droppedAtMs ? flow : null;
  }

  /** The flow a completion must act on, or the 410 that tells the user to start again. */
  private requireWaiting(): ConsentFlow {
    const flow = this.flow;
    if (flow === null || flow.status !== 'waiting') {
      throw new GmailError(410, `No Gmail connection is waiting for consent. Start the connection again under ${GMAIL_SETTINGS_PATH}.`);
    }
    if (this.clock.nowEpochMs() >= flow.droppedAtMs) {
      throw new GmailError(
        410,
        `That Gmail connection request expired at ${new Date(flow.droppedAtMs).toISOString()} and was dropped. Start the connection again under ${GMAIL_SETTINGS_PATH}.`,
      );
    }
    return flow;
  }

  private statusOf(flow: ConsentFlow): GmailConnectStatus {
    return GmailConnectStatusSchema.parse({
      state: flow.status,
      email: flow.email,
      error: flow.error,
      expiresAtUtc: flow.status === 'waiting' ? new Date(flow.droppedAtMs).toISOString() : null,
    });
  }

  /**
   * Ends the waiting flow with a reason the card can show; a new begin is allowed after it. With no
   * flow waiting there is nothing to end, and the last known status stays as it was.
   */
  private endWaitingFlow(reason: string): void {
    const waiting = this.waitingFlow();
    if (waiting !== null) {
      this.flow = { ...waiting, status: 'failed', email: null, error: reason };
    }
  }

  private liveState(email: string): AccountLiveState {
    const existing = this.liveStates.get(email);
    if (existing !== undefined) {
      return existing;
    }
    const created: AccountLiveState = { expiresAtUtc: null, expired: false, lastError: null };
    this.liveStates.set(email, created);
    return created;
  }

  private cacheAccessToken(email: string, token: OAuthTokenResponse): void {
    this.accessTokens.set(email, {
      accessToken: token.access_token,
      expiresAtMs: this.clock.nowEpochMs() + token.expires_in * MILLISECONDS_PER_SECOND,
    });
  }

  /**
   * Turns a refused credential into that address's permanent state until it is reconnected: expired,
   * carrying the reason, with its cached access token gone. Returns the error so the caller throws it.
   */
  private refuseConsent(email: string, reason: string): GmailError {
    const live = this.liveState(email);
    const message = reconnectNeeded(email, reason);
    live.expired = true;
    live.lastError = message;
    this.accessTokens.delete(email);
    return new GmailError(424, message);
  }

  /** The refresh inputs, read from the sealed store: `404` for an unknown mailbox, `412` for no client. */
  private async credentialsFor(email: string): Promise<{ client: GmailClientCredentials; account: GmailAccountCredentials }> {
    const accounts = await this.store.listAccounts();
    if (!(email in accounts)) {
      throw notConnected(email);
    }
    const client = await this.store.readClient();
    if (client === null) {
      throw noClientStored();
    }
    return { client, account: accounts[email] };
  }
}
