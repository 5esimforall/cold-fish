import type { AdmissionDecision } from "./admission.d.ts";

export interface ColdPackSummary {
  moduleId: string;
  packName: string;
  collection: string;
  documentType: string;
  label: string;
  entryCount: number;
  shardFiles: string[];
  sourceBytes: number;
}

export interface VaultManifest {
  schemaVersion: 1;
  snapshotId: string;
  contentHash: string;
  builtAt: string;
  createdAt: string;
  tiers: string[];
  includedModules: string[];
  packs: ColdPackSummary[];
  totalEntries: number;
  translatedEntries: number;
  shardCount: number;
  indexPath: string;
  depsPath: string;
  auditPath: string;
  sourceDigests: Record<string, string>;
}

export interface VaultRegistry {
  schemaVersion: 1;
  activeSnapshotId: string | null;
  updatedAt: string;
}

export interface VaultSnapshotListItem {
  snapshotId: string;
  active: boolean;
  builtAt: string;
  contentHash: string;
  moduleCount: number;
  packCount: number;
  totalEntries: number;
  translatedEntries: number;
  shardCount: number;
  tiers: string[];
}

export interface VaultSnapshotListResult {
  storeDir: string;
  activeSnapshotId: string | null;
  snapshots: VaultSnapshotListItem[];
}

export interface VaultSnapshotInspectResult {
  snapshotId: string;
  active: boolean;
  manifest: VaultManifest;
  missingFiles: string[];
  healthy: boolean;
}

export interface ModuleAuditRecord {
  moduleId: string;
  dirName: string;
  title: string;
  version: string | null;
  role: "core-or-automation" | "official-book" | "third-party";
  enabledInWorld: boolean;
  packCount: number;
  primaryDocs: number;
  packsDirBytes: number;
  docsWithIntraLiveRefs: number;
  intraLiveRefCount: number;
  decision: AdmissionDecision;
}

export interface VaultAuditSummary {
  worldId: string;
  totalInstalledModules: number;
  totalEnabledModules: number;
  totalPackModules: number;
  thirdPartyModules: number;
  tier1Modules: number;
  tier1Packs: number;
  tier2Modules: number;
  tier2Packs: number;
  blockedThirdPartyModules: number;
  blockedThirdPartyPacks: number;
}

export interface VaultAuditReport {
  schemaVersion: 1;
  worldId: string;
  summary: VaultAuditSummary;
  modules: ModuleAuditRecord[];
}

export interface ColdIndexEntry {
  uuid: string;
  collection: string;
  moduleId: string;
  packName: string;
  documentType: string;
  id: string;
  name: string;
  originalName: string | null;
  img: string | null;
  shardPath: string;
  deps: string[];
  meta?: Record<string, unknown>;
}

export interface ColdShardPayload {
  schemaVersion: 1;
  collection: string;
  shardId: string;
  entries: Record<string, Record<string, unknown>>;
}

export interface LruCacheOptions {
  maxEntries: number;
  maxBytes: number;
  idleTtlMs: number;
  now?: () => number;
}

export interface LruCacheStats {
  entries: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
  idleTtlMs: number;
  hits: number;
  misses: number;
  evictions: number;
  expired: number;
  rejectedOversize: number;
}

export interface LruShardCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T, bytes: number): boolean;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
  prune(): number;
  getStats(): LruCacheStats;
}

export interface CompendiumUuidParts {
  raw: string;
  moduleId: string;
  packName: string;
  docType: string | null;
  docId: string;
}

export interface CompendiumRefHit {
  uuid: string;
  fieldPath: string;
  parts: CompendiumUuidParts;
}

export interface ClosureResolution {
  rootUuid: string;
  targetModuleId: string;
  orderedUuids: string[];
  missing: string[];
  cycles: string[][];
  externalUuids: string[];
}
