import { setTimeout as wait } from 'node:timers/promises';

import { getErrorMessage } from '../lib/errors.ts';
import type { HttpClient } from '../lib/http-client.ts';
import { parseJsonText } from '../lib/json.ts';
import { z } from '../lib/zod.ts';
import {
  GmailLabelListSchema,
  GmailListLabelsArgsSchema,
  GmailListMessagesArgsSchema,
  GmailMessageListSchema,
  GmailMessageMetadataSchema,
  GmailMessageSchema,
  GmailReadMessageArgsSchema,
  type GmailListLabelsArgs,
  type GmailListMessagesArgs,
  type GmailLabelListResponse,
  type GmailMessageListResponse,
  type GmailMessagePart,
  type GmailMessageMetadataResponse,
  type GmailMessageResponse,
  type GmailHeader,
  type GmailReadMessageArgs,
} from './client-schemas.ts';
import { GMAIL_SETTINGS_PATH, GmailError } from './errors.ts';

/**
 * The read side of Gmail: four GETs and nothing else.
 *
 * `GET /messages`, `GET /messages/{id}`, `GET /messages/{id}?format=metadata` and `GET /labels` are the
 * only requests this module can build — they are assembled in one place (`request`), which is why
 * "read-only" is a property of the code rather than a promise, and
 * `tests/gmail-readonly-guard.test.ts` fails the build if a second kind of request ever appears under
 * `src/gmail`. Every 2xx body goes through a zod schema before anything reads it, every call carries
 * the caller's `AbortSignal`, and every request is charged to the per-run `GmailRequestBudget` the
 * caller owns, so a runaway tool loop stops at `Gmail.RequestsPerRun` instead of burning the mailbox.
 *
 * Nothing here touches the filesystem or the environment: the token source, the HTTP client, the API
 * root and the limits all arrive through the constructor, so the whole module runs against a stub.
 */

/** The production Gmail API root for the connected user. */
export const GMAIL_API_ROOT = 'https://gmail.googleapis.com/gmail/v1/users/me';

/** Base of the two exponential waits a rate-limited or failing Gmail gets before this gives up. */
export const GMAIL_BACKOFF_BASE_MS = 500;

const REQUEST_TIMEOUT_MS = 30_000;
/** Retries are bounded: a Gmail that keeps saying 429 or 5xx gets two backoff attempts, then a failure. */
const MAX_RETRIES = 2;
const MAX_REPORTED_FAILURE_CHARS = 300;
const HTML_BLOCK_ELEMENT = /^address|article|aside|blockquote|br|dd|div|dl|dt|fieldset|footer|form|h[1-6]|header|li|main|nav|ol|option|p|pre|section|select|table|td|th|tr|ul$/u;
const NAMED_HTML_ENTITIES = new Map<string, string>([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' '],
]);
const NUMERIC_ENTITY_RADIX = 10;
const MAX_CODE_POINT = 0x10ffff;

/** What the client needs from the OAuth layer, and no more than that. */
export type GmailTokenRefreshOptions = { forceRefresh: boolean };
export type GmailAccessSource = {
  accessTokenFor(email: string, options: GmailTokenRefreshOptions): Promise<string>;
};

/** The `config.Gmail` values the client enforces, plus the backoff base the tests shorten. */
export type GmailClientLimits = {
  maxBodyChars: number;
  maxMessages: number;
  requestsPerRun: number;
  backoffBaseMs: number;
};

export type GmailClientOptions = {
  /** Injected so a test can point the client at a local stub; production passes `GMAIL_API_ROOT`. */
  apiRoot: string;
  http: HttpClient;
  access: GmailAccessSource;
  limits: GmailClientLimits;
};

export type GmailRequestOptions = {
  /** Owned by the caller: one budget per run, passed into each call and never stored on the client. */
  budget: GmailRequestBudget;
  signal?: AbortSignal | null;
};

export type GmailListMessagesOptions = GmailRequestOptions & GmailListMessagesArgs;
export type GmailReadMessageOptions = GmailRequestOptions & GmailReadMessageArgs;
export type GmailListLabelsOptions = GmailRequestOptions & GmailListLabelsArgs;

