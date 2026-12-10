import { z } from 'zod';

/**
 * A Google "Desktop app" OAuth client only accepts loopback redirect URIs, so a configured callback
 * URL has to stay on this machine. `GmailCallbackUrlSchema` is where that rule lives.
 */
export const GMAIL_LOOPBACK_CALLBACK_URL = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/\S*)?$/u;

/**
 * The optional OAuth redirect override. An empty or whitespace-only value means "use the status
 * server's own origin" and normalizes to `null`, so every consumer reads one absent value.
 */
export const GmailCallbackUrlSchema = z.string()
  .transform((value) => value.trim())
  .pipe(z.string().refine(
    (value) => value.length === 0 || GMAIL_LOOPBACK_CALLBACK_URL.test(value),
    'CallbackUrl must be a loopback URL (http://localhost[:port] or http://127.0.0.1[:port]); '
    + 'a Google desktop OAuth client only accepts loopback redirects.',
  ))
  .transform((value) => (value.length === 0 ? null : value))
  .nullable()
  .default(null);
export type GmailCallbackUrl = z.infer<typeof GmailCallbackUrlSchema>;

/**
 * Non-secret switches only: this section is persisted and served to the dashboard, so a client id,
 * client secret or token has no key to arrive through — `.strict()` refuses one.
 */
export const GmailConfigSchema = z.object({
  /** Master switch: off means no mail tool is offered on any surface. */
  Enabled: z.boolean().default(false),
  /** Offer the mail tools on the plain-chat surface while `Enabled`. */
  AllowInChat: z.boolean().default(true),
  /** Per-message body truncation. */
  MaxBodyChars: z.number().int().positive().default(4000),
  /** Ceiling on a search's `max` argument. */
  MaxMessages: z.number().int().positive().max(100).default(50),
  /** Gmail API calls one run may make before it refuses loudly instead of looping. */
  RequestsPerRun: z.number().int().positive().default(60),
  CallbackUrl: GmailCallbackUrlSchema,
  /** One-shot loopback listener port instead of the status server's own origin. */
  CallbackPort: z.number().int().nullable().default(null),
}).strict();
export type GmailConfig = z.infer<typeof GmailConfigSchema>;

/** How the credential files sit on disk; `unavailable` names why nothing could be saved. */
export const GmailSealingSchema = z.enum(['sealed', 'unsealed', 'unavailable']);
export type GmailSealing = z.infer<typeof GmailSealingSchema>;

/** One connected mailbox. Deliberately no token: the row is what the Settings card renders. */
export const GmailAccountRowSchema = z.strictObject({
  email: z.string().min(1),
  scope: z.string().min(1),
  authorizedAtUtc: z.string().min(1),
  lastRefreshUtc: z.string().min(1),
  expiresAtUtc: z.string().nullable(),
  expired: z.boolean(),
  lastError: z.string().nullable(),
});
export type GmailAccountRow = z.infer<typeof GmailAccountRowSchema>;

/** The configured OAuth client's public id; the secret never leaves the sealed file. */
export const GmailClientSummarySchema = z.strictObject({
  clientId: z.string().min(1),
});
export type GmailClientSummary = z.infer<typeof GmailClientSummarySchema>;

export const GmailStatusResponseSchema = z.strictObject({
  enabled: z.boolean(),
  allowInChat: z.boolean(),
  sealing: GmailSealingSchema,
  sealingReason: z.string().nullable(),
  client: GmailClientSummarySchema.nullable(),
  accounts: z.array(GmailAccountRowSchema),
});
export type GmailStatusResponse = z.infer<typeof GmailStatusResponseSchema>;

/**
 * Exactly one client shape: the downloaded `client_secret_*.json` pasted whole, or the two fields
 * split out. Both at once or neither is ambiguous, so the payload refuses it instead of guessing.
 */
export const GmailClientPutSchema = z.strictObject({
  clientJson: z.string().trim().min(1).optional(),
  clientId: z.string().trim().min(1).optional(),
  clientSecret: z.string().trim().min(1).optional(),
}).superRefine((value, context) => {
  const splitClient = value.clientId !== undefined && value.clientSecret !== undefined;
  const halfSplitClient = (value.clientId === undefined) !== (value.clientSecret === undefined);
  const wholeClient = value.clientJson !== undefined;
  if (wholeClient ? splitClient || halfSplitClient : !splitClient) {
    context.addIssue({
      code: 'custom',
      message: 'Provide either clientJson, or both clientId and clientSecret.',
    });
  }
});
export type GmailClientPut = z.infer<typeof GmailClientPutSchema>;

/** The consent URL the card opens in a new tab; `state` and the PKCE verifier stay on the server. */
export const GmailConnectResponseSchema = z.strictObject({
  authUrl: z.string().min(1),
});
export type GmailConnectResponse = z.infer<typeof GmailConnectResponseSchema>;

/** The one pending-flow state machine the Settings card polls. */
export const GmailConnectStateSchema = z.enum(['idle', 'waiting', 'authorized', 'failed']);
export type GmailConnectState = z.infer<typeof GmailConnectStateSchema>;

export const GmailConnectStatusSchema = z.strictObject({
  state: GmailConnectStateSchema,
  /** The mailbox the flow resolved to, once `authorized`. */
  email: z.string().nullable(),
  /** Why the flow `failed`, never including a token or secret. */
  error: z.string().nullable(),
  /** When a `waiting` flow is dropped, so the card can show the timeout. */
  expiresAtUtc: z.string().nullable(),
});
export type GmailConnectStatus = z.infer<typeof GmailConnectStatusSchema>;

/** The pasted final redirect URL, for a browser that could not reach the daemon. */
export const GmailCallbackUrlPutSchema = z.strictObject({
  url: z.string().trim().min(1),
});
export type GmailCallbackUrlPut = z.infer<typeof GmailCallbackUrlPutSchema>;
