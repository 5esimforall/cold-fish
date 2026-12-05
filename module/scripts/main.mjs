// @ts-check

import {
  formatColdSourceSkipReason,
  parseGlobalSearchPacks,
  planColdSourceDisable,
  serializeGlobalSearchPacks,
} from "./domain/ecosystem.mjs";
import { isSupportedThawDocumentType } from "./domain/thaw-prepare.mjs";
import { DEFAULT_VAULT_STORE_PATH, isValidSnapshotId, normalizeVaultStorePath } from "./domain/vault-contract.mjs";
import { createColdVaultBrowserAppClass } from "./runtime/browser-app.mjs";
import { createBrowserSealer } from "./runtime/browser-sealer.mjs";
import { createEcosystemBridge } from "./runtime/ecosystem-bridge.mjs";
import { createColdPreviewAppClass } from "./runtime/preview-app.mjs";
import { createColdThawer } from "./runtime/thawer.mjs";
import { createVaultClient } from "./runtime/vault-loader.mjs";

/** @typedef {import('../../types/foundry.d.ts').ColdFishModuleApi} ColdFishModuleApi */
/** @typedef {import('../../types/foundry.d.ts').ColdFishStatus} ColdFishStatus */
/** @typedef {import('../../types/vault.d.ts').BrowserSealOptions} BrowserSealOptions */
/** @typedef {import('../../types/vault.d.ts').BrowserSealResult} BrowserSealResult */
/** @typedef {import('../../types/vault.d.ts').ColdCatalogFacets} ColdCatalogFacets */
/** @typedef {import('../../types/vault.d.ts').ColdCatalogFilter} ColdCatalogFilter */
/** @typedef {import('../../types/vault.d.ts').ColdCatalogSearchResult} ColdCatalogSearchResult */
/** @typedef {import('../../types/vault.d.ts').ColdDocumentReadResult} ColdDocumentReadResult */
/** @typedef {import('../../types/vault.d.ts').ColdEcosystemSyncSummary} ColdEcosystemSyncSummary */
/** @typedef {import('../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry */
/** @typedef {import('../../types/vault.d.ts').ColdPreviewModel} ColdPreviewModel */
/** @typedef {import('../../types/vault.d.ts').ColdSourceDisablePlan} ColdSourceDisablePlan */
/** @typedef {import('../../types/vault.d.ts').ColdSourceDisableResult} ColdSourceDisableResult */
/** @typedef {import('../../types/vault.d.ts').ColdSourceModuleSnapshot} ColdSourceModuleSnapshot */
/** @typedef {import('../../types/vault.d.ts').ColdVaultSealedState} ColdVaultSealedState */
/** @typedef {import('../../types/vault.d.ts').LiveWorldAuditResult} LiveWorldAuditResult */
/** @typedef {import('../../types/vault.d.ts').LruCacheStats} LruCacheStats */
/** @typedef {import('../../types/vault.d.ts').SealProgressEvent} SealProgressEvent */
/** @typedef {import('../../types/vault.d.ts').ThawOptions} ThawOptions */
/** @typedef {import('../../types/vault.d.ts').ThawPlan} ThawPlan */
/** @typedef {import('../../types/vault.d.ts').ThawResult} ThawResult */
/** @typedef {import('../../types/vault.d.ts').VaultManifest} VaultManifest */
/** @typedef {import('../../types/vault.d.ts').VaultRegistry} VaultRegistry */
/** @typedef {import('../../types/vault.d.ts').VaultRegistryFetchResult} VaultRegistryFetchResult */

export const MODULE_ID = "cold-fish";
export const SETTING_VAULT_STORE_PATH = "vaultStorePath";
export const SETTING_ACTIVE_SNAPSHOT_ID = "activeSnapshotId";
export const SETTING_GLOBAL_SEARCH_PACKS = "globalSearchPacks";
export const SETTING_CACHE_BUDGET_MB = "cacheBudgetMb";
export const SETTING_CACHE_IDLE_MINUTES = "cacheIdleMinutes";
export const SETTING_ALLOW_PLAYER_BROWSE = "allowPlayerBrowse";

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
/** @type {InstanceType<ReturnType<typeof createColdVaultBrowserAppClass>> | null} */
let browserAppInstance = null;

/**
 * Localize a message key safely when `game.i18n` is present.
 * @param {string} key
 * @param {Record<string, unknown>} [data]
 * @returns {string}
 */
function localizeKey(key, data) {
  const i18n = typeof game !== "undefined" ? game?.i18n : undefined;
  if (data && typeof i18n?.format === "function") {
    /** @type {Record<string, string>} */
    const formatted = {};
    for (const [k, v] of Object.entries(data)) {
      if (v !== undefined) formatted[k] = String(v);
    }
    return i18n.format(key, formatted);
  }
  return i18n?.localize?.(key) ?? key;
}

/**
 * Read a world string setting safely.
 * @param {"vaultStorePath" | "activeSnapshotId" | "globalSearchPacks"} key
 * @param {string | null} fallback
 * @returns {string | null}
 */
