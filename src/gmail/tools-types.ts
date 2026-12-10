import type { GmailRequestBudget } from './client.ts';
import type { GmailCredentialSummary } from './credential-store.ts';

/**
 * The whole engine-facing surface of the Gmail extension. The planner, the tool definitions and the
 * repo-tool executor may ask exactly these six things and nothing more, which is why the engine
 * depends on this file instead of on `GmailService`: an implementation the engine can reach through
 * this interface is an implementation that can be tested without a mailbox.
 *
 * Nothing here imports the engine, and `GmailService` (`src/gmail/service.ts`) is its only
 * implementation. The summary type stays an alias over the credential store's own exported type so
 * the secret-free dashboard view has exactly one definition.
 */

/** `gmail_search`: Gmail's own query, one label, one mailbox (omitted means every connected one). */
export type GmailSearchArgs = {
  q?: string;
  label?: string;
  account?: string;
  max?: number;
};

/** `gmail_read`: one message id, from one mailbox; `full` asks for more of the body, never for bytes. */
export type GmailReadArgs = {
  id: string;
  account?: string;
  full?: boolean;
};

/** `gmail_labels`: one mailbox, or every connected one. */
export type GmailLabelsArgs = {
  account?: string;
};

/**
 * The per-run inputs the CALLER owns and passes into every call: one `Gmail.RequestsPerRun` budget
 * shared by all of a run's mail calls, and that run's cancellation. A service never creates a
 * budget, so a runaway loop stops at the budget instead of at an arbitrary call count.
 */
export type GmailToolContext = {
  budget: GmailRequestBudget;
  signal: AbortSignal | null;
};

export interface GmailTools {
  /** Whether mail tools may be offered at all: extension on, private mode off, a mailbox connected. */
  offersTools(): boolean;
  /** The connected addresses, for the dynamic tool descriptions that name them. */
  accounts(): string[];
  /** The store's secret-free summary — no client secret, refresh token or access token. */
  describe(): Promise<GmailCredentialSummary>;
  /** The final, wrapped, size-capped tool text: one `id · date · from · subject` row per hit, grouped per address. */
  search(options: GmailSearchArgs, context: GmailToolContext): Promise<string>;
  /**
   * The final, wrapped, size-capped tool text. A message id belongs to exactly one mailbox, so an
   * unnamed read asks the connected ones in order and stops at the first that holds the id.
   */
  read(options: GmailReadArgs, context: GmailToolContext): Promise<string>;
  /** The final, wrapped, size-capped tool text. */
  labels(options: GmailLabelsArgs, context: GmailToolContext): Promise<string>;
}
