import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  GmailAccountRowSchema,
  GmailCallbackUrlPutSchema,
  GmailClientPutSchema,
  GmailConfigSchema,
  GmailConnectResponseSchema,
  GmailConnectStatusSchema,
  GmailStatusResponseSchema,
  SiftConfigSchema,
  type GmailConfig,
} from '@siftkit/contracts';
import { getDefaultConfigObject } from '../src/config/defaults.ts';
import { normalizeConfigObject, normalizeGmailConfig } from '../src/config/normalization.ts';
import { getDefaultConfig, readConfig, writeConfig } from '../src/status-server/config-store.ts';
import { closeAllRuntimeDatabases, CURRENT_SCHEMA_VERSION, getRuntimeDatabase, getSchemaVersion } from '../src/state/runtime-db.ts';
import { JsonObjectSchema, type JsonObject, type MutableJsonObject } from '../src/lib/json-types.ts';
import { z } from '../src/lib/zod.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';
import { withRuntimeDatabaseConnection } from './helpers/runtime-database-probe.ts';

/** The seven spec keys of the `Gmail` section — non-secret switches only. */
const GMAIL_KEYS = [
  'AllowInChat', 'CallbackPort', 'CallbackUrl', 'Enabled', 'MaxBodyChars', 'MaxMessages', 'RequestsPerRun',
] as const;

const DEFAULT_GMAIL = {
  Enabled: false,
  AllowInChat: true,
  MaxBodyChars: 4000,
  MaxMessages: 50,
  RequestsPerRun: 60,
  CallbackUrl: null,
  CallbackPort: null,
} satisfies GmailConfig;

function defaultGmail(): GmailConfig {
  return getDefaultConfigObject().Gmail;
}

/** The Gmail section as a user would set it: enabled, narrower, with a real loopback callback. */
const PERSISTED_GMAIL: GmailConfig = {
  ...DEFAULT_GMAIL,
  Enabled: true,
  MaxMessages: 40,
  CallbackUrl: 'http://localhost:4765/dashboard/gmail/callback',
};

const GmailJsonRowSchema = z.object({ gmail_json: z.string() });

function tempDatabasePath(prefix: string): string {
  return path.join(createManagedTempDir(prefix), 'runtime.sqlite');
}

/** The raw `app_config.gmail_json` value as the runtime database stored it. */
function readStoredGmailJson(databasePath: string): string {
  return withRuntimeDatabaseConnection(databasePath, (database) => GmailJsonRowSchema
    .parse(database.prepare('SELECT gmail_json FROM app_config WHERE id = 1').get()).gmail_json);
}

/** A schema-105 file: its stored app_config row predates the gmail_json column. */
function seedSchema105(): string {
  const databasePath = tempDatabasePath('siftkit-gmail-config-schema-');
  const config = getDefaultConfig();
  config.PromptPrefix = 'stored-before-the-gmail-column';
  writeConfig(databasePath, config);
  closeAllRuntimeDatabases();
  withRuntimeDatabaseConnection(databasePath, (database) => {
    database.exec('ALTER TABLE app_config DROP COLUMN gmail_json');
    database.exec('UPDATE runtime_schema SET version = 105 WHERE id = 1');
  });
  return databasePath;
}

/** Mutable JSON view of the whole default config, so a test can add or drop a top-level key. */
function defaultConfigPayload(): MutableJsonObject {
  return { ...JsonObjectSchema.parse(JSON.parse(JSON.stringify(getDefaultConfigObject()))) };
}

function issueText(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join(' | ');
}

/** Rejection text for a payload carrying a key the schema has never heard of. */
function rejectionWithExtraKey(extra: JsonObject): string {
  const result = GmailConfigSchema.safeParse({ ...defaultGmail(), ...extra });
  assert.equal(result.success, false, `expected ${JSON.stringify(extra)} to be rejected`);
  return result.success ? '' : issueText(result.error);
}

test('Gmail defaults to a disabled extension with no secrets', () => {
  assert.deepEqual(defaultGmail(), DEFAULT_GMAIL);
  assert.deepEqual(GmailConfigSchema.parse(defaultGmail()), DEFAULT_GMAIL);
  assert.deepEqual(Object.keys(GmailConfigSchema.shape).sort(), [...GMAIL_KEYS]);
  for (const key of Object.keys(GmailConfigSchema.shape)) {
    assert.doesNotMatch(key, /secret|token|password|credential|apikey|clientid/iu, `${key} looks secret-shaped`);
  }
  assert.equal(SiftConfigSchema.safeParse(getDefaultConfigObject()).success, true);
});

