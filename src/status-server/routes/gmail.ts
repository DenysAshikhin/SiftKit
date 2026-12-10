import type { IncomingMessage, ServerResponse } from 'node:http';

import { GmailCallbackUrlPutSchema, GmailClientPutSchema } from '@siftkit/contracts';
import { GmailError } from '../../gmail/errors.ts';
import type { GmailService } from '../../gmail/service.ts';
import { toError } from '../../lib/errors.ts';
import type { z } from '../../lib/zod.ts';
import { readConfig } from '../config-store.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import {
  bindGmailCallbackListener,
  releaseGmailCallbackListener,
} from './gmail-callback-listener.ts';
import type { RouteDefinition, RouteEndpoint, RouteMatch } from '../route-table.ts';
import type { ServerContext } from '../server-types.ts';

/**
 * The Settings → Extensions → Gmail card's whole surface: save the OAuth client, connect a mailbox,
 * show what is connected. It is the setup surface, so it answers whatever `Gmail.Enabled` says:
 * turning the extension off hides the mail tools, not this card, and `GmailStatusResponse.enabled`
 * is what reports the switch.
 *
 * Secrets stop one layer down. The service owns the client secret, the refresh tokens and the access
 * tokens, and every payload here is a contract-schema value it returned, so no route has a secret to
 * forget; a `GmailError` message is likewise built without token material.
 */

const ACCOUNT_PATH = /^\/dashboard\/gmail\/accounts\/([^/]+)$/u;

/** `RouteMatch` carries the pathname only, so the consent's query comes off the raw request URL. */
const REQUEST_URL_BASE = 'http://127.0.0.1';

/** The whole page the browser lands on after a consent. Nothing from the query is echoed into it. */
const CLOSE_THIS_TAB_PAGE = '<!doctype html>\n'
  + '<html lang="en"><head><meta charset="utf-8"><title>Gmail connected</title></head>\n'
  + '<body><h1>Authorized</h1><p>SiftKit can read your mail. You can close this tab now.</p></body>\n</html>\n';

/** Sends a GmailError with its own status; anything else reaches the 500 boundary. */
function sendGmailError(res: ServerResponse, error: Error): void {
  if (!(error instanceof GmailError)) throw error;
  sendJson(res, error.status, { error: error.message });
}

function sendInvalidBody(res: ServerResponse, error: z.ZodError): void {
  sendJson(res, 400, { error: error.issues.map((issue) => issue.message).join('; ') });
}

/**
 * The service as this request's config sees it: one read of the live config, then a view over the SAME
 * sealed store, pending consent and access-token cache the mail tools use.
 */
function gmailFor(ctx: ServerContext): GmailService {
  const config = readConfig(ctx.configPath);
  return ctx.gmail.withConfig(config.Gmail, config.Assistant.PrivateMode.Active);
}

/** Decodes the address from the URL; a malformed escape names no mailbox, so it is a 404. */
function readAccountEmail(res: ServerResponse, match: RouteMatch): string | null {
  const raw = match.captures[0] ?? '';
  try {
    return decodeURIComponent(raw);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    sendJson(res, 404, { error: `Unknown Gmail mailbox /${raw}` });
    return null;
  }
}

function sendCloseThisTabPage(res: ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(CLOSE_THIS_TAB_PAGE);
}

class GmailStatusEndpoint implements RouteEndpoint {
  async handle(ctx: ServerContext, _req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      sendJson(res, 200, await gmailFor(ctx).status());
    } catch (error) {
      sendGmailError(res, toError(error));
    }
  }
}

/** Saves the client, then answers with the status the card needs to move on to the next step. */
class GmailClientSaveEndpoint implements RouteEndpoint {
  async handle(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req, res);
    if (body === null) return;
    const put = GmailClientPutSchema.safeParse(body);
    if (!put.success) { sendInvalidBody(res, put.error); return; }
    const gmail = gmailFor(ctx);
    try {
      await gmail.saveClient(put.data);
      sendJson(res, 200, await gmail.status());
    } catch (error) {
      sendGmailError(res, toError(error));
    }
  }
}

/** Forgetting the client forgets every mailbox too, which the returned status then shows. */
class GmailClientDeleteEndpoint implements RouteEndpoint {
  async handle(ctx: ServerContext, _req: IncomingMessage, res: ServerResponse): Promise<void> {
    const gmail = gmailFor(ctx);
    try {
      await gmail.clearClient();
      sendJson(res, 200, await gmail.status());
    } catch (error) {
      sendGmailError(res, toError(error));
    }
  }
}

