import React from 'react';
import { MarkdownContent } from '../components/MarkdownContent.tsx';

import { RUN_LOG_TYPE_PRESETS, normalizeRunLogTypeFilter } from '../run-log-admin.ts';
import { statusTone } from '../components/StatusDot.tsx';
import { FilterChips, type FilterChipItem } from '../components/FilterChips.tsx';
import {
  extractRunFinalOutput,
  formatDate,
  formatDurationHms,
  formatRunEventPayload,
  formatShortTime,
  isRecord,
  readStringField,
  normalizeFinalOutputText,
  plural,
  runGroupLabel,
} from '../lib/format.ts';
import type { RepoSearchChatStep } from '../lib/chat-steps.ts';
import { ENGINE_EVENT_KIND_LABELS, type EngineEventGroup } from '../lib/engine-events.ts';
import { attemptOutcomeLabel, PromptCacheBreakSchema } from '@siftkit/contracts';
import { summarizePromptCacheBreak } from '../../../src/repo-search/engine/prompt-cache-watch.ts';
import type { RunDetailResponse, RunGroupFilter, RunRecord } from '../types.ts';

type RunGroupKey = Exclude<RunGroupFilter, ''>;

function runOutcomeLabel(run: RunRecord): string {
  if (run.attemptOutcome !== null && run.attemptOutcome !== undefined) {
    return attemptOutcomeLabel(run.attemptOutcome);
  }
  return run.status === 'completed' ? 'Completed' : run.status;
}

function runTone(run: RunRecord) {
  const outcome = run.attemptOutcome;
  if (!outcome) return statusTone(run.status);
  if (outcome === 'successful') return 'ok';
  return outcome === 'unknown' || outcome.startsWith('pending_') ? 'run' : 'bad';
}

const RUN_GROUP_KEYS = ['summary', 'repo_search', 'planner', 'chat', 'other'] as const satisfies readonly RunGroupKey[];
const STATUS_CHIPS = [
  { value: 'completed', label: 'Done' },
  { value: 'failed', label: 'Failed' },
  { value: 'running', label: 'Running' },
] as const;

export type RunsTabProps = {
  search: string;
  statusFilter: string;
  kindFilter: RunGroupFilter;
  runsLoading: boolean;
  runsError: string | null;
  groupedRuns: Record<RunGroupKey, RunRecord[]>;
  selectedRunId: string;
  selectedRunDetail: RunDetailResponse | null;
  isRepoSearchRunSelected: boolean;
  repoSearchSimpleFlow: boolean;
  repoSearchChatSteps: RepoSearchChatStep[];
  onChangeSearch(value: string): void;
  onOpenRunDeleteModal(): void;
  onChangeStatusFilter(value: string): void;
  onToggleKindFilter(value: RunGroupFilter): void;
  onSelectRun(runId: string): void;
  onChangeRepoSearchSimpleFlow(next: boolean): void;
  engineGroups: EngineEventGroup[];
  engineOnly: boolean;
  selectedEngineGroupKey: string;
  onToggleEngineOnly(): void;
  onSelectEngineGroup(key: string): void;
};

