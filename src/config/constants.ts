import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findNearestSiftKitRepoRoot, moduleDirname } from '../lib/paths.ts';
import { z } from '../lib/zod.ts';

const PackageJsonSchema = z.object({ version: z.string(), config: z.object({ exl3Source: z.string().min(1) }) });

// The compiled copies of this module sit at different depths under the output
// root: the flattened runtime copy and the transient source-staging copy used
// while scripts are compiled. A fixed '..','..' hop is only correct for one of
// them, and the wrong one lands on the runtime package marker, which has no version.
// Walk up to the nearest package.json named "siftkit" instead.
const moduleDirectory = moduleDirname(import.meta.url);
const packageRoot = findNearestSiftKitRepoRoot(moduleDirectory);
if (!packageRoot) {
  throw new Error(
    `No SiftKit package.json found above ${moduleDirectory}. `
    + 'The SiftKit install is incomplete: its package.json must be reachable from the compiled output.',
  );
}

const packageJson = PackageJsonSchema.parse(JSON.parse(
  readFileSync(resolve(packageRoot, 'package.json'), 'utf8'),
));

export const SIFTKIT_VERSION = packageJson.version;
export const EXL3_SOURCE = process.env.SIFTKIT_EXL3_SOURCE ?? packageJson.config.exl3Source;
export const SIFT_DEFAULT_NUM_CTX = 128_000;
export const SIFT_DEFAULT_STATUS_PORT = 4765;
/** Port the managed TabbyAPI listens on; the test runner guards it against live-instance access. */
export const SIFT_DEFAULT_ENGINE_PORT = 8098;
/** This machine's TabbyAPI checkout and exl3 runtime; the test runner forbids starting either. */
export const SIFT_DEFAULT_EXL3_WORKING_DIRECTORY = 'C:\\Users\\denys\\Documents\\GitHub\\TabbyAPI';
export const SIFT_DEFAULT_EXL3_PYTHON_PATH = 'C:\\AI\\exl3\\prod-20260924\\venv-runtime\\Scripts\\python.exe';
export const SIFT_DEFAULT_ENGINE_BASE_URL = `http://127.0.0.1:${SIFT_DEFAULT_ENGINE_PORT}`;
/** Prompt ingestion chunk size (TabbyAPI `chunk_size`). */
export const SIFT_DEFAULT_ENGINE_UBATCH_SIZE = 512;
export const SIFT_DEFAULT_ENGINE_CACHE_RAM = 8192;
/** MB of host RAM exllamav3 reserves for recurrent (linear-attention) states; mirrors TabbyAPI's own default. */
export const SIFT_DEFAULT_EXL3_RECURRENT_CACHE_RAM = 4096;
/** New presets size their RAM tiers from the model. */
export const SIFT_DEFAULT_CACHE_AUTO = true;
/** One conversation plus headroom; two alternating conversations want 1.5. */
export const SIFT_DEFAULT_CACHE_CONTEXTS = 1.1;
export const SIFT_DEFAULT_EXL3_DISK_CACHE_SIZE_MIB = 51_200;
/** Orchestrator phases share a ~2k-token prefix and a hybrid model resumes only from a stored checkpoint. */
export const SIFT_DEFAULT_EXL3_DISK_CACHE_CHECKPOINT_INTERVAL = 2_048;
export const SIFT_DEFAULT_RAM_DISK_CACHE_GIB = 10;
export const SIFT_DEFAULT_RAM_DISK_DRIVE_LETTER = 'S';
export const SIFT_DEFAULT_ENGINE_KV_CACHE_QUANTIZATION = 'f16';
export const SIFT_DEFAULT_ENGINE_REASONING_BUDGET = 10_000;
export const SIFT_DEFAULT_ENGINE_REASONING_BUDGET_MESSAGE = 'Thinking budget exhausted. You have to provide the answer now.';
export const SIFT_DEFAULT_ENGINE_SLEEP_IDLE_SECONDS = 600;
export const SIFT_DEFAULT_VISION_ENABLED = false;
/** Vision weights stay in VRAM by default; offloading them to pinned host RAM trades vision speed for VRAM. */
export const SIFT_DEFAULT_VISION_OFFLOAD = false;
/** Streaming the n-gram table from disk is exllamav3's own default; residency costs host RAM. */
export const SIFT_DEFAULT_NGRAM_RAM = false;
/** Prompt-lookup drafts of 5 tokens over MTP 3, agentic transcripts: +2% mean decode (-1.5% code, +4.6% curl). */
export const SIFT_DEFAULT_HYBRID_DRAFT_TOKENS = 5;
/** A 4096-column sparse draft head measured flat-to-slower on Flash-Next (2026-10-29), so the full head stays default. */
export const SIFT_DEFAULT_SPARSE_DRAFT_HEAD = 0;
/** 0 means no ceiling on a speculative round's decoding rows. */
export const SIFT_DEFAULT_DRAFT_MAX_ROWS = 0;
/** New presets do not feed the assistant until the user opts them in (§6.3). */
export const SIFT_DEFAULT_ASSISTANT_MEMORY = false;
/** Images kept live in context. -1 is unbounded; 0 refuses images on every path. */
export const SIFT_DEFAULT_VISION_IMAGE_RETENTION = 8;
/** 0 = no user-set cap; the model's own pixel ceiling is the only limit. */
export const SIFT_DEFAULT_VISION_MAX_IMAGE_PIXELS = 0;
/** Fallback vision encoder geometry when a preset ships no config.json. */
export const SIFT_FALLBACK_VISION_HIDDEN_SIZE = 1152;
export const SIFT_FALLBACK_VISION_INTERMEDIATE_SIZE = 4304;
export const SIFT_IMAGE_TOKEN_ESTIMATE = 2048;
/**
 * Pixels covered by one image token when a preset carries no preprocessor_config.json.
 * 16px patches merged 2x2 — the Qwen3-VL geometry the installed model uses — cover
 * 32x32 = 1024 pixels per token.
 */
export const SIFT_FALLBACK_IMAGE_PATCH_SIZE = 16;
export const SIFT_FALLBACK_IMAGE_MERGE_SIZE = 2;
export const SIFT_INPUT_CHARACTERS_PER_CONTEXT_TOKEN = 2.5;
export const SIFT_DEFAULT_PROMPT_PREFIX = 'Preserve exact technical anchors from the input when they matter: file paths, function names, symbols, commands, error text, and any line numbers or code references that are already present. Quote short code fragments exactly when that precision changes the meaning. Do not invent locations or line numbers that are not in the input.';

export const RUNTIME_OWNED_ENGINE_KEYS = [
  'BaseUrl',
  'NumCtx',
  'ModelPath',
  'Temperature',
  'TopP',
  'TopK',
  'MinP',
  'PresencePenalty',
  'RepetitionPenalty',
  'ParallelSlots',
  'Reasoning',
] as const;

export type RuntimeOwnedEngineKey = typeof RUNTIME_OWNED_ENGINE_KEYS[number];
