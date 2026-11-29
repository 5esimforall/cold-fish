// @ts-check

import { DEFAULT_VAULT_STORE_PATH, isValidSnapshotId, normalizeVaultStorePath } from "./domain/vault-contract.mjs";
import { createColdPreviewAppClass } from "./runtime/preview-app.mjs";
import { createColdThawer } from "./runtime/thawer.mjs";
import { createVaultClient } from "./runtime/vault-loader.mjs";

/** @typedef {import('../../types/foundry.d.ts').ColdFishModuleApi} ColdFishModuleApi */
/** @typedef {import('../../types/foundry.d.ts').ColdFishStatus} ColdFishStatus */
/** @typedef {import('../../types/vault.d.ts').ColdCatalogFacets} ColdCatalogFacets */
/** @typedef {import('../../types/vault.d.ts').ColdCatalogFilter} ColdCatalogFilter */
/** @typedef {import('../../types/vault.d.ts').ColdCatalogSearchResult} ColdCatalogSearchResult */
/** @typedef {import('../../types/vault.d.ts').ColdDocumentReadResult} ColdDocumentReadResult */
/** @typedef {import('../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry */
/** @typedef {import('../../types/vault.d.ts').ColdPreviewModel} ColdPreviewModel */
/** @typedef {import('../../types/vault.d.ts').LruCacheStats} LruCacheStats */
/** @typedef {import('../../types/vault.d.ts').ThawOptions} ThawOptions */
/** @typedef {import('../../types/vault.d.ts').ThawPlan} ThawPlan */
/** @typedef {import('../../types/vault.d.ts').ThawResult} ThawResult */
/** @typedef {import('../../types/vault.d.ts').VaultManifest} VaultManifest */

export const MODULE_ID = "cold-fish";
export const SETTING_VAULT_STORE_PATH = "vaultStorePath";
export const SETTING_ACTIVE_SNAPSHOT_ID = "activeSnapshotId";
export const SETTING_GLOBAL_SEARCH_PACKS = "globalSearchPacks";
export const SETTING_CACHE_BUDGET_MB = "cacheBudgetMb";
export const SETTING_CACHE_IDLE_MINUTES = "cacheIdleMinutes";

export { DEFAULT_VAULT_STORE_PATH };
export const DEFAULT_CACHE_BUDGET_MB = 24;
export const DEFAULT_CACHE_IDLE_MINUTES = 10;
export const DEFAULT_CACHE_MAX_ENTRIES = 64;

const BYTES_PER_MB = 1024 * 1024;
const MS_PER_MINUTE = 60_000;
const AUTO_PRUNE_INTERVAL_MS = 30_000;

let isReady = false;

const vaultClient = createVaultClient({
  autoPruneIntervalMs: AUTO_PRUNE_INTERVAL_MS,
  cacheOptions: {
    maxEntries: DEFAULT_CACHE_MAX_ENTRIES,
    maxBytes: DEFAULT_CACHE_BUDGET_MB * BYTES_PER_MB,
    idleTtlMs: DEFAULT_CACHE_IDLE_MINUTES * MS_PER_MINUTE,
  },
});

/** @type {InstanceType<ReturnType<typeof createColdPreviewAppClass>> | null} */
let previewAppInstance = null;

/**
 * Localize a message key safely when `game.i18n` is present.
 * @param {string} key
 * @param {Record<string, unknown>} [data]
 * @returns {string}
 */
function localizeKey(key, data) {
  if (data && typeof game.i18n?.format === "function") {
    return game.i18n.format(key, data);
  }
  return game.i18n?.localize?.(key) ?? key;
}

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
 * Resolve normalized vault store path from settings with safe fallback.
 * @returns {string}
 */
