import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

import { httpClient } from '../../src/lib/http-client.ts';
import { JsonValueSchema, type JsonSerializable, type JsonValue } from '../../src/lib/json-types.ts';
import { z } from '../../src/lib/zod.ts';
import {
  getCompletionUsageFromResponseBody,
  getPromptUsageFromResponseBody,
  getTimingUsageFromResponseBody,
} from '../../src/lib/provider-helpers.ts';
import {
  TabbyTokenEncodeResponseSchema,
  type TokenEncodeBody,
} from '../../src/llm-protocol/inference-client.ts';

const CONTEXT_LABELS = ['A', 'B'] as const;
const DEFAULT_BASE_URL = 'http://127.0.0.1:8098';
const DEFAULT_CONTEXT_TOKENS = 200_000;
const DEFAULT_GENERATION_TOKENS = 32;
const DEFAULT_HEADROOM_TOKENS = 1_024;
const DEFAULT_ALTERNATIONS = 2;
const MAX_PROMPT_SIZING_ATTEMPTS = 10;
const PROMPT_TARGET_TOLERANCE = 256;
const SYNTHETIC_PROMPT_VERSION = 'exl3-cache-handoff-v1';
const EXTERNAL_RESOURCE_MEASUREMENTS = [
  'restoredPages', 'restoredCheckpoints', 'peakGpuMemoryBytes',
  'peakHostMemoryBytes', 'ramDiskCapacityBytes', 'ramDiskUsedBytes',
] as const;

const NullableMeasurementSchema = z.number().finite().nonnegative().nullable();
const CacheHandoffObservationSchema = z.object({
  sequenceIndex: z.number().int().nonnegative(),
  context: z.enum(CONTEXT_LABELS),
  startedAtUtc: z.string().datetime({ offset: true }),
  finishedAtUtc: z.string().datetime({ offset: true }),
  promptTokens: NullableMeasurementSchema,
  cachedPromptTokens: NullableMeasurementSchema,
  evaluatedPromptTokens: NullableMeasurementSchema,
  promptEvalDurationMs: NullableMeasurementSchema,
  promptTokensPerSecond: NullableMeasurementSchema,
  completionTokens: NullableMeasurementSchema,
  generationDurationMs: NullableMeasurementSchema,
  completionTokensPerSecond: NullableMeasurementSchema,
  missingMeasurements: z.array(z.string()),
}).strict();

const ContextMeasurementSchema = z.object({
  characters: z.number().int().positive(),
  promptTokens: z.number().int().positive(),
  targetPromptTokens: z.number().int().positive(),
  tokenEncodeCalls: z.number().int().positive(),
}).strict();

const CacheHandoffOptionsSchema = z.object({
  baseUrl: z.string().min(1).default(DEFAULT_BASE_URL),
  model: z.string().min(1),
  contextTokens: z.coerce.number().int().positive().default(DEFAULT_CONTEXT_TOKENS),
  generationTokens: z.coerce.number().int().positive().default(DEFAULT_GENERATION_TOKENS),
  headroomTokens: z.coerce.number().int().nonnegative().default(DEFAULT_HEADROOM_TOKENS),
  alternations: z.coerce.number().int().min(2).default(DEFAULT_ALTERNATIONS),
}).strict();

const CacheHandoffConfigurationSchema = CacheHandoffOptionsSchema.extend({
  targetPromptTokens: z.number().int().positive(),
  sequence: z.array(z.enum(CONTEXT_LABELS)),
  promptEncoding: z.object({
    chatTemplateKwargs: z.object({ enable_thinking: z.literal(false) }).strict(),
    syntheticPromptVersion: z.string().min(1),
  }).strict(),
});

const CacheHandoffReportSchema = z.object({
  configuration: CacheHandoffConfigurationSchema,
  contexts: z.object({ A: ContextMeasurementSchema, B: ContextMeasurementSchema }).strict(),
  observations: z.array(CacheHandoffObservationSchema),
  missingMeasurements: z.array(z.string()),
}).strict();

export type CacheHandoffBenchmarkOptions = z.infer<typeof CacheHandoffOptionsSchema>;
export type CacheHandoffObservation = z.infer<typeof CacheHandoffObservationSchema>;
export type CacheHandoffReport = z.infer<typeof CacheHandoffReportSchema>;

type ContextLabel = typeof CONTEXT_LABELS[number];
type TokenEncodeMeasurement = { prompt: string; promptTokens: number; calls: number };