/** A message body after Gmail's base64url, the html fallback and `Gmail.MaxBodyChars` have been applied. */
export type GmailMessageBody = { text: string; truncated: boolean; fullLength: number };

/** Attachment metadata only: v1 never asks Gmail for the bytes behind an `attachmentId`. */
export type GmailAttachment = { partId: string; filename: string; mimeType: string; size: number };

/** What `readMessage` answers: the headers that matter, the body, and the attachment list. */
export type GmailMessageView = {
  id: string;
  threadId: string;
  labelIds: string[];
  date: string | null;
  from: string | null;
  to: string | null;
  subject: string | null;
  body: GmailMessageBody;
  attachments: GmailAttachment[];
};

/**
 * What `readMessageMetadata` answers: one search row's worth of a message — the three headers the row
 * renders, the labels, and Gmail's own snippet — with no body and no MIME tree asked for at all.
 */
export type GmailMessageMetadataView = {
  id: string;
  threadId: string;
  labelIds: string[];
  date: string | null;
  from: string | null;
  subject: string | null;
  snippet: string;
};

/** Gmail's error envelope, reduced to the fields that say what to do about it. */
const GmailErrorBodySchema = z.object({
  error: z.object({
    message: z.string().default(''),
    status: z.string().default(''),
    details: z.array(z.object({ reason: z.string().default('') })).default([]),
  }).optional(),
});

const unique = (values: readonly string[]): string[] => [...new Set(values.filter((value) => value !== ''))];

/**
 * What Gmail said, as far as it is readable. An error body that is not the envelope Google sends
 * (a proxy's html page, say) says nothing, and the HTTP status alone still names the failure.
 */
function readGmailError(text: string): string[] {
  try {
    const error = parseJsonText(text, GmailErrorBodySchema).error;
    return error === undefined ? [] : unique([error.message, error.status, ...error.details.map((detail) => detail.reason)]);
  } catch {
    return [];
  }
}

/** The single mapping from a Gmail HTTP answer to the one error class this extension throws. */
function gmailFailure(status: number, text: string, what: string): GmailError {
  const reported = readGmailError(text);
  if (status === 403 && reported.includes('accessNotConfigured')) {
    return new GmailError(
      424,
      `Gmail answered HTTP 403 for ${what}: the Gmail API is not enabled for this Google Cloud project.`
      + ` Enable the Gmail API in the Google Cloud console, then retry (see ${GMAIL_SETTINGS_PATH}).`,
    );
  }
  // A missing mailbox stays a 404; everything else the mailbox cannot answer is a failed dependency.
  const httpStatus: 404 | 424 = status === 404 ? 404 : 424;
  const detail = reported.length === 0 ? '' : `: ${reported.join(' — ')}`;
  return new GmailError(httpStatus, `Gmail answered HTTP ${String(status)} for ${what}${detail}.`);
}

/** Turns a rejected argument into a `GmailError` naming the field — before any URL is built. */
function parseArguments<Schema extends z.ZodType>(
  schema: Schema,
  candidate: z.input<Schema>,
  what: string,
): z.output<Schema> {
  try {
    return schema.parse(candidate);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const fields = error.issues.map((issue) => `${issue.path.join('.') || what} ${issue.message}`).join('; ');
      throw new GmailError(400, `The Gmail request for ${what} was refused: ${fields}.`);
    }
    throw error;
  }
}

/** Gmail's base64url variant, padded or not. */
function decodeBody(data: string | undefined): string {
  return data === undefined ? '' : Buffer.from(data, 'base64url').toString('utf8');
}

function decodeEntity(body: string): string {
  const named = NAMED_HTML_ENTITIES.get(body.toLowerCase());
  if (named !== undefined) {
    return named;
  }
  if (!body.startsWith('#')) {
    return '';
  }
  const isHex = body[1] === 'x' || body[1] === 'X';
  const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : NUMERIC_ENTITY_RADIX);
  return Number.isNaN(code) || code < 1 || code > MAX_CODE_POINT ? '' : String.fromCodePoint(code);
}

