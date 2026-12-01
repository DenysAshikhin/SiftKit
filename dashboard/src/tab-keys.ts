export const TAB_KEYS = ['runs', 'metrics', 'benchmark', 'chat', 'assistant', 'skills', 'settings'] as const;
export type TabKey = (typeof TAB_KEYS)[number];