function assertLoopbackHttpEndpoint(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Expected a loopback HTTP endpoint, got ${baseUrl}`);
  }
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)) {
    throw new Error(`Expected a loopback HTTP endpoint, got ${baseUrl}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`Expected a loopback HTTP endpoint without credentials or query parameters, got ${baseUrl}`);
  }
  return parsed.toString().replace(/\/$/u, '');
}

function buildSyntheticPrompt(label: ContextLabel, characters: number): string {
  const header = `SIFTKIT ${SYNTHETIC_PROMPT_VERSION} label=${label} synthetic-only\n`;
  let prompt = header;
  let record = 0;
  while (prompt.length < characters) {
    prompt += `record=${String(record).padStart(8, '0')} label=${label} value=${label}-stable-${String(record % 997).padStart(3, '0')} cache-handoff measurement fixture\n`;
    record += 1;
  }
  return prompt.slice(0, characters);
}

function tokenEncodeBody(prompt: string): TokenEncodeBody {
  return {
    text: [{ role: 'user', content: prompt }],
    chat_template_kwargs: { enable_thinking: false },
  };
}

function postJson(baseUrl: string, path: string, body: JsonSerializable) {
  // A cold 200k prefill can take longer than fetch's default headers timeout.
  return httpClient.requestJsonFull({
    url: `${baseUrl}${path}`, method: 'POST', body: JSON.stringify(body), timeoutMs: 15 * 60 * 1000,
  }, JsonValueSchema);
}

async function encodePrompt(baseUrl: string, prompt: string): Promise<number> {
  const response = await postJson(baseUrl, '/v1/token/encode', tokenEncodeBody(prompt));
  if (response.statusCode !== 200) throw new Error(`token encode failed: HTTP ${response.statusCode}`);
  const encoded = TabbyTokenEncodeResponseSchema.safeParse(response.body);
  if (!encoded.success) throw new Error('token encode failed: response did not contain an authoritative length');
  return encoded.data.length;
}

async function sizePrompt(baseUrl: string, label: ContextLabel, targetPromptTokens: number): Promise<TokenEncodeMeasurement> {
  let characters = Math.max(1_024, targetPromptTokens * 4);
  let prompt = '';
  let promptTokens = 0;
  let calls = 0;
  for (let attempt = 0; attempt < MAX_PROMPT_SIZING_ATTEMPTS; attempt += 1) {
    prompt = buildSyntheticPrompt(label, characters);
    promptTokens = await encodePrompt(baseUrl, prompt);
    calls += 1;
    const gap = targetPromptTokens - promptTokens;
    if (gap >= 0 && gap <= PROMPT_TARGET_TOLERANCE) break;
    if (promptTokens <= 0) throw new Error(`token encode returned no tokens for context ${label}`);
    const nextCharacters = Math.max(1_024, Math.floor(characters * targetPromptTokens / promptTokens));
    if (nextCharacters === characters) break;
    characters = nextCharacters;
  }
  if (promptTokens > targetPromptTokens) {
    throw new Error(`context ${label} exceeded target: ${promptTokens} > ${targetPromptTokens} prompt tokens`);
  }
  if (targetPromptTokens - promptTokens > PROMPT_TARGET_TOLERANCE) {
    throw new Error(`context ${label} could not reach target: ${promptTokens} of ${targetPromptTokens} prompt tokens`);
  }
  return { prompt, promptTokens, calls };
}

export function buildCacheHandoffSequence(alternations: number): ContextLabel[] {
  if (!Number.isInteger(alternations) || alternations < 2) throw new Error('at least two alternations are required');
  return ['A', 'A', 'B', 'B', ...Array.from({ length: alternations * 2 }, (_, index) => CONTEXT_LABELS[index % 2])];
}

