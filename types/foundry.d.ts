import type {
  BrowserSealOptions,
  BrowserSealResult,
  ColdCatalogFacets,
  ColdCatalogFilter,
  ColdCatalogSearchResult,
  ColdDocumentReadResult,
  ColdEcosystemSyncSummary,
  ColdIndexEntry,
  ColdPreviewModel,
  ColdSourceDisablePlan,
  ColdSourceDisableResult,
  ColdVaultSealedState,
  LiveWorldAuditResult,
  LruCacheStats,
  SealProgressEvent,
  ThawOptions,
  ThawPlan,
  ThawResult,
  TruesightPublicationInput,
  VaultManifest,
  VaultRegistry,
  VaultRegistryFetchResult,
} from "./vault.d.ts";

export interface ColdFishStatus {
  moduleId: "cold-fish";
  version: string;
  ready: boolean;
  vaultStorePath: string;
  activeSnapshotId: string | null;
  loadedSnapshotId: string | null;
  catalogLoaded: boolean;
  catalogEntries: number;
  allowPlayerBrowse: boolean;
  globalSearchPacks: string[];
  cacheBudgetMb: number;
  cacheIdleMinutes: number;
  cacheStats: LruCacheStats;
}

export interface ColdFishModuleApi {
  readonly apiVersion: 1;
  getStatus(): ColdFishStatus;
  getCacheStats(): LruCacheStats;
  clearCache(): void;
  clearShardCache(): void;
  pruneCache(): number;
  resolveActiveSnapshot(snapshotId?: string | null): Promise<{
    storePath: string;
    snapshotId: string | null;
  }>;
  listSnapshots(): Promise<VaultRegistryFetchResult>;
  activateSnapshot(snapshotId: string | null): Promise<{ snapshotId: string | null }>;
  openBrowser(options?: { tab?: "catalog" | "manage" | "seal" }): Promise<unknown>;
  auditLiveWorld(options?: {
    onProgress?: (event: SealProgressEvent) => void;
    signal?: AbortSignal;
  }): Promise<LiveWorldAuditResult>;
  sealColdSnapshot(options: BrowserSealOptions): Promise<BrowserSealResult>;
  archiveSnapshot(
    snapshotId: string,
    options?: { promoteDefaultTo?: string | null },
  ): Promise<VaultRegistry>;
  getSealedModules(): ColdVaultSealedState;
  loadSealedModules(options?: { snapshotId?: string | null; force?: boolean }): Promise<ColdVaultSealedState>;
  getGlobalSearchPacks(): string[];
  setGlobalSearchPacks(collections: string[]): Promise<string[]>;
  syncEcosystem(options?: { snapshotId?: string | null }): Promise<ColdEcosystemSyncSummary>;
  getManifest(snapshotId?: string | null): Promise<VaultManifest>;
  searchCatalog(
    filter?: ColdCatalogFilter,
    options?: { snapshotId?: string | null },
  ): Promise<ColdCatalogSearchResult>;
  getCatalogFacets(options?: { snapshotId?: string | null }): Promise<ColdCatalogFacets>;
  getCatalogEntry(
    uuid: string,
    options?: { snapshotId?: string | null },
  ): Promise<ColdIndexEntry | null>;
  readDocument(
    uuid: string,
    options?: { snapshotId?: string | null },
  ): Promise<ColdDocumentReadResult>;
  buildPreviewModel(
    uuid: string,
    options?: { snapshotId?: string | null },
  ): Promise<{
    model: ColdPreviewModel;
    read: {
      fromCache: boolean;
      shardBytes: number;
      cached: boolean;
    };
  }>;
  openPreview(
    uuid: string,
    options?: { snapshotId?: string | null },
  ): Promise<unknown>;
  planThaw(uuid: string, options?: ThawOptions): Promise<ThawPlan>;
  thawEntry(uuid: string, options?: ThawOptions): Promise<ThawResult>;
  inspectSealedSourceModules(options?: {
    snapshotId?: string | null;
    force?: boolean;
  }): Promise<ColdSourceDisablePlan>;
  disableSealedSourceModules(options?: {
    snapshotId?: string | null;
    preferFallback?: boolean;
  }): Promise<ColdSourceDisableResult>;
}

