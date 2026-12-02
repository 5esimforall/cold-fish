import type { AdmissionDecision } from "./admission.d.ts";

export interface ColdPackSummary {
  moduleId: string;
  moduleTitle?: string;
  packName: string;
  collection: string;
  documentType: string;
  label: string;
  sourceBook?: string;
  entryCount: number;
  shardFiles: string[];
  sourceBytes: number;
}

export interface VaultPublicationRecord {
  code: string;
  title: string;
  moduleId: string;
  moduleTitle?: string;
  kind?: "official" | "third-party" | "homebrew";
}

export interface TruesightPublicationInput {
  id: string;
  family: string;
  familyLabel: string;
  label: string;
  title: string;
  category: string;
  aliases: string[];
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
  publications?: VaultPublicationRecord[];
  totalEntries: number;
  translatedEntries: number;
  shardCount: number;
  indexPath: string;
  depsPath: string;
  auditPath: string;
  sourceDigests: Record<string, string>;
}

export interface VaultRegistrySnapshotEntry {
  snapshotId: string;
  builtAt: string;
  contentHash: string;
  moduleCount: number;
  packCount: number;
  totalEntries: number;
  translatedEntries: number;
  shardCount: number;
  tiers: string[];
}

export interface VaultRegistry {
  schemaVersion: 1;
  activeSnapshotId: string | null;
  updatedAt: string;
  snapshots?: VaultRegistrySnapshotEntry[];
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

export interface ColdIndexEntryMeta {
  subType?: string;
  identifier?: string;
  source?: {
    book?: string;
    custom?: string;
    page?: string;
    rules?: string;
  };
  level?: number;
  school?: string;
  itemType?: {
    value?: string;
    subtype?: string;
    baseItem?: string;
  };
  rarity?: string;
  magicalBonus?: number;
  attunement?: string;
  activationType?: string;
  properties?: string[];
  materials?: {
    cost?: number;
    consumed?: boolean;
  };
  classIdentifier?: string;
  requirements?: string;
  prerequisites?: {
    level?: number;
    items?: string[];
  };
  itemGrants?: Array<Record<string, unknown>>;
  cr?: number | null;
  creatureType?: string;
  size?: string;
  legendaryActions?: number;
  compendiumSource?: string;
  automation?: {
    midi?: Record<string, unknown>;
    dae?: Record<string, unknown>;
    chris?: Record<string, unknown>;
    cpr?: Record<string, unknown>;
    gambits?: Record<string, unknown>;
  };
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
  meta?: ColdIndexEntryMeta;
}

export interface ColdVaultSealedModule {
  moduleId: string;
  title: string;
  packCount: number;
  entryCount: number;
  collections: string[];
}

export interface ColdVaultSealedState {
  active: boolean;
  snapshotId: string | null;
  contentHash: string | null;
  modules: ColdVaultSealedModule[];
}

export interface ColdEcosystemSyncSummary {
  snapshotId: string | null;
  canBrowse: boolean;
  selectedPacks: string[];
  quickInsertCount: number;
  truesightRegistered: boolean;
  publicationCount: number;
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

export interface VaultRegistryFetchResult {
  ok: boolean;
  storePath: string;
  registry: VaultRegistry | null;
  notFound?: boolean;
  error?: string;
}

export interface ColdCatalogFilter {
  text?: string;
  moduleId?: string | null;
  collection?: string | null;
  documentType?: string | null;
  thawedState?: "all" | "thawed" | "cold";
  limit?: number;
  offset?: number;
}

export interface ColdCatalogFacets {
  modules: string[];
  collections: string[];
  documentTypes: string[];
}

export interface ColdCatalogSearchResult {
  total: number;
  entries: ColdIndexEntry[];
}

export interface ColdDocumentReadResult {
  snapshotId: string;
  entry: ColdIndexEntry;
  document: Record<string, unknown>;
  fromCache: boolean;
  shardBytes: number;
  cached: boolean;
}

export interface ColdPreviewBadge {
  labelKey: string;
  value: string;
}

export interface ColdPreviewDepRef {
  uuid: string;
  name: string;
  documentType: string;
}

export interface ColdPreviewItemSection {
  itemType: string;
  identifier: string | null;
  rarity: string | null;
  price: string | null;
  weight: string | null;
  attunement: string | null;
  spellLevel: number | null;
  spellSchool: string | null;
  activation: string | null;
  range: string | null;
  duration: string | null;
  properties: string[];
  descriptionHtml: string;
  activities: Array<{ name: string; type: string }>;
  effects: Array<{ name: string; disabled: boolean }>;
  advancementCount: number;
}

export interface ColdPreviewActorAbility {
  key: string;
  labelKey: string;
  value: number;
  mod: number;
  save: number | null;
}

export interface ColdPreviewActorEmbeddedItem {
  name: string;
  type: string;
  img: string | null;
}

export interface ColdPreviewActorSection {
  actorType: string;
  cr: string | null;
  xp: number | null;
  size: string | null;
  creatureType: string | null;
  alignment: string | null;
  ac: string | null;
  hp: {
    value: number | null;
    max: number | null;
    formula: string | null;
  };
  movement: string | null;
  senses: string | null;
  languages: string | null;
  resistances: string | null;
  immunities: string | null;
  conditionImmunities: string | null;
  tokenImg: string | null;
  abilities: ColdPreviewActorAbility[];
  embeddedItems: {
    actions: ColdPreviewActorEmbeddedItem[];
    spells: ColdPreviewActorEmbeddedItem[];
    features: ColdPreviewActorEmbeddedItem[];
    equipment: ColdPreviewActorEmbeddedItem[];
  };
  biographyHtml: string;
}

export interface ColdPreviewJournalPage {
  id: string;
  name: string;
  type: string;
  level: number;
  sort: number;
  textHtml: string;
  imageSrc: string | null;
  caption: string | null;
  src: string | null;
}

export interface ColdPreviewJournalSection {
  pageCount: number;
  pages: ColdPreviewJournalPage[];
}

export interface ColdPreviewRollTableResult {
  id: string;
  range: [number, number];
  rangeLabel: string;
  text: string;
  descriptionHtml: string;
  img: string | null;
  documentUuid: string | null;
  type: string | null;
}

export interface ColdPreviewRollTableSection {
  formula: string | null;
  replacement: boolean;
  displayRoll: boolean;
  descriptionHtml: string;
  resultCount: number;
  results: ColdPreviewRollTableResult[];
}

export interface ColdPreviewSceneSection {
  width: number | null;
  height: number | null;
  gridSize: number | null;
  gridDistance: number | null;
  gridUnits: string | null;
  darkness: number;
  tokenVision: boolean;
  thumb: string | null;
  backgroundSrc: string | null;
  foregroundSrc: string | null;
  counts: {
    walls: number;
    lights: number;
    tokens: number;
    notes: number;
    sounds: number;
    tiles: number;
    drawings: number;
    regions: number;
  };
  notes: Array<{
    text: string;
    entryId: string | null;
  }>;
}

export interface ColdPreviewGenericSection {
  summaryEntries: Array<{
    label: string;
    value: string;
  }>;
  descriptionHtml: string;
}

export type ColdPreviewKind = "Item" | "Actor" | "JournalEntry" | "RollTable" | "Scene" | "Generic";

export interface ColdPreviewModel {
  uuid: string;
  collection: string;
  moduleId: string;
  packLabel: string;
  documentType: string;
  snapshotId: string;
  name: string;
  originalName: string | null;
  subtype: string | null;
  img: string | null;
  heroImg: string | null;
  sourceLabel: string | null;
  badges: ColdPreviewBadge[];
  deps: ColdPreviewDepRef[];
  kind: ColdPreviewKind;
  item?: ColdPreviewItemSection;
  actor?: ColdPreviewActorSection;
  journal?: ColdPreviewJournalSection;
  rollTable?: ColdPreviewRollTableSection;
  scene?: ColdPreviewSceneSection;
  generic?: ColdPreviewGenericSection;
}

export interface ColdVaultClientOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  getRoute?: (relPath: string) => string;
  cacheOptions?: Partial<LruCacheOptions>;
  autoPruneIntervalMs?: number;
}

export interface ColdVaultLoadedState {
  manifestSnapshotId: string | null;
  catalogSnapshotId: string | null;
  catalogEntries: number;
  depsSnapshotId: string | null;
}

export interface ColdVaultClient {
  fetchRegistry(storePath?: string): Promise<VaultRegistryFetchResult>;
  fetchManifest(storePath: string, snapshotId: string): Promise<VaultManifest>;
  fetchCatalog(storePath: string, snapshotId: string): Promise<ColdIndexEntry[]>;
  fetchDeps(storePath: string, snapshotId: string): Promise<Record<string, string[]>>;
  searchCatalog(
    storePath: string,
    snapshotId: string,
    filter?: ColdCatalogFilter,
    context?: { thawedUuids?: ReadonlySet<string> | null },
  ): Promise<ColdCatalogSearchResult>;
  getCatalogFacets(storePath: string, snapshotId: string): Promise<ColdCatalogFacets>;
  getCatalogEntry(storePath: string, snapshotId: string, uuid: string): Promise<ColdIndexEntry | null>;
  readDocument(storePath: string, snapshotId: string, uuid: string): Promise<ColdDocumentReadResult>;
  buildPreviewModel(
    storePath: string,
    snapshotId: string,
    uuid: string,
  ): Promise<{
    model: ColdPreviewModel;
    read: {
      fromCache: boolean;
      shardBytes: number;
      cached: boolean;
    };
  }>;
  reconfigureCache(options: Partial<LruCacheOptions>): void;
  pruneCache(): number;
  clearShardCache(): void;
  clearAllCaches(): void;
  getCacheStats(): LruCacheStats;
  getLoadedState(): ColdVaultLoadedState;
  dispose(): void;
}

export interface ColdFishThawFlag {
  schemaVersion: 1;
  sourceUuid: string;
  sourceModuleId: string;
  sourceCollection: string;
  snapshotId: string;
  contentHash: string | null;
  thawedAt: string;
  role: "root" | "dependency";
  rootSourceUuid: string;
}

export type ThawReuseMode = "all" | "deps" | "none";

export interface ThawOptions {
  snapshotId?: string | null;
  reuseExisting?: ThawReuseMode;
  allowMissingDeps?: boolean;
  folderId?: string | null;
  openSheet?: boolean;
}

export interface ThawPlanNode {
  uuid: string;
  collection: string;
  documentType: string;
  name: string;
  action: "create" | "reuse";
  existingWorldUuid: string | null;
  isRoot: boolean;
}

export interface ThawPlan {
  snapshotId: string;
  rootUuid: string;
  targetModuleId: string;
  nodes: ThawPlanNode[];
  createCount: number;
  reuseCount: number;
  missing: string[];
  cycles: string[][];
  externalUuids: string[];
  unsupportedTypes: string[];
}

export interface ThawDocumentSummary {
  sourceUuid: string;
  worldUuid: string;
  worldId: string;
  documentType: string;
  name: string;
  action: "created" | "reused";
  updatedForCycle?: boolean;
}

export interface ThawResult {
  snapshotId: string;
  rootSourceUuid: string;
  rootWorldUuid: string;
  rootDocument: unknown;
  documents: ThawDocumentSummary[];
  createdCount: number;
  reusedCount: number;
  cyclePatchedCount: number;
  externalUuids: string[];
  missing: string[];
  warnings: string[];
}

export interface ColdThawer {
  planThaw(uuid: string, options?: ThawOptions): Promise<ThawPlan>;
  thawEntry(uuid: string, options?: ThawOptions): Promise<ThawResult>;
  findExistingWorldDocument(
    sourceUuid: string,
    documentType: string,
  ): { uuid: string; id: string; document: unknown } | null;
  collectThawedSourceUuids(): Set<string>;
}

export interface ColdSourceModuleSnapshot {
  id: string;
  title?: string | null;
  active?: boolean;
  configured?: boolean;
  mandatory?: boolean;
  requires?: string[];
}

export interface ColdSourceDisableTarget {
  id: string;
  title: string;
  packCount: number;
  entryCount: number;
}

export type ColdSourceDisableSkipReason = "mandatory" | "requiredByMandatory" | "activeDependent";

export interface ColdSourceDisableSkipped {
  id: string;
  title: string;
  reason: ColdSourceDisableSkipReason;
  blockers: Array<{ id: string; title: string }>;
}

export interface ColdSourceDisablePlan {
  snapshotId: string | null;
  totalSealed: number;
  alreadyDisabledCount: number;
  disableable: ColdSourceDisableTarget[];
  skipped: ColdSourceDisableSkipped[];
  pendingReload: ColdSourceDisableTarget[];
  totalPacks: number;
  totalEntries: number;
}

export interface ColdSourceDisableResult {
  ok: boolean;
  cancelled: boolean;
  delegated: boolean;
  via: "mod-manager" | "cold-fish-fallback";
  plan: ColdSourceDisablePlan;
  disabledIds: string[];
  reloaded: boolean;
}

export interface LiveAuditWarning {
  collection: string;
  error: string;
}

export interface CarriedForwardModuleSummary {
  moduleId: string;
  title: string;
  packCount: number;
  entryCount: number;
  inboundLiveRefSources: string[];
}

export interface LiveWorldAuditResult {
  report: VaultAuditReport;
  warnings: LiveAuditWarning[];
  activeSnapshotId: string | null;
  carriedForwardModules: CarriedForwardModuleSummary[];
  suggestedSnapshotId: string;
}

export type SealProgressPhase =
  | "audit"
  | "read"
  | "carry-forward"
  | "assemble"
  | "upload"
  | "registry";

export interface SealProgressEvent {
  phase: SealProgressPhase;
  completed: number;
  total: number;
  currentLabel?: string;
}

export interface BrowserSealOptions {
  snapshotId?: string;
  moduleIds: string[];
  carryForwardModuleIds?: string[];
  auditResult?: LiveWorldAuditResult | null;
  activate?: boolean;
  onProgress?: (event: SealProgressEvent) => void;
  signal?: AbortSignal;
}

export interface BrowserSealResult {
  snapshotId: string;
  manifest: VaultManifest;
  registry: VaultRegistry;
  uploadedFiles: number;
  carriedForwardModules: string[];
  warnings: LiveAuditWarning[];
}

export interface FoundryFilePickerLike {
  browse(
    source: string,
    target: string,
    options?: Record<string, unknown>,
  ): Promise<{ dirs?: string[]; files?: string[] }>;
  createDirectory(
    source: string,
    target: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  upload(
    source: string,
    path: string,
    file: File,
    body?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<{ path?: string } | null | undefined>;
}

export interface VaultDataStore {
  snapshotExists(snapshotId: string): Promise<boolean>;
  readRegistry(): Promise<VaultRegistry>;
  writeSnapshotFile(snapshotId: string, relPath: string, content: string): Promise<void>;
  writeRegistry(registry: VaultRegistry): Promise<void>;
}

export interface BrowserSealer {
  auditLiveWorld(options?: {
    onProgress?: (event: SealProgressEvent) => void;
    signal?: AbortSignal;
  }): Promise<LiveWorldAuditResult>;
  sealColdSnapshot(options: BrowserSealOptions): Promise<BrowserSealResult>;
  archiveSnapshot(
    snapshotId: string,
    options?: { promoteDefaultTo?: string | null },
  ): Promise<VaultRegistry>;
}
