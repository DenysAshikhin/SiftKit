import type { WebSearchConfig } from '../config/types.ts';

export type WebToolPolicy = {
  webSearch: boolean;
};

export function resolveWebToolPolicy(
  config: WebSearchConfig,
  explicitEnabled: boolean | undefined,
): WebToolPolicy {
  return { webSearch: explicitEnabled ?? config.EnabledDefault };
}

export function applyWebToolPolicy(toolNames: readonly string[], policy: WebToolPolicy): string[] {
  return toolNames.filter((toolName) => {
    return toolName !== 'web_search' || policy.webSearch;
  });
}
