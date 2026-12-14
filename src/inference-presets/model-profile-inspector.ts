import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { ReasoningEffortSchema, type CacheGeometry, type ModelProfile, type ReasoningEffort } from '@siftkit/contracts';
import { parseJsonValueText } from '../lib/json.ts';

// Hugging Face configs write null for an unset dimension, which must read as absent, not fail the profile.
const OptionalDimension = z.number().nullish().transform((value) => value ?? undefined);
const TextConfigSchema = z.object({
  n_routed_experts: z.number().optional(), num_experts: z.number().optional(), num_local_experts: z.number().optional(),
  layer_types: z.array(z.string()).optional(),
  ple_layer_ids: z.array(z.number().int().positive()).nullish(),
  ple_conv_kernel_size: z.number().int().positive().nullish(), hc_count: z.number().int().positive().nullish(),
  indexer_head_dim: z.number().int().positive().nullish(), indexer_compress_ratio: z.number().int().positive().nullish(),
  full_attention_interval: z.number().int().positive().nullish(),
  compress_ratios: z.array(z.number().int().nonnegative()).nullish(),
  compress_rate_csa: z.number().int().positive().nullish(), compress_rate_hca: z.number().int().positive().nullish(),
  kv_source_layer_ids: z.array(z.number().int().nonnegative()).optional(),
  num_nextn_predict_layers: z.number().int().nonnegative().optional(), mtp_num_hidden_layers: z.number().int().nonnegative().optional(),
  ngram_size: z.number().optional(), kv_lora_rank: z.number().optional(),
  num_hidden_layers: z.number().int().nonnegative().nullish(), num_attention_heads: OptionalDimension,
  num_key_value_heads: OptionalDimension, hidden_size: OptionalDimension, head_dim: OptionalDimension,
  linear_num_key_heads: OptionalDimension, linear_num_value_heads: OptionalDimension,
  linear_key_head_dim: OptionalDimension, linear_value_head_dim: OptionalDimension,
  linear_conv_kernel_dim: OptionalDimension,
});
const ModelConfigSchema = TextConfigSchema.extend({
  architectures: z.tuple([z.string()]).rest(z.string()),
  text_config: TextConfigSchema.optional(),
  vision_config: z.object({}).passthrough().optional(),
});
const GenerationConfigSchema = z.object({
  temperature: z.number().optional(), top_p: z.number().optional(), top_k: z.number().optional(),
});
const TokenizerConfigSchema = z.object({ chat_template: z.string().optional() });

function readJsonFile<Schema extends z.ZodType>(path: string, schema: Schema): z.infer<Schema> {
  return schema.parse(parseJsonValueText(readFileSync(path, 'utf8')));
}

/** The chat template file, else the one embedded in tokenizer_config.json, else none. */
function readChatTemplate(modelDirectory: string): string {
  const templatePath = join(modelDirectory, 'chat_template.jinja');
  if (existsSync(templatePath)) return readFileSync(templatePath, 'utf8');
  const tokenizerPath = join(modelDirectory, 'tokenizer_config.json');
  return existsSync(tokenizerPath) ? readJsonFile(tokenizerPath, TokenizerConfigSchema).chat_template ?? '' : '';
}

