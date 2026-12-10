import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { GmailAccountRowSchema, type GmailAccountRow } from '@siftkit/contracts';
import { DpapiUnavailableError, type DataProtector } from '../src/assistant/crypto/dpapi.ts';
import { getErrorMessage } from '../src/lib/errors.ts';
import {
  allowUnsealedFromEnvironment,
  GMAIL_DIRECTORY_MODE,
  GMAIL_FILE_MODE,
  GmailCredentialStore,
  type GmailAccountCredentials,
  type GmailClientCredentials,
} from '../src/gmail/credential-store.ts';
import { GmailError } from '../src/gmail/errors.ts';
import { EnvBackup } from './helpers/env-backup.ts';
import { InMemoryDataProtector } from './helpers/in-memory-data-protector.ts';
import { createManagedTempDir } from './helpers/temp-dirs.ts';

const READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
/** The fixture mailbox Google issued no refresh token for, so its entry holds the nullable half. */
const NO_REFRESH_TOKEN_EMAIL = 'b@example.com';
const EMAILS = ['a@example.com', NO_REFRESH_TOKEN_EMAIL];

const CLIENT: GmailClientCredentials = {
  clientId: '1234567890-abcdefghijklmnop.apps.googleusercontent.com',
  clientSecret: 'GOCSPX-a-client-secret-value',
};

/** The refresh token the fixture's renewable mailbox holds; `NO_REFRESH_TOKEN_EMAIL` was issued none. */
const REFRESH_TOKEN = `refresh-token-${EMAILS[0]}`;

/**
 * Everything a mailbox row is: the four fields the sealed `accounts.json` entry holds. The two
 * fixture mailboxes are the two shapes that field takes — the token Google issued, and the `null`
 * it answers with when a consent comes without a refresh token.
 */
function credentialsFor(email: string): GmailAccountCredentials {
  return {
    refreshToken: email === NO_REFRESH_TOKEN_EMAIL ? null : REFRESH_TOKEN,
    scope: READONLY_SCOPE,
    authorizedAtUtc: '2026-12-09T00:00:00.000Z',
    lastRefreshUtc: '2026-12-09T12:00:00.000Z',
  };
}

/** The same mailbox as the Settings card sees it: the contract row, no token. */
function rowFor(email: string): GmailAccountRow {
  return {
    email,
    scope: READONLY_SCOPE,
    authorizedAtUtc: '2026-12-09T00:00:00.000Z',
    lastRefreshUtc: '2026-12-09T12:00:00.000Z',
    expiresAtUtc: null,
    expired: false,
    lastError: null,
  };
}

/** A protector that has gone away: the DPAPI failure the design says must refuse the save. */
class BrokenDataProtector implements DataProtector {
  async protect(): Promise<Buffer> {
    throw new DpapiUnavailableError('DPAPI Protect failed: powershell exited 1');
  }

  async unprotect(): Promise<Buffer> {
    throw new DpapiUnavailableError('DPAPI Unprotect failed: powershell exited 1');
  }
}

/** Every test owns its runtime root, so no test can see another's gmail directory. */
function createRoot(): string {
  return createManagedTempDir('siftkit-gmail-store-');
}

function createStore(
  runtimeRoot: string,
  dataProtector: DataProtector | null,
  allowUnsealed: boolean = false,
): GmailCredentialStore {
  return new GmailCredentialStore({ runtimeRoot, dataProtector, allowUnsealed });
}

const gmailDirectory = (root: string): string => path.join(root, 'gmail');
const clientFile = (root: string): string => path.join(gmailDirectory(root), 'client.json');
const accountsFile = (root: string): string => path.join(gmailDirectory(root), 'accounts.json');
/** The way a failure is expected to name a file: `<runtime root>/gmail/<name>`, per platform. */
const namedFile = (name: string): string => path.join('gmail', name);

const allCredentials = (): Record<string, GmailAccountCredentials> =>
  Object.fromEntries(EMAILS.map((email) => [email, credentialsFor(email)]));

async function seed(store: GmailCredentialStore): Promise<void> {
  await store.writeClient(CLIENT);
  for (const email of EMAILS) await store.saveAccount(email, credentialsFor(email));
}

/** Every credential value in the fixture, for the "nothing readable anywhere" assertions. */
const secretMaterial = (): string[] => [CLIENT.clientSecret, REFRESH_TOKEN];