export function RunsTab({
  search,
  statusFilter,
  kindFilter,
  runsLoading,
  runsError,
  groupedRuns,
  selectedRunId,
  selectedRunDetail,
  isRepoSearchRunSelected,
  repoSearchSimpleFlow,
  repoSearchChatSteps,
  onChangeSearch,
  onChangeStatusFilter,
  onToggleKindFilter,
  onSelectRun,
  onChangeRepoSearchSimpleFlow,
  engineGroups,
  engineOnly,
  selectedEngineGroupKey,
  onToggleEngineOnly,
  onSelectEngineGroup,
}: RunsTabProps) {
  const selectedEngineGroup = engineGroups.find((group) => group.key === selectedEngineGroupKey) ?? null;
  const failure = selectedRunDetail?.events.find((event) => event.kind === 'failed_request')?.payload;
  const error = isRecord(failure) ? readStringField(failure, 'error') : null;
  const chipItems: FilterChipItem[] = [
    ...RUN_LOG_TYPE_PRESETS.map((preset) => ({
      value: `kind:${preset.value}`,
      label: preset.label,
      active: kindFilter === preset.value,
    })),
    { value: 'engine', label: 'Engine', active: engineOnly },
    ...STATUS_CHIPS.map((chip) => ({
      value: `status:${chip.value}`,
      label: chip.label,
      active: statusFilter === chip.value,
    })),
  ];

  function onToggleChip(value: string): void {
    if (value === 'engine') {
      onToggleEngineOnly();
      return;
    }
    if (value.startsWith('kind:')) {
      onToggleKindFilter(normalizeRunLogTypeFilter(value.slice('kind:'.length)));
      return;
    }
    const nextStatus = value.slice('status:'.length);
    onChangeStatusFilter(statusFilter === nextStatus ? '' : nextStatus);
  }

  return (
    <>
      <div className="list-pane">
        <div className="list-tools">
          <label className="search">
            ⌕
            <input placeholder="Search runs…" value={search} onChange={(event) => onChangeSearch(event.target.value)} />
          </label>
          <FilterChips items={chipItems} onToggle={onToggleChip} />
        </div>
        <div className="runs">
          {runsLoading && <p className="hint">Loading runs…</p>}
          {runsError && <p className="error">{runsError}</p>}
          {engineGroups.length > 0 && (
            <>
              <div className="rgroup">Engine (exl3) · {engineGroups.length}</div>
              {engineGroups.map((group) => (
                <div
                  key={group.key}
                  className={selectedEngineGroupKey === group.key ? 'run sel' : 'run'}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectEngineGroup(group.key)}
                >
                  <span className="t">{group.summary}</span>
                  <span className="m">
                    {ENGINE_EVENT_KIND_LABELS[group.kind]} · ×{group.events.length} · {formatShortTime(group.events[0]?.occurredAtUtc ?? null)}
                  </span>
                </div>
              ))}
            </>
          )}
          {!engineOnly && RUN_GROUP_KEYS.map((group) => {
            const items = groupedRuns[group];
            if (items.length === 0) {
              return null;
            }
            return (
              <React.Fragment key={group}>
                <div className="rgroup">{runGroupLabel(group)} · {items.length}</div>
                {items.map((run) => (
                  <div
                    key={run.id}
                    className={selectedRunId === run.id ? 'run sel' : 'run'}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectRun(run.id)}
                  >
                    <span className="t">{run.title}</span>
                    <span className="m">
                      <span className={`dot ${runTone(run)}`} title={run.status} />{runOutcomeLabel(run)} · {formatDurationHms(run.durationMs)} · {formatShortTime(run.startedAtUtc)}
                      {run.promptCacheBreakCount > 0 ? <span className="cache-break-badge"> · ⚠ cache ×{run.promptCacheBreakCount}</span> : null}
                    </span>
                  </div>
                ))}
              </React.Fragment>
            );
          })}
        </div>
      </div>
      <div className="detail">
        {selectedEngineGroup ? (
          <>
            <h2>{selectedEngineGroup.summary}</h2>
            <div className="meta-line">
              <span>{ENGINE_EVENT_KIND_LABELS[selectedEngineGroup.kind]}</span>
              <span>×{selectedEngineGroup.events.length}</span>
              <span>latest {formatShortTime(selectedEngineGroup.events[0]?.occurredAtUtc ?? null)}</span>
              <span>first {formatShortTime(selectedEngineGroup.events.at(-1)?.occurredAtUtc ?? null)}</span>
            </div>
            {selectedEngineGroup.events[0]?.runId ? (
              <button type="button" className="chip" onClick={() => onSelectRun(selectedEngineGroup.events[0]?.runId ?? '')}>
                Open run {selectedEngineGroup.events[0]?.runId}
              </button>
            ) : null}
            <div className="card">
              <header><b>Latest</b><span>{formatDate(selectedEngineGroup.events[0]?.occurredAtUtc ?? null)}</span></header>
              <pre className="mono engine-event-detail">{selectedEngineGroup.events[0]?.detail ?? ''}</pre>
            </div>
            <div className="card">
              <header><b>Occurrences</b></header>
              <ul className="cbody">{selectedEngineGroup.events.map((event) => <li key={event.id}>{formatDate(event.occurredAtUtc)}</li>)}</ul>
            </div>
          </>
        ) : selectedRunDetail ? (
          <>
            <h2>{selectedRunDetail.run.title}</h2>
            <div className="meta-line">
              <span>{selectedRunDetail.run.id}</span>
              <span>{selectedRunDetail.run.kind}</span>
              <span>{runOutcomeLabel(selectedRunDetail.run)}</span>
              {selectedRunDetail.run.attemptOutcome ? <span>Execution {selectedRunDetail.run.status}</span> : null}
              <span>started {formatShortTime(selectedRunDetail.run.startedAtUtc)}</span>
              <span>{formatDurationHms(selectedRunDetail.run.durationMs)}</span>
            </div>
            {error ? <div className="err-banner" role="alert">{error}</div> : null}
            {(() => {
              const breaks = selectedRunDetail.events
                .filter((event) => event.kind === 'prompt_cache_break')
                .flatMap((event) => { const parsed = PromptCacheBreakSchema.safeParse(event.payload); return parsed.success ? [parsed.data] : []; });
              if (breaks.length === 0) return null;
              return (
                <div className="card cache-break-warning">
                  <header><b>⚠ Prompt cache broke on {plural(breaks.length, 'turn')}</b></header>
                  <ul className="cbody">{breaks.map((cacheBreak) => <li key={cacheBreak.turn}>{summarizePromptCacheBreak(cacheBreak)}</li>)}</ul>
                </div>
              );
            })()}
            {(() => {
              const finalOutput = extractRunFinalOutput(selectedRunDetail);
              if (!finalOutput) {
                return null;
              }
              return (
                <div className="card final">
                  <header><b>Final Output</b></header>
                  <div className="cbody markdown-body">
                    <MarkdownContent content={normalizeFinalOutputText(finalOutput)} />
                  </div>
                </div>
              );
            })()}
            {isRepoSearchRunSelected ? (
              <div className="run-view-toggle-row">
                <button
                  type="button"
                  className={repoSearchSimpleFlow ? 'chip on' : 'chip'}
                  onClick={() => onChangeRepoSearchSimpleFlow(true)}
                >
                  Simplified Flow
                </button>
                <button
                  type="button"
                  className={!repoSearchSimpleFlow ? 'chip on' : 'chip'}
                  onClick={() => onChangeRepoSearchSimpleFlow(false)}
                >
                  Raw Events
                </button>
              </div>
            ) : null}
            {isRepoSearchRunSelected && repoSearchSimpleFlow ? (
              repoSearchChatSteps.length > 0 ? (
                repoSearchChatSteps.map((step, index) => (
                  <div key={step.id} className="card">
                    <header><b>Step {index + 1}</b><span>{step.contextUsed || '-'}</span></header>
                    <div className="cbody simple-flow-body">
                      {step.prompt ? (
                        <section className="simple-flow-section">
                          <h4>Prompt</h4>
                          <pre className="mono">{step.prompt}</pre>
                        </section>
                      ) : null}
                      <section className="simple-flow-section">
                        <h4>Command</h4>
                        <pre className="mono simple-flow-command">{step.command}</pre>
                      </section>
                      <section className="simple-flow-section">
                        <h4>Output</h4>
                        <pre className="mono">{step.output}</pre>
                      </section>
                    </div>
                  </div>
                ))
              ) : (
                <p className="hint">No simplified steps found. Switch to Raw Events for full transcript details.</p>
              )
            ) : (
              selectedRunDetail.events.map((event, index) => (
                <div key={`${event.kind}-${index}`} className="card">
                  <header><b>{event.kind}</b><span>{event.at ? formatDate(event.at) : ''}</span></header>
                  <div className="cbody markdown-body">
                    <MarkdownContent content={formatRunEventPayload(event)} />
                  </div>
                </div>
              ))
            )}
          </>
        ) : (
          <p className="hint">Select a run to inspect details.</p>
        )}
      </div>
    </>
  );
}
