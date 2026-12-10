/**
 * The one spelling of the Settings card every Gmail refusal points the user at, so a card that moves is
 * chased in one place instead of four. It lives here because this is where the extension's user-facing
 * failure vocabulary already is.
 */
export const GMAIL_SETTINGS_PATH = 'Settings → Extensions → Gmail';

/**
 * Every Gmail failure — route, tool, and store alike — is one class carrying an HTTP status, so the
 * status server can reuse the existing `SkillError` boundary (`src/skills/skill-store.ts:23-30`).
 *
 * `412` answers "no OAuth client stored yet" and `424` answers a dependency that failed: a refresh
 * Google refused (`invalid_grant`), a sealed blob that will not unseal, or a save that cannot be
 * sealed. `410` is the timed-out consent flow.
 */
export class GmailError extends Error {
  readonly status: 400 | 404 | 409 | 410 | 412 | 424;

  constructor(status: 400 | 404 | 409 | 410 | 412 | 424, message: string) {
    super(message);
    this.status = status;
  }
}
