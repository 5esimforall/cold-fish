// Generated from fvtt-virtual-bridge/src/lru-cache.mjs. Edit the source, then run pnpm run sync:shared.
// @ts-check

/**
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').LruCacheOptions} LruCacheOptions
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').LruCacheStats} LruCacheStats
 */

/**
 * @template T
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').LruShardCache<T>} LruShardCache
 */

/**
 * @param {number} value
 * @param {string} name
 */
function assertPositiveNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
}

/**
 * Create a bounded LRU cache with byte-budget eviction and idle TTL expiration.
 * @template T
 * @param {LruCacheOptions} options
 * @returns {LruShardCache<T>}
 */
export function createLruShardCache(options) {
  if (!options || typeof options !== "object") {
    throw new Error("createLruShardCache requires an options object");
  }
  assertPositiveNumber(options.maxEntries, "maxEntries");
  assertPositiveNumber(options.maxBytes, "maxBytes");
  assertPositiveNumber(options.idleTtlMs, "idleTtlMs");

  const maxEntries = Math.floor(options.maxEntries);
  if (maxEntries < 1) {
    throw new Error("maxEntries must be at least 1");
  }
  const maxBytes = options.maxBytes;
  const idleTtlMs = options.idleTtlMs;
  const now = typeof options.now === "function" ? options.now : () => Date.now();

  /** @type {Map<string, { value: T, bytes: number, lastAccessMs: number }>} */
  const store = new Map();

  let totalBytes = 0;
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  let expired = 0;
  let rejectedOversize = 0;

  /**
   * @param {{ lastAccessMs: number }} entry
   * @param {number} currentMs
   * @returns {boolean}
   */
  function isExpired(entry, currentMs) {
    return currentMs - entry.lastAccessMs >= idleTtlMs;
  }

  /**
   * @param {string} key
   * @param {{ bytes: number }} entry
   */
  function removeEntry(key, entry) {
    store.delete(key);
    totalBytes = Math.max(0, totalBytes - entry.bytes);
  }

  /**
   * Evict all expired entries under the current clock.
   * @returns {number}
   */
  function prune() {
    const currentMs = now();
    let removed = 0;
    for (const [key, entry] of store.entries()) {
      if (isExpired(entry, currentMs)) {
        removeEntry(key, entry);
        expired += 1;
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * @param {string} key
   * @returns {T | undefined}
   */
  function get(key) {
    const entry = store.get(key);
    if (!entry) {
      misses += 1;
      return undefined;
    }
    const currentMs = now();
    if (isExpired(entry, currentMs)) {
      removeEntry(key, entry);
      expired += 1;
      misses += 1;
      return undefined;
    }
    store.delete(key);
    entry.lastAccessMs = currentMs;
    store.set(key, entry);
    hits += 1;
    return entry.value;
  }

  /**
   * @param {string} key
   * @param {T} value
   * @param {number} bytes
   * @returns {boolean}
   */
  function set(key, value, bytes) {
    if (typeof key !== "string" || !key) {
      throw new Error("Cache key must be a non-empty string");
    }
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
      throw new Error("Cache entry bytes must be a non-negative finite number");
    }

    prune();

    const existing = store.get(key);
    if (existing) {
      removeEntry(key, existing);
    }

    if (bytes > maxBytes) {
      rejectedOversize += 1;
      return false;
    }

    while ((store.size >= maxEntries || totalBytes + bytes > maxBytes) && store.size > 0) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = store.get(oldestKey);
      if (oldest) {
        removeEntry(oldestKey, oldest);
        evictions += 1;
      }
    }

    store.set(key, {
      value,
      bytes,
      lastAccessMs: now(),
    });
    totalBytes += bytes;
    return true;
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  function has(key) {
    const entry = store.get(key);
    if (!entry) return false;
    if (isExpired(entry, now())) {
      removeEntry(key, entry);
      expired += 1;
      return false;
    }
    return true;
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  function del(key) {
    const entry = store.get(key);
    if (!entry) return false;
    removeEntry(key, entry);
    return true;
  }

  function clear() {
    store.clear();
    totalBytes = 0;
  }

  /**
   * @returns {LruCacheStats}
   */
  function getStats() {
    return {
      entries: store.size,
      bytes: totalBytes,
      maxEntries,
      maxBytes,
      idleTtlMs,
      hits,
      misses,
      evictions,
      expired,
      rejectedOversize,
    };
  }

  return {
    get,
    set,
    has,
    delete: del,
    clear,
    prune,
    getStats,
  };
}