function readStringSetting(key, fallback) {
  try {
    const settings = typeof game !== "undefined" ? game?.settings : undefined;
    const value = settings?.get(MODULE_ID, key);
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
 * @param {"cacheBudgetMb" | "cacheIdleMinutes"} key
 * @param {number} fallback
 * @returns {number}
 */
function readPositiveNumberSetting(key, fallback) {
  try {
    const settings = typeof game !== "undefined" ? game?.settings : undefined;
    const value = Number(settings?.get(MODULE_ID, key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Read a boolean setting safely with fallback before registration.
 * @param {"allowPlayerBrowse"} key
 * @param {boolean} fallback
 * @returns {boolean}
 */
function readBooleanSetting(key, fallback) {
  try {
    const settings = typeof game !== "undefined" ? game?.settings : undefined;
    const value = settings?.get(MODULE_ID, key);
    return typeof value === "boolean" ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Determine whether the current Foundry user can browse the cold vault.
 * @returns {boolean}
 */
function canBrowse() {
  if (typeof game !== "undefined" && game?.user?.isGM) return true;
  return readBooleanSetting(SETTING_ALLOW_PLAYER_BROWSE, true);
}

/**
 * Throw a localized permission error when player Cold Vault browsing is disabled.
 * @param {{ notifyWarn?: boolean }} [options]
 */
function assertCanBrowse(options = {}) {
  if (canBrowse()) return;
  const msg = localizeKey("COLDFISH.Browser.Error.PlayerDisabled");
  if (options.notifyWarn && typeof ui !== "undefined") {
    ui?.notifications?.warn?.(msg);
  }
  throw new Error(msg);
}

/**
 * Determine whether the current user can create thawed documents of `docType` in the world.
 * @param {string} docType
 * @returns {boolean}
 */
function canThawDocumentType(docType) {
  if (!isSupportedThawDocumentType(docType)) return false;
  const user = typeof game !== "undefined" ? game?.user : undefined;
  if (user?.isGM) return true;
  if (!user) return false;
  /** @type {{ canUserCreate?: (user: User.Implementation) => boolean } | undefined} */
  let docCls;
  switch (docType) {
    case "Item":
      docCls = typeof Item !== "undefined" ? Item : undefined;
      break;
    case "Actor":
      docCls = typeof Actor !== "undefined" ? Actor : undefined;
      break;
    case "JournalEntry":
      docCls = typeof JournalEntry !== "undefined" ? JournalEntry : undefined;
      break;
    case "RollTable":
      docCls = typeof RollTable !== "undefined" ? RollTable : undefined;
      break;
    case "Scene":
      docCls = typeof Scene !== "undefined" ? Scene : undefined;
      break;
    case "Macro":
      docCls = typeof Macro !== "undefined" ? Macro : undefined;
      break;
    case "Playlist":
      docCls = typeof Playlist !== "undefined" ? Playlist : undefined;
      break;
    case "Cards":
      docCls = typeof Cards !== "undefined" ? Cards : undefined;
      break;
    default:
      docCls = undefined;
  }
  if (!docCls || typeof docCls.canUserCreate !== "function") return false;
  return Boolean(docCls.canUserCreate(user));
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
  return parseGlobalSearchPacks(raw ?? "");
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

const browserSealer = createBrowserSealer({
  vaultClient,
  resolveActiveSnapshot: () => resolveActiveSnapshot(),
  getStorePath: () => getNormalizedStorePath(),
  localize: (key, data) => localizeKey(key, data),
  onSnapshotActivated: async snapshotId => {
    vaultClient.clearAllCaches();
    ecosystemBridge.clearState();
    const currentOverride = readStringSetting(SETTING_ACTIVE_SNAPSHOT_ID, null);
    if (currentOverride) {
      await game.settings?.set(MODULE_ID, SETTING_ACTIVE_SNAPSHOT_ID, "");
      return;
    }
    Hooks.callAll("coldFishSnapshotChanged", {
      snapshotId,
      storePath: getNormalizedStorePath(),
    });
    if (isReady && canBrowse() && readGlobalSearchPacks().length > 0) {
      await ecosystemBridge.syncEcosystem().catch(err => {
        console.warn(`${MODULE_ID} | Ecosystem sync after sealing failed`, err);
      });
    }
  },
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
    allowPlayerBrowse: readBooleanSetting(SETTING_ALLOW_PLAYER_BROWSE, true),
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

export function clearShardCache() {
  vaultClient.clearShardCache();
}

/**
 * @returns {number}
 */
export function pruneCache() {
  return vaultClient.pruneCache();
}

/**
 * Fetch available snapshot registry metadata from the configured vault store path.
 * @returns {Promise<VaultRegistryFetchResult>}
 */
export async function listSnapshots() {
  assertCanBrowse();
  return vaultClient.fetchRegistry(getNormalizedStorePath());
}

/**
 * Switch world active snapshot override (`string`) or revert to `registry.json` default (`null` / `""`).
 * Restricted to GM users.
 * @param {string | null} snapshotId
 * @returns {Promise<{ snapshotId: string | null }>}
 */
export async function activateSnapshot(snapshotId) {
  if (!game.user?.isGM) {
    throw new Error(localizeKey("COLDFISH.Browser.Error.GmOnly"));
  }
  const nextValue = typeof snapshotId === "string" && snapshotId.trim() ? snapshotId.trim() : "";
  if (nextValue && !isValidSnapshotId(nextValue)) {
    throw new Error(`Invalid snapshot ID "${nextValue}"`);
  }
  await game.settings?.set(MODULE_ID, SETTING_ACTIVE_SNAPSHOT_ID, nextValue);
  const resolved = await resolveActiveSnapshot();
  return { snapshotId: resolved.snapshotId };
}

/**
 * Run a full GM admission audit against the live world, settings, and active compendiums.
 * @param {{ onProgress?: (event: SealProgressEvent) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<LiveWorldAuditResult>}
 */
export async function auditLiveWorld(options = {}) {
  return browserSealer.auditLiveWorld(options);
}

/**
 * Seal selected enabled modules (and optional carried-forward cold modules) into a new cold snapshot.
 * @param {BrowserSealOptions} options
 * @returns {Promise<BrowserSealResult>}
 */
export async function sealColdSnapshot(options) {
  return browserSealer.sealColdSnapshot(options);
}

/**
 * Logically archive (hide) a non-active snapshot from `registry.json`.
 * @param {string} snapshotId
 * @param {{ promoteDefaultTo?: string | null }} [options]
 * @returns {Promise<VaultRegistry>}
 */
export async function archiveSnapshot(snapshotId, options = {}) {
  return browserSealer.archiveSnapshot(snapshotId, options);
}

/**
 * @param {string | null} [snapshotId]
 * @returns {Promise<VaultManifest>}
 */
export async function getManifest(snapshotId = null) {
  assertCanBrowse();
  const ctx = await requireSnapshotContext({ snapshotId });
  const manifest = await vaultClient.fetchManifest(ctx.storePath, ctx.snapshotId);
  if (!snapshotId || snapshotId === ctx.snapshotId) {
    ecosystemBridge.notifyManifestLoaded(manifest);
  }
  return manifest;
}

/**
 * @param {ColdCatalogFilter} [filter]
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<ColdCatalogSearchResult>}
 */
export async function searchCatalog(filter = {}, options = {}) {
  assertCanBrowse();
  const ctx = await requireSnapshotContext(options);
  const needsThawedSet = filter?.thawedState === "thawed" || filter?.thawedState === "cold";
  const thawedUuids = needsThawedSet ? coldThawer.collectThawedSourceUuids() : null;
  return vaultClient.searchCatalog(ctx.storePath, ctx.snapshotId, filter, { thawedUuids });
}

/**
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<ColdCatalogFacets>}
 */
export async function getCatalogFacets(options = {}) {
  assertCanBrowse();
  const ctx = await requireSnapshotContext(options);
  return vaultClient.getCatalogFacets(ctx.storePath, ctx.snapshotId);
}

/**
 * @param {string} uuid
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<ColdIndexEntry | null>}
 */
export async function getCatalogEntry(uuid, options = {}) {
  assertCanBrowse();
  const ctx = await requireSnapshotContext(options);
  return vaultClient.getCatalogEntry(ctx.storePath, ctx.snapshotId, uuid);
}

/**
 * @param {string} uuid
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<ColdDocumentReadResult>}
 */
export async function readDocument(uuid, options = {}) {
  assertCanBrowse();
  const ctx = await requireSnapshotContext(options);
  return vaultClient.readDocument(ctx.storePath, ctx.snapshotId, uuid);
}

/**
 * @param {string} uuid
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<{ model: ColdPreviewModel, read: { fromCache: boolean, shardBytes: number, cached: boolean } }>}
 */
export async function buildPreviewModel(uuid, options = {}) {
  assertCanBrowse();
  const ctx = await requireSnapshotContext(options);
  return vaultClient.buildPreviewModel(ctx.storePath, ctx.snapshotId, uuid);
}

/**
 * Plan thawing a cold vault UUID and its transitive intra-module dependencies.
 * @param {string} uuid
 * @param {ThawOptions} [options]
 * @returns {Promise<ThawPlan>}
 */
export async function planThaw(uuid, options = {}) {
  assertCanBrowse();
  return coldThawer.planThaw(uuid, options);
}

/**
 * Instantiate a cold vault entry and its intra-module dependency closure into standard Foundry world documents.
 * @param {string} uuid
 * @param {ThawOptions} [options]
 * @returns {Promise<ThawResult>}
 */
export async function thawEntry(uuid, options = {}) {
  assertCanBrowse();
  return coldThawer.thawEntry(uuid, options);
}

/**
 * Open (or update) the read-only ApplicationV2 preview window for a cold vault UUID.
 * @param {string} uuid
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<unknown>}
 */
export async function openPreview(uuid, options = {}) {
  assertCanBrowse({ notifyWarn: true });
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
      canThawDocumentType,
      localize: key => localizeKey(key),
      format: (key, data) => localizeKey(key, data),
    });
    previewAppInstance = new ColdPreviewApp();
  }
  await previewAppInstance.showUuid(uuid, {
    snapshotId: options?.snapshotId ?? null,
    pushHistory: false,
  });
  return previewAppInstance;
}

const ecosystemBridge = createEcosystemBridge({
  vaultClient,
  resolveActiveSnapshot: () => resolveActiveSnapshot(),
  canBrowse,
  canThawDocumentType,
  getGlobalSearchPacks: () => readGlobalSearchPacks(),
  openPreview,
  thawEntry,
  findExistingWorldDocument: (sourceUuid, docType) =>
    coldThawer.findExistingWorldDocument(sourceUuid, docType),
  localize: (key, data) => localizeKey(key, data),
});

/**
 * Synchronous getter for cached sealed-module metadata (consumed passively by Mod Manager).
 * @returns {ColdVaultSealedState}
 */
export function getSealedModules() {
  return ecosystemBridge.getSealedModules();
}

/**
 * Load active snapshot manifest metadata (without catalog) and return sealed module stats.
 * @param {{ snapshotId?: string | null, force?: boolean }} [options]
 * @returns {Promise<ColdVaultSealedState>}
 */
export async function loadSealedModules(options = {}) {
  return ecosystemBridge.loadSealedModules(options);
}

/**
 * Return configured global search collection whitelist.
 * @returns {string[]}
 */
export function getGlobalSearchPacks() {
  return readGlobalSearchPacks();
}

/**
 * Update the global-search cold pack whitelist and re-sync Quick Insert & Truesight. Restricted to GMs.
 * @param {string[]} collections
 * @returns {Promise<string[]>}
 */
export async function setGlobalSearchPacks(collections) {
  if (!game.user?.isGM) {
    throw new Error(localizeKey("COLDFISH.Browser.Error.GmOnly"));
  }
  const serialized = serializeGlobalSearchPacks(collections);
  await game.settings?.set(MODULE_ID, SETTING_GLOBAL_SEARCH_PACKS, serialized);
  await ecosystemBridge.syncEcosystem();
  return readGlobalSearchPacks();
}

/**
 * Synchronize opt-in global search integrations on demand.
 * @param {{ snapshotId?: string | null }} [options]
 * @returns {Promise<ColdEcosystemSyncSummary>}
 */
export async function syncEcosystem(options = {}) {
  return ecosystemBridge.syncEcosystem(options);
}

/**
 * Collect current installed modules, persisted `moduleConfiguration` flags, and world/system mandatory roots.
 * @returns {{ installed: ColdSourceModuleSnapshot[], mandatoryRoots: string[], configuredMap: Record<string, boolean> }}
 */
function collectInstalledModuleSnapshots() {
  /** @type {Record<string, boolean>} */
  const configuredMap = {};
  try {
    const rawConfig =
      typeof game !== "undefined" ? game?.settings?.get("core", "moduleConfiguration") : undefined;
    if (rawConfig && typeof rawConfig === "object") {
      for (const [id, enabled] of Object.entries(rawConfig)) {
        if (typeof enabled === "boolean") configuredMap[id] = enabled;
      }
    }
  } catch {
    // Ignore early-init reads before settings exist
  }

  /** @type {Set<string>} */
  const mandatoryRoots = new Set();
  if (typeof game !== "undefined") {
    const worldReqs = /** @type {Iterable<{ id?: string, type?: string }> | undefined} */ (
      game?.world?.relationships?.requires
    );
    if (worldReqs) {
      for (const rel of worldReqs) {
        if (rel?.id && (!rel.type || rel.type === "module")) mandatoryRoots.add(String(rel.id));
      }
    }
    const sysReqs = /** @type {Iterable<{ id?: string, type?: string }> | undefined} */ (
      game?.system?.relationships?.requires
    );
    if (sysReqs) {
      for (const rel of sysReqs) {
        if (rel?.id && (!rel.type || rel.type === "module")) mandatoryRoots.add(String(rel.id));
      }
    }
  }

  /** @type {ColdSourceModuleSnapshot[]} */
  const installed = [];
  const modules = typeof game !== "undefined" ? game?.modules : undefined;
  if (modules) {
    const iterable =
      typeof modules.values === "function"
        ? modules.values()
        : /** @type {Iterable<foundry.packages.Module>} */ (modules);
    for (const mod of iterable) {
      if (!mod?.id) continue;
      /** @type {string[]} */
      const requires = [];
      const modReqs = /** @type {Iterable<{ id?: string, type?: string }> | undefined} */ (
        mod.relationships?.requires
      );
      if (modReqs) {
        for (const rel of modReqs) {
          if (rel?.id && (!rel.type || rel.type === "module")) requires.push(String(rel.id));
        }
      }
      installed.push({
        id: mod.id,
        title: mod.title || mod.id,
        active: Boolean(mod.active),
        configured: typeof configuredMap[mod.id] === "boolean" ? configuredMap[mod.id] : Boolean(mod.active),
        mandatory: mandatoryRoots.has(mod.id),
        requires,
      });
    }
  }

  return { installed, mandatoryRoots: [...mandatoryRoots], configuredMap };
}

/**
 * @returns {NonNullable<import('fvtt-types/configuration').ModuleConfig["mod-manager"]["api"]> | null}
 */
function getModManagerApi() {
  const mod =
    typeof game !== "undefined"
      ? /** @type {(foundry.packages.Module & import('fvtt-types/configuration').ModuleConfig["mod-manager"]) | undefined} */ (
          game?.modules?.get?.("mod-manager")
        )
      : undefined;
  if (!mod?.active || typeof mod.api?.open !== "function") return null;
  return mod.api;
}

/**
 * @returns {boolean}
 */
function hasActiveModManagerApi() {
  return Boolean(getModManagerApi());
}

/**
 * @param {string} raw
 * @returns {string}
 */
function escapeHtmlText(raw) {
  return String(raw)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Prompt GM confirmation using Foundry ApplicationV2 DialogV2 with Dialog fallback.
 * @param {{ title: string, content: HTMLElement | string, yesLabel: string, noLabel: string }} options
 * @returns {Promise<boolean>}
 */
async function confirmModalDialog({ title, content, yesLabel, noLabel }) {
  const DialogV2 =
    typeof foundry !== "undefined" ? foundry?.applications?.api?.DialogV2 : undefined;
  if (typeof DialogV2?.confirm === "function") {
    return Boolean(
      await DialogV2.confirm({
        modal: true,
        rejectClose: false,
        classes: ["cold-fish-dialog", "bifrost-theme"],
        window: { title },
        // Foundry V2 accepts a DOM element at runtime, while fvtt-types models a recursive Partial<HTMLElement>.
        content: /** @type {string} */ (/** @type {unknown} */ (content)),
        yes: { label: yesLabel },
        no: { label: noLabel, default: true },
      }),
    );
  }
  const htmlContent = typeof content === "string" ? content : content?.outerHTML ?? "";
  if (typeof Dialog !== "undefined" && typeof Dialog?.confirm === "function") {
    return Boolean(
      await Dialog.confirm({
        title,
        content: htmlContent,
      }),
    );
  }
  return false;
}

/**
 * Build safe DOM (or escaped HTML string in headless environments) for standalone offload confirmation.
 * @param {ColdSourceDisablePlan} plan
 * @returns {HTMLElement | string}
 */
function buildFallbackOffloadConfirmContent(plan) {
  const bodyText = localizeKey("COLDFISH.Offload.Confirm.Body", {
    count: plan.disableable.length,
    packs: plan.totalPacks,
    entries: plan.totalEntries,
  });
  const hintText = localizeKey("COLDFISH.Offload.Confirm.Hint");
  const itemLabel = (/** @type {import('../../types/vault.d.ts').ColdSourceDisableTarget} */ item) =>
    `${item.title} (${item.packCount} packs, ${item.entryCount} entries)`;

  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const container = document.createElement("div");
    const intro = document.createElement("p");
    intro.textContent = bodyText;
    container.append(intro);

    const list = document.createElement("ul");
    list.className = "cf-offload-confirm-list";
    for (const item of plan.disableable) {
      const li = document.createElement("li");
      li.textContent = itemLabel(item);
      list.append(li);
    }
    container.append(list);

    if (plan.skipped.length > 0) {
      const heading = document.createElement("p");
      heading.className = "cf-offload-confirm-subheading";
      heading.textContent = localizeKey("COLDFISH.Offload.Confirm.SkippedHeading");
      container.append(heading);

      const skippedList = document.createElement("ul");
      skippedList.className = "cf-offload-confirm-list";
      for (const item of plan.skipped) {
        const li = document.createElement("li");
        li.textContent = formatColdSourceSkipReason(item, (key, data) => localizeKey(key, data));
        skippedList.append(li);
      }
      container.append(skippedList);
    }

    const hint = document.createElement("p");
    hint.className = "cf-offload-confirm-hint";
    hint.textContent = hintText;
    container.append(hint);
    return container;
  }

  const itemsHtml = plan.disableable.map(item => `<li>${escapeHtmlText(itemLabel(item))}</li>`).join("");
  const skippedHtml = plan.skipped.length
    ? `<p class="cf-offload-confirm-subheading">${escapeHtmlText(localizeKey("COLDFISH.Offload.Confirm.SkippedHeading"))}</p><ul class="cf-offload-confirm-list">${plan.skipped
        .map(item => `<li>${escapeHtmlText(formatColdSourceSkipReason(item, (key, data) => localizeKey(key, data)))}</li>`)
        .join("")}</ul>`
    : "";
  return `<div><p>${escapeHtmlText(bodyText)}</p><ul class="cf-offload-confirm-list">${itemsHtml}</ul>${skippedHtml}<p class="cf-offload-confirm-hint">${escapeHtmlText(hintText)}</p></div>`;
}

/**
 * Prompt the GM to reload the world after saving module configuration changes.
 * @param {number} pendingCount
 * @returns {Promise<boolean>}
 */
export async function promptWorldReload(pendingCount) {
  const user = typeof game !== "undefined" ? game?.user : undefined;
  if (!user?.isGM) return false;
  const proceed = await confirmModalDialog({
    title: localizeKey("COLDFISH.Offload.ReloadTitle"),
    content: `<p>${escapeHtmlText(localizeKey("COLDFISH.Offload.ReloadBody", { count: Math.max(1, pendingCount) }))}</p>`,
    yesLabel: localizeKey("COLDFISH.Offload.ReloadNow"),
    noLabel: localizeKey("COLDFISH.Offload.ReloadLater"),
  });
  if (!proceed) return false;
  if (typeof game !== "undefined") game.socket?.emit?.("reload");
  if (typeof foundry !== "undefined") foundry?.utils?.debouncedReload?.();
  return true;
}

/**
 * Inspect sealed source modules in the active snapshot against currently installed and configured modules.
 * @param {{ snapshotId?: string | null, force?: boolean }} [options]
 * @returns {Promise<ColdSourceDisablePlan>}
 */
export async function inspectSealedSourceModules(options = {}) {
  assertCanBrowse();
  const sealedState = await ecosystemBridge.loadSealedModules(options);
  const { installed, mandatoryRoots } = collectInstalledModuleSnapshots();
  return planColdSourceDisable(sealedState, installed, {
    snapshotId: options?.snapshotId ?? sealedState.snapshotId ?? null,
    mandatoryRootIds: mandatoryRoots,
  });
}

/**
 * Offload safe enabled sealed modules either by delegating to Mod Manager's draft planner (preferred)
 * or via Cold Fish's standalone GM-confirmed fallback when Mod Manager is inactive.
 * @param {{ snapshotId?: string | null, preferFallback?: boolean }} [options]
 * @returns {Promise<ColdSourceDisableResult>}
 */
export async function disableSealedSourceModules(options = {}) {
  const user = typeof game !== "undefined" ? game?.user : undefined;
  const canModify = Boolean(user?.isGM && (typeof user.can !== "function" || user.can("SETTINGS_MODIFY")));
  if (!canModify) {
    throw new Error(localizeKey("COLDFISH.Offload.Error.PermissionDenied"));
  }

  const plan = await inspectSealedSourceModules({ snapshotId: options?.snapshotId ?? null, force: false });
  const modManagerApi = options?.preferFallback ? null : getModManagerApi();
  if (modManagerApi?.open) {
    await modManagerApi.open({ action: "disable-cold-vault" });
    return {
      ok: true,
      cancelled: false,
      delegated: true,
      via: "mod-manager",
      plan,
      disabledIds: [],
      reloaded: false,
    };
  }

  if (plan.disableable.length === 0) {
    if (plan.pendingReload.length > 0) {
      const reloaded = await promptWorldReload(plan.pendingReload.length);
      return {
        ok: true,
        cancelled: false,
        delegated: false,
        via: "cold-fish-fallback",
        plan,
        disabledIds: [],
        reloaded,
      };
    }
    if (plan.skipped.length > 0 && typeof ui !== "undefined") {
      ui?.notifications?.warn?.(
        localizeKey("COLDFISH.Offload.AllSkippedNotice", { count: plan.skipped.length }),
      );
    } else if (typeof ui !== "undefined") {
      ui?.notifications?.info?.(localizeKey("COLDFISH.Offload.NothingToDisable"));
    }
    return {
      ok: true,
      cancelled: false,
      delegated: false,
      via: "cold-fish-fallback",
      plan,
      disabledIds: [],
      reloaded: false,
    };
  }

  const confirmed = await confirmModalDialog({
    title: localizeKey("COLDFISH.Offload.Confirm.Title"),
    content: buildFallbackOffloadConfirmContent(plan),
    yesLabel: localizeKey("COLDFISH.Offload.Confirm.Yes"),
    noLabel: localizeKey("COLDFISH.Offload.Confirm.No"),
  });
  if (!confirmed) {
    return {
      ok: false,
      cancelled: true,
      delegated: false,
      via: "cold-fish-fallback",
      plan,
      disabledIds: [],
      reloaded: false,
    };
  }

  const { configuredMap } = collectInstalledModuleSnapshots();
  const nextConfig = { ...configuredMap };
  const disabledIds = plan.disableable.map(item => item.id);
  for (const id of disabledIds) {
    nextConfig[id] = false;
  }

  await game.settings?.set("core", "moduleConfiguration", nextConfig);
  if (typeof ui !== "undefined") {
    ui?.notifications?.info?.(localizeKey("COLDFISH.Offload.SavedNotice", { count: disabledIds.length }));
  }
  const reloaded = await promptWorldReload(disabledIds.length);
  return {
    ok: true,
    cancelled: false,
    delegated: false,
    via: "cold-fish-fallback",
    plan,
    disabledIds,
    reloaded,
  };
}

/**
 * Open (or focus) the lightweight Cold Fish ApplicationV2 catalog browser and management UI.
 * @param {{ tab?: "catalog" | "manage" | "seal" }} [options]
 * @returns {Promise<unknown>}
 */
export async function openBrowser(options = {}) {
  assertCanBrowse({ notifyWarn: true });
  if (!browserAppInstance) {
    const ColdVaultBrowserApp = createColdVaultBrowserAppClass({
      resolveActiveSnapshot,
      getSettings: () => ({
        vaultStorePath: getNormalizedStorePath(),
        activeSnapshotId: readStringSetting(SETTING_ACTIVE_SNAPSHOT_ID, null),
        cacheBudgetMb: readPositiveNumberSetting(SETTING_CACHE_BUDGET_MB, DEFAULT_CACHE_BUDGET_MB),
        cacheIdleMinutes: readPositiveNumberSetting(SETTING_CACHE_IDLE_MINUTES, DEFAULT_CACHE_IDLE_MINUTES),
        allowPlayerBrowse: readBooleanSetting(SETTING_ALLOW_PLAYER_BROWSE, true),
      }),
      listSnapshots,
      activateSnapshot,
      getManifest,
      getCatalogFacets,
      searchCatalog,
      openPreview,
      thawEntry,
      findExistingWorldDocument: (sourceUuid, docType) =>
        coldThawer.findExistingWorldDocument(sourceUuid, docType),
      collectThawedSourceUuids: () => coldThawer.collectThawedSourceUuids(),
      canThawDocumentType,
      getCacheStats: () => vaultClient.getCacheStats(),
      pruneCache,
      clearShardCache,
      getGlobalSearchPacks,
      setGlobalSearchPacks,
      getEcosystemStatus: () => ecosystemBridge.getStatusSummary(),
      inspectSealedSourceModules,
      disableSealedSourceModules,
      hasModManagerApi: hasActiveModManagerApi,
      promptWorldReload,
      runLiveAudit: auditLiveWorld,
      sealColdSnapshot,
      archiveSnapshot,
      confirmAction: confirmModalDialog,
    });
    browserAppInstance = new ColdVaultBrowserApp();
  }
  if (options?.tab) {
    browserAppInstance.setTab(options.tab);
  }
  await browserAppInstance.render(true);
  return browserAppInstance;
}

const BaseApplicationV2 = /** @type {typeof foundry.applications.api.ApplicationV2} */ (
  typeof foundry !== "undefined" && foundry?.applications?.api?.ApplicationV2
    ? foundry.applications.api.ApplicationV2
    : class {}
);

/**
 * Settings menu shim so clicking Cold Fish in Foundry Settings opens the singleton browser window.
 */
class ColdFishMenuLauncher extends BaseApplicationV2 {
  /**
   * @returns {Promise<this>}
   */
  async render() {
    try {
      await openBrowser();
    } catch {
      // Error notification already emitted by openBrowser when browsing is disabled
    }
    return this;
  }
}

/**
 * Normalize ApplicationV2 / jQuery-like hook element arguments to an `HTMLElement`.
 * @param {unknown} html
 * @returns {HTMLElement | null}
 */
function resolveHtmlElement(html) {
  if (!html) return null;
  if (typeof HTMLElement !== "undefined" && html instanceof HTMLElement) return html;
  const obj = /** @type {Record<string, unknown>} */ (html);
  if (typeof obj.querySelector === "function") return /** @type {HTMLElement} */ (html);
  const first = /** @type {unknown[] | undefined} */ (/** @type {unknown} */ (html));
  if (first?.[0] && typeof (/** @type {Record<string, unknown>} */ (first[0])).querySelector === "function") {
    return /** @type {HTMLElement} */ (first[0]);
  }
  return null;
}

/**
 * Attach (or remove if disallowed) the Cold Vault button inside Foundry Compendium sidebar header.
 * @param {unknown} html
 */
function attachCompendiumOpenButton(html) {
  if (typeof document === "undefined") return;
  const rootEl = resolveHtmlElement(html);
  if (!rootEl) return;

  const existing = rootEl.querySelector(".cold-fish-open-btn");
  if (!canBrowse()) {
    existing?.remove();
    return;
  }
  if (existing) return;

  const actionsContainer =
    rootEl.querySelector(".directory-header .header-actions") ?? rootEl.querySelector(".directory-header");
  if (!actionsContainer) return;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cold-fish-open-btn";
  const icon = document.createElement("i");
  icon.className = "fa-solid fa-snowflake";
  btn.append(icon, ` ${localizeKey("COLDFISH.Browser.OpenButton")}`);
  btn.addEventListener("click", () => {
    void openBrowser().catch(() => {});
  });
  actionsContainer.append(btn);
}

/** @type {ColdFishModuleApi} */
export const api = {
  apiVersion: 1,
  getStatus,
  getCacheStats,
  clearCache,
  clearShardCache,
  pruneCache,
  resolveActiveSnapshot,
  listSnapshots,
  activateSnapshot,
  auditLiveWorld,
  sealColdSnapshot,
  archiveSnapshot,
  openBrowser,
  getSealedModules,
  loadSealedModules,
  getGlobalSearchPacks,
  setGlobalSearchPacks,
  syncEcosystem,
  getManifest,
  searchCatalog,
  getCatalogFacets,
  getCatalogEntry,
  readDocument,
  buildPreviewModel,
  openPreview,
  planThaw,
  thawEntry,
  inspectSealedSourceModules,
  disableSealedSourceModules,
};

Hooks.once("init", () => {
  const onStoreOrSnapshotChange = () => {
    vaultClient.clearAllCaches();
    ecosystemBridge.clearState();
    Hooks.callAll("coldFishSnapshotChanged", {
      snapshotId: readStringSetting(SETTING_ACTIVE_SNAPSHOT_ID, null),
      storePath: getNormalizedStorePath(),
    });
    if (isReady) {
      void ecosystemBridge.syncEcosystem().catch(err => {
        console.warn(`${MODULE_ID} | Ecosystem sync after snapshot change failed`, err);
      });
    }
  };

  game.settings?.register(MODULE_ID, SETTING_VAULT_STORE_PATH, {
    name: "COLDFISH.Settings.VaultStorePath.Name",
    hint: "COLDFISH.Settings.VaultStorePath.Hint",
    scope: "world",
    config: true,
    type: String,
    default: DEFAULT_VAULT_STORE_PATH,
    onChange: onStoreOrSnapshotChange,
  });

  game.settings?.register(MODULE_ID, SETTING_ACTIVE_SNAPSHOT_ID, {
    name: "COLDFISH.Settings.ActiveSnapshot.Name",
    hint: "COLDFISH.Settings.ActiveSnapshot.Hint",
    scope: "world",
    config: true,
    type: String,
    default: "",
    onChange: onStoreOrSnapshotChange,
  });

  game.settings?.register(MODULE_ID, SETTING_ALLOW_PLAYER_BROWSE, {
    name: "COLDFISH.Settings.AllowPlayerBrowse.Name",
    hint: "COLDFISH.Settings.AllowPlayerBrowse.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => {
      if (!canBrowse()) {
        void Promise.resolve(browserAppInstance?.close?.()).catch(() => {});
        void Promise.resolve(previewAppInstance?.close?.()).catch(() => {});
        vaultClient.clearAllCaches();
      }
      if (typeof ui !== "undefined") {
        ui?.compendium?.render?.(false);
      }
      if (isReady) {
        void ecosystemBridge.syncEcosystem().catch(err => {
          console.warn(`${MODULE_ID} | Ecosystem sync after browse permission change failed`, err);
        });
      }
    },
  });

  game.settings?.register(MODULE_ID, SETTING_GLOBAL_SEARCH_PACKS, {
    name: "COLDFISH.Settings.GlobalSearchPacks.Name",
    hint: "COLDFISH.Settings.GlobalSearchPacks.Hint",
    scope: "world",
    config: true,
    type: String,
    default: "",
    onChange: () => {
      if (isReady) {
        void ecosystemBridge.syncEcosystem().catch(err => {
          console.warn(`${MODULE_ID} | Ecosystem sync after whitelist change failed`, err);
        });
      }
      Hooks.callAll("coldFishGlobalSearchChanged", { packs: readGlobalSearchPacks() });
    },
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

  game.settings?.registerMenu?.(MODULE_ID, "openBrowser", {
    name: "COLDFISH.Menu.Open.Name",
    label: "COLDFISH.Menu.Open.Label",
    hint: "COLDFISH.Menu.Open.Hint",
    icon: "fa-solid fa-snowflake",
    type: ColdFishMenuLauncher,
    restricted: false,
  });

  reconfigureClientCache();

  const mod = game.modules?.get(MODULE_ID);
  if (mod?.active) {
    mod.api = api;
  }
});

Hooks.once("ready", () => {
  isReady = true;
  ecosystemBridge.installDropInterceptors();
  if (canBrowse() && readGlobalSearchPacks().length > 0) {
    void ecosystemBridge.syncEcosystem().catch(err => {
      console.warn(`${MODULE_ID} | Initial ecosystem sync failed`, err);
    });
  }
  console.info(`${MODULE_ID} | ${game.i18n?.localize("COLDFISH.Status.Ready") ?? "Ready"}`);
});

Hooks.on("QuickInsert:IndexCompleted", qi => {
  ecosystemBridge.onQuickInsertIndexCompleted(qi);
});

Hooks.on("renderCompendiumDirectory", (_app, html) => {
  attachCompendiumOpenButton(html);
});
