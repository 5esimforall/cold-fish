import type {
  ColdCatalogFacets,
  ColdCatalogFilter,
  ColdCatalogSearchResult,
  ColdDocumentReadResult,
  ColdIndexEntry,
  ColdPreviewModel,
  LruCacheStats,
  VaultManifest,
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
  pruneCache(): number;
  resolveActiveSnapshot(snapshotId?: string | null): Promise<{
    storePath: string;
    snapshotId: string | null;
  }>;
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
}

declare global {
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
  } | undefined;

  var game: {
    version?: string;
    system?: { id?: string; version?: string };
    user?: {
      id?: string;
      name?: string;
      isGM?: boolean;
    };
    modules?: {
      get(id: string): { id: string; version: string; active: boolean; api?: unknown } | undefined;
    };
    settings?: {
      register(namespace: string, key: string, data: Record<string, unknown>): void;
      get(namespace: string, key: string): unknown;
      set(namespace: string, key: string, value: unknown): Promise<unknown>;
    };
    i18n?: {
      lang?: string;
      localize(key: string): string;
      format(key: string, data?: Record<string, unknown>): string;
    };
  };
}
