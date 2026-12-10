import { z } from 'zod';
import {
  GmailConnectResponseSchema,
  GmailConnectStatusSchema,
  GmailStatusResponseSchema,
  type GmailClientPut,
  type GmailConnectResponse,
  type GmailConnectStatus,
  type GmailStatusResponse,
} from '@siftkit/contracts';
import { parseJsonResponse } from './api.ts';

/**
 * The Settings Extensions card's only route surface. Every response is parsed by its contract schema
 * before it leaves here, and those schemas are strict with no secret field — a payload that grew a
 * `clientSecret` or a token fails the parse instead of reaching the card.
 */
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const GmailErrorBodySchema = z.object({ error: z.string() });

async function parseGmailResponse<S extends z.ZodTypeAny>(response: Response, schema: S): Promise<z.infer<S>> {
  if (response.ok) return parseJsonResponse(response, schema);
  const body = GmailErrorBodySchema.safeParse(await response.json().catch(() => null));
  throw new Error(body.success ? body.data.error : `Gmail request failed (${response.status}).`);
}

function putJson(body: object): RequestInit {
  return { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) };
}

export async function getGmailStatus(): Promise<GmailStatusResponse> {
  return parseGmailResponse(await fetch('/dashboard/gmail'), GmailStatusResponseSchema);
}

export async function saveGmailClient(put: GmailClientPut): Promise<GmailStatusResponse> {
  return parseGmailResponse(await fetch('/dashboard/gmail/client', putJson(put)), GmailStatusResponseSchema);
}

export async function revokeGmailAccount(email: string): Promise<GmailStatusResponse> {
  const path = `/dashboard/gmail/accounts/${encodeURIComponent(email)}`;
  return parseGmailResponse(await fetch(path, { method: 'DELETE' }), GmailStatusResponseSchema);
}

export async function startGmailConnect(): Promise<GmailConnectResponse> {
  return parseGmailResponse(await fetch('/dashboard/gmail/connect', { method: 'POST' }), GmailConnectResponseSchema);
}

export async function getGmailConnectStatus(): Promise<GmailConnectStatus> {
  return parseGmailResponse(await fetch('/dashboard/gmail/connect/status'), GmailConnectStatusSchema);
}

export async function submitGmailCallbackUrl(url: string): Promise<GmailConnectStatus> {
  const init: RequestInit = { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ url }) };
  return parseGmailResponse(await fetch('/dashboard/gmail/callback-url', init), GmailConnectStatusSchema);
}