/**
 * Plain text out of an html part: tags go with their attributes (a quoted `>` cannot end a tag early),
 * a block boundary stays a line break, script and style content is kept out of the text, and the
 * entities a Gmail body actually uses are decoded. This is a truncation helper for a chat answer, not
 * a renderer.
 */
function stripHtmlToPlainText(html: string): string {
  const text: string[] = [];
  let index = 0;
  let skipping: string | null = null;
  while (index < html.length) {
    const open = html.indexOf('<', index);
    if (open < 0) {
      text.push(html.slice(index));
      break;
    }
    if (open > index) {
      text.push(html.slice(index, open));
    }
    // Scan to the tag's own closing `>`, ignoring anything quoted inside it.
    let cursor = open + 1;
    let quote = '';
    while (cursor < html.length) {
      const character = html[cursor] ?? '';
      if (quote !== '') {
        if (character === quote) {
          quote = '';
        }
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '>') {
        break;
      }
      cursor += 1;
    }
    const rawTag = html.slice(open, Math.min(cursor + 1, html.length));
    const name = /^<\/?\s*([A-Za-z][A-Za-z0-9-]*)/u.exec(rawTag)?.[1]?.toLowerCase() ?? '';
    if (skipping !== null) {
      if (rawTag.startsWith('</') && name === skipping) {
        skipping = null;
      }
    } else if (name === 'script' || name === 'style') {
      skipping = name;
    } else {
      // An unterminated `<` (a bare `a < b` in plain text) is text, not a tag.
      if (cursor >= html.length) {
        text.push(rawTag);
      } else if (HTML_BLOCK_ELEMENT.test(name)) {
        text.push('\n');
      }
    }
    index = cursor + 1;
  }
  const decoded = text.join('')
    .replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]{1,10});/gu, (entity) => decodeEntity(entity.slice(1, -1)))
    .replace(/[ \t\r\f\v]+/gu, ' ')
    .replace(/ ?\n ?/gu, '\n')
    .replace(/\n{2,}/gu, '\n')
    .trim();
  return decoded;
}

type WalkedPart = { part: GmailMessagePart; path: string };

/**
 * Depth-first over the MIME tree in Gmail's own order. `path` is the position-based part id: Gmail
 * leaves `partId` off the top-level payload, so an attachment there still gets a stable identifier.
 */
function walkParts(part: GmailMessagePart, path: string): WalkedPart[] {
  const walked: WalkedPart[] = [{ part, path }];
  for (const [index, child] of (part.parts ?? []).entries()) {
    walked.push(...walkParts(child, path === '' ? String(index) : `${path}/${index}`));
  }
  return walked;
}

function mimeTypeOf(part: GmailMessagePart, wanted: string): boolean {
  return part.mimeType.toLowerCase().startsWith(wanted);
}

/**
 * `text/plain` when Gmail sent it, otherwise the html part read as text. The full length is reported
 * before truncation, so a caller can say "n of m characters" honestly.
 */
function bodyOf(parts: readonly WalkedPart[], maxBodyChars: number): GmailMessageBody {
  const plain = parts.find((walked) => mimeTypeOf(walked.part, 'text/plain'));
  const html = parts.find((walked) => mimeTypeOf(walked.part, 'text/html'));
  const chosen = plain ?? html;
  if (chosen === undefined) {
    return { text: '', truncated: false, fullLength: 0 };
  }
  const raw = decodeBody(chosen.part.body.data);
  const text = plain === undefined && html !== undefined ? stripHtmlToPlainText(raw) : raw;
  return {
    text: text.slice(0, maxBodyChars),
    truncated: text.length > maxBodyChars,
    fullLength: text.length,
  };
}

/** A part is an attachment when Gmail named it or gave it an `attachmentId`; the bytes stay in Google. */
function attachmentsOf(parts: readonly WalkedPart[]): GmailAttachment[] {
  return parts
    .filter((walked) => walked.part.filename !== '' || walked.part.body.attachmentId !== undefined)
    .map((walked) => ({
      partId: walked.part.partId ?? walked.path,
      filename: walked.part.filename,
      mimeType: walked.part.mimeType,
      size: walked.part.body.size,
    }));
}

