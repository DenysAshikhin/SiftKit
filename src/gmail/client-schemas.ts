import { z } from '../lib/zod.ts';

/**
 * Every Gmail wire shape this extension reads, in one place: the responses it consumes, the
 * arguments it accepts, and the one identifier it will put into a URL. The client parses what it
 * receives through these schemas and nothing else, so its types are Gmail's shape as `z.infer` sees
 * it — no hand-written duplicate of an API response. Unknown fields are stripped by `z.object`,
 * which is what lets a Google addition stay harmless instead of breaking a read.
 */

/**
 * A Gmail message id as the API issues it: URL-safe characters, long enough to be one. Validated
 * before a request is built, so no id — and nothing a caller typed into one — can steer the URL.
 */
export const GmailMessageIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,}$/u, 'is not a Gmail message id');

/** One `payload.headers` entry; Gmail sends `name` capitalised as the message wrote it. */
const GmailHeaderSchema = z.object({
  name: z.string(),
  value: z.string(),
});

/** A part's body: bytes are only ever read from `data`; `attachmentId` is metadata the client reports, never fetches. */
const GmailPartBodySchema = z.object({
  size: z.number().int().nonnegative(),
  data: z.string().optional(),
  attachmentId: z.string().optional(),
});

/**
 * One MIME part. `parts` recurses through a getter, which is how zod 4 keeps a recursive shape
 * expressible while its type stays derived from the schema. Gmail omits `partId` on the top-level
 * payload and `filename` on every part that is not an attachment, so both are explicit absences.
 */
const GmailPartSchema = z.object({
  partId: z.string().optional(),
  mimeType: z.string(),
  filename: z.string().default(''),
  headers: z.array(GmailHeaderSchema).default([]),
  body: GmailPartBodySchema,
  get parts() {
    return z.array(GmailPartSchema).optional();
  },
});

/** `GET /messages`: Google omits `messages` entirely on an empty search, which is an empty list. */
export const GmailMessageListSchema = z.object({
  messages: z.array(z.object({
    id: z.string(),
    threadId: z.string(),
  })).default([]),
  nextPageToken: z.string().nullable().optional(),
  resultSizeEstimate: z.number().int().nonnegative().optional(),
});

/** `GET /messages/{id}` with `format=full`. */
export const GmailMessageSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  labelIds: z.array(z.string()).default([]),
  snippet: z.string().default(''),
  sizeEstimate: z.number().int().nonnegative().default(0),
  payload: GmailPartSchema.optional(),
});

/**
 * `GET /messages/{id}` with `format=metadata`: the same id, thread, labels and snippet, and a payload
 * carrying only what a search row renders. Asking for it is what keeps a search cheap — the MIME tree,
 * the body and the attachment ids stay in Google.
 */
export const GmailMessageMetadataSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  labelIds: z.array(z.string()).default([]),
  snippet: z.string().default(''),
  payload: z.object({
    mimeType: z.string(),
    headers: z.array(GmailHeaderSchema).default([]),
  }).optional(),
});

/** `GET /labels`: counts are absent for a label Google has not counted. */
export const GmailLabelSchema = z.object({
  id: z.string(),
  type: z.string(),
  labelListVisibility: z.string().optional(),
  messageListVisibility: z.string().optional(),
  messagesTotal: z.number().int().nonnegative().optional(),
  messagesUnread: z.number().int().nonnegative().optional(),
  threadTotal: z.number().int().nonnegative().optional(),
  threadUnread: z.number().int().nonnegative().optional(),
});

export const GmailLabelListSchema = z.object({
  labels: z.array(GmailLabelSchema).default([]),
});

/** The mailbox to read from. Trimmed and required: a blank address is never worth a request. */
const GmailAccountSchema = z.string().trim().min(1, 'is not a Gmail mailbox address');

/** The client's own options travel beside these fields, so the argument shapes stay open here. */
export const GmailListMessagesArgsSchema = z.object({
  account: GmailAccountSchema,
  /** Gmail's own search syntax; an empty search is the same as no search. */
  query: z.string().trim().optional(),
  labelIds: z.array(z.string().trim().min(1, 'is not a Gmail label id')).optional(),
  /** Clamped to `Gmail.MaxMessages` by the client, never sent above it. */
  max: z.number().int().positive().optional(),
});

export const GmailReadMessageArgsSchema = z.object({
  account: GmailAccountSchema,
  id: GmailMessageIdSchema,
});

export const GmailListLabelsArgsSchema = z.object({
  account: GmailAccountSchema,
});

export type GmailMessageListResponse = z.infer<typeof GmailMessageListSchema>;
export type GmailMessageResponse = z.infer<typeof GmailMessageSchema>;
export type GmailMessageMetadataResponse = z.infer<typeof GmailMessageMetadataSchema>;
export type GmailMessagePart = z.infer<typeof GmailPartSchema>;
export type GmailHeader = z.infer<typeof GmailHeaderSchema>;
export type GmailLabelListResponse = z.infer<typeof GmailLabelListSchema>;
export type GmailLabel = z.infer<typeof GmailLabelSchema>;
export type GmailListMessagesArgs = z.infer<typeof GmailListMessagesArgsSchema>;
export type GmailReadMessageArgs = z.infer<typeof GmailReadMessageArgsSchema>;
export type GmailListLabelsArgs = z.infer<typeof GmailListLabelsArgsSchema>;
