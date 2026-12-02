// @ts-check

import { clonePlainData } from "./catalog-index.mjs";
import { extractLiveCompendiumRefs, parseCompendiumUuid } from "./closure.mjs";
import { extractCompactIndexMeta } from "./ecosystem.mjs";
import { sha256HexChunks } from "./sha256.mjs";
import {
  chooseShardBucketCount,
  isValidSnapshotId,
  shardBucketForKey,
  VAULT_SCHEMA_VERSION,
  validateVaultManifest,
  validateVaultRegistry,
} from "./vault-contract.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdPackSummary} ColdPackSummary
 * @typedef {import('../../../types/vault.d.ts').ColdShardPayload} ColdShardPayload
 * @typedef {import('../../../types/vault.d.ts').VaultAuditReport} VaultAuditReport
 * @typedef {import('../../../types/vault.d.ts').VaultManifest} VaultManifest
 * @typedef {import('../../../types/vault.d.ts').VaultPublicationRecord} VaultPublicationRecord
 * @typedef {import('../../../types/vault.d.ts').VaultRegistry} VaultRegistry
 * @typedef {import('../../../types/vault.d.ts').VaultRegistrySnapshotEntry} VaultRegistrySnapshotEntry
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Generate a safe Foundry/D&D5e lowercase English identifier from an original English name.
 * Mirrors Foundry's `slugify({ strict: true })` behavior so localized names never wipe identifiers.
 * @param {string} name
 * @returns {string}
 */
export function slugifyEnglishIdentifier(name) {
  if (typeof name !== "string") return "";
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Pick best representative artwork path from a serialized Foundry document.
 * @param {Record<string, any>} docData
 * @returns {string | null}
 */
export function pickDocumentImage(docData) {
  if (typeof docData?.img === "string" && docData.img.trim()) return docData.img.trim();
  if (typeof docData?.thumb === "string" && docData.thumb.trim()) return docData.thumb.trim();
  if (typeof docData?.background?.src === "string" && docData.background.src.trim()) {
    return docData.background.src.trim();
  }
  return null;
}

/**
 * Extract `flags.dnd5e.sourceBooks` publication metadata from a module manifest.
 * @param {Record<string, any> | null | undefined} modManifest
 * @param {string} modId
 * @param {string} modTitle
 * @returns {VaultPublicationRecord[]}
 */
export function extractModulePublications(modManifest, modId, modTitle) {
  /** @type {VaultPublicationRecord[]} */
  const publications = [];
  const modSourceBooks = modManifest?.flags?.dnd5e?.sourceBooks;
  if (!isPlainObject(modSourceBooks)) return publications;

  for (const [rawCode, rawInfo] of Object.entries(modSourceBooks)) {
    const code = String(rawCode).trim();
    if (!code) continue;
    const pubTitle =
      typeof rawInfo === "string"
        ? rawInfo.trim()
        : typeof rawInfo?.label === "string"
          ? rawInfo.label.trim()
          : typeof rawInfo?.title === "string"
            ? rawInfo.title.trim()
            : code;
    publications.push({
      code,
      title: pubTitle || code,
      moduleId: modId,
      moduleTitle: modTitle,
      kind: "third-party",
    });
  }
  return publications;
}

/**
 * Extract, normalize to canonical 5-segment form, deduplicate, and sort intra-module dependencies
 * from a post-translation document.
 * @param {{
 *   uuid: string,
 *   moduleId: string,
 *   documentType: string,
 *   docData: Record<string, any>,
 *   collectionToDocType: ReadonlyMap<string, string>,
 *   journalIdToCanonicalUuid: ReadonlyMap<string, string>,
 * }} params
 * @returns {string[]}
 */
export function extractIntraModuleDeps({
  uuid,
  moduleId,
  documentType,
  docData,
  collectionToDocType,
  journalIdToCanonicalUuid,
}) {
  /** @type {string[]} */
  const candidates = [];

  for (const ref of extractLiveCompendiumRefs(docData)) {
    if (ref.parts.moduleId === moduleId) {
      candidates.push(ref.uuid);
    }
  }

  if (documentType === "RollTable" && Array.isArray(docData.results)) {
    for (const res of docData.results) {
      if (!res || typeof res !== "object") continue;
      const rawCol = typeof res.documentCollection === "string" ? res.documentCollection.trim() : "";
      const rawDocId = typeof res.documentId === "string" ? res.documentId.trim() : "";
      if (!rawCol || !rawDocId) continue;
      const collection = rawCol.startsWith("Compendium.") ? rawCol.slice("Compendium.".length) : rawCol;
      const targetDocType = collectionToDocType.get(collection);
      if (targetDocType) {
        candidates.push(`Compendium.${collection}.${targetDocType}.${rawDocId}`);
      }
    }
  }

  if (documentType === "Scene" && Array.isArray(docData.notes)) {
    for (const note of docData.notes) {
      if (!note || typeof note !== "object" || typeof note.entryId !== "string") continue;
      const rawEntryId = note.entryId.trim();
      if (!rawEntryId) continue;
      const parsedEntry = parseCompendiumUuid(rawEntryId);
      if (parsedEntry) {
        if (parsedEntry.moduleId === moduleId) {
          candidates.push(parsedEntry.raw);
        }
      } else {
        const canonicalJournal = journalIdToCanonicalUuid.get(rawEntryId);
        if (canonicalJournal) {
          candidates.push(canonicalJournal);
        }
      }
    }
  }

  /** @type {Set<string>} */
  const normalized = new Set();
  for (const rawUuid of candidates) {
    const parsed = parseCompendiumUuid(rawUuid);
    if (!parsed || parsed.moduleId !== moduleId) continue;
    const collection = `${parsed.moduleId}.${parsed.packName}`;
    const docType = parsed.docType ?? collectionToDocType.get(collection) ?? null;
    const canonical = docType
      ? `Compendium.${collection}.${docType}.${parsed.docId}`
      : `Compendium.${collection}.${parsed.docId}`;
    if (canonical !== uuid) {
      normalized.add(canonical);
    }
  }

  return [...normalized].sort();
}

/**
 * Pick the first non-empty string candidate without altering valid characters.
 * @param {readonly unknown[]} candidates
 * @returns {string | null}
 */
function pickNonEmptyString(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }
  }
  return null;
}