function extractReasoningEfforts(template: string): ReasoningEffort[] {
  const quoted = new Set<string>();
  for (const line of template.split('\n')) {
    if (!line.includes('reasoning_effort')) continue;
    for (const match of line.matchAll(/['"]([a-z]+)['"]/gu)) quoted.add(match[1] ?? '');
  }
  return ReasoningEffortSchema.options.filter((effort) => quoted.has(effort));
}

export type TemplateThinking = Pick<ModelProfile, 'reasoningEfforts' | 'thinkingToggle' | 'preserveThinking'>;

function inspectTemplateThinking(template: string): TemplateThinking {
  // Without a template nothing is known to be ignored, so every thinking setting stays applicable.
  if (template === '') return { reasoningEfforts: [], thinkingToggle: true, preserveThinking: true };
  return {
    reasoningEfforts: extractReasoningEfforts(template),
    thinkingToggle: template.includes('enable_thinking'),
    preserveThinking: template.includes('preserve_thinking'),
  };
}

/** Which thinking kwargs the model's chat template honors. */
export function readTemplateThinking(modelDirectory: string): TemplateThinking {
  return inspectTemplateThinking(readChatTemplate(modelDirectory));
}

const isPositive = (value: number | undefined): boolean => (value ?? 0) > 0;

const KNOWN_LAYER_TYPES = new Set(['full_attention', 'sliding_attention', 'linear_attention']);
const LinearDimsSchema = z.object({
  linear_num_key_heads: z.number(), linear_num_value_heads: z.number(), linear_key_head_dim: z.number(),
  linear_value_head_dim: z.number(), linear_conv_kernel_dim: z.number(),
});
type TextConfig = z.infer<typeof TextConfigSchema>;

const QSA_ARCHITECTURES = new Set([
  'Qwen4ExpForConditionalGeneration', 'Qwen4MoeForConditionalGeneration', 'Qwen4MoeForCausalLM',
  'Qwen4ForConditionalGeneration', 'Qwen4ForCausalLM',
]);

const QSA_DEFAULT_INTERVAL = 4;
const DSA_FINE_RATIO = 4;
const DSA_COARSE_RATIO = 128;
const DSA_MAX_OFFLOAD_RATE = 16;

/** EXL3's V4 schedule uses per-type rates. V4.1 stores rates directly and shares pools across layers. */
function dsaOffloadLayers(architecture: string, text: TextConfig): number {
  const shared = architecture === 'DeepseekV41ForCausalLM';
  if (!shared && architecture !== 'DeepseekV4ForCausalLM') return 0;
  const layers = text.num_hidden_layers;
  if (layers == null) throw new Error('DeepSeek V4 requires num_hidden_layers');
  const ratios = text.compress_ratios;
  const fine = text.compress_rate_csa ?? DSA_FINE_RATIO;
  const coarse = text.compress_rate_hca ?? DSA_COARSE_RATIO;
  if (!ratios && !shared) {
    // EXL3 starts with two coarse layers, then alternates coarse and fine.
    const fineLayers = Math.max(0, Math.floor((layers - 2) / 2));
    return (fine <= DSA_MAX_OFFLOAD_RATE ? fineLayers : 0) + (coarse <= DSA_MAX_OFFLOAD_RATE ? layers - fineLayers : 0);
  }
  if (!ratios || ratios.length < layers) throw new Error('compress_ratios must cover all main layers');
  if (shared && !text.kv_source_layer_ids) throw new Error('DeepSeek V4.1 requires kv_source_layer_ids');
  const sources = new Set(text.kv_source_layer_ids);
  let ownerRate: number | undefined;
  let count = 0;
  for (const [i, ratio] of ratios.slice(0, layers).entries()) {
    if (shared && sources.has(i)) ownerRate = ratio;
    if (!ratio) continue;
    if (shared && ownerRate !== undefined && !sources.has(i)) {
      if (ratio !== ownerRate) throw new Error('Shared KV pools require equal compress_ratios');
      continue;
    }
    if (!shared && ratio !== DSA_FINE_RATIO && ratio !== DSA_COARSE_RATIO) throw new Error(`Invalid V4 compress_ratios entry ${ratio}`);
    const rate = shared ? ratio : ratio === DSA_FINE_RATIO ? fine : coarse;
    if (rate <= DSA_MAX_OFFLOAD_RATE) count++;
  }
  return count;
}

/** Bytes of one gated-delta-net layer's fp16 checkpoint: conv state plus recurrent state (exllamav3 get_checkpoint_size). */
function linearLayerSnapshotBytes(dims: z.infer<typeof LinearDimsSchema>): number {
  const qkvDim = 2 * dims.linear_num_key_heads * dims.linear_key_head_dim + dims.linear_num_value_heads * dims.linear_value_head_dim;
  return qkvDim * dims.linear_conv_kernel_dim * 2 + dims.linear_num_value_heads * dims.linear_key_head_dim * dims.linear_value_head_dim * 2;
}

function deriveCacheGeometry(text: TextConfig, linearLayers: number, qsa: boolean): CacheGeometry | string {
  if (isPositive(text.kv_lora_rank)) return 'MLA attention (kv_lora_rank) is not modelled';
  const unknownType = text.layer_types?.find((type) => !KNOWN_LAYER_TYPES.has(type));
  if (unknownType !== undefined) return `layer type '${unknownType}' is not modelled`;
  const layers = text.layer_types?.length ?? text.num_hidden_layers;
  if (layers == null) return 'config.json has no num_hidden_layers';
  // Hugging Face configs omit num_key_value_heads for plain multi-head attention.
  const kvHeads = text.num_key_value_heads ?? text.num_attention_heads;
  if (kvHeads === undefined) return 'config.json has no num_key_value_heads';
  const headDim = text.head_dim ?? (text.hidden_size !== undefined && text.num_attention_heads !== undefined
    ? text.hidden_size / text.num_attention_heads : undefined);
  if (headDim === undefined) return 'config.json has no head_dim';
  let pleSnapshotBytes = 0;
  if (qsa && text.ple_layer_ids?.length) {
    if (text.hidden_size === undefined) return 'config.json has no hidden_size for PLE';
    const ngram = text.ngram_size ?? 3;
    // PLE stores the FP16 convolution window and the preceding int64 token IDs.
    const window = ((text.ple_conv_kernel_size ?? 4) - 1) * ngram;
    pleSnapshotBytes = text.ple_layer_ids.length * (2 * (text.hc_count ?? 4) * text.hidden_size * window + 8 * (ngram - 1));
  }
  let recurrentSnapshotBytes = 0;
  if (linearLayers > 0) {
    const dims = LinearDimsSchema.safeParse(text);
    if (!dims.success) return `config.json has no ${String(dims.error.issues[0]?.path[0])}`;
    recurrentSnapshotBytes = linearLayers * linearLayerSnapshotBytes(dims.data);
  }
  return {
    ...(pleSnapshotBytes > 0 ? { pleSnapshotBytes } : {}),
    // QSA archives a pooled FP16 index alongside each attention layer's KV pages.
    ...(qsa ? { qsaBytesPerTokenPerLayer: 2 * (text.indexer_head_dim ?? 256) / (text.indexer_compress_ratio ?? 4) } : {}),
    attentionLayers: layers - linearLayers, kvTokenDim: kvHeads * headDim,
    mtpLayers: text.mtp_num_hidden_layers ?? text.num_nextn_predict_layers ?? 0, recurrentSnapshotBytes,
  };
}

/** Read launch capabilities and cache geometry from one config.json snapshot. */
export function readModelCapabilities(modelDirectory: string) {
  const configPath = join(modelDirectory, 'config.json');
  if (!existsSync(configPath)) throw new Error(`${modelDirectory} has no config.json`);
  const config = readJsonFile(configPath, ModelConfigSchema);
  const architecture = config.architectures[0];
  const text = config.text_config ?? config;
  const qsa = QSA_ARCHITECTURES.has(architecture);
  const layers = text.layer_types?.length ?? text.num_hidden_layers;
  let linearLayers = text.layer_types?.filter(type => type === 'linear_attention').length ?? 0;
  let offloadableKvLayers = dsaOffloadLayers(architecture, text);
  if (qsa) {
    if (layers == null) throw new Error('QSA requires num_hidden_layers or layer_types');
    if (text.layer_types) {
      if (text.num_hidden_layers != null && layers !== text.num_hidden_layers) throw new Error('layer_types must match num_hidden_layers');
      text.layer_types = text.layer_types.map(type => type === 'indexed_attention' ? 'full_attention' : type);
      if (text.layer_types.some(type => type !== 'linear_attention' && type !== 'full_attention')) throw new Error('Invalid QSA layer_types');
    } else {
      linearLayers = layers - Math.floor(layers / (text.full_attention_interval ?? QSA_DEFAULT_INTERVAL));
    }
    offloadableKvLayers = layers - linearLayers;
  }
  return {
    architecture, offloadableKvLayers,
    offloadableDraftKvLayers: qsa ? text.mtp_num_hidden_layers ?? 0 : 0,
    moe: isPositive(text.n_routed_experts) || isPositive(text.num_experts) || isPositive(text.num_local_experts),
    recurrent: linearLayers > 0,
    mtp: isPositive(text.num_nextn_predict_layers) || isPositive(text.mtp_num_hidden_layers),
    vision: config.vision_config !== undefined,
    ngram: isPositive(text.ngram_size),
    mla: isPositive(text.kv_lora_rank),
    cacheGeometry: deriveCacheGeometry(text, linearLayers, qsa),
  };
}

export function inspectModelDirectory(modelDirectory: string): ModelProfile {
  const capabilities = readModelCapabilities(modelDirectory);
  const generationPath = join(modelDirectory, 'generation_config.json');
  const generation = existsSync(generationPath) ? readJsonFile(generationPath, GenerationConfigSchema) : {};
  return {
    name: basename(modelDirectory),
    ...capabilities,
    ...readTemplateThinking(modelDirectory),
    sampling: {
      temperature: generation.temperature ?? null, topP: generation.top_p ?? null, topK: generation.top_k ?? null,
    },
  };
}
