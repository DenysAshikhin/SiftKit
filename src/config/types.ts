import type {
  DashboardConfig as ContractDashboardConfig,
  AssistantConfig as ContractAssistantConfig,
  Exl3EngineConfig as ContractExl3EngineConfig,
  Exl3RamDiskConfig as ContractExl3RamDiskConfig,
  GmailConfig as ContractGmailConfig,
  InferenceBackendId as ContractInferenceBackendId,
  InferenceConfig as ContractInferenceConfig,
  InferenceProcessState as ContractInferenceProcessState,
  InferenceModelState as ContractInferenceModelState,
  InferenceThinkingConfig as ContractInferenceThinkingConfig,
  ModelKvCacheQuantization as ContractModelKvCacheQuantization,
  ModelPresetSettings as ContractModelPresetSettings,
  ModelRuntimePreset as ContractModelRuntimePreset,
  RuntimeEngineConfig as ContractRuntimeEngineConfig,
  ServerModelPresetsConfig as ContractServerModelPresetsConfig,
  SiftConfig as ContractSiftConfig,
} from '@siftkit/contracts';
import { InferenceBackendIdSchema } from '@siftkit/contracts';
import type { OperationModeAllowedTools, SiftPreset } from '../presets.ts';

/**
 * The engine-axis schema every runtime parse goes through, re-exported from the contracts
 * package so config, run state and CLI surfaces share one enum rather than local literals.
 * The SQLite CHECK constraints in state/runtime-db.ts are the one unavoidable restatement.
 */
export { InferenceBackendIdSchema };
export type InferenceBackendId = ContractInferenceBackendId;
export type InferenceProcessState = ContractInferenceProcessState;
export type InferenceModelState = ContractInferenceModelState;
export type InferenceThinkingConfig = ContractInferenceThinkingConfig;
export type InferenceConfig = ContractInferenceConfig;
export type Exl3EngineConfig = ContractExl3EngineConfig;
export type Exl3RamDiskConfig = ContractExl3RamDiskConfig;
export type RuntimeEngineConfig = ContractRuntimeEngineConfig;
export type ModelKvCacheQuantization = ContractModelKvCacheQuantization;
export type ModelPresetSettings = ContractModelPresetSettings;
export type ModelRuntimePreset = ContractModelRuntimePreset;
export type ServerModelPresetsConfig = ContractServerModelPresetsConfig;
export type SiftConfig = ContractSiftConfig;
export type DashboardConfig = ContractDashboardConfig;
export type AssistantConfig = ContractAssistantConfig;
export type GmailConfig = ContractGmailConfig;

export type {
  WebSearchProviderId,
  WebSearchProviderSettings,
  WebSearchConfig,
} from '../web-search/types.ts';

export type DashboardModelRuntimePreset = ModelRuntimePreset;
export type DashboardRuntimeEngineConfig = RuntimeEngineConfig;
export type DashboardOperationModeAllowedTools = OperationModeAllowedTools;
export type DashboardPreset = SiftPreset;

export type NormalizationInfo = {
  changed: boolean;
};
