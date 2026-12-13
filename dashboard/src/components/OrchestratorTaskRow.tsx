import React from 'react';

import {
  attemptOutcomeLabel,
  deriveAttemptOutcome,
  isOrchestratorOpenTaskStatus,
  orchestratorCheckFailure,
  reviewForAttempt,
  type OrchestratorActivity,
  type OrchestratorAttempt,
  type OrchestratorChildActivity,
  type OrchestratorReviewRecord,
  type OrchestratorRunState,
  type OrchestratorTaskClaim,
  type OrchestratorTaskState,
} from '@siftkit/contracts';
import { runLogsHref } from '../lib/format.ts';
import { StatusUpdates } from './StatusUpdates.tsx';
import { attemptSummary, contextPercent, formatElapsed, nowDoing, taskTone, waitReason } from '../orchestrator-view.ts';

const VISIBLE_FINDINGS = 3;

/** The orchestrator's latest review of the task: its verdict, how many criteria held, and its first findings. */
function ReviewSummary({ review }: { review: OrchestratorReviewRecord }) {
  const met = review.criteria.filter((criterion) => criterion.met).length;
  const hidden = review.findings.length - VISIBLE_FINDINGS;
  return (
    <div className="orch-review">
      <p className={review.verdict === 'pass' ? 'ok' : 'bad'}>
        {`Review ${review.verdict === 'pass' ? 'passed' : 'failed'}: ${met} of ${review.criteria.length} criteria met`}
      </p>
      {review.findings.length === 0 ? null : (
        <ul className="orchestrator-findings">
          {review.findings.slice(0, VISIBLE_FINDINGS).map((finding) => (
            <li key={`${finding.path}:${finding.line}:${finding.issue}`}>{`${finding.path}:${finding.line} ${finding.issue}`}</li>
          ))}
          {hidden > 0 ? <li className="hint">+{hidden} more findings</li> : null}
        </ul>
      )}
    </div>
  );
}

function AgentCard({ child, claim, attempt, workerPresetId, writePaths, now }: {
  child: OrchestratorChildActivity;
  claim: OrchestratorTaskClaim | undefined;
  attempt: OrchestratorAttempt | undefined;
  workerPresetId: string | undefined;
  writePaths: readonly string[];
  now: number;
}) {
  const turnWidth = child.maxTurns === null ? 0 : Math.min(100, (child.turn / child.maxTurns) * 100);
  return (
    <div className="orch-agent" aria-label={`Agent ${child.childRunId}`}>
      <div className="orch-agent-head">
        <span>{workerPresetId ?? 'agent'} <b>{child.childRunId.slice(0, 8)}</b></span>
        <span>turn <b>{child.turn}</b>/{child.maxTurns ?? '?'}</span>
        {claim === undefined ? null : <span>ctx <b>{contextPercent(child, claim)}%</b></span>}
        {attempt === undefined ? null : <span>{formatElapsed(now - Date.parse(attempt.reservedAtUtc))}</span>}
        <a className="mini-btn" href={runLogsHref(child.childRunId)}>Transcript</a>
      </div>
      <div className="orch-turnbar"><i style={{ width: `${turnWidth}%` }} /></div>
      <StatusUpdates updates={child.updates} live />
      {child.tools.length === 0 ? <div className="hint orch-agent-idle">{child.waitingForModel ? 'Waiting for the model…' : 'No tool calls yet.'}</div> : (
        <details className="orch-agent-calls">
          <summary>Latest calls ({child.tools.length})</summary>
          <div className="orch-agent-tools">
            {child.tools.map((tool) => (
              <div key={tool.toolCallId} className={`tcall-summary orch-tool ${tool.status}`}>
                {tool.status === 'running' ? <span className="sp" /> : <span className={`dot ${tool.status === 'failed' ? 'bad' : 'ok'}`} />}
                <span className="orch-tool-kind">{tool.activityKind}</span>
                <span className="orch-tool-command">{tool.command}</span>
              </div>
            ))}
          </div>
        </details>
      )}
      <div className="orch-agent-foot">
        writes <code>{writePaths.join(' · ')}</code>
      </div>
    </div>
  );
}