/** Runs an action that must fail loudly and hands back the `GmailError` for inspection. */
async function expectGmailError<T>(action: () => Promise<T>): Promise<GmailError> {
  try {
    await action();
  } catch (error) {
    assert.ok(error instanceof GmailError, `expected a GmailError, got: ${getErrorMessage(error)}`);
    return error;
  }
  return assert.fail('expected a loud GmailError, but the call succeeded');
}

test('round-trips the client and accounts through the sealed files', async () => {
  const root = createRoot();
  const protector = new InMemoryDataProtector();
  const store = createStore(root, protector);

  // Absent is a state: reads answer it, and they create nothing.
  assert.equal(await store.readClient(), null);
  assert.deepEqual(await store.listAccounts(), {});
  assert.equal(fs.existsSync(gmailDirectory(root)), false);

  await seed(store);

  assert.deepEqual(await store.readClient(), CLIENT);
  assert.deepEqual(await store.listAccounts(), allCredentials());

  // A store built later over the same root — a status-server restart — reads what was written.
  const reopened = createStore(root, protector);
  assert.deepEqual(await reopened.readClient(), CLIENT);
  assert.deepEqual(await reopened.listAccounts(), allCredentials());
  assert.ok(fs.existsSync(clientFile(root)));
  assert.ok(fs.existsSync(accountsFile(root)));
});

test('an entry stored with no refresh token round-trips and still reports its row', async () => {
  const root = createRoot();
  const protector = new InMemoryDataProtector();
  const store = createStore(root, protector);
  await store.writeClient(CLIENT);
  await store.saveAccount(NO_REFRESH_TOKEN_EMAIL, credentialsFor(NO_REFRESH_TOKEN_EMAIL));

  // `null` is a storable state, not a missing field: the entry comes back exactly as it went in,
  // through this store and through one built later over the same root.
  const stored = { [NO_REFRESH_TOKEN_EMAIL]: credentialsFor(NO_REFRESH_TOKEN_EMAIL) };
  assert.deepEqual(await store.listAccounts(), stored);
  assert.deepEqual(await createStore(root, protector).listAccounts(), stored);

  // And the bytes hold that `null` — nothing stands in for a refresh token Google never issued.
  const payload = (await protector.unprotect(fs.readFileSync(accountsFile(root)))).toString('utf8');
  assert.match(payload, /"refreshToken":null/u);

  // The Settings card still lists the mailbox; renewability is the OAuth layer's read, not its own.
  assert.deepEqual((await store.describe()).accounts, [rowFor(NO_REFRESH_TOKEN_EMAIL)]);
});

test('credentials are written 0600 inside a 0700 gmail directory', async () => {
  // Windows file-mode bits are advisory and `fs.statSync().mode` reports the CRT's fixed
  // 0666/0777 regardless, so this pins the mode the store hands the filesystem rather than what
  // `stat` reports after the fact. On POSIX the same constants are what the file ends up with.
  assert.equal(GMAIL_FILE_MODE, 0o600);
  assert.equal(GMAIL_DIRECTORY_MODE, 0o700);

  // The store passes them on every write: a file that exists was written through that path.
  const store = createStore(createRoot(), new InMemoryDataProtector());
  await seed(store);
});

test('the file bytes hold neither the client secret nor a refresh token', async () => {
  const root = createRoot();
  const protector = new InMemoryDataProtector();
  const store = createStore(root, protector);
  await seed(store);

  const clientBytes = fs.readFileSync(clientFile(root));
  const accountBytes = fs.readFileSync(accountsFile(root));
  // latin1 maps bytes to characters one-to-one, so no ASCII secret can hide inside a decode.
  for (const bytes of [clientBytes, accountBytes]) {
    const text = bytes.toString('latin1');
    for (const secret of secretMaterial()) {
      assert.ok(!text.includes(secret), 'sealed bytes must not contain stored secret material');
    }
  }

  // The file is exactly what `protect()` returned — nothing wrapped around it — and inside the
  // seal sits the versioned payload.
  assert.deepEqual(
    JSON.parse((await protector.unprotect(clientBytes)).toString('utf8')),
    { version: 1, ...CLIENT },
  );
  assert.deepEqual(
    JSON.parse((await protector.unprotect(accountBytes)).toString('utf8')),
    { version: 1, accounts: allCredentials() },
  );
});

