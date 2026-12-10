import fs from 'node:fs';
import path from 'node:path';
import {
  GmailAccountRowSchema,
  GmailClientSummarySchema,
  type GmailAccountRow,
  type GmailClientSummary,
  type GmailSealing,
} from '@siftkit/contracts';
import type { DataProtector } from '../assistant/crypto/dpapi.ts';
import { getErrorMessage } from '../lib/errors.ts';
import { ensureDirectory } from '../lib/fs.ts';
import { parseJsonText } from '../lib/json.ts';
import { z } from '../lib/zod.ts';
import { GMAIL_SETTINGS_PATH, GmailError } from './errors.ts';

/**
 * The two Gmail secret files, each under `<runtime root>/gmail/`: the OAuth client and one refresh
 * token per connected mailbox (`null` where Google issued none). They live outside `SiftConfig` and
 * outside the runtime database because both are persisted as plain JSON and served to the dashboard.
 *
 * A file holds exactly the bytes its `DataProtector` returned (`src/assistant/crypto/dpapi.ts`,
 * Windows DPAPI `CurrentUser` — the protection the assistant evidence key uses), so nothing readable
 * is on disk, and the `version: 1` envelope sits INSIDE the seal. Sealing is therefore decided by
 * whether a protector was injected: there is no format sniffing and no quiet fallback to plaintext.
 * An absent file is a state (`null`, `{}`); a file that will not unseal or no longer matches its
 * envelope is a hard error naming it, never a silently empty store.
 */

/** Mode of `client.json` and `accounts.json`; the directory holding them is `0700`. */
export const GMAIL_FILE_MODE = 0o600;
export const GMAIL_DIRECTORY_MODE = 0o700;

/** The only spelling of the unsealed-storage opt-in, named in every refusal. */
const UNSEALED_OPT_IN = 'SIFTKIT_GMAIL_ALLOW_UNSEALED=1';
const NO_PROTECTOR_REASON = 'no OS secret protection (Windows DPAPI) is available';

/**
 * The one place the opt-in is read, so the composition root passes it into the store explicitly and
 * nothing else under `src/gmail` touches `process.env`.
 */
export function allowUnsealedFromEnvironment(): boolean {
  return process.env.SIFTKIT_GMAIL_ALLOW_UNSEALED === '1';
}

const ClientFileSchema = z.strictObject({
  version: z.literal(1),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
});

const AccountEntrySchema = z.strictObject({
  refreshToken: z.string().min(1).nullable(),
  scope: z.string().min(1),
  authorizedAtUtc: z.string().min(1),
  lastRefreshUtc: z.string().min(1),
});

const AccountsFileSchema = z.strictObject({
  version: z.literal(1),
  accounts: z.record(z.string().min(1), AccountEntrySchema),
});

/** The OAuth client the callers work with; the envelope's `version` stays with the file. */
export type GmailClientCredentials = Omit<z.infer<typeof ClientFileSchema>, 'version'>;

/**
 * One mailbox's stored secret. Expiry and the last refresh failure are deliberately absent: they are
 * observed live by the OAuth layer, while this file keeps only what a refresh needs. `refreshToken`
 * is `null` where Google issued no refresh token for the consent, which leaves that mailbox stored
 * but impossible to renew.
 */
export type GmailAccountCredentials = z.infer<typeof AccountEntrySchema>;

type SealedEnvelope = z.infer<typeof ClientFileSchema> | z.infer<typeof AccountsFileSchema>;

/**
 * Everything the Settings card may render: presence, how the files sit on disk, and the mailbox rows
 * in their contract shape. No client secret, refresh token or access token is representable here —
 * `describe()` builds it through the secret-free contract schemas.
 */
export type GmailCredentialSummary = {
  client: GmailClientSummary | null;
  accounts: GmailAccountRow[];
  sealing: GmailSealing;
  sealingReason: string | null;
};

export type GmailCredentialStoreOptions = {
  runtimeRoot: string;
  /** `null` where DPAPI is unavailable: nothing can be sealed, so nothing gets saved. */
  dataProtector: DataProtector | null;
  allowUnsealed: boolean;
};

type GmailSealingStatus = {
  mode: GmailSealing;
  reason: string | null;
};

/** One line, so a multi-line zod report or a stack-shaped DPAPI message stays readable in the card. */
const oneLine = (text: string): string => text.replace(/\s+/gu, ' ');

/** A file that will not unseal, or no longer matches its envelope: name it and say reconnect. */
const unreadableFile = (filePath: string, reason: string): GmailError => new GmailError(
  424,
  `Gmail credential file ${filePath} could not be read (${reason}). `
  + `Delete the file and reconnect the mailbox in ${GMAIL_SETTINGS_PATH}.`,
);

const refusedToSave = (reason: string): GmailError => new GmailError(
  424,
  `Refused to save Gmail credentials (${reason}). `
  + `Set ${UNSEALED_OPT_IN} to store Gmail credentials unsealed anyway.`,
);

const unsealableReason = (reason: string): string =>
  `Gmail credentials cannot be sealed (${reason}). `
  + `Set ${UNSEALED_OPT_IN} to store Gmail credentials unsealed anyway.`;

/** JSON plus envelope validation for one file, so a shape change fails loud naming that file. */
function parseEnvelope<T>(filePath: string, text: string, schema: z.ZodType<T>): T {
  try {
    return parseJsonText(text, schema);
  } catch (error) {
    throw unreadableFile(filePath, oneLine(getErrorMessage(error)));
  }
}

export class GmailCredentialStore {
  private readonly directory: string;
  private readonly clientFilePath: string;
  private readonly accountsFilePath: string;
  private readonly dataProtector: DataProtector | null;
  private readonly allowUnsealed: boolean;

