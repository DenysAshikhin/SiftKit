/** Every run gets the same wall-clock allowance, whether it returns a job or a result. */
export const DEFAULT_RUN_TIMEOUT_MS = 1_800_000;
export const MAX_RUN_TIMEOUT_MS = 3_600_000;
/** How long one `job` wait may hold the run. */
export const DEFAULT_JOB_WAIT_MS = 120_000;
export const MAX_JOB_WAIT_MS = 600_000;