/** A header as Gmail sent it, case-insensitively by name, or `null` when the message never carried it. */
function headerOf(headers: readonly GmailHeader[] | undefined, name: string): string | null {
  const found = headers?.find((candidate) => candidate.name.toLowerCase() === name);
  return found === undefined ? null : found.value;
}

/** The message as the tools need it: four headers, one body, and the attachment list. */
function viewOf(message: GmailMessageResponse, maxBodyChars: number): GmailMessageView {
  const parts = message.payload === undefined ? [] : walkParts(message.payload, '');
  const headers = message.payload?.headers;
  return {
    id: message.id,
    threadId: message.threadId,
    labelIds: message.labelIds,
    date: headerOf(headers, 'date'),
    from: headerOf(headers, 'from'),
    to: headerOf(headers, 'to'),
    subject: headerOf(headers, 'subject'),
    body: bodyOf(parts, maxBodyChars),
    attachments: attachmentsOf(parts),
  };
}

/** The `format=metadata` answer as a search row: the same header lookup, over a payload with no body. */
function metadataViewOf(message: GmailMessageMetadataResponse): GmailMessageMetadataView {
  const headers = message.payload?.headers;
  return {
    id: message.id,
    threadId: message.threadId,
    labelIds: message.labelIds,
    date: headerOf(headers, 'date'),
    from: headerOf(headers, 'from'),
    subject: headerOf(headers, 'subject'),
    snippet: message.snippet,
  };
}

/**
 * The per-run `Gmail.RequestsPerRun` budget. One owner per run, passed into every call: when it is
 * spent the next request is refused loudly instead of quietly made, and the refusal never reaches
 * the network. A new run builds a new budget, which is the whole reset story.
 */
export class GmailRequestBudget {
  private readonly requestsPerRun: number;
  private remaining: number;

  constructor(requestsPerRun: number) {
    this.requestsPerRun = requestsPerRun;
    this.remaining = requestsPerRun;
  }

  /** Spends one request on the run, or refuses it by name. */
  async issue(request: () => Promise<Response>): Promise<Response> {
    if (this.remaining <= 0) {
      throw new GmailError(
        400,
        `The Gmail request budget for this run is spent (Gmail.RequestsPerRun = ${String(this.requestsPerRun)}),`
        + ' so no further Gmail request was made. The next run starts with a fresh budget.',
      );
    }
    this.remaining -= 1;
    return await request();
  }
}

/**
 * A Gmail API client that can only read. `listMessages`, `readMessage`, `readMessageMetadata` and
 * `listLabels` are the four endpoints, all built by one private `request` that issues the single `GET`
 * this module makes.
 */
export class GmailClient {
  private readonly apiRoot: string;
  private readonly http: HttpClient;
  private readonly access: GmailAccessSource;
  private readonly limits: GmailClientLimits;

  constructor(options: GmailClientOptions) {
    this.apiRoot = options.apiRoot;
    this.http = options.http;
    this.access = options.access;
    this.limits = options.limits;
  }

  /** `GET /messages`, searching with Gmail's own syntax; the page size never exceeds `Gmail.MaxMessages`. */
  async listMessages(options: GmailListMessagesOptions): Promise<GmailMessageListResponse> {
    const args = parseArguments(GmailListMessagesArgsSchema, options, 'the message search');
    const params: [string, string][] = [];
    if (args.query !== undefined && args.query !== '') {
      params.push(['q', args.query]);
    }
    for (const labelId of args.labelIds ?? []) {
      params.push(['labelIds', labelId]);
    }
    const ceiling = Math.min(args.max ?? this.limits.maxMessages, this.limits.maxMessages);
    params.push(['maxResults', String(ceiling)]);
    return await this.request({
      account: args.account,
      path: '/messages',
      params,
      what: 'the Gmail message list',
      schema: GmailMessageListSchema,
      budget: options.budget,
      signal: options.signal ?? null,
    });
  }

