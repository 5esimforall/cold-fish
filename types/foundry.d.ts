import type { LruCacheStats } from "./vault.d.ts";

export interface ColdFishStatus {
  moduleId: "cold-fish";
  version: string;
  ready: boolean;
  vaultStorePath: string;
  activeSnapshotId: string | null;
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
}

declare global {
  var Hooks: {
    on(hook: string, fn: (...args: unknown[]) => unknown): number;
    once(hook: string, fn: (...args: unknown[]) => unknown): number;
    off(hook: string, idOrFn: number | ((...args: unknown[]) => unknown)): void;
    callAll(hook: string, ...args: unknown[]): boolean;
  };

  var game: {
    version?: string;
    system?: { id?: string; version?: string };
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
