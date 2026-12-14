import { JsonRecordReader } from '../lib/json-record-reader.ts';
import type { OptionalJsonValue } from '../lib/json-types.ts';
import { RepoSearchMockCommandResultSchema, type RepoSearchMockCommandResult } from '../repo-search/types.ts';

function normalizeOptionalNumber(value: OptionalJsonValue): number | undefined {
  return Number.isFinite(Number(value)) ? Number(value) : undefined;
}

function normalizeOptionalString(value: OptionalJsonValue): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function normalizeRepoSearchMockCommandResults(
  value: OptionalJsonValue,
): Record<string, RepoSearchMockCommandResult> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const result: Record<string, RepoSearchMockCommandResult> = {};
  for (const [command, rawResult] of Object.entries(JsonRecordReader.asObject(value) || {})) {
    const record = JsonRecordReader.asObject(rawResult);
    if (!record) {
      continue;
    }
    const reader = new JsonRecordReader(record);
    if (record.source !== undefined || record.toolCallId !== undefined) {
      result[command] = RepoSearchMockCommandResultSchema.parse(record);
      continue;
    }
    result[command] = {
      exitCode: normalizeOptionalNumber(reader.value('exitCode')),
      stdout: normalizeOptionalString(reader.value('stdout')),
      stderr: normalizeOptionalString(reader.value('stderr')),
      delayMs: normalizeOptionalNumber(reader.value('delayMs')),
    };
  }

  return Object.keys(result).length > 0 ? result : undefined;
}
