/**
 * Bounds for the `run` tool's timeout, in milliseconds. Both the tool schema shown to models
 * and the argument validation read these, so the advertised limits cannot drift from the
 * enforced ones.
 *
 * The unit lives in every name because it used to not: the argument was `timeout` in seconds,
 * a model passed the millisecond value `120000`, and the run was scheduled to be killed 33
 * hours later. Milliseconds also make the remaining failure mode benign — a seconds value like
 * `120` expires almost immediately and is visible on the next turn, where the reverse mistake
 * hangs silently for a day.
 */
export const DEFAULT_RUN_TIMEOUT_MS = 120_000;
export const MAX_RUN_TIMEOUT_MS = 600_000;
/** The same bounds for a run started with `background: true`. */
export const DEFAULT_BACKGROUND_TIMEOUT_MS = 1_800_000;
export const MAX_BACKGROUND_TIMEOUT_MS = 3_600_000;
/** How long one `job` wait may hold the run. */
export const DEFAULT_JOB_WAIT_MS = 120_000;
export const MAX_JOB_WAIT_MS = 600_000;
