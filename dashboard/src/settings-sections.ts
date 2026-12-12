export type SettingsSectionId =
  | 'general'
  | 'tool-policy'
  | 'presets'
  | 'interactive'
  | 'web-search'
  | 'model-presets'
  | 'assistant'
  | 'extensions';

export type SettingsFieldLayout = 'full' | 'half' | 'quarter';

export type SettingsFieldDescriptor = {
  label: string;
  layout: SettingsFieldLayout;
  helpText?: string;
};

export type SettingsSectionDescriptor = {
  id: SettingsSectionId;
  icon: string;
  title: string;
  summary: string;
  fields: SettingsFieldDescriptor[];
};

export const POLICY_MODE_OPTIONS = ['conservative', 'aggressive'] as const;
export const VISION_OFFLOAD_LABEL = 'Keep vision weights in RAM';
export const NGRAM_RAM_LABEL = 'Keep n-gram table in RAM';
export const KV_OFFLOAD_LABEL = 'KV layers in RAM';
export const TOOL_FORMAT_LABEL = 'Tool call format';
export const HYBRID_DRAFT_TOKENS_LABEL = 'Hybrid draft tokens';
export const DRAFT_MAX_ROWS_LABEL = 'Draft max rows';
export const SPARSE_DRAFT_HEAD_LABEL = 'Sparse draft head';
export const CACHE_AUTO_LABEL = 'Auto-size caches';
export const CACHE_CONTEXTS_LABEL = 'Full contexts in RAM';
export const RAM_DISK_CACHE_LABEL = 'RAM disk cache';
export const RAM_DISK_SIZE_LABEL = 'RAM disk size (GiB)';
export const RAM_DISK_SHARING_NOTE = 'The RAM-disk presets in use (active, and those task presets name) share one RAM disk, sized to their total.';

export const SETTINGS_SECTION_ORDER: SettingsSectionId[] = [
  'general',
  'tool-policy',
  'presets',
  'interactive',
  'web-search',
  'model-presets',
  'assistant',
  'extensions',
];

