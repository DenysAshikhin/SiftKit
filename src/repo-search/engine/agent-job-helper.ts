import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The committed job helper's project, and the exe agent commands run inside. */
export const AGENT_JOB_PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'native', 'agent-job');
export const AGENT_JOB_HELPER_PATH = path.join(AGENT_JOB_PROJECT, 'bin', 'siftkit-agent-job.exe');