function getNormalizedStorePath() {
  const raw = readStringSetting(SETTING_VAULT_STORE_PATH, DEFAULT_VAULT_STORE_PATH);
  try {
    return normalizeVaultStorePath(raw ?? DEFAULT_VAULT_STORE_PATH);
  } catch {
    return DEFAULT_VAULT_STORE_PATH;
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

function reconfigureClientCache() {
  const budgetMb = readPositiveNumberSetting(SETTING_CACHE_BUDGET_MB, DEFAULT_CACHE_BUDGET_MB);
  const idleMinutes = readPositiveNumberSetting(SETTING_CACHE_IDLE_MINUTES, DEFAULT_CACHE_IDLE_MINUTES);
  vaultClient.reconfigureCache({
    maxEntries: DEFAULT_CACHE_MAX_ENTRIES,
    maxBytes: Math.max(1, Math.round(budgetMb * BYTES_PER_MB)),
    idleTtlMs: Math.max(1_000, Math.round(idleMinutes * MS_PER_MINUTE)),
  });
}

/**
 * Resolve the active snapshot ID: explicit argument -> world setting -> registry.json pointer.
 * @param {string | null} [explicitSnapshotId]
 * @returns {Promise<{ storePath: string, snapshotId: string | null }>}
 */
export async function resolveActiveSnapshot(explicitSnapshotId = null) {
  const storePath = getNormalizedStorePath();
  if (typeof explicitSnapshotId === "string" && explicitSnapshotId.trim()) {
    const trimmed = explicitSnapshotId.trim();
    if (!isValidSnapshotId(trimmed)) {
      throw new Error(`Invalid snapshot ID "${trimmed}"`);
    }
    return { storePath, snapshotId: trimmed };
  }

  const configured = readStringSetting(SETTING_ACTIVE_SNAPSHOT_ID, null);
  if (configured) {
    if (!isValidSnapshotId(configured)) {
      throw new Error(`Invalid configured snapshot ID "${configured}"`);
    }
    return { storePath, snapshotId: configured };
  }

  const regRes = await vaultClient.fetchRegistry(storePath);
  if (regRes.ok && regRes.registry?.activeSnapshotId) {
    return { storePath, snapshotId: regRes.registry.activeSnapshotId };
  }
  return { storePath, snapshotId: null };
}

/**
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<{ storePath: string, snapshotId: string }>}
 */
async function requireSnapshotContext(options = {}) {
  const { storePath, snapshotId } = await resolveActiveSnapshot(options?.snapshotId ?? null);
  if (!snapshotId) {
    throw new Error(localizeKey("COLDFISH.Error.NoActiveSnapshot"));
  }
  return { storePath, snapshotId };
}

const coldThawer = createColdThawer({
  vaultClient,
  resolveSnapshotContext: snapshotId => requireSnapshotContext({ snapshotId }),
  localize: (key, data) => localizeKey(key, data),
});

/**
 * Return current read-only module status and cache telemetry.
 * @returns {ColdFishStatus}
 */
export function getStatus() {
  const mod = game.modules?.get(MODULE_ID);
  const loaded = vaultClient.getLoadedState();
  return {
    moduleId: MODULE_ID,
    version: mod?.version ?? "0.0.0",
    ready: isReady,
    vaultStorePath: getNormalizedStorePath(),
    activeSnapshotId: readStringSetting(SETTING_ACTIVE_SNAPSHOT_ID, null),
    loadedSnapshotId: loaded.catalogSnapshotId ?? loaded.manifestSnapshotId,
    catalogLoaded: loaded.catalogSnapshotId !== null,
    catalogEntries: loaded.catalogEntries,
    globalSearchPacks: readGlobalSearchPacks(),
    cacheBudgetMb: readPositiveNumberSetting(SETTING_CACHE_BUDGET_MB, DEFAULT_CACHE_BUDGET_MB),
    cacheIdleMinutes: readPositiveNumberSetting(SETTING_CACHE_IDLE_MINUTES, DEFAULT_CACHE_IDLE_MINUTES),
    cacheStats: vaultClient.getCacheStats(),
  };
}

/**
 * @returns {LruCacheStats}
 */
export function getCacheStats() {
  return vaultClient.getCacheStats();
}

export function clearCache() {
  vaultClient.clearAllCaches();
}

/**
 * @returns {number}
 */
export function pruneCache() {
  return vaultClient.pruneCache();
}

/**
 * @param {string | null} [snapshotId]
 * @returns {Promise<VaultManifest>}
 */
export async function getManifest(snapshotId = null) {
  const ctx = await requireSnapshotContext({ snapshotId });
  return vaultClient.fetchManifest(ctx.storePath, ctx.snapshotId);
}

/**
 * @param {ColdCatalogFilter} [filter]
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<ColdCatalogSearchResult>}
 */
export async function searchCatalog(filter = {}, options = {}) {
  const ctx = await requireSnapshotContext(options);
  return vaultClient.searchCatalog(ctx.storePath, ctx.snapshotId, filter);
}

/**
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<ColdCatalogFacets>}
 */
export async function getCatalogFacets(options = {}) {
  const ctx = await requireSnapshotContext(options);
  return vaultClient.getCatalogFacets(ctx.storePath, ctx.snapshotId);
}

/**
 * @param {string} uuid
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<ColdIndexEntry | null>}
 */
export async function getCatalogEntry(uuid, options = {}) {
  const ctx = await requireSnapshotContext(options);
  return vaultClient.getCatalogEntry(ctx.storePath, ctx.snapshotId, uuid);
}

/**
 * @param {string} uuid
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<ColdDocumentReadResult>}
 */
export async function readDocument(uuid, options = {}) {
  const ctx = await requireSnapshotContext(options);
  return vaultClient.readDocument(ctx.storePath, ctx.snapshotId, uuid);
}

/**
 * @param {string} uuid
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<{ model: ColdPreviewModel, read: { fromCache: boolean, shardBytes: number, cached: boolean } }>}
 */
export async function buildPreviewModel(uuid, options = {}) {
  const ctx = await requireSnapshotContext(options);
  return vaultClient.buildPreviewModel(ctx.storePath, ctx.snapshotId, uuid);
}

/**
 * Plan thawing a cold vault UUID and its transitive intra-module dependencies.
 * @param {string} uuid
 * @param {ThawOptions} [options]
 * @returns {Promise<ThawPlan>}
 */
export function planThaw(uuid, options = {}) {
  return coldThawer.planThaw(uuid, options);
}

/**
 * Instantiate a cold vault entry and its intra-module dependency closure into standard Foundry world documents.
 * @param {string} uuid
 * @param {ThawOptions} [options]
 * @returns {Promise<ThawResult>}
 */
export function thawEntry(uuid, options = {}) {
  return coldThawer.thawEntry(uuid, options);
}

/**
 * Open (or update) the read-only ApplicationV2 preview window for a cold vault UUID.
 * @param {string} uuid
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<unknown>}
 */
export async function openPreview(uuid, options = {}) {
  if (!previewAppInstance) {
    const ColdPreviewApp = createColdPreviewAppClass({
      loadPreview: (targetUuid, loadOpts) => buildPreviewModel(targetUuid, loadOpts),
      lookupCatalogEntry: async (targetUuid, lookupOpts) => {
        try {
          return await getCatalogEntry(targetUuid, lookupOpts);
        } catch {
          return null;
        }
      },
      getCacheStats: () => vaultClient.getCacheStats(),
      onThaw: (targetUuid, thawOpts) => thawEntry(targetUuid, thawOpts),
      findExistingWorldDocument: (sourceUuid, docType) =>
        coldThawer.findExistingWorldDocument(sourceUuid, docType),
    });
    previewAppInstance = new ColdPreviewApp();
  }
  await previewAppInstance.showUuid(uuid, {
    snapshotId: options?.snapshotId ?? null,
    pushHistory: false,
  });
  return previewAppInstance;
}

/** @type {ColdFishModuleApi} */
export const api = {
  apiVersion: 1,
  getStatus,
  getCacheStats,
  clearCache,
  pruneCache,
  resolveActiveSnapshot,
  getManifest,
  searchCatalog,
  getCatalogFacets,
  getCatalogEntry,
  readDocument,
  buildPreviewModel,
  openPreview,
  planThaw,
  thawEntry,
};

Hooks.once("init", () => {
  game.settings?.register(MODULE_ID, SETTING_VAULT_STORE_PATH, {
    name: "COLDFISH.Settings.VaultStorePath.Name",
    hint: "COLDFISH.Settings.VaultStorePath.Hint",
    scope: "world",
    config: true,
    type: String,
    default: DEFAULT_VAULT_STORE_PATH,
    onChange: () => vaultClient.clearAllCaches(),
  });

  game.settings?.register(MODULE_ID, SETTING_ACTIVE_SNAPSHOT_ID, {
    name: "COLDFISH.Settings.ActiveSnapshot.Name",
    hint: "COLDFISH.Settings.ActiveSnapshot.Hint",
    scope: "world",
    config: true,
    type: String,
    default: "",
    onChange: () => vaultClient.clearAllCaches(),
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
    onChange: () => reconfigureClientCache(),
  });

  game.settings?.register(MODULE_ID, SETTING_CACHE_IDLE_MINUTES, {
    name: "COLDFISH.Settings.CacheIdleMinutes.Name",
    hint: "COLDFISH.Settings.CacheIdleMinutes.Hint",
    scope: "client",
    config: true,
    type: Number,
    default: DEFAULT_CACHE_IDLE_MINUTES,
    onChange: () => reconfigureClientCache(),
  });

  reconfigureClientCache();

  const mod = game.modules?.get(MODULE_ID);
  if (mod) {
    mod.api = api;
  }
});

Hooks.once("ready", () => {
  isReady = true;
  console.info(`${MODULE_ID} | ${game.i18n?.localize("COLDFISH.Status.Ready") ?? "Ready"}`);
});