test('the Gmail config section accepts no extra key, so no secret can ride in through config', () => {
  assert.match(rejectionWithExtraKey({ ClientSecret: 'a-client-secret' }), /unrecognized_keys|ClientSecret/u);
  assert.match(rejectionWithExtraKey({ RefreshToken: 'a-refresh-token' }), /RefreshToken/u);
  assert.match(rejectionWithExtraKey({ ApiKey: 'an-api-key' }), /ApiKey/u);
  const payload = defaultConfigPayload();
  payload.Gmail = { ...DEFAULT_GMAIL, ClientSecret: 'a-client-secret' };
  assert.throws(
    () => normalizeConfigObject(payload),
    /Unsupported configuration field Gmail\.ClientSecret/u,
    'a secret key inside Gmail must be refused, not dropped',
  );
});

test('loopback callback urls are accepted', () => {
  for (const url of [
    'http://localhost/dashboard/gmail/callback',
    'http://localhost:4765/dashboard/gmail/callback',
    'http://localhost:4765',
    'http://localhost',
    'http://127.0.0.1:4765/cb',
    'http://127.0.0.1',
  ]) {
    const result = GmailConfigSchema.safeParse({ CallbackUrl: url });
    assert.equal(result.success, true, `${url} must be accepted: ${result.success ? '' : issueText(result.error)}`);
    assert.equal(result.success ? result.data.CallbackUrl : null, url);
  }
});

test('a non-loopback callback url is refused with the loopback rule', () => {
  for (const url of [
    'https://mail.example.com/cb',
    'http://mail.example.com/cb',
    'http://10.0.0.5:4765/cb',
    'http://localhost.evil.example/cb',
    'http://localhost:4765.example.com/cb',
  ]) {
    const result = GmailConfigSchema.safeParse({ CallbackUrl: url });
    assert.equal(result.success, false, `${url} must be refused`);
    if (!result.success) {
      assert.match(issueText(result.error), /must be a loopback URL/u);
      assert.deepEqual(result.error.issues[0]?.path, ['CallbackUrl']);
    }
  }
});

test('an empty or whitespace-only callback url normalizes to null', () => {
  for (const value of ['', '   ', '\t\n']) {
    const parsed = GmailConfigSchema.parse({ CallbackUrl: value });
    assert.equal(parsed.CallbackUrl, null, `${JSON.stringify(value)} must normalize to null`);
    assert.equal(normalizeGmailConfig({ CallbackUrl: value }).CallbackUrl, null);
  }
  assert.equal(GmailConfigSchema.parse({ CallbackUrl: '  http://localhost:4765/cb  ' }).CallbackUrl, 'http://localhost:4765/cb');
});

test('a non-integer callback port is refused', () => {
  for (const value of [4765.5, '4765', Number.NaN]) {
    assert.equal(GmailConfigSchema.safeParse({ CallbackPort: value }).success, false, `${String(value)} must be refused`);
  }
  assert.equal(GmailConfigSchema.parse({ CallbackPort: 4765 }).CallbackPort, 4765);
  assert.equal(GmailConfigSchema.parse({ CallbackPort: null }).CallbackPort, null);
});

test('MaxMessages is capped at 100 and the counters stay positive integers', () => {
  assert.equal(GmailConfigSchema.safeParse({ MaxMessages: 101 }).success, false);
  assert.equal(GmailConfigSchema.safeParse({ MaxMessages: 0 }).success, false);
  assert.equal(GmailConfigSchema.safeParse({ MaxMessages: 1.5 }).success, false);
  assert.equal(GmailConfigSchema.safeParse({ MaxBodyChars: 0 }).success, false);
  assert.equal(GmailConfigSchema.safeParse({ RequestsPerRun: -1 }).success, false);
  assert.equal(GmailConfigSchema.parse({ MaxMessages: 100 }).MaxMessages, 100);
});

test('normalizeGmailConfig falls back to the schema defaults for anything unusable', () => {
  assert.deepEqual(normalizeGmailConfig({}), DEFAULT_GMAIL);
  assert.deepEqual(normalizeGmailConfig(null), DEFAULT_GMAIL);
  assert.deepEqual(normalizeGmailConfig('nope'), DEFAULT_GMAIL);
  // A stored config predating the section reaches this function as `undefined`.
  assert.deepEqual(normalizeGmailConfig(undefined), DEFAULT_GMAIL);
  const partial = normalizeGmailConfig({ Enabled: true, CallbackUrl: 'http://localhost:4765/dashboard/gmail/callback' });
  assert.deepEqual(partial, {
    ...DEFAULT_GMAIL,
    Enabled: true,
    CallbackUrl: 'http://localhost:4765/dashboard/gmail/callback',
  });
});

test('normalizeConfigObject fills the Gmail section when the input omits it', () => {
  const omitted = defaultConfigPayload();
  delete omitted.Gmail;
  assert.deepEqual(normalizeConfigObject(omitted).Gmail, DEFAULT_GMAIL);

  const partial = defaultConfigPayload();
  partial.Gmail = { Enabled: true };
  assert.deepEqual(normalizeConfigObject(partial).Gmail, { ...DEFAULT_GMAIL, Enabled: true });
});

