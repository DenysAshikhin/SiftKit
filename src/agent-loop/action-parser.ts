import type { NormalizedInferenceChatResponse } from '../llm-protocol/types.ts';
import { NativePlannerResponseError, parseNativePlannerActions } from '../planner-protocol/native-actions.ts';
import type { PlannerToolDefinition } from '../planner-protocol/json-schema.ts';
import type { AgentLoopAction } from './types.ts';

type SummaryPlannerParseOptions = {
  toolDefinitions: readonly PlannerToolDefinition[];
};

export class AgentLoopActionParser {
  parseRepoSearchActions(
    response: NormalizedInferenceChatResponse,
    toolDefinitions: readonly PlannerToolDefinition[],
  ): AgentLoopAction[] {
    const hasNativeFinish = toolDefinitions.some((definition) => definition.kind === 'finish');
    const actions = parseNativePlannerActions(response, {
      toolDefinitions,
      contentWithoutTools: hasNativeFinish ? 'invalid' : 'finish',
    });
    if (hasNativeFinish && actions.length > 1 && actions.some((action) => action.kind === 'finish')) {
      throw new NativePlannerResponseError('Native finish must be the only tool call.');
    }
    return actions;
  }

  parseSummaryPlannerActions(
    response: NormalizedInferenceChatResponse,
    options: SummaryPlannerParseOptions,
  ): AgentLoopAction[] {
    return parseNativePlannerActions(response, {
      toolDefinitions: options.toolDefinitions,
      contentWithoutTools: 'invalid',
    });
  }
}
