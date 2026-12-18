import { z } from 'zod';
import { ModelPresetFieldSchema, ReasoningEffortSchema } from '@siftkit/contracts';
import type {
  ModelKvCacheQuantization,
  ModelPresetField,
  ModelProfile,
  ModelRuntimePreset,
  ReasoningEffort,
} from '@siftkit/contracts';

/** How SiftKit shapes OpenAI-style chat requests for TabbyAPI. */
export const INFERENCE_REQUEST_COMPATIBILITY = {
  repetitionPenaltyKey: 'repetition_penalty',
  /** TabbyAPI templates do not accept a `reasoning_content` kwarg. */
  reasoningContent: false,
} as const;

/**
 * Whether a field belongs on the active backend's form at all and, when it does, whether it can be
 * edited. A field the backend can never use is simply not there, so there is no disabled state to
 * explain; a field it can use only through a SiftKit-launched engine stays visible with the reason.
 */
export type PresetFieldAvailability =
  | { visible: false }
  | { visible: true; enabled: boolean; reason: string | null };

export const PresetRequestDefaultsSchema = z.object({
  temperature: z.number(),
  topP: z.number(),
  topK: z.number(),
  minP: z.number(),
  presencePenalty: z.number(),
  repetitionPenalty: z.number(),
  reasoning: z.enum(['on', 'off']),
  reasoningEffort: ReasoningEffortSchema,
  reasoningContent: z.boolean(),
  preserveThinking: z.boolean(),
  maintainPerStepThinking: z.boolean(),
});
export type PresetRequestDefaults = z.infer<typeof PresetRequestDefaultsSchema>;

export function buildPresetRequestDefaults(preset: ModelRuntimePreset): PresetRequestDefaults {
  return {
    temperature: preset.Temperature,
    topP: preset.TopP,
    topK: preset.TopK,
    minP: preset.MinP,
    presencePenalty: preset.PresencePenalty,
    repetitionPenalty: preset.RepetitionPenalty,
    reasoning: preset.Reasoning,
    reasoningEffort: preset.ReasoningEffort,
    reasoningContent: preset.ReasoningContent,
    preserveThinking: preset.PreserveThinking,
    maintainPerStepThinking: preset.MaintainPerStepThinking,
  };
}

/** One exllamav3 K/V cache layout: its TabbyAPI mode name and its K and V bits (null for FP16). */
export interface Exl3KvLayout {
  mode: string;
  bits: readonly [number, number] | null;
}

export interface Exl3CacheModes {
  /** TabbyAPI `cache_mode`. */
  cache: Exl3KvLayout;
  /** TabbyAPI `draft_cache_mode`; null when EXL3 has no draft equivalent for the quantization. */
  draft: Exl3KvLayout | null;
}

const FP16: Exl3KvLayout = { mode: 'FP16', bits: null };
const DRAFT_Q8: Exl3KvLayout = { mode: 'Q8', bits: [8, 8] };
const DRAFT_Q4: Exl3KvLayout = { mode: 'Q4', bits: [4, 4] };
const quantized = (k: number, v: number): Exl3KvLayout => ({ mode: `${k},${v}`, bits: [k, v] });

export function getExl3CacheModes(value: ModelKvCacheQuantization): Exl3CacheModes {
  switch (value) {
    case 'f16': return { cache: FP16, draft: FP16 };
    case 'q8_0': return { cache: quantized(8, 8), draft: DRAFT_Q8 };
    case 'q4_0': return { cache: quantized(4, 4), draft: DRAFT_Q4 };
    case 'q5_0': return { cache: quantized(5, 5), draft: null };
    case 'q8_0/q4_0': return { cache: quantized(8, 4), draft: DRAFT_Q8 };
    case 'q8_0/q5_0': return { cache: quantized(8, 5), draft: DRAFT_Q8 };
  }
}

/**
 * How one preset field's support is decided. Every field names exactly one of these, so a field's
 * availability is stated in a single place.
 */
type PresetFieldSupport =
  /** Applies to any TabbyAPI endpoint. */
  | 'always'
  /** A launch setting; only an engine SiftKit launches can apply it. */
  | 'managed-only';

const PRESET_FIELD_SUPPORT = {
  Model: 'always',
  ExternalServerEnabled: 'always',
  BaseUrl: 'always',
  ModelPath: 'always',
  NumCtx: 'always',
  CompactionReserveTokens: 'always',
  NcpuMoe: 'managed-only',
  KvOffloadLayers: 'managed-only',
  ParallelSlots: 'managed-only',
  ReviewerSlot: 'managed-only',
  UBatchSize: 'always',
  CacheRam: 'managed-only',
  CacheRecurrentRam: 'managed-only',
  CacheAuto: 'managed-only',
  CacheContexts: 'managed-only',
  DiskCacheDir: 'managed-only',
  DiskCacheSizeMiB: 'managed-only',
  DiskCacheCheckpointInterval: 'managed-only',
  RamDiskCache: 'managed-only',
  RamDiskCacheGiB: 'managed-only',
  NgramRam: 'managed-only',
  ToolFormat: 'managed-only',
  KvCacheQuantization: 'always',

  Temperature: 'always',
  TopP: 'always',
  TopK: 'always',
  MinP: 'always',
  PresencePenalty: 'always',
  RepetitionPenalty: 'always',
  ProjectionStrength: 'managed-only',
  Reasoning: 'always',
  ReasoningEffort: 'always',
  ReasoningContent: 'always',
  PreserveThinking: 'always',
  MaintainPerStepThinking: 'always',
  SpeculativeEnabled: 'managed-only',
  SpeculativeDraftMax: 'managed-only',
  SpeculativeDynamic: 'managed-only',
  HybridDraftTokens: 'managed-only',
  SparseDraftHead: 'managed-only',
  DraftMaxRows: 'managed-only',
  ReasoningBudget: 'always',
  ReasoningBudgetMessage: 'always',
  StartupTimeoutMs: 'always',
  HealthcheckTimeoutMs: 'always',
  HealthcheckIntervalMs: 'always',
  SleepIdleSeconds: 'always',
  IdleAction: 'always',
  VisionEnabled: 'managed-only',
  VisionOffload: 'managed-only',
  VisionImageRetention: 'managed-only',
  VisionMaxImagePixels: 'managed-only',
  UnlockAllSettings: 'always',
} as const satisfies Record<ModelPresetField, PresetFieldSupport>;

