export type CommandArg = [key: string, value: string | readonly string[] | number | boolean | undefined];

/** Stable command text for transcript replay, progress and duplicate detection. */
export function formatToolCommand(toolName: string, args: readonly CommandArg[]): string {
  const parts = [toolName];
  for (const [key, value] of args) {
    if (value !== undefined) parts.push(`${key}=${JSON.stringify(value)}`);
  }
  return parts.join(' ');
}
