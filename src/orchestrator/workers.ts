import { OrchestratorChildRequestSchema, type OrchestratorChildRequest, type OrchestratorWorkerStatus } from '@siftkit/contracts';

import type { SiftConfig } from '../config/types.ts';
import type { RepoAgentRunResult } from '../repo-agent/run-schemas.ts';
import type { SubmissionGate } from '../repo-search/engine/submission-gate.ts';
import type { RepoAgentSession } from '../status-server/repo-agent-sessions.ts';
import type { ChatProjection } from '../status-server/projection-maps.ts';
import { startRepoWorkerRun } from '../status-server/routes/repo-agent.ts';
import type { ServerContext } from '../status-server/server-types.ts';
import { requireOrchestratorWorkerPreset } from './plan.ts';

/**
 * Starts one reserved child through the ordinary worker lifecycle. It reviews its own risky actions on its
 * own model, and only what that review cannot approve parks at the boundary for the parent run. Code judges
 * every finish through `submission`, and the parent task already owns the repository.
 */
export function startOrchestratorChild(ctx: ServerContext, config: SiftConfig, input: OrchestratorChildRequest,
  submission: SubmissionGate, statusUpdates: boolean, projection: ChatProjection): RepoAgentSession {
  const request = OrchestratorChildRequestSchema.parse(input);
  const preset = requireOrchestratorWorkerPreset(config, { id: request.taskId, workerPresetId: request.workerPresetId });
  return startRepoWorkerRun(ctx, {
    projection,
    runId: request.childRunId,
    requestId: request.childRunId,
    taskKind: 'repo-agent',
    repositoryAccess: null,
    presetId: preset.id,
    reasoningEffortOverride: null,
    prompt: request.instruction,
    repoRoot: request.repoRoot,
    approvalMode: 'auto',
    approvalDelivery: 'boundary',
    webToolsEnabled: undefined,
    allowedTools: [...preset.allowedTools],
    modelQueueTimeout: 'none',
    submissionGate: submission,
    statusUpdates,
  }).session;
}

export type ChildOutcome = { workerStatus: OrchestratorWorkerStatus; output: string };

/** The terminal worker result as the parent records it; an unfinished result is a caller bug. */
export function toChildOutcome(result: RepoAgentRunResult): ChildOutcome {
  switch (result.status) {
    case 'completed':
      return { workerStatus: 'completed', output: result.output };
    case 'failed':
      return { workerStatus: 'failed', output: [result.error, result.output ?? ''].filter(Boolean).join('\n') };
    case 'aborted':
      return { workerStatus: 'aborted', output: '' };
    case 'approval_timeout':
      return { workerStatus: 'approval_timeout', output: `Approval for ${result.approval.command} timed out.` };
    case 'approval_required':
      throw new Error(`Child ${result.runId} is waiting for approval, not finished.`);
  }
}
