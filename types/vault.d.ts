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
  createdAt: string;
  packs: ColdPackSummary[];
  totalEntries: number;
  sourceDigests: Record<string, string>;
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
