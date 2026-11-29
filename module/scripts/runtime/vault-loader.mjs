// @ts-check

import {
  cloneIndexEntry,
  clonePlainData,
  estimateUtf8Bytes,
  extractCatalogFacets,
  searchCatalogEntries,
} from "../domain/catalog-index.mjs";
import { createLruShardCache } from "../domain/lru-cache.mjs";
import { buildColdPreviewModel } from "../domain/preview-model.mjs";
import {
  DEFAULT_VAULT_STORE_PATH,
  isValidShardRelPath,
  isValidSnapshotId,
  normalizeVaultStorePath,
  validateColdCatalog,
  validateColdShardPayload,
  validateVaultManifest,
  validateVaultRegistry,
} from "../domain/vault-contract.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdCatalogFacets} ColdCatalogFacets
 * @typedef {import('../../../types/vault.d.ts').ColdCatalogFilter} ColdCatalogFilter
 * @typedef {import('../../../types/vault.d.ts').ColdCatalogSearchResult} ColdCatalogSearchResult
 * @typedef {import('../../../types/vault.d.ts').ColdDocumentReadResult} ColdDocumentReadResult
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewModel} ColdPreviewModel
 * @typedef {import('../../../types/vault.d.ts').ColdShardPayload} ColdShardPayload
 * @typedef {import('../../../types/vault.d.ts').ColdVaultClient} ColdVaultClient
 * @typedef {import('../../../types/vault.d.ts').ColdVaultClientOptions} ColdVaultClientOptions
 * @typedef {import('../../../types/vault.d.ts').ColdVaultLoadedState} ColdVaultLoadedState
 * @typedef {import('../../../types/vault.d.ts').LruCacheOptions} LruCacheOptions
 * @typedef {import('../../../types/vault.d.ts').LruCacheStats} LruCacheStats
 * @typedef {import('../../../types/vault.d.ts').VaultManifest} VaultManifest
 * @typedef {import('../../../types/vault.d.ts').VaultRegistry} VaultRegistry
 * @typedef {import('../../../types/vault.d.ts').VaultRegistryFetchResult} VaultRegistryFetchResult
 */

/**
 * @template T
 * @typedef {import('../../../types/vault.d.ts').LruShardCache<T>} LruShardCache
 */

const DEFAULT_CACHE_MAX_ENTRIES = 64;
const DEFAULT_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const DEFAULT_CACHE_IDLE_TTL_MS = 10 * 60_000;

/**
 * Resolve a relative Foundry `Data/` path via `foundry.utils.getRoute` when available.
 * @param {string} relPath
 * @param {(relPath: string) => string} [customGetRoute]
 * @returns {string}
 */
export function resolveDataRoute(relPath, customGetRoute) {
  const cleaned = String(relPath ?? "").replace(/^\/+/, "");
  if (typeof customGetRoute === "function") {
    return customGetRoute(cleaned);
  }
  const foundryGetRoute = typeof foundry !== "undefined" ? foundry?.utils?.getRoute : undefined;
  if (typeof foundryGetRoute === "function") {
    return foundryGetRoute(cleaned);
  }
  return `/${cleaned}`;
}

/**
 * Derive short 4-segment legacy UUID (`Compendium.<collection>.<docId>`) for fallback lookups.
 * @param {ColdIndexEntry} entry
 * @returns {string}
 */
function shortEntryUuid(entry) {
  return `Compendium.${entry.collection}.${entry.id}`;
}

/**
 * Create a lazy HTTP + private-LRU client for immutable Cold Fish vault snapshots.
 * @param {ColdVaultClientOptions} [options]
 * @returns {ColdVaultClient}
 */