/**
 * Normalize a live runtime Foundry compendium document (potentially translated by Babele),
 * preserving `originalName` and backfilling missing `system.identifier` from English names.
 * @param {Record<string, any>} rawDoc
 * @param {{ documentType: string, indexOriginalName?: string | null }} options
 * @returns {{ document: Record<string, any>, originalName: string | null, translated: boolean }}
 */
export function normalizeRuntimeDocument(rawDoc, { documentType, indexOriginalName = null }) {
  const cloned = clonePlainData(isPlainObject(rawDoc) ? rawDoc : {});
  const babeleFlag = isPlainObject(cloned.flags?.babele) ? cloned.flags.babele : null;
  const originalName = pickNonEmptyString([
    babeleFlag?.originalName,
    indexOriginalName,
    rawDoc?.originalName,
    cloned.name,
  ]);
  const translated = Boolean(
    babeleFlag?.translated ||
      babeleFlag?.hasTranslation ||
      (originalName && typeof cloned.name === "string" && originalName !== cloned.name),
  );

  if (translated && originalName) {
    if (!isPlainObject(cloned.flags)) {
      cloned.flags = {};
    }
    cloned.flags.babele = {
      ...(isPlainObject(cloned.flags.babele) ? cloned.flags.babele : {}),
      translated: true,
      hasTranslation: true,
      originalName,
    };
    if (documentType === "Item" && isPlainObject(cloned.system)) {
      const curId = cloned.system.identifier;
      if (typeof curId !== "string" || !curId.trim()) {
        const slug = slugifyEnglishIdentifier(originalName);
        if (slug) {
          cloned.system.identifier = slug;
        }
      }
    }
  }

  if (documentType === "Actor" && Array.isArray(cloned.items)) {
    for (const item of cloned.items) {
      if (!isPlainObject(item) || !isPlainObject(item.system)) continue;
      const itemOrig = pickNonEmptyString([item.flags?.babele?.originalName, item.originalName]);
      if (!itemOrig) continue;
      const curId = item.system.identifier;
      if (typeof curId !== "string" || !curId.trim()) {
        const slug = slugifyEnglishIdentifier(itemOrig);
        if (slug) {
          item.system.identifier = slug;
        }
      }
    }
  }

  return {
    document: cloned,
    originalName,
    translated,
  };
}