export interface ColdWorldDocumentLike {
  id: string;
  _id?: string;
  uuid: string;
  name?: string;
  type?: string;
  visible?: boolean;
  flags?: Record<string, Record<string, unknown> | undefined>;
  _stats?: {
    compendiumSource?: string;
    duplicateSource?: string;
  };
  sheet?: {
    render(force?: boolean): unknown;
  };
  pages?: ColdWorldCollectionLike | Record<string, unknown>[];
  items?: ColdWorldCollectionLike | Record<string, unknown>[];
  results?: ColdWorldCollectionLike | Record<string, unknown>[];
  notes?: ColdWorldCollectionLike | Record<string, unknown>[];
  effects?: ColdWorldCollectionLike | Record<string, unknown>[];
  tokens?: ColdWorldCollectionLike | Record<string, unknown>[];
  tiles?: ColdWorldCollectionLike | Record<string, unknown>[];
  drawings?: ColdWorldCollectionLike | Record<string, unknown>[];
  lights?: ColdWorldCollectionLike | Record<string, unknown>[];
  walls?: ColdWorldCollectionLike | Record<string, unknown>[];
  sounds?: ColdWorldCollectionLike | Record<string, unknown>[];
  templates?: ColdWorldCollectionLike | Record<string, unknown>[];
  regions?: ColdWorldCollectionLike | Record<string, unknown>[];
  testUserPermission?(
    user: unknown,
    permission: string | number,
    options?: Record<string, unknown>,
  ): boolean;
  updateEmbeddedDocuments?(
    embeddedName: string,
    updates: Record<string, unknown>[],
    context?: Record<string, unknown>,
  ): Promise<unknown>;
  update?(data: Record<string, unknown>, context?: Record<string, unknown>): Promise<unknown>;
  delete?(context?: Record<string, unknown>): Promise<unknown>;
}

export interface ColdDocumentClassLike {
  documentName?: string;
  implementation?: ColdDocumentClassLike;
  canUserCreate?(user: unknown): boolean;
  createDocuments(
    data: Record<string, unknown>[],
    context?: Record<string, unknown>,
  ): Promise<ColdWorldDocumentLike[]>;
  fromDropData?(
    data: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  new?(data?: Record<string, unknown>, context?: Record<string, unknown>): ColdWorldDocumentLike;
}

export interface ColdWorldCollectionLike {
  contents?: ColdWorldDocumentLike[];
  get?(id: string): ColdWorldDocumentLike | undefined;
  values?(): IterableIterator<ColdWorldDocumentLike>;
  [Symbol.iterator]?(): IterableIterator<ColdWorldDocumentLike>;
}

export interface QuickInsertApi {
  hasIndex?: boolean;
  searchLib?: {
    index?: {
      everything?: unknown[];
      getSize?: () => number;
    };
    addItem?: (item: unknown) => void;
    removeItem?: (uuid: string) => void;
    replaceItem?: (item: unknown) => void;
    search?: (text: string, filter?: ((result: unknown) => boolean) | null, max?: number) => unknown[];
  };
}

declare module "fvtt-types/configuration" {
  interface ModuleConfig {
    "cold-fish": {
      api?: ColdFishModuleApi;
    };
    truesight: {
      api?: {
        catalog?: {
          registerPackProvider?: (providerId: string, packs: Map<string, unknown>) => void;
          unregisterPackProvider?: (providerId: string) => void;
          registerPublications?: (providerId: string, publications: TruesightPublicationInput[]) => void;
          unregisterPublications?: (providerId: string) => void;
        };
      };
    };
    "mod-manager": {
      api?: {
        apiVersion?: number;
        open?: (options?: {
          filter?: string;
          query?: string;
          action?: "disable-cold-vault" | null;
        }) => Promise<unknown>;
      };
    };
  }

  interface SettingConfig {
    "cold-fish.vaultStorePath": string;
    "cold-fish.activeSnapshotId": string;
    "cold-fish.globalSearchPacks": string;
    "cold-fish.cacheBudgetMb": number;
    "cold-fish.cacheIdleMinutes": number;
    "cold-fish.allowPlayerBrowse": boolean;
  }

  namespace Hooks {
    interface HookConfig {
      coldFishSnapshotChanged: (payload: { snapshotId: string | null; storePath: string }) => void;
      coldFishGlobalSearchChanged: (payload: { packs: string[] }) => void;
      "QuickInsert:IndexCompleted": (qi: QuickInsertApi) => void;
    }
  }
}

declare global {
  var QuickInsert: QuickInsertApi | undefined;
}
