export type AdmissionTier = "tier1" | "tier2" | "blocked";

export type ScriptClassification = "none" | "lightweight-glue" | "runtime";

export type AdmissionBlockerCode =
  | "custom-document-types"
  | "runtime-script"
  | "required-by-enabled"
  | "live-inbound-ref";

export type AdmissionWarningCode =
  | "lightweight-glue-script"
  | "module-styles-disabled"
  | "upstream-dependency-kept-hot";

export interface InboundRefEntry {
  sourceModuleOrWorld: string;
  sourceDocKey: string;
  fieldPath: string;
  targetUuid: string;
  settingKey?: string | null;
}

export interface InboundFilterResult {
  liveRefs: InboundRefEntry[];
  ignoredProvenanceCount: number;
  ignoredCacheCount: number;
}

export interface AdmissionBlocker {
  code: AdmissionBlockerCode;
  detail: string;
  items?: string[];
}

export interface AdmissionWarning {
  code: AdmissionWarningCode;
  detail: string;
  items?: string[];
}

export interface ModuleAdmissionInput {
  moduleId: string;
  packCount: number;
  scriptClassification: ScriptClassification;
  scriptPaths?: readonly string[];
  styles?: readonly string[];
  customDocumentTypes?: readonly string[];
  requires?: readonly string[];
  requiredByEnabled?: readonly string[];
  inboundRefs?: readonly InboundRefEntry[];
}

export interface AdmissionDecision {
  moduleId: string;
  tier: AdmissionTier;
  eligible: boolean;
  packCount: number;
  blockers: AdmissionBlocker[];
  warnings: AdmissionWarning[];
  liveInboundRefs: InboundRefEntry[];
  ignoredProvenanceCount: number;
  ignoredCacheCount: number;
}