/**
 * Assemble deterministic cold snapshot artifacts (`manifest`, `catalog`, `deps`, `shards`, `registryEntry`)
 * from normalized module/pack entries. Shared by both Node CLI and in-Foundry browser builder.
 * @param {{
 *   snapshotId: string,
 *   builtAt: string,
 *   tiers: readonly string[],
 *   auditReport: VaultAuditReport,
 *   moduleInputs: ReadonlyArray<{
 *     moduleId: string,
 *     title: string,
 *     publications?: readonly VaultPublicationRecord[],
 *     packs: ReadonlyArray<{
 *       packName: string,
 *       collection: string,
 *       documentType: string,
 *       label: string,
 *       sourceBook?: string,
 *       sourceBytes: number,
 *       entries: ReadonlyArray<{
 *         docId: string,
 *         uuid?: string,
 *         document: Record<string, any>,
 *         originalName: string | null,
 *         translated: boolean,
 *       }>,
 *     }>,
 *   }>,
 *   sourceDigests: Record<string, string>,
 *   computeSha256Hex?: (chunks: readonly string[]) => string | Promise<string>,
 * }} params
 * @returns {Promise<{
 *   manifest: VaultManifest,
 *   catalog: ColdIndexEntry[],
 *   depsMap: Record<string, string[]>,
 *   auditReport: VaultAuditReport,
 *   shardFiles: Map<string, ColdShardPayload>,
 *   registryEntry: VaultRegistrySnapshotEntry,
 * }>}
 */
