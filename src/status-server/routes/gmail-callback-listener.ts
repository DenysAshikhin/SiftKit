import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { GMAIL_SETTINGS_PATH, GmailError } from '../../gmail/errors.ts';
import type { GmailService } from '../../gmail/service.ts';
import { toError } from '../../lib/errors.ts';
import { sendJson } from '../http-utils.ts';

/**
 * The one-shot `Gmail.CallbackPort` consent listener.
 *
 * `Gmail.CallbackUrl` points a consent at the dashboard callback route of this server;
 * `Gmail.CallbackPort` points it at a bare loopback origin on one fixed port instead, which is what a
 * Google "Desktop app" OAuth client accepts when nothing else is registered. This module is where
 * that port is bound, and the only place the Gmail extension serves HTTP: the connect route asks for a
 * bind before it hands out a consent URL, an arrival is answered by the shared callback logic
 * (`sendGmailConsentArrival` in `./gmail.ts`), and the port is let go of the moment that one arrival has
 * been answered — a refusal is an arrival too.
 *
 * One listener per Gmail service, because one pending consent is already the flow's rule, so a connect
 * replaces the listener a previous connect left standing rather than colliding with it on its own port.
 * The listener is keyed by the process-wide service rather than a route's per-request view, since an
 * arrival lands long after the request that started the consent is gone. No timer is held: the port is
 * released by the arrival itself or by the status server's close.
 */

/** The address a Google desktop OAuth client accepts a loopback redirect on — IPv4, not `localhost`'s `::1`. */
const LOOPBACK_HOST = '127.0.0.1';

/**
 * How an arrival is answered: the close-this-tab page for a browser, the JSON refusal the card would
 * have shown. The connect route hands in the dashboard callback's own answerer, so the two can never
 * drift apart, and no code below ever sees a token, a code or a `state`.
 */
export type GmailConsentArrival = (
  gmail: GmailService,
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>;

/** The live listener of each Gmail service; nothing is retained once it has been served or released. */
const liveListeners = new WeakMap<GmailService, Server>();

/**
 * Binds one loopback server, with the bind's own error reported and every later error — a browser that
 * hangs up mid-arrival — swallowed, because nothing a throwaway socket does may reach the status server.
 */
function listenOnLoopback(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onListenFailure = (error: Error): void => {
      reject(error);
    };
    server.once('error', onListenFailure);
    server.listen(port, LOOPBACK_HOST, () => {
      server.removeListener('error', onListenFailure);
      server.on('error', () => {});
      resolve();
    });
  });
}

/**
 * Lets go of one listener, and only while it is still the live one: a listener that has been replaced or
 * has served its arrival is nobody else's to close.
 */
function closeListener(gmail: GmailService, listener: Server): void {
  if (liveListeners.get(gmail) !== listener) return;
  liveListeners.delete(gmail);
  listener.close();
  listener.closeIdleConnections();
}

/** The arrival this listener exists for: answer it once, then release the port it was served on. */
async function serveArrival(
  gmail: GmailService,
  listener: Server,
  answer: GmailConsentArrival,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const release = (): void => {
    closeListener(gmail, listener);
  };
  res.once('finish', release);
  res.once('close', release);
  try {
    await answer(gmail, req, res);
  } catch (error) {
    // Every `GmailError` is answered by `answer`; what reaches here is a failure no card can act on, and
    // this listener is the only thing the browser is talking to. Fixed words reach the browser, so a
    // failure message can never carry consent material out of it.
    process.stderr.write(`[siftKitStatus] Gmail consent listener failed: ${toError(error).message}\n`);
    if (!res.headersSent) {
      sendJson(res, 500, {
        error: `The Gmail consent could not be completed; start it again from ${GMAIL_SETTINGS_PATH}.`,
      });
    }
    release();
  }
}

/**
 * Binds `port` on the IPv4 loopback for one consent arrival, replacing the listener this service had. A
 * port another program holds is a 409 naming the setting and the card that fixes it, raised before any
 * consent has started — so nothing is ever left waiting for an address this process cannot listen on.
 */
export async function bindGmailCallbackListener(input: {
  /** The process-wide Gmail service the arrival completes, never a route's per-request view. */
  readonly gmail: GmailService;
  readonly port: number;
  readonly answer: GmailConsentArrival;
}): Promise<void> {
  releaseGmailCallbackListener(input.gmail);
  const listener = createServer();
  listener.on('request', (req, res) => {
    void serveArrival(input.gmail, listener, input.answer, req, res);
  });
  try {
    await listenOnLoopback(listener, input.port);
  } catch {
    throw new GmailError(409,
      `Gmail.CallbackPort port ${String(input.port)} is held by another program, so the consent has nowhere to come back to. `
      + `Free that port or choose another one in ${GMAIL_SETTINGS_PATH}.`);
  }
  liveListeners.set(input.gmail, listener);
}

/** Lets go of the listener this service has live, if it still has one. Idempotent, and never throws. */
export function releaseGmailCallbackListener(gmail: GmailService): void {
  const listener = liveListeners.get(gmail);
  if (listener !== undefined) {
    closeListener(gmail, listener);
  }
}