  /** `GET /messages/{id}` with `format=full`: headers, one body, attachment metadata, no bytes. */
  async readMessage(options: GmailReadMessageOptions): Promise<GmailMessageView> {
    const args = parseArguments(GmailReadMessageArgsSchema, options, 'the message read');
    const message = await this.request({
      account: args.account,
      path: `/messages/${args.id}`,
      params: [['format', 'full']],
      what: `message ${args.id}`,
      schema: GmailMessageSchema,
      budget: options.budget,
      signal: options.signal ?? null,
    });
    return viewOf(message, this.limits.maxBodyChars);
  }

  /**
   * `GET /messages/{id}` with `format=metadata`: the row a search result needs, without asking Gmail
   * for the body. The id validation, the token, the budget and the retries are `readMessage`'s own —
   * both are one `request` over the same path, differing only in the format they ask for.
   */
  async readMessageMetadata(options: GmailReadMessageOptions): Promise<GmailMessageMetadataView> {
    const args = parseArguments(GmailReadMessageArgsSchema, options, 'the message metadata read');
    const message = await this.request({
      account: args.account,
      path: `/messages/${args.id}`,
      params: [['format', 'metadata']],
      what: `metadata for message ${args.id}`,
      schema: GmailMessageMetadataSchema,
      budget: options.budget,
      signal: options.signal ?? null,
    });
    return metadataViewOf(message);
  }

  /** `GET /labels`: the label ids, their kind and their counts. */
  async listLabels(options: GmailListLabelsOptions): Promise<GmailLabelListResponse> {
    const args = parseArguments(GmailListLabelsArgsSchema, options, 'the label list');
    return await this.request({
      account: args.account,
      path: '/labels',
      params: [],
      what: 'the Gmail label list',
      schema: GmailLabelListSchema,
      budget: options.budget,
      signal: options.signal ?? null,
    });
  }

  /**
   * One request, from a path and a parameter list: the token, the budget, the caller's signal, the
   * timeout, the retries and the schema are all applied here and nowhere else.
   */
  private async request<T>(input: {
    account: string;
    path: string;
    params: [string, string][];
    what: string;
    schema: z.ZodType<T>;
    budget: GmailRequestBudget;
    signal: AbortSignal | null;
  }): Promise<T> {
    const target = new URL(this.apiRoot + input.path);
    for (const [key, value] of input.params) {
      target.searchParams.append(key, value);
    }
    const url = target.toString();
    let authorization = await this.access.accessTokenFor(input.account, { forceRefresh: false });
    let refreshed = false;
    let retries = 0;
    for (;;) {
      const answer = await this.deliver(url, authorization, input);
      if (answer.status >= 200 && answer.status < 300) {
        return parseJsonText(answer.text, input.schema);
      }
      if (answer.status === 401 && !refreshed) {
        // A just-expired token is the one 4xx worth acting on: renew, retry once, never loop.
        refreshed = true;
        authorization = await this.access.accessTokenFor(input.account, { forceRefresh: true });
        continue;
      }
      if ((answer.status === 429 || answer.status >= 500) && retries < MAX_RETRIES) {
        await wait(
          this.limits.backoffBaseMs * (2 ** retries),
          undefined,
          input.signal === null ? undefined : { signal: input.signal },
        );
        retries += 1;
        continue;
      }
      throw gmailFailure(answer.status, answer.text, input.what);
    }
  }

  /** The module's only network call: a GET with no body, charged to the caller's budget up front. */
  private async deliver(
    url: string,
    authorization: string,
    input: { budget: GmailRequestBudget; signal: AbortSignal | null; what: string },
  ): Promise<{ status: number; text: string }> {
    try {
      const response = await input.budget.issue(() => {
        return this.http.fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${authorization}`, Accept: 'application/json' },
          signal: input.signal,
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
      });
      return { status: response.status, text: await response.text() };
    } catch (error) {
      // The budget's own refusal travels untouched; anything else is Gmail being unreachable.
      if (error instanceof GmailError) {
        throw error;
      }
      if (input.signal?.aborted === true) {
        throw new GmailError(400, `The Gmail request for ${input.what} was cancelled before it completed.`);
      }
      const reason = getErrorMessage(error).slice(0, MAX_REPORTED_FAILURE_CHARS);
      throw new GmailError(424, `The Gmail request for ${input.what} could not reach Gmail: ${reason}`);
    }
  }
}
