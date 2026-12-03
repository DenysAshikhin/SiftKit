import {
  getConfigPath,
  getConfiguredReasoning,
  type SiftConfig,
} from '../config/index.ts';
import type {
  PresetListItem,
  PresetListResult,
  PresetRunRequest,
  PresetRunResult,
} from '../command-output/types.ts';
import {
  normalizeOperationModeAllowedTools,
  resolvePresetAllowedTools,
  type PresetToolName,
  type PresetKind,
  type SiftPreset,
} from '../presets.ts';
import { PresetCatalog } from '../preset-catalog.ts';
import type { RepoSearchExecutionResult } from '../repo-search/types.ts';
import type { RepoSearchProgressEvent } from './dashboard-runs.ts';
import type { ChatSession } from '../state/chat-sessions.ts';
import type { SummaryPolicyProfile } from '../summary/types.ts';
import {
  SUMMARY_PLANNER_TOOL_NAMES,
  type SummaryPlannerToolName as PlannerToolName,
} from '../planner-protocol/summary-tools.ts';
import type { SummaryProgressEvent } from '../summary/progress-reporter.ts';
import type { ProgressWriter } from '../lib/progress-writer.ts';
import {
  buildChatSystemContent,
  buildPlanMarkdownFromRepoSearch,
  buildPlanRequestPrompt,
  buildRepoSearchMarkdown,
} from './chat.ts';
import { readConfig } from './config-store.ts';
import type { StatusEngineService } from './engine-service.ts';
import { normalizeRepoSearchResult } from './repo-search-scorecard-types.ts';
import type { ModelRequestContext } from './model-request-context.ts';

type PresetRunOptions = {
  statusBackendUrl: string;
  /** The admitted snapshot: the run executes on its config and model preset. */
  model: ModelRequestContext;
  summaryProgressWriter?: ProgressWriter<SummaryProgressEvent>;
  repoSearchProgressWriter?: ProgressWriter<RepoSearchProgressEvent>;
  abortSignal?: AbortSignal;
};

type ServerPresetConfig = SiftConfig;

const SUMMARY_PLANNER_TOOL_NAME_SET: ReadonlySet<string> = new Set(SUMMARY_PLANNER_TOOL_NAMES);

function isSummaryPlannerTool(toolName: PresetToolName): toolName is PlannerToolName {
  return SUMMARY_PLANNER_TOOL_NAME_SET.has(toolName);
}

function readPresetConfig(): ServerPresetConfig {
  return readConfig(getConfigPath());
}

function getCliPresets(): SiftPreset[] {
  const config = readPresetConfig();
  return PresetCatalog.fromPresets(config.Presets).forSurface('cli');
}

type RunnablePresetKind = Exclude<PresetKind, 'orchestrator'>;

/** A cli preset that runs as one locked request; orchestrators run through their parent lifecycle. */
export function requireRunnableCliPreset(config: SiftConfig, presetId: string): SiftPreset & { presetKind: RunnablePresetKind } {
  const preset = PresetCatalog.fromPresets(config.Presets).requireById(presetId);
  if (!preset.surfaces.includes('cli')) {
    throw new Error(`Preset '${presetId}' was not found.`);
  }
  if (preset.presetKind === 'orchestrator') {
    throw new Error('Orchestrator presets do not run as a single request; start it with POST /orchestrator or `siftkit orchestrator`.');
  }
  return { ...preset, presetKind: preset.presetKind };
}

function normalizePresetPolicyProfile(value: string | null | undefined): SummaryPolicyProfile {
  return (
    value === 'general'
    || value === 'pass-fail'
    || value === 'unique-errors'
    || value === 'buried-critical'
    || value === 'json-extraction'
    || value === 'diff-summary'
    || value === 'risky-operation'
  ) ? value : 'general';
}

function getPresetPrompt(request: PresetRunRequest): string {
  return String(request.prompt || request.question || '').trim();
}

function getRepoRoot(request: PresetRunRequest): string {
  return String(request.repoRoot || process.cwd()).trim() || process.cwd();
}

/** Which runner branch a preset kind dispatches to; `plan` and `repo-search` share the repo-search runner. */
export function selectPresetRunKind(presetKind: RunnablePresetKind): 'summary' | 'chat' | 'repo-search' {
  if (presetKind === 'summary') {
    return 'summary';
  }
  if (presetKind === 'chat') {
    return 'chat';
  }
  return 'repo-search';
}

function getFinalOutput(result: RepoSearchExecutionResult): string {
  const repoSearchResult = normalizeRepoSearchResult(result);
  const finalOutput = repoSearchResult.scorecard.tasks
    .map((task) => task.finalOutput.trim())
    .find((value) => value.length > 0);
  return finalOutput || '';
}

export class StatusPresetRunner {
  private readonly engineService: StatusEngineService;

  constructor(engineService: StatusEngineService) {
    this.engineService = engineService;
  }

  listPresets(): PresetListResult {
    const presets = getCliPresets();
    const items: PresetListItem[] = presets.map((preset) => ({
      id: preset.id,
      presetKind: preset.presetKind,
      operationMode: preset.operationMode,
      deletable: preset.deletable,
      label: preset.label,
    }));
    return { presets: items };
  }

