// @ts-check

import { createLruShardCache } from "./domain/lru-cache.mjs";

/** @typedef {import('../../types/foundry.d.ts').ColdFishModuleApi} ColdFishModuleApi */
/** @typedef {import('../../types/foundry.d.ts').ColdFishStatus} ColdFishStatus */
/** @typedef {import('../../types/vault.d.ts').LruCacheStats} LruCacheStats */
/**
 * @template T
 * @typedef {import('../../types/vault.d.ts').LruShardCache<T>} LruShardCache
 */

export const MODULE_ID = "cold-fish";
export const SETTING_VAULT_STORE_PATH = "vaultStorePath";
export const SETTING_ACTIVE_SNAPSHOT_ID = "activeSnapshotId";
export const SETTING_GLOBAL_SEARCH_PACKS = "globalSearchPacks";
export const SETTING_CACHE_BUDGET_MB = "cacheBudgetMb";
export const SETTING_CACHE_IDLE_MINUTES = "cacheIdleMinutes";

export const DEFAULT_VAULT_STORE_PATH = "cold-fish";
export const DEFAULT_CACHE_BUDGET_MB = 24;
export const DEFAULT_CACHE_IDLE_MINUTES = 10;
export const DEFAULT_CACHE_MAX_ENTRIES = 64;

const BYTES_PER_MB = 1024 * 1024;
const MS_PER_MINUTE = 60_000;

let isReady = false;

/** @type {LruShardCache<unknown>} */
let shardCache = createLruShardCache({
  maxEntries: DEFAULT_CACHE_MAX_ENTRIES,
  maxBytes: DEFAULT_CACHE_BUDGET_MB * BYTES_PER_MB,
  idleTtlMs: DEFAULT_CACHE_IDLE_MINUTES * MS_PER_MINUTE,
});

/**
 * Read a world string setting safely.
 * @param {string} key
 * @param {string | null} fallback
 * @returns {string | null}
 */
function readStringSetting(key, fallback) {
  try {
    const value = game.settings?.get(MODULE_ID, key);
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed || fallback;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

/**
 * Read a positive number setting safely.
 * @param {string} key
 * @param {number} fallback
 * @returns {number}
 */
function readPositiveNumberSetting(key, fallback) {
  try {
    const value = Number(game.settings?.get(MODULE_ID, key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Parse comma-separated collection IDs configured for global search injection.
 * @returns {string[]}
 */
function readGlobalSearchPacks() {
  const raw = readStringSetting(SETTING_GLOBAL_SEARCH_PACKS, "");
  if (!raw) return [];
  return [...new Set(raw.split(",").map(part => part.trim()).filter(Boolean))];
}

function rebuildShardCache() {
  const budgetMb = readPositiveNumberSetting(SETTING_CACHE_BUDGET_MB, DEFAULT_CACHE_BUDGET_MB);
  const idleMinutes = readPositiveNumberSetting(SETTING_CACHE_IDLE_MINUTES, DEFAULT_CACHE_IDLE_MINUTES);
  shardCache = createLruShardCache({
    maxEntries: DEFAULT_CACHE_MAX_ENTRIES,
    maxBytes: Math.round(budgetMb * BYTES_PER_MB),
    idleTtlMs: Math.round(idleMinutes * MS_PER_MINUTE),
  });
}

/**
 * Return current read-only module status and cache telemetry.
 * @returns {ColdFishStatus}
 */
export function getStatus() {
  const mod = game.modules?.get(MODULE_ID);
  return {
    moduleId: MODULE_ID,
    version: mod?.version ?? "0.0.0",
    ready: isReady,
    vaultStorePath: readStringSetting(SETTING_VAULT_STORE_PATH, DEFAULT_VAULT_STORE_PATH) ?? DEFAULT_VAULT_STORE_PATH,
    activeSnapshotId: readStringSetting(SETTING_ACTIVE_SNAPSHOT_ID, null),
    globalSearchPacks: readGlobalSearchPacks(),
    cacheBudgetMb: readPositiveNumberSetting(SETTING_CACHE_BUDGET_MB, DEFAULT_CACHE_BUDGET_MB),
    cacheIdleMinutes: readPositiveNumberSetting(SETTING_CACHE_IDLE_MINUTES, DEFAULT_CACHE_IDLE_MINUTES),
    cacheStats: shardCache.getStats(),
  };
}

/**
 * @returns {LruCacheStats}
 */
export function getCacheStats() {
  return shardCache.getStats();
}

export function clearCache() {
  shardCache.clear();
}

/**
 * @returns {number}
 */
export function pruneCache() {
  return shardCache.prune();
}

/** @type {ColdFishModuleApi} */
export const api = {
  apiVersion: 1,
  getStatus,
  getCacheStats,
  clearCache,
  pruneCache,
};

Hooks.once("init", () => {
  game.settings?.register(MODULE_ID, SETTING_VAULT_STORE_PATH, {
    name: "COLDFISH.Settings.VaultStorePath.Name",
    hint: "COLDFISH.Settings.VaultStorePath.Hint",
    scope: "world",
    config: true,
    type: String,
    default: DEFAULT_VAULT_STORE_PATH,
  });

  game.settings?.register(MODULE_ID, SETTING_ACTIVE_SNAPSHOT_ID, {
    name: "COLDFISH.Settings.ActiveSnapshot.Name",
    hint: "COLDFISH.Settings.ActiveSnapshot.Hint",
    scope: "world",
    config: true,
    type: String,
    default: "",
  });

  game.settings?.register(MODULE_ID, SETTING_GLOBAL_SEARCH_PACKS, {
    name: "COLDFISH.Settings.GlobalSearchPacks.Name",
    hint: "COLDFISH.Settings.GlobalSearchPacks.Hint",
    scope: "world",
    config: true,
    type: String,
    default: "",
  });

  game.settings?.register(MODULE_ID, SETTING_CACHE_BUDGET_MB, {
    name: "COLDFISH.Settings.CacheBudgetMb.Name",
    hint: "COLDFISH.Settings.CacheBudgetMb.Hint",
    scope: "client",
    config: true,
    type: Number,
    default: DEFAULT_CACHE_BUDGET_MB,
    onChange: () => rebuildShardCache(),
  });

  game.settings?.register(MODULE_ID, SETTING_CACHE_IDLE_MINUTES, {
    name: "COLDFISH.Settings.CacheIdleMinutes.Name",
    hint: "COLDFISH.Settings.CacheIdleMinutes.Hint",
    scope: "client",
    config: true,
    type: Number,
    default: DEFAULT_CACHE_IDLE_MINUTES,
    onChange: () => rebuildShardCache(),
  });

  rebuildShardCache();

  const mod = game.modules?.get(MODULE_ID);
  if (mod) {
    mod.api = api;
  }
});

Hooks.once("ready", () => {
  isReady = true;
  console.info(`${MODULE_ID} | ${game.i18n?.localize("COLDFISH.Status.Ready") ?? "Ready"}`);
});