export async function assembleSnapshotArtifacts({
  snapshotId,
  builtAt,
  tiers,
  auditReport,
  moduleInputs,
  sourceDigests,
  computeSha256Hex = sha256HexChunks,
}) {
  if (!isValidSnapshotId(snapshotId)) {
    throw new Error(`Invalid snapshot id "${String(snapshotId)}"`);
  }
  const sortedModules = [...moduleInputs].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  if (sortedModules.length === 0) {
    throw new Error("No eligible modules matched selection for cold vault build");
  }

  /** @type {ColdIndexEntry[]} */
  const catalog = [];
  /** @type {Record<string, string[]>} */
  const depsMap = {};
  /** @type {ColdPackSummary[]} */
  const packSummaries = [];
  /** @type {VaultPublicationRecord[]} */
  const publications = [];
  /** @type {Map<string, ColdShardPayload>} */
  const shardFiles = new Map();
  let translatedEntries = 0;

  for (const modInput of sortedModules) {
    for (const pub of modInput.publications ?? []) {
      publications.push(pub);
    }

    /** @type {Map<string, string>} */
    const collectionToDocType = new Map();
    /** @type {Map<string, string>} */
    const journalIdToCanonicalUuid = new Map();

    const sortedPacks = [...modInput.packs].sort((a, b) => a.packName.localeCompare(b.packName));
    for (const pack of sortedPacks) {
      collectionToDocType.set(pack.collection, pack.documentType);
      for (const entry of pack.entries) {
        const uuid = entry.uuid ?? `Compendium.${pack.collection}.${pack.documentType}.${entry.docId}`;
        if (pack.documentType === "JournalEntry" && !journalIdToCanonicalUuid.has(entry.docId)) {
          journalIdToCanonicalUuid.set(entry.docId, uuid);
        }
      }
    }

    for (const pack of sortedPacks) {
      const bucketCount = chooseShardBucketCount(pack.entries.length);
      /** @type {Map<string, Record<string, Record<string, unknown>>>} */
      const byBucket = new Map();

      for (const entry of pack.entries) {
        const uuid = entry.uuid ?? `Compendium.${pack.collection}.${pack.documentType}.${entry.docId}`;
        if (entry.translated) {
          translatedEntries += 1;
        }

        const intraDeps = extractIntraModuleDeps({
          uuid,
          moduleId: modInput.moduleId,
          documentType: pack.documentType,
          docData: entry.document,
          collectionToDocType,
          journalIdToCanonicalUuid,
        });

        if (intraDeps.length > 0) {
          depsMap[uuid] = intraDeps;
        }

        const bucketId = shardBucketForKey(uuid, bucketCount);
        const shardPath = `shards/${pack.collection}/${bucketId}.json`;
        let bucketEntries = byBucket.get(bucketId);
        if (!bucketEntries) {
          bucketEntries = {};
          byBucket.set(bucketId, bucketEntries);
        }
        bucketEntries[uuid] = entry.document;

        const compactMeta = extractCompactIndexMeta(entry.document, pack.documentType);
        catalog.push({
          uuid,
          collection: pack.collection,
          moduleId: modInput.moduleId,
          packName: pack.packName,
          documentType: pack.documentType,
          id: entry.docId,
          name: typeof entry.document.name === "string" ? entry.document.name : entry.docId,
          originalName: entry.originalName,
          img: pickDocumentImage(entry.document),
          shardPath,
          deps: intraDeps,
          ...(compactMeta ? { meta: compactMeta } : {}),
        });
      }

      const packShardPaths = [];
      for (const bucketId of [...byBucket.keys()].sort()) {
        const shardPath = `shards/${pack.collection}/${bucketId}.json`;
        packShardPaths.push(shardPath);
        shardFiles.set(shardPath, {
          schemaVersion: VAULT_SCHEMA_VERSION,
          collection: pack.collection,
          shardId: bucketId,
          entries: byBucket.get(bucketId) ?? {},
        });
      }

      packSummaries.push({
        moduleId: modInput.moduleId,
        moduleTitle: modInput.title,
        packName: pack.packName,
        collection: pack.collection,
        documentType: pack.documentType,
        label: pack.label,
        ...(pack.sourceBook ? { sourceBook: pack.sourceBook } : {}),
        entryCount: pack.entries.length,
        shardFiles: packShardPaths,
        sourceBytes: pack.sourceBytes,
      });
    }
  }

  catalog.sort((a, b) => a.uuid.localeCompare(b.uuid));
  packSummaries.sort((a, b) => a.collection.localeCompare(b.collection));
  publications.sort((a, b) => a.code.localeCompare(b.code) || a.moduleId.localeCompare(b.moduleId));

  /** @type {string[]} */
  const hashChunks = [JSON.stringify({ catalog, depsMap, sourceDigests })];
  for (const shardPath of [...shardFiles.keys()].sort()) {
    hashChunks.push(shardPath, JSON.stringify(shardFiles.get(shardPath)));
  }
  const contentHash = await computeSha256Hex(hashChunks);

  const manifest = validateVaultManifest({
    schemaVersion: VAULT_SCHEMA_VERSION,
    snapshotId,
    contentHash,
    builtAt,
    createdAt: builtAt,
    tiers: [...tiers],
    includedModules: sortedModules.map(m => m.moduleId),
    packs: packSummaries,
    ...(publications.length > 0 ? { publications } : {}),
    totalEntries: catalog.length,
    translatedEntries,
    shardCount: shardFiles.size,
    indexPath: "index/catalog.json",
    depsPath: "index/deps.json",
    auditPath: "audit/admission.json",
    sourceDigests: { ...sourceDigests },
  });

  /** @type {VaultRegistrySnapshotEntry} */
  const registryEntry = {
    snapshotId: manifest.snapshotId,
    builtAt: manifest.builtAt,
    contentHash: manifest.contentHash,
    moduleCount: manifest.includedModules.length,
    packCount: manifest.packs.length,
    totalEntries: manifest.totalEntries,
    translatedEntries: manifest.translatedEntries,
    shardCount: manifest.shardCount,
    tiers: manifest.tiers,
  };

  return {
    manifest,
    catalog,
    depsMap,
    auditReport,
    shardFiles,
    registryEntry,
  };
}