class GmailAccountRevokeEndpoint implements RouteEndpoint {
  async handle(
    ctx: ServerContext,
    _req: IncomingMessage,
    res: ServerResponse,
    match: RouteMatch,
  ): Promise<void> {
    const email = readAccountEmail(res, match);
    if (email === null) return;
    const gmail = gmailFor(ctx);
    try {
      await gmail.revokeAccount(email);
      sendJson(res, 200, await gmail.status());
    } catch (error) {
      sendGmailError(res, toError(error));
    }
  }
}

/**
 * One consent arrival, wherever it was received: this server's callback route, or the
 * `Gmail.CallbackPort` listener that answers it identically. A browser gets the close-this-tab page,
 * every refusal gets the plain JSON error the card would have shown, and neither echoes a line of the
 * query back.
 */
export async function sendGmailConsentArrival(
  gmail: GmailService,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const params = new URL(req.url ?? '/', REQUEST_URL_BASE).searchParams;
  try {
    await gmail.completeCallback({
      code: params.get('code') ?? '',
      state: params.get('state') ?? '',
    });
    sendCloseThisTabPage(res);
  } catch (error) {
    sendGmailError(res, toError(error));
  }
}

/**
 * Starts one consent. The origin is this server's own base URL, so a consent with no callback address of
 * its own comes back to the port actually listening rather than to the port the process was asked to use.
 * A `Gmail.CallbackPort` consent comes back to a port of its own, so that port is bound here — before the
 * URL leaves this route, since a redirect to nobody's listener is a consent that can never finish.
 */
class GmailConnectEndpoint implements RouteEndpoint {
  async handle(ctx: ServerContext, _req: IncomingMessage, res: ServerResponse): Promise<void> {
    const gmail = gmailFor(ctx);
    const originUrl = ctx.getServiceBaseUrl();
    const redirect = gmail.redirectFor(originUrl);
    try {
      if (redirect.callbackPort !== null) {
        await bindGmailCallbackListener({
          // The arrival belongs to the consent, not to this request, so the process-wide service answers
          // it: this request's per-request view is gone by the time the browser gets here.
          gmail: ctx.gmail,
          port: redirect.callbackPort,
          answer: sendGmailConsentArrival,
        });
      }
      sendJson(res, 200, await gmail.connect(originUrl));
    } catch (error) {
      // A consent that never started has nowhere to come back to, so the port this route just took goes
      // back with it.
      releaseGmailCallbackListener(ctx.gmail);
      sendGmailError(res, toError(error));
    }
  }
}

class GmailConnectStatusEndpoint implements RouteEndpoint {
  handle(ctx: ServerContext, _req: IncomingMessage, res: ServerResponse): void {
    sendJson(res, 200, gmailFor(ctx).pending());
  }
}

/**
 * The loopback the browser is redirected to. Success is a page rather than JSON because a browser
 * opened it; every refusal is the plain JSON error the card would have shown.
 */
class GmailCallbackEndpoint implements RouteEndpoint {
  handle(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
    return sendGmailConsentArrival(gmailFor(ctx), req, res);
  }
}

/** The same exchange for a browser that could not reach the daemon: the user pastes the final URL. */
class GmailCallbackUrlEndpoint implements RouteEndpoint {
  async handle(ctx: ServerContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req, res);
    if (body === null) return;
    const put = GmailCallbackUrlPutSchema.safeParse(body);
    if (!put.success) { sendInvalidBody(res, put.error); return; }
    try {
      sendJson(res, 200, await gmailFor(ctx).completeFromUrl(put.data.url));
    } catch (error) {
      sendGmailError(res, toError(error));
    }
  }
}

export const GMAIL_ROUTES = [
  { method: 'GET', path: '/dashboard/gmail', endpoint: new GmailStatusEndpoint() },
  { method: 'PUT', path: '/dashboard/gmail/client', endpoint: new GmailClientSaveEndpoint() },
  { method: 'DELETE', path: '/dashboard/gmail/client', endpoint: new GmailClientDeleteEndpoint() },
  { method: 'DELETE', path: ACCOUNT_PATH, endpoint: new GmailAccountRevokeEndpoint() },
  { method: 'GET', path: '/dashboard/gmail/connect', endpoint: new GmailConnectEndpoint() },
  { method: 'GET', path: '/dashboard/gmail/connect/status', endpoint: new GmailConnectStatusEndpoint() },
  { method: 'GET', path: '/dashboard/gmail/callback', endpoint: new GmailCallbackEndpoint() },
  { method: 'POST', path: '/dashboard/gmail/callback-url', endpoint: new GmailCallbackUrlEndpoint() },
] satisfies readonly RouteDefinition[];
