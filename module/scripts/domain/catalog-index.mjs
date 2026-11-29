// @ts-check

/**
 * @typedef {import('../../../types/vault.d.ts').ColdCatalogFacets} ColdCatalogFacets
 * @typedef {import('../../../types/vault.d.ts').ColdCatalogFilter} ColdCatalogFilter
 * @typedef {import('../../../types/vault.d.ts').ColdCatalogSearchResult} ColdCatalogSearchResult
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').LruCacheStats} LruCacheStats
 */

const utf8Encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

/**
 * Deep-clone plain JSON-compatible data so callers never share mutable references with cached shards.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function clonePlainData(value) {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (typeof globalThis.structuredClone === "function") {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * Return a defensive copy of a catalog index entry.
 * @param {ColdIndexEntry} entry
 * @returns {ColdIndexEntry}
 */
export function cloneIndexEntry(entry) {
  /** @type {ColdIndexEntry} */
  const copy = {
    uuid: entry.uuid,
    collection: entry.collection,
    moduleId: entry.moduleId,
    packName: entry.packName,
    documentType: entry.documentType,
    id: entry.id,
    name: entry.name,
    originalName: entry.originalName ?? null,
    img: entry.img ?? null,
    shardPath: entry.shardPath,
    deps: [...entry.deps],
  };
  if (entry.meta !== undefined) {
    copy.meta = clonePlainData(entry.meta);
  }
  return copy;
}

/**
 * Measure exact UTF-8 byte size of a string without depending on Node Buffer.
 * @param {string} text
 * @returns {number}
 */
export function estimateUtf8Bytes(text) {
  if (typeof text !== "string" || !text.length) return 0;
  if (utf8Encoder) {
    return utf8Encoder.encode(text).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
        continue;
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Check whether an index entry matches any UUID inside a normalized thawed-source set.
 * @param {ColdIndexEntry} entry
 * @param {ReadonlySet<string> | null | undefined} thawedUuids
 * @returns {boolean}
 */
export function isCatalogEntryThawed(entry, thawedUuids) {
  if (!thawedUuids || thawedUuids.size === 0) return false;
  if (thawedUuids.has(entry.uuid)) return true;
  return thawedUuids.has(`Compendium.${entry.moduleId}.${entry.packName}.${entry.id}`);
}

/**
 * Filter and paginate catalog entries cleanly, returning defensive clones.
 * @param {readonly ColdIndexEntry[]} entries
 * @param {ColdCatalogFilter} [filter]
 * @param {{ thawedUuids?: ReadonlySet<string> | null }} [context]
 * @returns {ColdCatalogSearchResult}
 */
export function searchCatalogEntries(entries, filter = {}, context = {}) {
  const moduleId = typeof filter.moduleId === "string" && filter.moduleId.trim() ? filter.moduleId.trim() : null;
  const collection = typeof filter.collection === "string" && filter.collection.trim() ? filter.collection.trim() : null;
  const documentType =
    typeof filter.documentType === "string" && filter.documentType.trim() ? filter.documentType.trim() : null;
  const thawedState =
    filter.thawedState === "thawed" || filter.thawedState === "cold" ? filter.thawedState : "all";
  const thawedUuids = context.thawedUuids ?? null;
  const tokens =
    typeof filter.text === "string"
      ? filter.text.trim().toLowerCase().split(/\s+/).filter(Boolean)
      : [];

  /** @type {ColdIndexEntry[]} */
  const matched = [];
  for (const entry of entries) {
    if (moduleId && entry.moduleId !== moduleId) continue;
    if (collection && entry.collection !== collection) continue;
    if (documentType && entry.documentType !== documentType) continue;
    if (thawedState !== "all") {
      const thawed = isCatalogEntryThawed(entry, thawedUuids);
      if (thawedState === "thawed" && !thawed) continue;
      if (thawedState === "cold" && thawed) continue;
    }

    if (tokens.length > 0) {
      const haystack = `${entry.name}\n${entry.originalName ?? ""}\n${entry.collection}\n${entry.moduleId}\n${entry.packName}\n${entry.documentType}\n${entry.uuid}`.toLowerCase();
      let allMatch = true;
      for (const token of tokens) {
        if (!haystack.includes(token)) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;
    }

    matched.push(entry);
  }

  const rawOffset = typeof filter.offset === "number" && Number.isFinite(filter.offset) ? Math.floor(filter.offset) : 0;
  const offset = Math.max(0, rawOffset);

  const hasLimit = typeof filter.limit === "number" && Number.isFinite(filter.limit) && filter.limit >= 0;
  const sliced = hasLimit
    ? matched.slice(offset, offset + Math.floor(/** @type {number} */ (filter.limit)))
    : matched.slice(offset);

  return {
    total: matched.length,
    entries: sliced.map(cloneIndexEntry),
  };
}

/**
 * Extract sorted unique facet lists from a catalog index.
 * @param {readonly ColdIndexEntry[]} entries
 * @returns {ColdCatalogFacets}
 */
export function extractCatalogFacets(entries) {
  /** @type {Set<string>} */
  const modules = new Set();
  /** @type {Set<string>} */
  const collections = new Set();
  /** @type {Set<string>} */
  const documentTypes = new Set();

  for (const entry of entries) {
    modules.add(entry.moduleId);
    collections.add(entry.collection);
    documentTypes.add(entry.documentType);
  }

  return {
    modules: [...modules].sort(),
    collections: [...collections].sort(),
    documentTypes: [...documentTypes].sort(),
  };
}

/**
 * Reconcile active catalog filters against a snapshot's available facets without dropping valid criteria.
 * @param {ColdCatalogFilter} filter
 * @param {ColdCatalogFacets} facets
 * @returns {ColdCatalogFilter}
 */
export function reconcileCatalogFilter(filter, facets) {
  const safe = filter ?? {};
  return {
    ...safe,
    moduleId: safe.moduleId && facets.modules.includes(safe.moduleId) ? safe.moduleId : null,
    collection: safe.collection && facets.collections.includes(safe.collection) ? safe.collection : null,
    documentType: safe.documentType && facets.documentTypes.includes(safe.documentType) ? safe.documentType : null,
    thawedState: safe.thawedState === "thawed" || safe.thawedState === "cold" ? safe.thawedState : "all",
  };
}

/**
 * Compute cache hit rate percentage rounded to 1 decimal place, or `null` before any lookups.
 * @param {LruCacheStats | null | undefined} stats
 * @returns {number | null}
 */
export function computeCacheHitRate(stats) {
  if (!stats) return null;
  const total = (stats.hits ?? 0) + (stats.misses ?? 0);
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.round(((stats.hits / total) * 100) * 10) / 10;
}
