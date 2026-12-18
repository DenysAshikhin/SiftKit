/** Fields schema upgrades gave every stored model preset; partial test presets spread these to stay loadable. */
export const UPGRADED_PRESET_FIELDS = { SparseDraftHead: 0, CacheAuto: false, CacheContexts: 1.1, RamDiskCache: false, RamDiskCacheGiB: 10, DraftMaxRows: 0, ToolFormat: 'auto', KvOffloadLayers: 0, ProjectionStrength: 0.05 } as const;
