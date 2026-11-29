// @ts-check

/**
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdShardPayload} ColdShardPayload
 * @typedef {import('../../../types/vault.d.ts').VaultManifest} VaultManifest
 * @typedef {import('../../../types/vault.d.ts').VaultRegistry} VaultRegistry
 */

export const VAULT_SCHEMA_VERSION = 1;
export const DEFAULT_VAULT_STORE_PATH = "cold-fish";

const SNAPSHOT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SHARD_REL_PATH_PATTERN = /^shards\/[a-zA-Z0-9._-]+\/[0-9a-f]{2}\.json$/;
const SHARD_ID_PATTERN = /^[0-9a-f]{2}$/;
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Normalize and validate a vault store path relative to Foundry `Data/`.
 * Rejects empty paths, URL schemes, path traversal (`..`), and dot-prefixed segments.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeVaultStorePath(raw) {
  if (typeof raw !== "string") {
    throw new Error("Vault store path must be a non-empty string");
  }
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized || URL_SCHEME_PATTERN.test(normalized)) {
    throw new Error(`Invalid vault store path: "${String(raw)}"`);
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some(seg => seg === "." || seg === ".." || seg.startsWith("."))) {
    throw new Error(`Unsafe vault store path: "${String(raw)}"`);
  }
  return segments.join("/");
}

/**
 * Validate a snapshot relative shard path (`shards/<collection>/<xx>.json`).
 * @param {unknown} relPath
 * @returns {relPath is string}
 */
export function isValidShardRelPath(relPath) {
  if (typeof relPath !== "string") return false;
  if (relPath.includes("..")) return false;
  return SHARD_REL_PATH_PATTERN.test(relPath);
}

/**
 * Validate a snapshot identifier against safe single-directory naming rules.
 * @param {unknown} id
 * @returns {id is string}
 */
export function isValidSnapshotId(id) {
  if (typeof id !== "string") return false;
  if (id === "." || id === ".." || id.includes("..")) return false;
  return SNAPSHOT_ID_PATTERN.test(id);
}

/**
 * Choose deterministic shard bucket count for a compendium pack size.
 * @param {number} entryCount
 * @returns {number}
 */
export function chooseShardBucketCount(entryCount) {
  if (!Number.isFinite(entryCount) || entryCount <= 32) return 1;
  if (entryCount <= 256) return 4;
  return 16;
}

/**
 * Map a document key/ID to a deterministic two-digit hex shard bucket via FNV-1a.
 * @param {string} key
 * @param {number} bucketCount
 * @returns {string}
 */