  constructor(options: GmailCredentialStoreOptions) {
    this.directory = path.join(options.runtimeRoot, 'gmail');
    this.clientFilePath = path.join(this.directory, 'client.json');
    this.accountsFilePath = path.join(this.directory, 'accounts.json');
    this.dataProtector = options.dataProtector;
    this.allowUnsealed = options.allowUnsealed;
  }

  /** The stored OAuth client, or `null` when none has been saved. Reading never creates a file. */
  async readClient(): Promise<GmailClientCredentials | null> {
    const file = await this.readEnvelope(this.clientFilePath, ClientFileSchema);
    return file === null ? null : { clientId: file.clientId, clientSecret: file.clientSecret };
  }

  async writeClient(credentials: GmailClientCredentials): Promise<void> {
    await this.writeEnvelope(this.clientFilePath, ClientFileSchema.parse({ version: 1, ...credentials }));
  }

  /**
   * Forgets the client, and with it every mailbox: refresh tokens are worthless without it. Clearing
   * an already-empty store is the state the caller wanted, so a missing file is not an error.
   */
  async deleteClient(): Promise<void> {
    fs.rmSync(this.clientFilePath, { force: true });
    fs.rmSync(this.accountsFilePath, { force: true });
  }

  /** Every mailbox with its refresh token — for the OAuth layer, never for a response or a log. */
  async listAccounts(): Promise<Record<string, GmailAccountCredentials>> {
    const file = await this.readEnvelope(this.accountsFilePath, AccountsFileSchema);
    return file === null ? {} : { ...file.accounts };
  }

  /** Adds or replaces one mailbox, keyed by the address Google answered with. */
  async saveAccount(email: string, credentials: GmailAccountCredentials): Promise<void> {
    await this.writeAccounts({ ...(await this.listAccounts()), [email]: credentials });
  }

  /** Revokes one mailbox, leaving the client and every other mailbox alone. */
  async deleteAccount(email: string): Promise<void> {
    const accounts = await this.listAccounts();
    if (!(email in accounts)) {
      throw new GmailError(404, `No connected Gmail mailbox for ${email}`);
    }
    await this.writeAccounts(Object.fromEntries(
      Object.entries(accounts).filter(([storedEmail]) => storedEmail !== email),
    ));
  }

  /** The secret-free dashboard view. Absent files answer as absence; an unreadable one fails loud. */
  async describe(): Promise<GmailCredentialSummary> {
    const client = await this.readClient();
    const accounts = await this.listAccounts();
    const sealing = this.sealingStatus();
    return {
      client: client === null ? null : GmailClientSummarySchema.parse({ clientId: client.clientId }),
      accounts: Object.entries(accounts)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([email, credentials]) => GmailAccountRowSchema.parse({
          email,
          scope: credentials.scope,
          authorizedAtUtc: credentials.authorizedAtUtc,
          lastRefreshUtc: credentials.lastRefreshUtc,
          expiresAtUtc: null,
          expired: false,
          lastError: null,
        })),
      sealing: sealing.mode,
      sealingReason: sealing.reason,
    };
  }

  /** How the files sit on disk: sealed, plaintext under the opt-in, or unsolvable. */
  private sealingStatus(): GmailSealingStatus {
    if (this.dataProtector !== null) {
      return { mode: 'sealed', reason: null };
    }
    if (this.allowUnsealed) {
      return {
        mode: 'unsealed',
        reason: `${UNSEALED_OPT_IN} is set, so the Gmail credential files are stored in plaintext.`,
      };
    }
    return { mode: 'unavailable', reason: unsealableReason(NO_PROTECTOR_REASON) };
  }

  private async writeAccounts(accounts: Readonly<Record<string, GmailAccountCredentials>>): Promise<void> {
    await this.writeEnvelope(this.accountsFilePath, AccountsFileSchema.parse({ version: 1, accounts }));
  }

  /** The parsed envelope, or `null` when the file is simply absent. */
  private async readEnvelope<T>(filePath: string, schema: z.ZodType<T>): Promise<T | null> {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    return parseEnvelope(filePath, await this.unseal(filePath, fs.readFileSync(filePath)), schema);
  }

  private async unseal(filePath: string, bytes: Buffer): Promise<string> {
    const protector = this.dataProtector;
    // With no protector the file IS the payload — the state the opt-in accepted, not a fallback.
    if (protector === null) {
      return bytes.toString('utf8');
    }
    try {
      return (await protector.unprotect(bytes)).toString('utf8');
    } catch (error) {
      throw unreadableFile(filePath, oneLine(getErrorMessage(error)));
    }
  }

  private async writeEnvelope(filePath: string, payload: SealedEnvelope): Promise<void> {
    const bytes = await this.seal(JSON.stringify(payload));
    ensureDirectory(this.directory);
    fs.chmodSync(this.directory, GMAIL_DIRECTORY_MODE);
    fs.writeFileSync(filePath, bytes, { mode: GMAIL_FILE_MODE });
    // The mode requested in `writeFileSync` only applies to a file it creates; chmod pins it always.
    fs.chmodSync(filePath, GMAIL_FILE_MODE);
  }

  /** The payload's bytes as they go to disk: sealed, or plaintext only under the documented opt-in. */
  private async seal(text: string): Promise<Buffer> {
    const protector = this.dataProtector;
    if (protector === null) {
      if (!this.allowUnsealed) {
        throw refusedToSave(NO_PROTECTOR_REASON);
      }
      return Buffer.from(text, 'utf8');
    }
    try {
      return await protector.protect(Buffer.from(text, 'utf8'));
    } catch (error) {
      throw refusedToSave(oneLine(getErrorMessage(error)));
    }
  }
}