test('a blob sealed by another protector fails loud and names the accounts file', async () => {
  const root = createRoot();
  const store = createStore(root, new InMemoryDataProtector());
  await seed(store);

  // Another machine or Windows user produced these bytes: same format, different DPAPI key.
  const foreignRoot = createRoot();
  await seed(createStore(foreignRoot, new InMemoryDataProtector()));
  fs.copyFileSync(accountsFile(foreignRoot), accountsFile(root));

  const failure = await expectGmailError(() => store.listAccounts());
  assert.equal(failure.status, 424);
  assert.ok(
    failure.message.includes(namedFile('accounts.json')),
    `the failure must name the offending file, got: ${failure.message}`,
  );
  assert.match(failure.message, /reconnect/u);
  for (const secret of secretMaterial()) {
    assert.ok(!failure.message.includes(secret), 'an error names the file, never the credential');
  }

  // `describe()` propagates the same loud failure instead of reporting an empty store.
  const described = await expectGmailError(() => store.describe());
  assert.ok(described.message.includes(namedFile('accounts.json')));

  // The other file is untouched, so it stays usable.
  assert.deepEqual(await store.readClient(), CLIENT);
});

test('an unexpected version or unparseable bytes is a hard error, never an empty store', async () => {
  const root = createRoot();
  const store = createStore(root, null, true);
  await seed(store);

  for (const file of [clientFile(root), accountsFile(root)]) {
    for (const payload of ['{"version":2}', 'not json at all', '[]']) {
      // Start from a clean valid pair — `seed` reads `accounts.json`, so a broken file from the
      // previous round must go first — leaving exactly one broken file to name.
      fs.rmSync(clientFile(root), { force: true });
      fs.rmSync(accountsFile(root), { force: true });
      await seed(store);
      fs.writeFileSync(file, payload);
      const failure = await expectGmailError(() => store.describe());
      assert.equal(failure.status, 424);
      assert.ok(
        failure.message.includes(path.join('gmail', path.basename(file))),
        `the failure must name ${path.basename(file)}, got: ${failure.message}`,
      );
      assert.match(failure.message, /reconnect/u);
    }
  }
});

test('refuses to save when sealing is unavailable and names the opt-in variable', async () => {
  const root = createRoot();
  const store = createStore(root, null);

  const writes = [
    () => store.writeClient(CLIENT),
    () => store.saveAccount(EMAILS[0], credentialsFor(EMAILS[0])),
  ];
  for (const write of writes) {
    const failure = await expectGmailError(write);
    assert.equal(failure.status, 424);
    assert.ok(
      failure.message.includes('SIFTKIT_GMAIL_ALLOW_UNSEALED=1'),
      `the refusal must name the opt-in, got: ${failure.message}`,
    );
  }
  assert.equal(fs.existsSync(gmailDirectory(root)), false, 'a refused write creates nothing at all');

  const summary = await store.describe();
  assert.deepEqual(summary, {
    client: null,
    accounts: [],
    sealing: 'unavailable',
    sealingReason: summary.sealingReason,
  });
  assert.ok(
    summary.sealingReason !== null && summary.sealingReason.includes('SIFTKIT_GMAIL_ALLOW_UNSEALED=1'),
    'the card needs the reason with the opt-in in it',
  );

  // A mailbox saved under the opt-in earlier cannot be rewritten once the opt-in is off: revoking
  // it says so, naming the switch, rather than writing secret material unsealed behind the back.
  await createStore(root, null, true).saveAccount(EMAILS[0], credentialsFor(EMAILS[0]));
  const revoke = await expectGmailError(() => store.deleteAccount(EMAILS[0]));
  assert.equal(revoke.status, 424);
  assert.ok(revoke.message.includes('SIFTKIT_GMAIL_ALLOW_UNSEALED=1'));
});

test('saves unsealed under the documented opt-in and reports the unsealed mode', async () => {
  const root = createRoot();
  const store = createStore(root, null, true);
  await seed(store);

  assert.deepEqual(await store.readClient(), CLIENT);
  assert.deepEqual(await store.listAccounts(), allCredentials());

  const summary = await store.describe();
  assert.deepEqual(summary.accounts, EMAILS.map((email) => rowFor(email)));
  assert.deepEqual(summary.client, { clientId: CLIENT.clientId });
  assert.equal(summary.sealing, 'unsealed');

  // Why the sealed-byte assertion above has teeth: this path really is plaintext on disk.
  assert.ok(fs.readFileSync(clientFile(root), 'utf8').includes(CLIENT.clientSecret));
  assert.ok(fs.readFileSync(accountsFile(root), 'utf8').includes(REFRESH_TOKEN));
});

