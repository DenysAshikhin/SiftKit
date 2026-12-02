import type { MutableJsonObject, OptionalJsonValue } from '../lib/json-types.ts';
import type { InferenceToolCall } from './types.ts';
import { INTERACTIVE_REPO_TOOL_NAMES, WEB_CHAT_TOOL_NAMES } from '../planner-protocol/repo-search.ts';

const TOOL_CALL_OPEN_TAG = '<tool_call>';
type CodeRegion = { start: number; end: number };

/** Completed markdown code regions; an unclosed region ends the scan without counting. */
function scanMarkdownCode(text: string): CodeRegion[] {
  const regions: CodeRegion[] = [];
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf('`', index);
    if (start < 0) break;
    if (text.startsWith('```', start)) {
      const close = text.indexOf('```', start + 3);
      if (close < 0) return regions;
      const end = close + 3;
      regions.push({ start, end });
      index = end;
      continue;
    }
    const close = text.indexOf('`', start + 1);
    const newline = text.indexOf('\n', start + 1);
    if (close < 0 || (newline >= 0 && newline < close)) {
      if (newline < 0) return regions;
      index = newline + 1;
      continue;
    }
    const end = close + 1;
    regions.push({ start, end });
    index = end;
  }
  return regions;
}

function isInsideCodeRegion(regions: readonly CodeRegion[], index: number): boolean {
  return regions.some((region) => index >= region.start && index < region.end);
}

/** Markup Tabby could not parse into a tool call; quoted examples in code don't count. */
export function containsToolCallMarkup(text: string): boolean {
  const regions = scanMarkdownCode(text);
  for (let index = text.indexOf(TOOL_CALL_OPEN_TAG); index !== -1; index = text.indexOf(TOOL_CALL_OPEN_TAG, index + 1)) {
    if (!isInsideCodeRegion(regions, index)) return true;
  }
  return false;
}

type RawFunctionCall = {
  name?: OptionalJsonValue;
  arguments?: OptionalJsonValue;
};

type RawToolCall = {
  id?: OptionalJsonValue;
  type?: OptionalJsonValue;
  function?: RawFunctionCall;
};

type RawChoice = {
  message?: {
    tool_calls?: RawToolCall[] | null;
    function_call?: RawFunctionCall;
  };
  tool_calls?: RawToolCall[] | null;
};

export type ReplayToolCallInput = {
  id: string;
  command: string;
};

type ParsedReplayCommand = {
  toolName: string;
  args: MutableJsonObject;
};

/**
 * Persisted tool commands replay as the tool call that produced them. Native tools persist the
 * synthetic `<tool> key=<json>` form built by buildRepoToolRequestedCommand.
 */
const REPLAY_NATIVE_TOOL_NAMES = new Set<string>([...INTERACTIVE_REPO_TOOL_NAMES, ...WEB_CHAT_TOOL_NAMES]);
const REPLAY_ARGUMENT_PATTERN = /([A-Za-z][A-Za-z0-9_]*)=("(?:\\.|[^"\\])*"|true|false|-?\d+(?:\.\d+)?)/gu;

export class InferenceToolCallParser {
  parseFromChoice(choice: RawChoice): InferenceToolCall[] {
    const calls: InferenceToolCall[] = [];
    for (const raw of choice.message?.tool_calls || []) {
      const parsed = this.parseToolCall(raw);
      if (parsed) calls.push(parsed);
    }
    for (const raw of choice.tool_calls || []) {
      const parsed = this.parseToolCall(raw);
      if (parsed) calls.push(parsed);
    }
    const legacy = this.parseLegacyFunctionCall(choice.message?.function_call);
    if (legacy) calls.push(legacy);
    return calls;
  }

  parseToolCall(raw: RawToolCall): InferenceToolCall | null {
    const name = typeof raw.function?.name === 'string' ? raw.function.name.trim() : '';
    if (!name) return null;
    return {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id : `call_${name}`,
      type: 'function',
      function: {
        name,
        arguments: typeof raw.function?.arguments === 'string' ? raw.function.arguments : '{}',
      },
    };
  }

  private parseLegacyFunctionCall(raw: RawFunctionCall | undefined): InferenceToolCall | null {
    const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
    if (!name) return null;
    return {
      id: `call_${name}`,
      type: 'function',
      function: {
        name,
        arguments: typeof raw?.arguments === 'string' ? raw.arguments : '{}',
      },
    };
  }
}

export function buildReplayToolCall(input: ReplayToolCallInput): InferenceToolCall {
  const parsed = parseReplayCommand(input.command);
  if (!parsed) {
    throw new Error(`Cannot replay unknown persisted tool command: ${input.command.trim()}`);
  }
  return {
    id: input.id,
    type: 'function',
    function: {
      name: parsed.toolName,
      arguments: JSON.stringify(parsed.args),
    },
  };
}

function parseReplayCommand(command: string): ParsedReplayCommand | null {
  const text = command.trim();
  const toolName = getFirstCommandToken(text);
  if (!REPLAY_NATIVE_TOOL_NAMES.has(toolName)) {
    return null;
  }
  const args = parseNativeReplayArguments(text.slice(toolName.length));
  return args ? { toolName, args } : null;
}

function parseNativeReplayArguments(argumentText: string): MutableJsonObject | null {
  const args: MutableJsonObject = {};
  let matched = false;
  for (const match of argumentText.matchAll(REPLAY_ARGUMENT_PATTERN)) {
    try {
      args[match[1]] = JSON.parse(match[2]);
    } catch {
      return null;
    }
    matched = true;
  }
  return matched ? args : null;
}

function getFirstCommandToken(command: string): string {
  const match = /^\s*(\S+)/u.exec(command);
  return match ? match[1].toLowerCase() : '';
}