test('normalizeConfigObject accepts a Gmail section and normalizes it in place', () => {
  const payload = defaultConfigPayload();
  payload.Gmail = { MaxMessages: 40, CallbackUrl: 'http://127.0.0.1:4765/cb' };
  assert.deepEqual(normalizeConfigObject(payload).Gmail, {
    ...DEFAULT_GMAIL, MaxMessages: 40, CallbackUrl: 'http://127.0.0.1:4765/cb',
  });
  assert.throws(
    () => normalizeConfigObject({ ...defaultConfigPayload(), Gmail: { ...DEFAULT_GMAIL, CallbackUrl: 'http://10.0.0.5/cb' } }),
    /must be a loopback URL/u,
  );
});

test('the Gmail dashboard payloads carry no token or secret field', () => {
  const account = {
    email: 'me@example.com',
    scope: 'https://www.googleapis.com/auth/gmail.readonly',
    authorizedAtUtc: '2026-12-09T00:00:00.000Z',
    lastRefreshUtc: '2026-12-09T00:00:00.000Z',
    expiresAtUtc: null,
    expired: false,
    lastError: null,
  };
  assert.deepEqual(GmailAccountRowSchema.parse(account), account);
  const withToken: JsonObject = { ...account, refreshToken: 'a-refresh-token' };
  assert.equal(GmailAccountRowSchema.safeParse(withToken).success, false);

  const status = {
    enabled: false,
    allowInChat: true,
    sealing: 'unavailable',
    sealingReason: 'DPAPI is unavailable on this machine',
    client: { clientId: 'client-id.apps.googleusercontent.com' },
    accounts: [account],
  };
  assert.deepEqual(GmailStatusResponseSchema.parse(status), status);
  assert.deepEqual(GmailConnectResponseSchema.parse({ authUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }).authUrl,
    'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual(GmailCallbackUrlPutSchema.parse({ url: 'http://localhost:4765/dashboard/gmail/callback?code=x' }).url,
    'http://localhost:4765/dashboard/gmail/callback?code=x');
  assert.equal(GmailCallbackUrlPutSchema.safeParse({}).success, false);
});

test('GmailConnectStatusSchema pins the polled connect state machine', () => {
  for (const state of ['idle', 'waiting', 'authorized', 'failed']) {
    assert.equal(GmailConnectStatusSchema.safeParse({
      state, email: null, error: null, expiresAtUtc: null,
    }).success, true, `${state} must be accepted`);
  }
  assert.equal(GmailConnectStatusSchema.safeParse({
    state: 'pending', email: null, error: null, expiresAtUtc: null,
  }).success, false);
});

test('GmailClientPutSchema accepts exactly one client shape', () => {
  assert.equal(GmailClientPutSchema.safeParse({ clientJson: '{"installed":{"client_id":"id"}}' }).success, true);
  assert.equal(GmailClientPutSchema.safeParse({ clientId: 'id', clientSecret: 'secret' }).success, true);
  assert.equal(GmailClientPutSchema.safeParse({}).success, false, 'neither shape is not a client');
  assert.equal(GmailClientPutSchema.safeParse({ clientId: 'id' }).success, false, 'a lone client id is not a client');
  assert.equal(GmailClientPutSchema.safeParse({
    clientJson: '{"installed":{}}', clientId: 'id', clientSecret: 'secret',
  }).success, false, 'both shapes at once is ambiguous');
});

test('a Gmail section set through the config store survives a reopen', (t) => {
  t.after(closeAllRuntimeDatabases);
  const databasePath = tempDatabasePath('siftkit-gmail-config-persist-');
  const config = getDefaultConfig();
  config.Gmail = PERSISTED_GMAIL;
  writeConfig(databasePath, config);
  closeAllRuntimeDatabases();

  const reopened = readConfig(databasePath);
  assert.deepEqual(reopened.Gmail, PERSISTED_GMAIL, 'a stored Gmail section must not revert to defaults');
  assert.equal(reopened.Gmail.CallbackUrl, 'http://localhost:4765/dashboard/gmail/callback', 'a non-null callback url must survive');
  assert.equal(readStoredGmailJson(databasePath), JSON.stringify(PERSISTED_GMAIL));
});

test('a schema-105 file upgrades to 106 keeping its stored config, with gmail_json starting empty', (t) => {
  t.after(closeAllRuntimeDatabases);
  const databasePath = seedSchema105();

  const database = getRuntimeDatabase(databasePath);
  assert.equal(CURRENT_SCHEMA_VERSION, 107);
  assert.equal(getSchemaVersion(database), CURRENT_SCHEMA_VERSION);
  assert.equal(readStoredGmailJson(databasePath), '{}');
  const reopened = readConfig(databasePath);
  assert.equal(reopened.PromptPrefix, 'stored-before-the-gmail-column', 'the upgrade must not lose stored config');
  assert.deepEqual(reopened.Gmail, DEFAULT_GMAIL, 'a file that stored no Gmail section lands on the defaults');
});

