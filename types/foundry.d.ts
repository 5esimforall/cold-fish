import type {
  ColdCatalogFacets,
  ColdCatalogFilter,
  ColdCatalogSearchResult,
  ColdDocumentReadResult,
  ColdEcosystemSyncSummary,
  ColdIndexEntry,
  ColdPreviewModel,
  ColdVaultSealedState,
  LruCacheStats,
  ThawOptions,
  ThawPlan,
  ThawResult,
  VaultManifest,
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
  openBrowser(options?: { tab?: "catalog" | "manage" }): Promise<unknown>;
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
}

declare global {
  interface FoundryWorldDocumentLike {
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
    pages?: FoundryWorldCollectionLike | Record<string, unknown>[];
    items?: FoundryWorldCollectionLike | Record<string, unknown>[];
    results?: FoundryWorldCollectionLike | Record<string, unknown>[];
    notes?: FoundryWorldCollectionLike | Record<string, unknown>[];
    effects?: FoundryWorldCollectionLike | Record<string, unknown>[];
    tokens?: FoundryWorldCollectionLike | Record<string, unknown>[];
    tiles?: FoundryWorldCollectionLike | Record<string, unknown>[];
    drawings?: FoundryWorldCollectionLike | Record<string, unknown>[];
    lights?: FoundryWorldCollectionLike | Record<string, unknown>[];
    walls?: FoundryWorldCollectionLike | Record<string, unknown>[];
    sounds?: FoundryWorldCollectionLike | Record<string, unknown>[];
    templates?: FoundryWorldCollectionLike | Record<string, unknown>[];
    regions?: FoundryWorldCollectionLike | Record<string, unknown>[];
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

  interface FoundryDocumentClassLike {
    documentName?: string;
    implementation?: FoundryDocumentClassLike;
    canUserCreate?(user: unknown): boolean;
    createDocuments(
      data: Record<string, unknown>[],
      context?: Record<string, unknown>,
    ): Promise<FoundryWorldDocumentLike[]>;
    fromDropData?(
      data: Record<string, unknown>,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
    new?(data?: Record<string, unknown>, context?: Record<string, unknown>): FoundryWorldDocumentLike;
  }

  interface FoundryWorldCollectionLike {
    contents?: FoundryWorldDocumentLike[];
    get?(id: string): FoundryWorldDocumentLike | undefined;
    values?(): IterableIterator<FoundryWorldDocumentLike>;
    [Symbol.iterator]?(): IterableIterator<FoundryWorldDocumentLike>;
  }

  class FoundryApplicationV2 {
    constructor(options?: Record<string, unknown>);
    element?: HTMLElement | null;
    rendered?: boolean;
    position?: Record<string, unknown>;
    render(force?: boolean, options?: Record<string, unknown>): Promise<unknown>;
    close(options?: Record<string, unknown>): Promise<unknown>;
    _renderHTML(context?: unknown, options?: unknown): Promise<HTMLElement>;
    _replaceHTML(result: HTMLElement, content: HTMLElement, options?: unknown): void;
    _onRender(context?: unknown, options?: unknown): void;
    _onClose(options?: unknown): Promise<void> | void;
  }

  var Hooks: {
    on(hook: string, fn: (...args: unknown[]) => unknown): number;
    once(hook: string, fn: (...args: unknown[]) => unknown): number;
    off(hook: string, idOrFn: number | ((...args: unknown[]) => unknown)): void;
    callAll(hook: string, ...args: unknown[]): boolean;
  };

  var foundry: {
    applications?: {
      api?: {
        ApplicationV2?: typeof FoundryApplicationV2;
      };
      ux?: {
        TextEditor?: {
          implementation?: {
            enrichHTML?(content: string, options?: Record<string, unknown>): Promise<string>;
          };
        };
      };
    };
    utils?: {
      deepClone?<T>(value: T): T;
      getRoute?(path: string): string;
      cleanHTML?(html: string): string;
    };
  } | undefined;

  var TextEditor: {
    enrichHTML?(content: string, options?: Record<string, unknown>): Promise<string>;
  } | undefined;

  var ui: {
    notifications?: {
      info?(msg: string): void;
      warn?(msg: string): void;
      error?(msg: string): void;
    };
    compendium?: {
      render?(force?: boolean): unknown;
    };
  } | undefined;

  var Item: FoundryDocumentClassLike | undefined;
  var Actor: FoundryDocumentClassLike | undefined;
  var JournalEntry: FoundryDocumentClassLike | undefined;
  var RollTable: FoundryDocumentClassLike | undefined;
  var Scene: FoundryDocumentClassLike | undefined;
  var Macro: FoundryDocumentClassLike | undefined;
  var Playlist: FoundryDocumentClassLike | undefined;
  var Cards: FoundryDocumentClassLike | undefined;

  var game: {
    version?: string;
    system?: { id?: string; version?: string };
    user?: {
      id?: string;
      name?: string;
      isGM?: boolean;
    };
    items?: FoundryWorldCollectionLike;
    actors?: FoundryWorldCollectionLike;
    journal?: FoundryWorldCollectionLike;
    tables?: FoundryWorldCollectionLike;
    scenes?: FoundryWorldCollectionLike;
    macros?: FoundryWorldCollectionLike;
    playlists?: FoundryWorldCollectionLike;
    cards?: FoundryWorldCollectionLike;
    folders?: FoundryWorldCollectionLike;
    modules?: {
      get(id: string): { id: string; title?: string; version: string; active: boolean; api?: unknown } | undefined;
      [Symbol.iterator]?(): IterableIterator<{ id: string; title?: string; version: string; active: boolean; api?: unknown }>;
    };
    packs?: {
      get?(id: string): unknown;
    };
    settings?: {
      register(namespace: string, key: string, data: Record<string, unknown>): void;
      registerMenu?(namespace: string, key: string, data: Record<string, unknown>): void;
      get(namespace: string, key: string): unknown;
      set(namespace: string, key: string, value: unknown): Promise<unknown>;
    };
    i18n?: {
      lang?: string;
      localize(key: string): string;
      format(key: string, data?: Record<string, unknown>): string;
    };
  };

  var CONFIG: Record<string, { documentClass?: FoundryDocumentClassLike } | undefined> | undefined;
  var QuickInsert: {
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
  } | undefined;
}