  async run(request: PresetRunRequest, options: PresetRunOptions): Promise<PresetRunResult> {
    const { config } = options.model;
    const preset = requireRunnableCliPreset(config, request.presetId);
    const effectiveAllowedTools = resolvePresetAllowedTools(
      preset,
      normalizeOperationModeAllowedTools(config.OperationModeAllowedTools),
    );

    const runKind = selectPresetRunKind(preset.presetKind);
    if (runKind === 'summary') {
      return this.runSummaryPreset(request, config, preset, effectiveAllowedTools, options);
    }
    if (runKind === 'chat') {
      return this.runChatPreset(request, config, preset, options);
    }
    return this.runRepoSearchPreset(request, config, preset, effectiveAllowedTools, options);
  }

  private async runSummaryPreset(
    request: PresetRunRequest,
    config: ServerPresetConfig,
    preset: SiftPreset,
    effectiveAllowedTools: PresetToolName[],
    options: PresetRunOptions,
  ): Promise<PresetRunResult> {
    const question = String(request.question || request.prompt || '').trim();
    if (!question) {
      throw new Error('A question is required.');
    }
    const inputText = typeof request.inputText === 'string' ? request.inputText : '';
    if (!inputText.trim()) {
      throw new Error('stdin, --text or --file required');
    }
    const result = await this.engineService.summarize({
      repoRoot: getRepoRoot(request),
      presetId: preset.id,
      question,
      inputText,
      images: [],
      format: request.format === 'json' ? 'json' : 'text',
      policyProfile: normalizePresetPolicyProfile(request.profile),
      provider: request.provider,
      allowedPlannerTools: effectiveAllowedTools.filter(isSummaryPlannerTool),
      sourceKind: request.sourceKind === 'command-output' ? 'command-output' : 'standalone',
      commandExitCode: Number.isFinite(Number(request.commandExitCode)) ? Number(request.commandExitCode) : undefined,
      statusBackendUrl: options.statusBackendUrl,
      config,
      progressWriter: options.summaryProgressWriter,
      abortSignal: options.abortSignal,
    });
    return { outputText: result.Summary };
  }

  private async runChatPreset(
    request: PresetRunRequest,
    config: ServerPresetConfig,
    preset: SiftPreset,
    options: PresetRunOptions,
  ): Promise<PresetRunResult> {
    const prompt = getPresetPrompt(request);
    if (!prompt) {
      throw new Error('A prompt is required.');
    }
    const now = new Date().toISOString();
    const { modelPreset } = options.model;
    const thinkingEnabled = getConfiguredReasoning(config) !== 'off';
    const session: ChatSession = {
      id: 'cli-ephemeral',
      title: preset.label,
      modelPresetId: modelPreset.id,
      modelPresetOverrideId: null,
      reasoningEffortOverride: null,
      modelPreset,
      thinkingEnabled,
      presetId: preset.id,
      mode: 'chat',
      planRepoRoot: getRepoRoot(request),
      orchestratorRunId: null,
      createdAtUtc: now,
      updatedAtUtc: now,
      messages: [],
    };
    const result = await this.engineService.executeRepoSearch({
      presetId: preset.id,
      taskKind: 'chat',
      prompt,
      repoRoot: getRepoRoot(request),
      config,
      statusBackendUrl: options.statusBackendUrl,
      systemPrompt: buildChatSystemContent(config, session),
      history: [],
      thinkingEnabled,
      allowedTools: [],
      progressWriter: options.repoSearchProgressWriter,
      abortSignal: options.abortSignal,
    });
    return { outputText: getFinalOutput(result) };
  }

  private async runRepoSearchPreset(
    request: PresetRunRequest,
    config: ServerPresetConfig,
    preset: SiftPreset,
    effectiveAllowedTools: PresetToolName[],
    options: PresetRunOptions,
  ): Promise<PresetRunResult> {
    const prompt = getPresetPrompt(request);
    if (!prompt) {
      throw new Error('A prompt is required.');
    }
    const repoRoot = getRepoRoot(request);
    const result = await this.engineService.executeRepoSearch({
      presetId: preset.id,
      taskKind: preset.presetKind === 'plan' ? 'plan' : 'repo-search',
      prompt: preset.presetKind === 'plan' ? buildPlanRequestPrompt(prompt) : prompt,
      repoRoot,
      config,
      statusBackendUrl: options.statusBackendUrl,
      maxTurns: Number.isFinite(Number(request.maxTurns)) && Number(request.maxTurns) > 0
        ? Number(request.maxTurns)
        : preset.maxTurns ?? undefined,
      logFile: request.logFile,
      allowedTools: effectiveAllowedTools,
      progressWriter: options.repoSearchProgressWriter,
      abortSignal: options.abortSignal,
    });
    const outputText = preset.presetKind === 'plan'
      ? buildPlanMarkdownFromRepoSearch(prompt, repoRoot, result)
      : buildRepoSearchMarkdown(prompt, repoRoot, result);
    return { outputText };
  }
}