export function createVaultClient(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const customGetRoute = options.getRoute;
  const autoPruneIntervalMs =
    typeof options.autoPruneIntervalMs === "number" &&
    Number.isFinite(options.autoPruneIntervalMs) &&
    options.autoPruneIntervalMs > 0
      ? Math.floor(options.autoPruneIntervalMs)
      : 0;

  /** @type {LruCacheOptions} */
  let cacheConfig = {
    maxEntries: options.cacheOptions?.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES,
    maxBytes: options.cacheOptions?.maxBytes ?? DEFAULT_CACHE_MAX_BYTES,
    idleTtlMs: options.cacheOptions?.idleTtlMs ?? DEFAULT_CACHE_IDLE_TTL_MS,
    now,
  };

  /** @type {LruShardCache<{ payload: ColdShardPayload, bytes: number }>} */
  let shardCache = createLruShardCache(cacheConfig);
  let cacheEpoch = 0;
  let catalogSeq = 0;
  let manifestSeq = 0;
  let depsSeq = 0;

  /** @type {{ key: string, value: VaultManifest } | null} */
  let manifestSlot = null;
  /** @type {{
   *   key: string,
   *   entries: ColdIndexEntry[],
   *   byUuid: Map<string, ColdIndexEntry>,
   *   byShortUuid: Map<string, ColdIndexEntry>,
   *   facets: ColdCatalogFacets | null,
   * } | null} */
  let catalogSlot = null;
  /** @type {{ key: string, value: Record<string, string[]> } | null} */
  let depsSlot = null;

  /** @type {Map<string, Promise<{ ok: true, data: unknown, bytes: number } | { ok: false, status: number, error: string }>>} */
  const inflightJson = new Map();
  /** @type {Map<string, Promise<{ payload: ColdShardPayload, shardBytes: number, cached: boolean }>>} */
  const inflightShards = new Map();

  const pruneTimer =
    autoPruneIntervalMs > 0 && typeof setInterval === "function"
      ? setInterval(() => {
          shardCache.prune();
        }, autoPruneIntervalMs)
      : null;
  const timerWithUnref = /** @type {{ unref?: () => void } | null} */ (/** @type {unknown} */ (pruneTimer));
  if (timerWithUnref && typeof timerWithUnref.unref === "function") {
    timerWithUnref.unref();
  }

  /**
   * @param {string} relPath
   * @param {RequestInit} [init]
   * @returns {Promise<{ ok: true, data: unknown, bytes: number } | { ok: false, status: number, error: string }>}
   */
  async function getJsonPayload(relPath, init = {}) {
    if (typeof fetchImpl !== "function") {
      return { ok: false, status: 0, error: "Fetch API is unavailable in this environment" };
    }
    const url = resolveDataRoute(relPath, customGetRoute);
    const dedupeKey = `${init.cache ?? "default"}|${url}`;
    const existing = inflightJson.get(dedupeKey);
    if (existing) {
      return existing;
    }

    /** @type {Promise<{ ok: true, data: unknown, bytes: number } | { ok: false, status: number, error: string }> | null} */
    let created = null;
    /** @returns {Promise<{ ok: true, data: unknown, bytes: number } | { ok: false, status: number, error: string }>} */
    const run = async () => {
      try {
        const response = await fetchImpl(url, init);
        if (!response.ok) {
          return {
            ok: false,
            status: response.status,
            error: `HTTP ${response.status} loading ${url}`,
          };
        }
        if (typeof response.text === "function") {
          const rawText = await response.text();
          const bytes = estimateUtf8Bytes(rawText);
          const data = JSON.parse(rawText);
          return { ok: true, data, bytes };
        }
        const data = await response.json();
        const bytes = estimateUtf8Bytes(JSON.stringify(data));
        return { ok: true, data, bytes };
      } catch (error) {
        return {
          ok: false,
          status: 0,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        if (created && inflightJson.get(dedupeKey) === created) {
          inflightJson.delete(dedupeKey);
        }
      }
    };
    created = run();
    inflightJson.set(dedupeKey, created);
    return created;
  }

  /**
   * Validate base storePath and snapshotId consistently.
   * @param {string} storePath
   * @param {string} snapshotId
   * @returns {{ base: string, snapshotKey: string }}
   */
  function normalizeSnapshotContext(storePath, snapshotId) {
    const base = normalizeVaultStorePath(storePath);
    if (!isValidSnapshotId(snapshotId)) {
      throw new Error(`Invalid vault snapshotId "${String(snapshotId)}"`);
    }
    return { base, snapshotKey: `${base}|${snapshotId}` };
  }

  /**
   * Fetch uncached `registry.json` from the store directory.
   * @param {string} [storePath]
   * @returns {Promise<VaultRegistryFetchResult>}
   */
  async function fetchRegistry(storePath = DEFAULT_VAULT_STORE_PATH) {
    let base;
    try {
      base = normalizeVaultStorePath(storePath);
    } catch (error) {
      return {
        ok: false,
        storePath: String(storePath ?? ""),
        registry: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const res = await getJsonPayload(`${base}/registry.json`, { cache: "no-store" });
    if (!res.ok) {
      return {
        ok: false,
        storePath: base,
        registry: null,
        notFound: res.status === 404,
        error: res.error,
      };
    }

    try {
      const registry = validateVaultRegistry(res.data);
      return {
        ok: true,
        storePath: base,
        registry,
      };
    } catch (error) {
      return {
        ok: false,
        storePath: base,
        registry: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Fetch and validate `manifest.json` for a snapshot (single-slot cached).
   * @param {string} storePath
   * @param {string} snapshotId
   * @returns {Promise<VaultManifest>}
   */
  async function fetchManifest(storePath, snapshotId) {
    const { base, snapshotKey } = normalizeSnapshotContext(storePath, snapshotId);
    if (manifestSlot?.key === snapshotKey) {
      return manifestSlot.value;
    }
    const seq = ++manifestSeq;
    const res = await getJsonPayload(`${base}/${snapshotId}/manifest.json`, { cache: "no-store" });
    if (!res.ok) {
      throw new Error(res.error);
    }
    const manifest = validateVaultManifest(res.data);
    if (seq === manifestSeq) {
      manifestSlot = { key: snapshotKey, value: manifest };
    }
    return manifest;
  }

  /**
   * Fetch and index `index/catalog.json` for a snapshot.
   * Switching to a new snapshot releases prior catalog, deps, and shard cache memory.
   * @param {string} storePath
   * @param {string} snapshotId
   */
  async function ensureCatalogSlot(storePath, snapshotId) {
    const { base, snapshotKey } = normalizeSnapshotContext(storePath, snapshotId);
    if (catalogSlot?.key === snapshotKey) {
      return catalogSlot;
    }

    const seq = ++catalogSeq;
    const res = await getJsonPayload(`${base}/${snapshotId}/index/catalog.json`, { cache: "default" });
    if (!res.ok) {
      throw new Error(res.error);
    }
    const entries = validateColdCatalog(res.data);
    /** @type {Map<string, ColdIndexEntry>} */
    const byUuid = new Map();
    /** @type {Map<string, ColdIndexEntry>} */
    const byShortUuid = new Map();
    for (const entry of entries) {
      byUuid.set(entry.uuid, entry);
      byShortUuid.set(shortEntryUuid(entry), entry);
    }

    const nextSlot = {
      key: snapshotKey,
      entries,
      byUuid,
      byShortUuid,
      facets: null,
    };

    if (seq !== catalogSeq) {
      return nextSlot;
    }

    if (catalogSlot && catalogSlot.key !== snapshotKey) {
      cacheEpoch += 1;
      depsSeq += 1;
      shardCache.clear();
      inflightShards.clear();
      depsSlot = null;
    }

    catalogSlot = nextSlot;
    return catalogSlot;
  }

  /**
   * @param {string} storePath
   * @param {string} snapshotId
   * @returns {Promise<ColdIndexEntry[]>}
   */
  async function fetchCatalog(storePath, snapshotId) {
    const slot = await ensureCatalogSlot(storePath, snapshotId);
    return slot.entries.map(cloneIndexEntry);
  }

  /**
   * @param {string} storePath
   * @param {string} snapshotId
   * @returns {Promise<Record<string, string[]>>}
   */
  async function fetchDeps(storePath, snapshotId) {
    const { base, snapshotKey } = normalizeSnapshotContext(storePath, snapshotId);
    if (depsSlot?.key === snapshotKey) {
      return clonePlainData(depsSlot.value);
    }
    const seq = ++depsSeq;
    const res = await getJsonPayload(`${base}/${snapshotId}/index/deps.json`, { cache: "default" });
    if (!res.ok) {
      throw new Error(res.error);
    }
    if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
      throw new Error(`Invalid deps index for snapshot "${snapshotId}"`);
    }
    const deps = /** @type {Record<string, string[]>} */ (res.data);
    if (seq === depsSeq) {
      depsSlot = { key: snapshotKey, value: deps };
    }
    return clonePlainData(deps);
  }

  /**
   * @param {string} storePath
   * @param {string} snapshotId
   * @param {ColdCatalogFilter} [filter]
   * @param {{ thawedUuids?: ReadonlySet<string> | null }} [context]
   * @returns {Promise<ColdCatalogSearchResult>}
   */
  async function searchCatalog(storePath, snapshotId, filter = {}, context = {}) {
    const slot = await ensureCatalogSlot(storePath, snapshotId);
    return searchCatalogEntries(slot.entries, filter, context);
  }

  /**
   * @param {string} storePath
   * @param {string} snapshotId
   * @returns {Promise<ColdCatalogFacets>}
   */
  async function getCatalogFacets(storePath, snapshotId) {
    const slot = await ensureCatalogSlot(storePath, snapshotId);
    if (!slot.facets) {
      slot.facets = extractCatalogFacets(slot.entries);
    }
    return {
      modules: [...slot.facets.modules],
      collections: [...slot.facets.collections],
      documentTypes: [...slot.facets.documentTypes],
    };
  }

  /**
   * @param {string} storePath
   * @param {string} snapshotId
   * @param {string} uuid
   * @returns {Promise<ColdIndexEntry | null>}
   */
  async function getCatalogEntry(storePath, snapshotId, uuid) {
    if (typeof uuid !== "string") return null;
    const normalizedUuid = uuid.trim();
    if (!normalizedUuid) return null;
    const slot = await ensureCatalogSlot(storePath, snapshotId);
    const found = slot.byUuid.get(normalizedUuid) ?? slot.byShortUuid.get(normalizedUuid) ?? null;
    return found ? cloneIndexEntry(found) : null;
  }

  /**
   * Fetch a shard JSON on cache miss, track UTF-8 byte weight, and return the cached or direct payload.
   * @param {string} base
   * @param {string} snapshotId
   * @param {string} shardPath
   * @returns {Promise<{ payload: ColdShardPayload, fromCache: boolean, shardBytes: number, cached: boolean }>}
   */
  async function loadShard(base, snapshotId, shardPath) {
    if (!isValidShardRelPath(shardPath)) {
      throw new Error(`Invalid shard path "${String(shardPath)}"`);
    }
    const shardKey = `${base}|${snapshotId}|${shardPath}`;
    const cachedHit = shardCache.get(shardKey);
    if (cachedHit) {
      return {
        payload: cachedHit.payload,
        fromCache: true,
        shardBytes: cachedHit.bytes,
        cached: true,
      };
    }

    let pending = inflightShards.get(shardKey);
    if (!pending) {
      const epochAtStart = cacheEpoch;
      /** @type {Promise<{ payload: ColdShardPayload, shardBytes: number, cached: boolean }> | null} */
      let created = null;
      /** @returns {Promise<{ payload: ColdShardPayload, shardBytes: number, cached: boolean }>} */
      const run = async () => {
        try {
          const res = await getJsonPayload(`${base}/${snapshotId}/${shardPath}`, { cache: "default" });
          if (!res.ok) {
            throw new Error(res.error);
          }
          const payload = validateColdShardPayload(res.data);
          const cached =
            cacheEpoch === epochAtStart
              ? shardCache.set(shardKey, { payload, bytes: res.bytes }, res.bytes)
              : false;
          return { payload, shardBytes: res.bytes, cached };
        } finally {
          if (created && inflightShards.get(shardKey) === created) {
            inflightShards.delete(shardKey);
          }
        }
      };
      created = run();
      pending = created;
      inflightShards.set(shardKey, pending);
    }

    const loaded = await pending;
    return {
      payload: loaded.payload,
      fromCache: false,
      shardBytes: loaded.shardBytes,
      cached: loaded.cached,
    };
  }

  /**
   * Read a single cold document by UUID via lazy shard fetch and bounded private LRU cache.
   * Returned documents are isolated defensive clones.
   * @param {string} storePath
   * @param {string} snapshotId
   * @param {string} uuid
   * @returns {Promise<ColdDocumentReadResult>}
   */
  async function readDocument(storePath, snapshotId, uuid) {
    if (typeof uuid !== "string" || !uuid.trim()) {
      throw new Error("Document UUID must be a non-empty string");
    }
    const normalizedUuid = uuid.trim();
    const { base } = normalizeSnapshotContext(storePath, snapshotId);
    const slot = await ensureCatalogSlot(base, snapshotId);
    const entry = slot.byUuid.get(normalizedUuid) ?? slot.byShortUuid.get(normalizedUuid) ?? null;
    if (!entry) {
      throw new Error(`Cold catalog entry not found for UUID "${normalizedUuid}" in snapshot "${snapshotId}"`);
    }

    const shardRes = await loadShard(base, snapshotId, entry.shardPath);
    const rawDoc = shardRes.payload.entries[entry.uuid] ?? shardRes.payload.entries[normalizedUuid];
    if (!rawDoc || typeof rawDoc !== "object" || Array.isArray(rawDoc)) {
      throw new Error(`Document "${entry.uuid}" missing from shard "${entry.shardPath}"`);
    }

    return {
      snapshotId,
      entry: cloneIndexEntry(entry),
      document: clonePlainData(rawDoc),
      fromCache: shardRes.fromCache,
      shardBytes: shardRes.shardBytes,
      cached: shardRes.cached,
    };
  }

  /**
   * Load manifest + shard on demand, derive a compact read-only preview view model,
   * and immediately drop the raw document payload reference.
   * @param {string} storePath
   * @param {string} snapshotId
   * @param {string} uuid
   * @returns {Promise<{ model: ColdPreviewModel, read: { fromCache: boolean, shardBytes: number, cached: boolean } }>}
   */
  async function buildPreviewModel(storePath, snapshotId, uuid) {
    const { base, snapshotKey } = normalizeSnapshotContext(storePath, snapshotId);
    const [manifest, readResult] = await Promise.all([
      fetchManifest(base, snapshotId),
      readDocument(base, snapshotId, uuid),
    ]);

    const packSummary = manifest.packs.find(p => p.collection === readResult.entry.collection);
    const slot =
      catalogSlot?.key === snapshotKey ? catalogSlot : await ensureCatalogSlot(base, snapshotId);

    const model = buildColdPreviewModel(readResult.document, readResult.entry, {
      snapshotId: readResult.snapshotId,
      packLabel: packSummary?.label ?? readResult.entry.collection,
      lookupEntry: depUuid => {
        const key = depUuid.trim();
        return slot.byUuid.get(key) ?? slot.byShortUuid.get(key) ?? null;
      },
    });

    return {
      model,
      read: {
        fromCache: readResult.fromCache,
        shardBytes: readResult.shardBytes,
        cached: readResult.cached,
      },
    };
  }

  /**
   * Rebuild the private shard LRU cache with updated limits.
   * @param {Partial<LruCacheOptions>} nextOptions
   */
  function reconfigureCache(nextOptions) {
    cacheEpoch += 1;
    cacheConfig = {
      maxEntries: nextOptions.maxEntries ?? cacheConfig.maxEntries,
      maxBytes: nextOptions.maxBytes ?? cacheConfig.maxBytes,
      idleTtlMs: nextOptions.idleTtlMs ?? cacheConfig.idleTtlMs,
      now: typeof nextOptions.now === "function" ? nextOptions.now : cacheConfig.now,
    };
    shardCache = createLruShardCache(cacheConfig);
    inflightShards.clear();
  }

  /**
   * @returns {number}
   */
  function pruneCache() {
    return shardCache.prune();
  }

  function clearShardCache() {
    cacheEpoch += 1;
    shardCache.clear();
    inflightShards.clear();
  }

  function clearAllCaches() {
    cacheEpoch += 1;
    catalogSeq += 1;
    manifestSeq += 1;
    depsSeq += 1;
    manifestSlot = null;
    catalogSlot = null;
    depsSlot = null;
    inflightJson.clear();
    inflightShards.clear();
    shardCache.clear();
  }

  /**
   * @returns {LruCacheStats}
   */
  function getCacheStats() {
    return shardCache.getStats();
  }

  /**
   * @returns {ColdVaultLoadedState}
   */
  function getLoadedState() {
    const parseSnapshot = (/** @type {string | undefined} */ key) => (key ? key.split("|")[1] ?? null : null);
    return {
      manifestSnapshotId: parseSnapshot(manifestSlot?.key),
      catalogSnapshotId: parseSnapshot(catalogSlot?.key),
      catalogEntries: catalogSlot?.entries.length ?? 0,
      depsSnapshotId: parseSnapshot(depsSlot?.key),
    };
  }

  function dispose() {
    if (pruneTimer && typeof clearInterval === "function") {
      clearInterval(pruneTimer);
    }
    clearAllCaches();
  }

  return {
    fetchRegistry,
    fetchManifest,
    fetchCatalog,
    fetchDeps,
    searchCatalog,
    getCatalogFacets,
    getCatalogEntry,
    readDocument,
    buildPreviewModel,
    reconfigureCache,
    pruneCache,
    clearShardCache,
    clearAllCaches,
    getCacheStats,
    getLoadedState,
    dispose,
  };
}