export const SETTINGS_SECTIONS: Record<SettingsSectionId, SettingsSectionDescriptor> = {
  general: {
    id: 'general',
    icon: 'â—‰',
    title: 'General',
    summary: 'Version, inference CPU threads, policy, and default prompt framing.',
    fields: [
      { label: 'Version', layout: 'quarter', helpText: 'Stored config schema version for this SiftKit installation.' },
      { label: 'Tabby/EXL3 CPU threads', layout: 'quarter', helpText: 'CPU worker threads used for offloaded MoE experts across all managed Tabby/EXL3 presets. Leave blank for automatic selection. Save settings, then use Restart backend to apply. External inference servers are configured separately.' },
      { label: 'Policy Mode', layout: 'quarter', helpText: 'Controls how assertive SiftKit should be. Conservative favors visible evidence and lower-risk compression; aggressive allows bolder decisions.' },
      { label: 'Raw log retention', layout: 'quarter', helpText: 'Keeps raw runtime logs and request artifacts instead of trimming them more aggressively.' },
      { label: 'Expand reads', layout: 'half', helpText: 'When enabled, repeated narrow file reads can be expanded before execution. When disabled, SiftKit runs the requested read window unchanged while still tracking overlap.' },
      { label: 'Prompt prefix', layout: 'full', helpText: 'Default instruction prefix prepended to summarization and compression prompts.' },
    ],
  },
  'tool-policy': {
    id: 'tool-policy',
    icon: 'T',
    title: 'Tool Policy',
    summary: 'Global per-operation-mode tool allowlist applied before each preset whitelist.',
    fields: [
      { label: 'Operation mode tool policy', layout: 'full', helpText: 'Globally allowed tools per operation mode. Each preset can only use tools that are also enabled here for its mode.' },
    ],
  },
  presets: {
    id: 'presets',
    icon: 'P',
    title: 'Presets',
    summary: 'Configurable runtime presets for CLI and web execution families, prompts, tool access, and surface visibility.',
    fields: [
      { label: 'Preset library', layout: 'full', helpText: 'Built-in presets can be edited but not deleted. User-defined presets can be added, edited, and deleted.' },
      {
        label: 'Assistant memory',
        layout: 'quarter',
        helpText:
          'Feed this presetâ€™s chats into assistant memory, and inject relevant remembered '
          + 'context into its prompts. Off by default.',
      },
    ],
  },
  interactive: {
    id: 'interactive',
    icon: 'âŒ˜',
    title: 'Interactive',
    summary: 'Thresholds, idle transcript behavior, and wrapped commands for interactive sessions.',
    fields: [
      { label: 'MinCharsForSummary', layout: 'quarter', helpText: 'Minimum character count before SiftKit considers summarizing interactive output.' },
      { label: 'MinLinesForSummary', layout: 'quarter', helpText: 'Minimum line count before interactive output is eligible for summarization.' },
      { label: 'Interactive IdleTimeoutMs', layout: 'half', helpText: 'Idle window before the interactive session is considered ready for summarization or cleanup.' },
      { label: 'MaxTranscriptChars', layout: 'half', helpText: 'Maximum transcript size retained for an interactive session before trimming is needed.' },
      { label: 'Wrapped commands', layout: 'full', helpText: 'Commands that should run inside the interactive wrapper instead of raw shell passthrough.' },
      { label: 'Interactive enabled', layout: 'half', helpText: 'Turns the interactive command/session capture features on or off.' },
      { label: 'Interactive transcript retention', layout: 'half', helpText: 'Keeps stored interactive transcripts after sessions complete.' },
    ],
  },
  'web-search': {
    id: 'web-search',
    icon: 'W',
    title: 'Web Search',
    summary: 'Tavily + Firecrawl providers, failover order, API keys, limits, and usage.',
    fields: [
      { label: 'Primary provider', layout: 'half', helpText: 'Provider tried first. The other is the failover when the primary errors or runs out of credits.' },
      { label: 'Web search enabled by default', layout: 'half', helpText: 'Whether new chat/research sessions start with web search turned on.' },
      { label: 'Tavily enabled', layout: 'half', helpText: 'Include Tavily in the search failover chain.' },
      { label: 'Tavily API key', layout: 'full', helpText: 'Tavily API key. Sent as an Authorization: Bearer header; never written to logs.' },
      { label: 'Firecrawl enabled', layout: 'half', helpText: 'Include Firecrawl in the search failover chain.' },
      { label: 'Firecrawl API key', layout: 'full', helpText: 'Firecrawl API key. Sent as an Authorization: Bearer header; never written to logs.' },
      { label: 'Result count', layout: 'quarter', helpText: 'Number of results requested per search (1-20).' },
      { label: 'Timeout ms', layout: 'quarter', helpText: 'Per-request timeout for search and page fetches.' },
      { label: 'Fetch max pages', layout: 'quarter', helpText: 'Maximum pages a single research step will fetch.' },
      { label: 'Fetch max characters', layout: 'quarter', helpText: 'Maximum characters retained from a fetched page.' },
      { label: 'Usage', layout: 'full', helpText: 'Local searches executed this month/all-time, plus remote provider credit usage.' },
    ],
  },
  'model-presets': {
    id: 'model-presets',
    icon: 'ðŸ› ',
    title: 'Model Presets',
    summary: 'Named model/runtime combinations for the EXL3 inference engine.',
    fields: [
      { label: 'Model preset', layout: 'full', helpText: 'Named model/runtime presets. The selected preset is the draft source of truth and becomes the active saved runtime config when you save settings.' },
      { label: 'Preset name', layout: 'half', helpText: 'User-facing label for the selected model/runtime preset.' },
      { label: 'External inference server', layout: 'half', helpText: 'Uses the Base URL as an already-running inference server and skips local process launch.' },
      { label: 'Base URL', layout: 'half', helpText: 'HTTP endpoint used for readiness checks and inference requests.' },
      { label: TOOL_FORMAT_LABEL, layout: 'quarter', helpText: 'TabbyAPI tool-call parser that turns the model\'s tool markup into tool calls (`TABBY_MODEL_TOOL_FORMAT`), e.g. `qwen3_coder` or `hermes`. `auto` lets Tabby detect it from the model; an unknown name disables tool-call parsing. Blank stores `auto`.' },
      { label: 'Model directory (EXL3)', layout: 'full', helpText: 'EXL3 model directory name or path resolved beneath the configured Tabby model root.' },
      { label: 'NumCtx', layout: 'quarter', helpText: 'Upper bound for prompt context. Higher values consume more memory.' },
      { label: 'Compaction reserve', layout: 'quarter', helpText: 'Context tokens held back for the compaction summary. A transcript is compacted once the prompt passes NumCtx minus this reserve, so a larger reserve compacts sooner. Clamped to half of NumCtx.' },
      { label: 'NcpuMoe', layout: 'quarter', helpText: 'Number of cold MoE experts per layer placed in host RAM and computed on the CPU by EXL3. Set 0 to keep all experts on the GPU.' },
      { label: KV_OFFLOAD_LABEL, layout: 'quarter', helpText: 'Move the first N eligible KV layers to pinned system RAM. Zero keeps active KV in VRAM. EXL3 applies the same limit separately to the draft model.' },
      { label: 'ParallelSlots', layout: 'quarter', helpText: 'Concurrent generation lanes exposed as the EXL3 maximum batch size.' },
      { label: 'ReviewerSlot', layout: 'quarter', helpText: 'One extra EXL3 lane for auto-approval verdicts, so a verdict runs beside the agent instead of displacing it. Costs VRAM; the scheduler still runs ParallelSlots requests.' },
      { label: 'UBatchSize', layout: 'quarter', helpText: 'Prompt-ingestion chunk size used by EXL3.' },
      { label: 'CacheRam', layout: 'quarter', helpText: 'Host RAM reserved for the exllamav3 pinned second-tier page cache (`TABBY_MEMORY_SYSMEM_KV_CACHE`), which tensor parallel rejects. Counts as shared GPU memory on Windows because the tier is page-locked. Disabled while Auto-size caches is on.' },
      { label: 'CacheRecurrentRam', layout: 'quarter', helpText: 'Host RAM for exllamav3 recurrent (linear-attention) states, in MiB; maps to `TABBY_MEMORY_SYSMEM_RECURRENT_CACHE`. Only allocated for hybrid/linear-attention models, which need one state per ParallelSlots lane, so raise it alongside ParallelSlots. Disabled while Auto-size caches is on; raise Full contexts in RAM instead.' },
      { label: RAM_DISK_CACHE_LABEL, layout: 'quarter', helpText: 'Keeps this preset\'s prompt cache on a SiftKit-managed RAM disk (Arsenal Image Mounter) instead of the RAM tiers, so swapping between models keeps both caches. Replaces the other cache controls while on. Mounting needs administrator approval.' },
      { label: RAM_DISK_SIZE_LABEL, layout: 'quarter', helpText: `This preset's share of the RAM disk in GiB. Size it to at least one full context of this model. ${RAM_DISK_SHARING_NOTE}` },
      { label: CACHE_AUTO_LABEL, layout: 'quarter', helpText: 'Sizes CacheRam and CacheRecurrentRam from the model\'s config.json so the RAM tiers hold "Full contexts in RAM" contexts of NumCtx tokens. The manual values are kept for when this is off.' },
      { label: CACHE_CONTEXTS_LABEL, layout: 'quarter', helpText: 'Recommended: 1.1 for a single conversation. 1.5 when two alternate (e.g. orchestrator and worker): only the idle conversation\'s KV moves to RAM, but its last snapshot must outlast every per-request snapshot the active one makes. Models without linear-attention layers keep no snapshots, so 1.1 covers two alternating conversations. Auto ignores ParallelSlots: count each lane\'s conversation.' },
      { label: 'Disk cache directory', layout: 'half', helpText: 'Persistent third cache tier on disk (`TABBY_MEMORY_DISK_CACHE_DIR`). KV pages and recurrent checkpoints survive Tabby restarts, so a reloaded model reuses earlier prompt prefixes. Empty turns it off. Needs CacheRam above 0 and a SiftKit-managed launch. SiftKit drains it to disk before every stop.' },
      { label: 'Disk cache size (MiB)', layout: 'quarter', helpText: 'Budget for the whole disk cache directory (`TABBY_MEMORY_DISK_CACHE_SIZE`); least recently used entries are removed to fit. Presets sharing a directory must use the same size.' },
      { label: 'Disk checkpoint spacing', layout: 'quarter', helpText: 'Tokens between recurrent checkpoints kept on disk for hybrid models (`TABBY_MEMORY_DISK_CACHE_CHECKPOINT_INTERVAL`). A resumed prompt replays at most this many tokens; smaller values use much more disk, since each checkpoint stores the full recurrent state (often over 100 MiB).' },
      { label: NGRAM_RAM_LABEL, layout: 'quarter', helpText: 'Holds the hashed n-gram embedding table of a PLE model in host RAM (`TABBY_MODEL_NGRAM_RAM`) instead of streaming rows from disk on every forward. Costs tens of GB of RAM and no VRAM; models without such a table ignore it.' },
      { label: 'KV cache quant', layout: 'quarter', helpText: 'Selects the TabbyAPI cache and draft-cache modes for the managed model.' },
      { label: 'Temperature', layout: 'quarter', helpText: 'Lower is more deterministic; higher adds variance.' },
      { label: 'TopP', layout: 'quarter', helpText: 'Probability mass retained during nucleus sampling.' },
      { label: 'TopK', layout: 'quarter', helpText: 'Token shortlist size before sampling.' },
      { label: 'MinP', layout: 'quarter', helpText: 'Minimum probability floor for candidate tokens.' },
      { label: 'PresencePenalty', layout: 'quarter', helpText: 'Penalizes tokens that have already appeared.' },
      { label: 'RepetitionPenalty', layout: 'quarter', helpText: 'Reduces repetition by damping reused token sequences.' },
      { label: 'Reasoning', layout: 'quarter', helpText: 'Controls whether model reasoning is enabled or disabled.' },
      { label: 'Reasoning effort', layout: 'quarter', helpText: 'Sent as `reasoning_effort`. On Qwen3.8 templates, `xhigh` asks the model to validate assumptions and weigh alternatives, `low` asks for brief thinking, and `medium` injects no guidance at all. An identified model offers only the levels its chat template names; otherwise, or when unlocked, every level is offered.' },
      { label: 'Reasoning content', layout: 'quarter', helpText: 'When enabled, assistant history replays include non-empty `reasoning_content` alongside the visible assistant content.' },
      { label: 'Preserve thinking', layout: 'quarter', helpText: 'When enabled, historical thinking traces can be reused across turns.' },
      { label: 'Maintain per step thinking', layout: 'quarter', helpText: 'When enabled, all visible thinking blocks are retained. When disabled, only the latest thinking block remains in the transcript.' },
      { label: 'Enable speculative decoding', layout: 'quarter', helpText: 'Enables EXL3 speculative decoding for this managed preset.' },
      { label: 'SpeculativeDraftMax', layout: 'quarter', helpText: 'Maximum draft-model token count used by EXL3 speculative decoding.' },
      { label: 'SpeculativeDynamic', layout: 'quarter', helpText: 'Adapts each job\'s draft window from its acceptance rate, using SpeculativeDraftMax as the ceiling.' },
      { label: HYBRID_DRAFT_TOKENS_LABEL, layout: 'quarter', helpText: 'When the reply repeats a passage of its context verbatim (edits, quoted text, tool arguments), drafts this many tokens of the earlier continuation in one verification pass (`TABBY_DRAFT_MODEL_HYBRID_DRAFT_TOKENS`). Works with or without speculative decoding; 0 turns it off.' },
      { label: DRAFT_MAX_ROWS_LABEL, layout: 'quarter', helpText: 'Ceiling on the decoding rows of a speculative round, requests in the batch times (1 + draft tokens) (`TABBY_DRAFT_MODEL_DRAFT_MAX_ROWS`). The draft window shrinks as more requests run at once; a lone request keeps the full draft. 0 means no ceiling.' },
      { label: SPARSE_DRAFT_HEAD_LABEL, layout: 'quarter', helpText: 'MTP drafts through a sparse LM head of this many most-frequent vocabulary columns (`TABBY_DRAFT_MODEL_SPARSE_DRAFT_HEAD`), e.g. 4096 or 8192; exllamav3 clamps a larger value to the vocabulary size. Verification keeps the full head, so output is unchanged; only draft latency moves. 0 keeps the full head.' },
      { label: 'ReasoningBudget', layout: 'quarter', helpText: 'When reasoning is enabled, the engine ends thinking at this many tokens by injecting the budget message, then the model answers.' },
      { label: 'ReasoningBudgetMessage', layout: 'full', helpText: 'The message injected when the reasoning budget is exhausted.' },
      { label: 'StartupTimeoutMs', layout: 'quarter', helpText: 'Maximum time allowed for managed engine startup before the attempt is treated as failed.' },
      { label: 'HealthcheckTimeoutMs', layout: 'quarter', helpText: 'Maximum wait for an individual health probe before it is treated as failed.' },
      { label: 'HealthcheckIntervalMs', layout: 'quarter', helpText: 'Delay between consecutive health probes while waiting for readiness.' },
      { label: 'IdleAction', layout: 'quarter', helpText: 'What happens when the model goes idle: stay resident or fully unload.' },
      { label: 'SleepIdleSeconds', layout: 'quarter', helpText: 'Seconds of idleness before the configured action runs. Ignored while the model stays resident.' },
      { label: 'Vision enabled', layout: 'quarter', helpText: 'Enables image input for this model preset when the selected model exposes a supported vision encoder.' },
      { label: VISION_OFFLOAD_LABEL, layout: 'quarter', helpText: 'Stores the vision tower in pinned system RAM instead of VRAM and streams it to the GPU per image. Frees VRAM at the cost of slower image requests; text-only requests are unaffected.' },
      { label: 'Max image size (MP)', layout: 'quarter', helpText: 'Maximum image area before downscaling, in megapixels. Set `0` to use the model ceiling.' },
      { label: 'Vision image retention', layout: 'quarter', helpText: 'Number of recent images kept in context. Use `-1` for all images or `0` to refuse images.' },
    ],
  },
  assistant: {
    id: 'assistant',
    icon: 'A',
    title: 'Assistant',
    summary: 'Proactive memory, question policy, pending proof validation, and memory history.',
    fields: [
      { label: 'Export memory', layout: 'full', helpText: 'Writes a portable zip of the memory graph. Including decrypted evidence blobs produces a readable copy of every screenshot and transcript in the archive.' },
      { label: 'Backup', layout: 'full', helpText: 'Writes a restorable zip whose evidence key is sealed to this Windows account, so blobs are readable only on this machine.' },
      { label: 'Restore', layout: 'full', helpText: 'Replaces the current assistant memory with the uploaded archive. The preview reports the archive contents before anything is overwritten.' },
      { label: 'Factory reset', layout: 'full', helpText: 'Erases every assertion, projection, question, and evidence blob for this owner. The preview counts what is destroyed; the reset itself cannot be undone.' },
    ],
  },
  extensions: {
    id: 'extensions',
    icon: 'E',
    title: 'Extensions',
    summary: 'Optional integrations, Gmail first: the linked setup steps, the OAuth client paste, connected mailboxes, and their token expiry.',
    fields: [
      {
        label: 'Gmail setup steps',
        layout: 'full',
        helpText: 'The five linked steps Google requires, in order, each opening its console.cloud.google.com page from a cold install: project, Gmail API, OAuth consent screen with the read-only scope and test users, a Desktop app client, then the consent itself.',
      },
      {
        label: 'OAuth client',
        layout: 'full',
        helpText: 'Mail cannot be authorized with an API key, so there is no API-key field: paste the downloaded client_secret_*.json whole (or its id and secret), and SiftKit seals it on this machine and runs the OAuth consent itself.',
      },
      {
        label: 'Mailboxes',
        layout: 'full',
        helpText: 'One row per connected mailbox: address, the gmail.readonly scope it was granted, when it was authorized, the expiry countdown, the last error, and revoke. Read-only is mechanical, so no write path exists to grant by accident.',
      },
      {
        label: 'Token expiry',
        layout: 'full',
        helpText: 'While the consent screen stays in Testing Google expires the refresh token 7 days after consent, so the card counts those days down and asks to reconnect before they run out. Publishing to In production removes the weekly reconnect.',
      },
      {
        label: 'Credential sealing',
        layout: 'full',
        helpText: 'The client secret and refresh tokens are sealed with the Windows data protector and never leave this machine or reach the dashboard. Storing them unsealed is opt-in and shown as a red badge; a machine that cannot seal at all says why instead of saving nothing.',
      },
    ],
  },
};

export function getSettingsFieldDescriptor(sectionId: SettingsSectionId, label: string): SettingsFieldDescriptor {
  const field = SETTINGS_SECTIONS[sectionId].fields.find((entry) => entry.label === label);
  if (!field) {
    throw new Error(`Missing settings field descriptor for ${sectionId}:${label}`);
  }
  return field;
}

export const SETTINGS_TOOLTIP_LABELS = SETTINGS_SECTION_ORDER.flatMap((sectionId) => (
  SETTINGS_SECTIONS[sectionId].fields.map((field) => field.label)
));