test('refuses to save when the protector itself fails, and creates nothing', async () => {
  const root = createRoot();
  const store = createStore(root, new BrokenDataProtector());

  const failure = await expectGmailError(() => store.writeClient(CLIENT));
  assert.equal(failure.status, 424);
  assert.ok(failure.message.includes('SIFTKIT_GMAIL_ALLOW_UNSEALED=1'));
  assert.match(failure.message, /DPAPI/u);
  assert.equal(fs.existsSync(gmailDirectory(root)), false);
});

test('deleteAccount removes only that account', async () => {
  const root = createRoot();
  const store = createStore(root, new InMemoryDataProtector());
  await seed(store);

  await store.deleteAccount(EMAILS[0]);

  assert.deepEqual(await store.listAccounts(), { [EMAILS[1]]: credentialsFor(EMAILS[1]) });
  assert.deepEqual((await store.describe()).accounts, [rowFor(EMAILS[1])]);
  assert.deepEqual(await store.readClient(), CLIENT, 'revoking a mailbox keeps the client');
  assert.ok(fs.existsSync(accountsFile(root)));

  const missing = await expectGmailError(() => store.deleteAccount('ghost@example.com'));
  assert.equal(missing.status, 404);
});

test('deleteClient clears the client and every account', async () => {
  const root = createRoot();
  const store = createStore(root, new InMemoryDataProtector());
  await seed(store);

  await store.deleteClient();

  assert.equal(fs.existsSync(clientFile(root)), false);
  assert.equal(fs.existsSync(accountsFile(root)), false);
  assert.equal(await store.readClient(), null);
  assert.deepEqual(await store.listAccounts(), {});
  assert.deepEqual(await store.describe(), {
    client: null,
    accounts: [],
    sealing: 'sealed',
    sealingReason: null,
  });
  // Clearing an already-empty store is the state the caller wanted, not an error.
  await store.deleteClient();
});

test('describe() reports presence, sealing and rows with no secret material', async () => {
  const store = createStore(createRoot(), new InMemoryDataProtector());
  await seed(store);

  const summary = await store.describe();
  assert.deepEqual(summary, {
    client: { clientId: CLIENT.clientId },
    accounts: EMAILS.map((email) => rowFor(email)),
    sealing: 'sealed',
    sealingReason: null,
  });
  for (const row of summary.accounts) {
    assert.deepEqual(GmailAccountRowSchema.parse(row), row);
  }

  const rendered = JSON.stringify(summary);
  // The three kinds of credential material, by value and by key name: none may be present.
  for (const secret of [...secretMaterial(), 'refreshToken', 'clientSecret', 'accessToken']) {
    assert.ok(!rendered.includes(secret), `describe() leaked ${secret}`);
  }

  // An untouched root is a state, not an error, and describing it creates no files.
  const emptyRoot = createRoot();
  assert.deepEqual(await createStore(emptyRoot, new InMemoryDataProtector()).describe(), {
    client: null,
    accounts: [],
    sealing: 'sealed',
    sealingReason: null,
  });
  assert.equal(fs.existsSync(gmailDirectory(emptyRoot)), false);
});

test('allowUnsealedFromEnvironment reads only SIFTKIT_GMAIL_ALLOW_UNSEALED=1', () => {
  const env = new EnvBackup(['SIFTKIT_GMAIL_ALLOW_UNSEALED']);
  try {
    delete process.env.SIFTKIT_GMAIL_ALLOW_UNSEALED;
    assert.equal(allowUnsealedFromEnvironment(), false);
    process.env.SIFTKIT_GMAIL_ALLOW_UNSEALED = '1';
    assert.equal(allowUnsealedFromEnvironment(), true);
    for (const value of ['', '0', 'true', '1 ']) {
      process.env.SIFTKIT_GMAIL_ALLOW_UNSEALED = value;
      assert.equal(allowUnsealedFromEnvironment(), false, `${JSON.stringify(value)} is not the opt-in`);
    }
  } finally {
    env.restore();
  }
});