function usageObservation(
  body: JsonValue,
  sequenceIndex: number,
  context: ContextLabel,
  startedAtUtc: string,
  finishedAtUtc: string,
): CacheHandoffObservation {
  const promptUsage = getPromptUsageFromResponseBody(body);
  const timingUsage = getTimingUsageFromResponseBody(body);
  const completionUsage = getCompletionUsageFromResponseBody(body);
  const observation: CacheHandoffObservation = {
    sequenceIndex,
    context,
    startedAtUtc,
    finishedAtUtc,
    promptTokens: promptUsage.promptTokens,
    cachedPromptTokens: promptUsage.promptCacheTokens,
    evaluatedPromptTokens: promptUsage.promptEvalTokens,
    promptEvalDurationMs: timingUsage.promptEvalDurationMs,
    promptTokensPerSecond: timingUsage.promptTokensPerSecond,
    completionTokens: completionUsage.completionTokens,
    generationDurationMs: timingUsage.generationDurationMs,
    completionTokensPerSecond: timingUsage.generationTokensPerSecond,
    missingMeasurements: [],
  };
  observation.missingMeasurements = Object.entries(observation)
    .filter(([, value]) => value === null)
    .map(([name]) => name);
  return observation;
}

async function runChatRequest(baseUrl: string, model: string, label: ContextLabel, prompt: string, generationTokens: number, sequenceIndex: number): Promise<CacheHandoffObservation> {
  const startedAtUtc = new Date().toISOString();
  const body: JsonSerializable = {
    model,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: generationTokens,
    stream: false,
    stream_options: { include_usage: true },
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
  };
  const response = await postJson(baseUrl, '/v1/chat/completions', body);
  const finishedAtUtc = new Date().toISOString();
  if (response.statusCode !== 200) throw new Error(`chat request ${label} #${sequenceIndex + 1} failed: HTTP ${response.statusCode}`);
  return usageObservation(response.body, sequenceIndex, label, startedAtUtc, finishedAtUtc);
}

export async function runCacheHandoffBenchmark(input: CacheHandoffBenchmarkOptions): Promise<CacheHandoffReport> {
  const options = CacheHandoffOptionsSchema.parse(input);
  const baseUrl = assertLoopbackHttpEndpoint(options.baseUrl);
  const targetPromptTokens = options.contextTokens - options.generationTokens - options.headroomTokens;
  if (targetPromptTokens <= 0) throw new Error('context must leave room for generation and headroom');
  const sequence = buildCacheHandoffSequence(options.alternations);
  const contextA = await sizePrompt(baseUrl, 'A', targetPromptTokens);
  const contextB = await sizePrompt(baseUrl, 'B', targetPromptTokens);
  const contexts = { A: contextA, B: contextB };
  const observations: CacheHandoffObservation[] = [];
  for (const [sequenceIndex, label] of sequence.entries()) {
    const context = contexts[label];
    observations.push(await runChatRequest(baseUrl, options.model, label, context.prompt, options.generationTokens, sequenceIndex));
  }
  const missingMeasurements = Array.from(new Set([
    ...EXTERNAL_RESOURCE_MEASUREMENTS,
    ...observations.flatMap((observation) => observation.missingMeasurements),
  ])).sort();
  return CacheHandoffReportSchema.parse({
    configuration: {
      ...options,
      baseUrl,
      targetPromptTokens,
      sequence,
      promptEncoding: {
        chatTemplateKwargs: { enable_thinking: false },
        syntheticPromptVersion: SYNTHETIC_PROMPT_VERSION,
      },
    },
    contexts: {
      A: { characters: contextA.prompt.length, promptTokens: contextA.promptTokens, targetPromptTokens, tokenEncodeCalls: contextA.calls },
      B: { characters: contextB.prompt.length, promptTokens: contextB.promptTokens, targetPromptTokens, tokenEncodeCalls: contextB.calls },
    },
    observations,
    missingMeasurements,
  });
}

export async function main(argv = process.argv.slice(2), stdout = process.stdout): Promise<void> {
  const parsed = parseArgs({
    args: argv,
    options: {
      'base-url': { type: 'string' },
      model: { type: 'string' },
      'context-tokens': { type: 'string' },
      'generation-tokens': { type: 'string' },
      'headroom-tokens': { type: 'string' },
      alternations: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const values = parsed.values;
  if (typeof values.model !== 'string' || values.model.length === 0) {
    throw new Error('usage: node bench/repro/exl3-cache-handoff.ts --model MODEL [--base-url http://127.0.0.1:PORT]');
  }
  const cliOptions = CacheHandoffOptionsSchema.parse({
    baseUrl: values['base-url'],
    model: values.model,
    contextTokens: values['context-tokens'],
    generationTokens: values['generation-tokens'],
    headroomTokens: values['headroom-tokens'],
    alternations: values.alternations,
  });
  const report = await runCacheHandoffBenchmark(cliOptions);
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