function AttemptResult({ attempt, task, phase }: { attempt: OrchestratorAttempt; task: OrchestratorTaskState; phase: OrchestratorRunState['phase'] }) {
  const { result } = attempt;
  const outcome = deriveAttemptOutcome(attempt, task, phase);
  const review = reviewForAttempt(attempt, task);
  return (
    <div className="orch-attempt">
      <div className={outcome === 'successful' ? 'ok' : outcome === 'unknown' || outcome.startsWith('pending_') ? 'hint' : 'bad'}>
        {`${attempt.purpose === 'fix' ? 'Fix' : 'Implementation'} · Attempt ${attempt.attempt} · ${attemptOutcomeLabel(outcome)}`}
      </div>
      {result === null ? null : (
        <div className="orch-checks">
          <span>Submission: {result.outcome.replace(/_/gu, ' ')} · {result.submissions} {result.submissions === 1 ? 'submission' : 'submissions'}</span>
          <span>Worker {result.workerStatus} · {result.endReason ?? 'no end reason'} · {result.changedPaths.length} files changed</span>
          {result.endReason === 'execution_error' ? <div className="bad">{result.workerOutput || result.findings[0]}</div> : null}
          {result.checks.map((check, index) => {
            if (check.check.kind !== 'command') return null;
            const failure = orchestratorCheckFailure(check);
            return <div key={index} className={failure === null ? 'ok' : 'bad'}>{failure ?? `✓ ${check.check.command}`}</div>;
          })}
        </div>
      )}
      {review === null ? null : <ReviewSummary review={review} />}
    </div>
  );
}

export function OrchestratorTaskRow({ task, state, activity, now }: {
  task: OrchestratorTaskState;
  state: OrchestratorRunState;
  activity: OrchestratorActivity | null;
  now: number;
}) {
  const planned = state.plan?.tasks.find((candidate) => candidate.id === task.taskId);
  const child = activity?.children.find((candidate) => candidate.taskId === task.taskId) ?? null;
  const claim = activity?.schedule?.claims.find((candidate) => candidate.taskId === task.taskId);
  const historyAttempts = state.attempts.filter((attempt) => attempt.taskId === task.taskId
    && (attempt.result !== null || attempt.status === 'abandoned'));
  const taskReviewIsAttached = historyAttempts.some((attempt) => reviewForAttempt(attempt, task) !== null);
  const open = isOrchestratorOpenTaskStatus(task.status);
  // Opens when the task starts; after that the user's toggle wins, so settling never collapses the row.
  const [expanded, setExpanded] = React.useState(open);
  React.useEffect(() => {
    if (open) setExpanded(true);
  }, [open]);
  return (
    <li className={open ? 'orch-task open' : 'orch-task'}>
      <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary className="orch-task-summary">
          {open ? <span className="sp" /> : <span className={`dot ${taskTone(task.status)}`} />}
          <span className="orch-task-name">
            {planned?.title ?? task.taskId}
            {planned === undefined || planned.why === null ? null : <small>{planned.why}</small>}
          </span>
          <span className="orch-task-doing">{nowDoing(task, child) ?? waitReason(task, state, activity)}</span>
          <span className="orch-task-attempts">{attemptSummary(task.taskId, state.attempts)}</span>
          <span className={`bdg ${taskTone(task.status)}`}>{task.status}</span>
        </summary>
        {child !== null ? (
          <AgentCard child={child} claim={claim} now={now} workerPresetId={planned?.workerPresetId} writePaths={planned?.writePaths ?? []}
            attempt={state.attempts.find((attempt) => attempt.childRunId === child.childRunId)} />
        ) : null}
        {historyAttempts.length === 0 ? null : (
          <ol className="orch-attempt-history" aria-label="Attempt history">
            {historyAttempts.map((attempt) => (
              <li key={`${attempt.purpose}-${attempt.attempt}-${attempt.childRunId}`}>
                <AttemptResult attempt={attempt} task={task} phase={state.phase} />
              </li>
            ))}
          </ol>
        )}
        {task.review && !taskReviewIsAttached ? <ReviewSummary review={task.review} /> : null}
      </details>
    </li>
  );
}