const AVAILABLE = { visible: true, enabled: true, reason: null } as const;
const NEEDS_MANAGED_TABBY = {
  visible: true,
  enabled: false,
  reason: 'Requires SiftKit-managed TabbyAPI',
} as const;

/** Why a field is ignored when the profiled model lacks the capability. */
const CAPABILITY_REASONS = {
  moe: 'Dense model: no routed experts to offload',
  recurrent: 'No linear-attention layers, so no recurrent state',
  mtp: 'No MTP head to draft with',
  vision: 'No vision tower',
  ngram: 'No n-gram embedding table',
  thinkingToggle: 'Template ignores enable_thinking; the model always thinks',
  preserveThinking: 'Template ignores preserve_thinking',
  reasoningEffort: 'Template ignores reasoning_effort',
} as const;
type ProfileCapability = keyof typeof CAPABILITY_REASONS;

/** Fields that do nothing unless the model directory's profile declares the named capability. */
const PROFILE_REQUIREMENTS: Partial<Record<ModelPresetField, ProfileCapability>> = {
  NcpuMoe: 'moe',
  CacheRecurrentRam: 'recurrent',
  DiskCacheCheckpointInterval: 'recurrent',
  NgramRam: 'ngram',
  Reasoning: 'thinkingToggle',
  ReasoningEffort: 'reasoningEffort',
  PreserveThinking: 'preserveThinking',
  SpeculativeEnabled: 'mtp',
  SpeculativeDraftMax: 'mtp',
  SpeculativeDynamic: 'mtp',
  VisionEnabled: 'vision',
  VisionOffload: 'vision',
  VisionImageRetention: 'vision',
  VisionMaxImagePixels: 'vision',
};

function hasCapability(profile: ModelProfile, capability: ProfileCapability): boolean {
  return capability === 'reasoningEffort' ? profile.reasoningEfforts.length > 0 : profile[capability];
}

/** Why the profiled model ignores `field`, or null when the field applies. */
function getProfileReason(profile: ModelProfile, field: ModelPresetField): string | null {
  if (field === 'KvOffloadLayers' && profile.offloadableKvLayers === 0) return '0 layers available for offload';
  const capability = PROFILE_REQUIREMENTS[field];
  return capability === undefined || hasCapability(profile, capability) ? null : CAPABILITY_REASONS[capability];
}

/** Every field the profiled model ignores, whatever the preset's unlock or launch mode. */
export function getProfileIgnoredFields(profile: ModelProfile): ModelPresetField[] {
  return ModelPresetFieldSchema.options.filter((field) => getProfileReason(profile, field) !== null);
}

/** The profile constrains the form only while the preset has not unlocked every setting. */
function getActiveProfile(preset: ModelRuntimePreset, profile: ModelProfile | null): ModelProfile | null {
  return preset.UnlockAllSettings ? null : profile;
}

/**
 * Single source of truth for how a field appears on the settings form. Every decision the form
 * makes about a field comes from here, so the form never carries its own copy of the rules.
 */
export function getPresetFieldAvailability(
  preset: ModelRuntimePreset,
  field: ModelPresetField,
  profile: ModelProfile | null,
): PresetFieldAvailability {
  if (PRESET_FIELD_SUPPORT[field] === 'managed-only' && preset.ExternalServerEnabled) return NEEDS_MANAGED_TABBY;
  const activeProfile = getActiveProfile(preset, profile);
  const reason = activeProfile === null ? null : getProfileReason(activeProfile, field);
  return reason === null ? AVAILABLE : { visible: true, enabled: false, reason };
}

/** Levels the template distinguishes; every level when unprofiled, unlocked, or unconstrained. */
export function getReasoningEffortOptions(preset: ModelRuntimePreset, profile: ModelProfile | null): readonly ReasoningEffort[] {
  const activeProfile = getActiveProfile(preset, profile);
  return activeProfile === null || activeProfile.reasoningEfforts.length === 0
    ? ReasoningEffortSchema.options
    : activeProfile.reasoningEfforts;
}

/** MLA caches one latent sized by the K bits, so a split K/V mode equals its K-only mode. */
const MLA_KV_CACHE_EQUIVALENTS: ReadonlyMap<ModelKvCacheQuantization, ModelKvCacheQuantization> = new Map([
  ['q8_0/q4_0', 'q8_0'], ['q8_0/q5_0', 'q8_0'],
]);

/** The K-only mode an MLA model actually runs for `value`, or null when the option applies as named. */
export function getMlaKvCacheEquivalent(
  preset: ModelRuntimePreset,
  profile: ModelProfile | null,
  value: ModelKvCacheQuantization,
): ModelKvCacheQuantization | null {
  return getActiveProfile(preset, profile)?.mla ? MLA_KV_CACHE_EQUIVALENTS.get(value) ?? null : null;
}