export function shardBucketForKey(key, bucketCount) {
  if (typeof key !== "string" || !key) {
    throw new Error("Shard key must be a non-empty string");
  }
  if (!Number.isInteger(bucketCount) || bucketCount < 1 || bucketCount > 256) {
    throw new Error(`Invalid shard bucket count: ${String(bucketCount)}`);
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const bucket = hash % bucketCount;
  return bucket.toString(16).padStart(2, "0");
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isNonNegativeInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate a parsed VaultManifest object and return it strongly typed.
 * @param {unknown} raw
 * @returns {VaultManifest}
 */
export function validateVaultManifest(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("Vault manifest must be a JSON object");
  }
  if (raw.schemaVersion !== VAULT_SCHEMA_VERSION) {
    throw new Error(`Unsupported vault manifest schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (!isValidSnapshotId(raw.snapshotId)) {
    throw new Error(`Invalid vault snapshotId: ${String(raw.snapshotId)}`);
  }
  if (typeof raw.contentHash !== "string" || !SHA256_HEX_PATTERN.test(raw.contentHash)) {
    throw new Error("Vault manifest contentHash must be a 64-character lowercase SHA-256 hex string");
  }
  if (typeof raw.builtAt !== "string" || Number.isNaN(Date.parse(raw.builtAt))) {
    throw new Error("Vault manifest builtAt must be a valid ISO timestamp");
  }
  if (typeof raw.createdAt !== "string" || Number.isNaN(Date.parse(raw.createdAt))) {
    throw new Error("Vault manifest createdAt must be a valid ISO timestamp");
  }
  if (!Array.isArray(raw.tiers) || raw.tiers.some(t => typeof t !== "string" || !t.trim())) {
    throw new Error("Vault manifest tiers must be an array of non-empty strings");
  }
  if (!Array.isArray(raw.includedModules) || raw.includedModules.some(m => typeof m !== "string" || !m.trim())) {
    throw new Error("Vault manifest includedModules must be an array of module IDs");
  }
  if (!Array.isArray(raw.packs)) {
    throw new Error("Vault manifest packs must be an array");
  }
  for (const pack of raw.packs) {
    if (!isPlainObject(pack)) {
      throw new Error("Each vault manifest pack summary must be an object");
    }
    if (typeof pack.collection !== "string" || !pack.collection) {
      throw new Error("Vault pack summary requires a non-empty collection string");
    }
    if (!isNonNegativeInt(pack.entryCount) || !Array.isArray(pack.shardFiles)) {
      throw new Error(`Invalid pack summary for "${pack.collection}"`);
    }
  }
  if (raw.publications !== undefined) {
    if (!Array.isArray(raw.publications)) {
      throw new Error("Vault manifest publications must be an array");
    }
    for (let i = 0; i < raw.publications.length; i += 1) {
      const pub = raw.publications[i];
      if (!isPlainObject(pub)) {
        throw new Error(`Vault manifest publication[${i}] must be an object`);
      }
      for (const reqKey of ["code", "title", "moduleId"]) {
        if (typeof pub[reqKey] !== "string" || !pub[reqKey].trim()) {
          throw new Error(`Vault manifest publication[${i}] missing non-empty "${reqKey}"`);
        }
      }
    }
  }
  for (const countKey of ["totalEntries", "translatedEntries", "shardCount"]) {
    if (!isNonNegativeInt(raw[countKey])) {
      throw new Error(`Vault manifest ${countKey} must be a non-negative integer`);
    }
  }
  for (const pathKey of ["indexPath", "depsPath", "auditPath"]) {
    const val = raw[pathKey];
    if (typeof val !== "string" || !val.trim() || val.startsWith("/") || val.includes("..")) {
      throw new Error(`Vault manifest ${pathKey} must be a safe relative path`);
    }
  }
  if (!isPlainObject(raw.sourceDigests)) {
    throw new Error("Vault manifest sourceDigests must be an object");
  }
  return /** @type {VaultManifest} */ (/** @type {unknown} */ (raw));
}

/**
 * Validate a parsed VaultRegistry object.
 * @param {unknown} raw
 * @returns {VaultRegistry}
 */
export function validateVaultRegistry(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("Vault registry must be a JSON object");
  }
  if (raw.schemaVersion !== VAULT_SCHEMA_VERSION) {
    throw new Error(`Unsupported vault registry schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (raw.activeSnapshotId !== null && !isValidSnapshotId(raw.activeSnapshotId)) {
    throw new Error(`Invalid activeSnapshotId in registry: ${String(raw.activeSnapshotId)}`);
  }
  if (typeof raw.updatedAt !== "string" || Number.isNaN(Date.parse(raw.updatedAt))) {
    throw new Error("Vault registry updatedAt must be a valid ISO timestamp");
  }
  if (raw.snapshots !== undefined) {
    if (!Array.isArray(raw.snapshots)) {
      throw new Error("Vault registry snapshots must be an array");
    }
    for (let i = 0; i < raw.snapshots.length; i += 1) {
      const item = raw.snapshots[i];
      if (!isPlainObject(item)) {
        throw new Error(`Vault registry snapshot[${i}] must be an object`);
      }
      if (!isValidSnapshotId(item.snapshotId)) {
        throw new Error(`Vault registry snapshot[${i}] has invalid snapshotId: ${String(item.snapshotId)}`);
      }
      if (typeof item.builtAt !== "string" || Number.isNaN(Date.parse(item.builtAt))) {
        throw new Error(`Vault registry snapshot[${i}] builtAt must be a valid ISO timestamp`);
      }
      if (typeof item.contentHash !== "string" || !SHA256_HEX_PATTERN.test(item.contentHash)) {
        throw new Error(`Vault registry snapshot[${i}] has invalid contentHash`);
      }
      for (const countKey of ["moduleCount", "packCount", "totalEntries", "translatedEntries", "shardCount"]) {
        if (!isNonNegativeInt(item[countKey])) {
          throw new Error(`Vault registry snapshot[${i}].${countKey} must be a non-negative integer`);
        }
      }
      if (!Array.isArray(item.tiers) || item.tiers.some(t => typeof t !== "string" || !t.trim())) {
        throw new Error(`Vault registry snapshot[${i}].tiers must be an array of non-empty strings`);
      }
    }
  }
  return /** @type {VaultRegistry} */ (/** @type {unknown} */ (raw));
}

/**
 * Validate a parsed ColdShardPayload object.
 * @param {unknown} raw
 * @returns {ColdShardPayload}
 */
export function validateColdShardPayload(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("Cold shard payload must be a JSON object");
  }
  if (raw.schemaVersion !== VAULT_SCHEMA_VERSION) {
    throw new Error(`Unsupported cold shard schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (typeof raw.collection !== "string" || !raw.collection.trim()) {
    throw new Error("Cold shard payload requires a non-empty collection string");
  }
  if (typeof raw.shardId !== "string" || !SHARD_ID_PATTERN.test(raw.shardId)) {
    throw new Error(`Invalid cold shardId: ${String(raw.shardId)}`);
  }
  if (!isPlainObject(raw.entries)) {
    throw new Error("Cold shard payload entries must be a JSON object");
  }
  return /** @type {ColdShardPayload} */ (/** @type {unknown} */ (raw));
}

/**
 * Validate a parsed ColdIndexEntry array (`index/catalog.json`).
 * @param {unknown} raw
 * @returns {ColdIndexEntry[]}
 */
export function validateColdCatalog(raw) {
  if (!Array.isArray(raw)) {
    throw new Error("Cold vault catalog must be a JSON array");
  }
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isPlainObject(entry)) {
      throw new Error(`Cold catalog entry at index ${i} must be an object`);
    }
    for (const key of ["uuid", "collection", "moduleId", "packName", "documentType", "id"]) {
      if (typeof entry[key] !== "string" || !entry[key]) {
        throw new Error(`Cold catalog entry[${i}] missing non-empty "${key}"`);
      }
    }
    if (typeof entry.name !== "string") {
      throw new Error(`Cold catalog entry[${i}] requires a string "name"`);
    }
    if (entry.originalName !== undefined && entry.originalName !== null && typeof entry.originalName !== "string") {
      throw new Error(`Cold catalog entry[${i}] has invalid "originalName"`);
    }
    if (entry.img !== undefined && entry.img !== null && typeof entry.img !== "string") {
      throw new Error(`Cold catalog entry[${i}] has invalid "img"`);
    }
    if (!isValidShardRelPath(entry.shardPath)) {
      throw new Error(`Cold catalog entry[${i}] has invalid shardPath "${String(entry.shardPath)}"`);
    }
    if (!Array.isArray(entry.deps) || entry.deps.some(d => typeof d !== "string")) {
      throw new Error(`Cold catalog entry[${i}] must have a string[] "deps" array`);
    }
  }
  return /** @type {ColdIndexEntry[]} */ (raw);
}
