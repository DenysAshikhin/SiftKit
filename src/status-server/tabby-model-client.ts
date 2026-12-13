import { z } from 'zod';

import { JsonValueSchema } from '../lib/json-types.ts';
import {
  Exl3LoadRequestSchema,
  type Exl3LoadRequest,
} from '../inference-presets/exl3-preset-adapter.ts';
import {
  formatProviderDiagnostic,
  formatProviderResponse,
  readProviderDiagnostic,
} from '../llm-protocol/provider-diagnostic.ts';

const TabbyModelCardSchema = z.object({
  id: z.string(),
  /** TabbyAPI reports the parameters it actually applied; absent before a model finishes loading. */
  parameters: z.object({
    max_seq_len: z.number(),
    cache_size: z.number(),
    chunk_size: z.number(),
    /** Absent on TabbyAPI builds whose card omits it; identity then reports the KV mode as unverified. */
    cache_mode: z.string().nullish(),
  }).nullish(),
});
export type TabbyModelCard = z.infer<typeof TabbyModelCardSchema>;
const TabbyLoadProgressSchema = z.object({
  model_type: z.string(),
  module: z.number().int().nonnegative(),
  modules: z.number().int().positive(),
  status: z.enum(['processing', 'finished']),
});

const DIAGNOSTIC_CODES = {
  processReadiness: 'tabby_process_readiness',
  modelProbe: 'tabby_model_probe',
  modelLoad: 'tabby_model_load',
  modelLoadStream: 'tabby_model_load_stream',
  modelUnload: 'tabby_model_unload',
} as const;

function buildEndpoint(baseUrl: string, pathname: string): string {
  const url = new URL(baseUrl);
  url.username = '';
  url.password = '';
  url.pathname = pathname;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function buildHeaders(adminApiKey: string, json: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  if (json) headers['content-type'] = 'application/json';
  if (adminApiKey) headers.authorization = `Bearer ${adminApiKey}`;
  return headers;
}

async function readError(response: Response, code: string, instanceId?: string): Promise<string> {
  const text = (await response.text()).trim();
  return `: ${formatProviderResponse(text, { code, instanceId })}`;
}

/** Already carries a sanitized provider code and request identity. */
export class TabbyRequestError extends Error {}

export class TabbyModelClient {
  private readonly adminApiKey: string;

  constructor(adminApiKey: string) {
    this.adminApiKey = adminApiKey;
  }

  async isProcessReady(baseUrl: string, timeoutMs: number, instanceId?: string): Promise<boolean> {
    let response: Response;
    try {
      response = await fetch(buildEndpoint(baseUrl, '/v1/models'), {
        headers: buildHeaders(this.adminApiKey, false),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return false;
    }
    if (!response.ok) {
      throw new TabbyRequestError(`Tabby process readiness probe failed with HTTP ${response.status}${await readError(response, DIAGNOSTIC_CODES.processReadiness, instanceId)}`);
    }
    return true;
  }

  async load(baseUrl: string, request: Exl3LoadRequest, timeoutMs: number): Promise<void> {
    Exl3LoadRequestSchema.parse(request);
    const response = await fetch(buildEndpoint(baseUrl, '/v1/model/load'), {
      method: 'POST',
      headers: buildHeaders(this.adminApiKey, true),
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new TabbyRequestError(`Tabby model load failed with HTTP ${response.status}${await readError(response, DIAGNOSTIC_CODES.modelLoad)}`);
    }

    let finished = false;
    for (const line of (await response.text()).split(/\r?\n/u).map((entry) => entry.trim())) {
      if (!line.startsWith('data:')) continue;
      const rawPayload = line.slice(5).trim();
      if (rawPayload === '' || rawPayload === '[DONE]') continue;
      let payload;
      try {
        payload = JsonValueSchema.parse(JSON.parse(rawPayload));
      } catch {
        throw new TabbyRequestError(`Tabby model load stream returned malformed data: ${formatProviderResponse(rawPayload, { code: DIAGNOSTIC_CODES.modelLoadStream })}`);
      }
      const progress = TabbyLoadProgressSchema.safeParse(payload);
      if (!progress.success) {
        const diagnostic = readProviderDiagnostic(payload);
        throw new TabbyRequestError(`Tabby model load failed: ${formatProviderDiagnostic(diagnostic, { code: DIAGNOSTIC_CODES.modelLoadStream })}`);
      }
      if (progress.data.status === 'finished' && progress.data.module === progress.data.modules) finished = true;
    }
    if (!finished) {
      throw new Error('Tabby model load ended without a terminal finished event.');
    }
    assertResidentMatches(await this.getResidentModel(baseUrl, timeoutMs), request);
  }

  async unload(baseUrl: string, timeoutMs: number): Promise<void> {
    const response = await fetch(buildEndpoint(baseUrl, '/v1/model/unload'), {
      method: 'POST',
      headers: buildHeaders(this.adminApiKey, false),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new TabbyRequestError(`Tabby model unload failed with HTTP ${response.status}${await readError(response, DIAGNOSTIC_CODES.modelUnload)}`);
    }
    const card = await this.getResidentModel(baseUrl, timeoutMs);
    if (card !== null) {
      throw new Error(`Tabby model unload completed but '${card.id}' is still resident.`);
    }
  }

  async getResidentModel(baseUrl: string, timeoutMs: number, instanceId?: string): Promise<TabbyModelCard | null> {
    const response = await fetch(buildEndpoint(baseUrl, '/v1/model'), {
      headers: buildHeaders(this.adminApiKey, false),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 503) return null;
    if (!response.ok) {
      throw new TabbyRequestError(`Tabby current-model probe failed with HTTP ${response.status}${await readError(response, DIAGNOSTIC_CODES.modelProbe, instanceId)}`);
    }
    return TabbyModelCardSchema.parse(await response.json());
  }
}

/** Proves the server is serving exactly what the preset asked for, not a clamped or stale variant. */
export function assertResidentMatches(card: TabbyModelCard | null, request: Exl3LoadRequest): void {
  if (card === null || card.id !== request.model_name) {
    throw new Error(
      `Tabby model '${request.model_name}' is not resident (resident=${card === null ? 'none' : card.id}).`,
    );
  }
  if (card.parameters === null || card.parameters === undefined) {
    throw new Error(`Tabby model '${card.id}' reports no applied parameters.`);
  }
  const divergences = [
    { field: 'max_seq_len', expected: request.max_seq_len, applied: card.parameters.max_seq_len },
    { field: 'cache_size', expected: request.cache_size, applied: card.parameters.cache_size },
    { field: 'chunk_size', expected: request.chunk_size, applied: card.parameters.chunk_size },
  ].filter((entry) => entry.expected !== entry.applied);
  if (divergences.length > 0) {
    throw new TabbyRequestError(`Tabby model '${card.id}' diverges from the preset: ${divergences
      .map((entry) => `${entry.field} expected ${entry.expected} but Tabby applied ${entry.applied}`)
      .join('; ')}.`);
  }
}