/**
 * Suggest a collision-free local-date snapshot ID (`vault-YYYY-MM-DD`, `-2`, ...).
 * @param {readonly string[]} [existingIds]
 * @param {Date} [now]
 * @returns {string}
 */
export function suggestSnapshotId(existingIds = [], now = new Date()) {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const base = `vault-${year}-${month}-${day}`;
  const used = new Set(existingIds);
  if (!used.has(base)) return base;
  let seq = 2;
  while (used.has(`${base}-${seq}`)) {
    seq += 1;
  }
  return `${base}-${seq}`;
}

/**
 * Insert or update a snapshot entry inside `VaultRegistry`, optionally activating it.
 * @param {VaultRegistry} existingRegistry
 * @param {VaultRegistrySnapshotEntry} newEntry
 * @param {{ activate?: boolean, updatedAt?: string }} [options]
 * @returns {VaultRegistry}
 */
export function mergeRegistrySnapshot(existingRegistry, newEntry, options = {}) {
  const activate = options.activate !== false;
  const updatedAt = options.updatedAt ?? new Date().toISOString();
  const nextSnapshots = [
    ...(existingRegistry?.snapshots ?? []).filter(entry => entry.snapshotId !== newEntry.snapshotId),
    newEntry,
  ].sort((a, b) => b.builtAt.localeCompare(a.builtAt) || a.snapshotId.localeCompare(b.snapshotId));

  return validateVaultRegistry({
    schemaVersion: VAULT_SCHEMA_VERSION,
    activeSnapshotId: activate ? newEntry.snapshotId : (existingRegistry?.activeSnapshotId ?? null),
    updatedAt,
    snapshots: nextSnapshots,
  });
}

/**
 * Logically remove a non-active snapshot from `VaultRegistry`, optionally promoting another
 * remaining snapshot when archiving the current registry default.
 * @param {VaultRegistry} existingRegistry
 * @param {string} snapshotId
 * @param {{ updatedAt?: string, promoteDefaultTo?: string | null }} [options]
 * @returns {VaultRegistry}
 */
export function archiveRegistrySnapshot(existingRegistry, snapshotId, options = {}) {
  if (!isValidSnapshotId(snapshotId)) {
    throw new Error(`Invalid snapshot id "${String(snapshotId)}"`);
  }
  const current = existingRegistry?.snapshots ?? [];
  const nextSnapshots = current.filter(entry => entry.snapshotId !== snapshotId);
  if (nextSnapshots.length === current.length) {
    throw new Error(`Snapshot "${snapshotId}" not found in registry`);
  }

  let nextActiveSnapshotId = existingRegistry?.activeSnapshotId ?? null;
  if (snapshotId === existingRegistry?.activeSnapshotId) {
    const promoteTo =
      typeof options.promoteDefaultTo === "string" && options.promoteDefaultTo.trim()
        ? options.promoteDefaultTo.trim()
        : null;
    if (!promoteTo) {
      throw new Error(`Cannot archive active snapshot "${snapshotId}"`);
    }
    if (
      !isValidSnapshotId(promoteTo) ||
      promoteTo === snapshotId ||
      !nextSnapshots.some(entry => entry.snapshotId === promoteTo)
    ) {
      throw new Error(`Cannot promote invalid or missing snapshot "${promoteTo}" as registry default`);
    }
    nextActiveSnapshotId = promoteTo;
  }

  return validateVaultRegistry({
    schemaVersion: VAULT_SCHEMA_VERSION,
    activeSnapshotId: nextActiveSnapshotId,
    updatedAt: options.updatedAt ?? new Date().toISOString(),
    snapshots: nextSnapshots,
  });
}
