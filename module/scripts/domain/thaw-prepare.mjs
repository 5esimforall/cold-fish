// @ts-check

import { clonePlainData } from "./catalog-index.mjs";
import { parseCompendiumUuid, rewriteDocumentUuids } from "./closure.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdFishThawFlag} ColdFishThawFlag
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 */

export const SUPPORTED_THAW_DOCUMENT_TYPES = new Set([
  "Item",
  "Actor",
  "JournalEntry",
  "RollTable",
  "Scene",
  "Macro",
  "Playlist",
  "Cards",
]);

const MUTABLE_SKIP_KEYS = new Set(["_id", "_stats", "folder", "ownership", "sort"]);

/**
 * Determine whether Cold Fish supports thawing documents of `docType` into world collections.
 * @param {string} docType
 * @returns {boolean}
 */
export function isSupportedThawDocumentType(docType) {
  return typeof docType === "string" && SUPPORTED_THAW_DOCUMENT_TYPES.has(docType);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Structural deep equality check for plain JSON values.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const keysA = Object.keys(/** @type {Record<string, unknown>} */ (a));
    const keysB = Object.keys(/** @type {Record<string, unknown>} */ (b));
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.hasOwn(/** @type {Record<string, unknown>} */ (b), key)) return false;
      if (
        !deepEqual(
          /** @type {Record<string, unknown>} */ (a)[key],
          /** @type {Record<string, unknown>} */ (b)[key],
        )
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Build a Map indexing both canonical 5-segment and legacy 4-segment Compendium UUIDs to world UUIDs.
 * @param {readonly { sourceUuid: string, worldUuid: string }[]} pairs
 * @returns {Map<string, string>}
 */
export function buildCanonicalUuidMap(pairs) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const pair of pairs ?? []) {
    if (!pair?.sourceUuid || !pair?.worldUuid) continue;
    map.set(pair.sourceUuid, pair.worldUuid);
    const parsed = parseCompendiumUuid(pair.sourceUuid);
    if (!parsed) continue;
    if (parsed.docType) {
      map.set(`Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docType}.${parsed.docId}`, pair.worldUuid);
    }
    map.set(`Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docId}`, pair.worldUuid);
  }
  return map;
}

/**
 * Rewrite special document-specific foreign keys (RollTable results and Scene map notes)
 * from Compendium/cold IDs to thawed world document UUIDs/IDs without mutating input.
 * @param {Record<string, any>} documentData
 * @param {string} documentType
 * @param {ReadonlyMap<string, string>} uuidMap
 * @param {ReadonlyMap<string, string>} [shortIdMap]
 * @returns {{ data: Record<string, any>, changed: boolean }}
 */
export function rewriteSpecialDocumentLinks(documentData, documentType, uuidMap, shortIdMap = new Map()) {
  const cloned = clonePlainData(isPlainObject(documentData) ? documentData : {});
  let changed = false;

  if (documentType === "RollTable" && Array.isArray(cloned.results)) {
    for (const res of cloned.results) {
      if (!isPlainObject(res)) continue;
      /** @type {string | undefined} */
      let mappedWorldUuid;
      if (typeof res.documentUuid === "string" && res.documentUuid.trim()) {
        mappedWorldUuid = uuidMap.get(res.documentUuid.trim());
      }
      if (
        !mappedWorldUuid &&
        typeof res.documentCollection === "string" &&
        res.documentCollection.trim() &&
        typeof res.documentId === "string" &&
        res.documentId.trim()
      ) {
        const col = res.documentCollection.trim();
        const docId = res.documentId.trim();
        const candidate = col.startsWith("Compendium.") ? `${col}.${docId}` : `Compendium.${col}.${docId}`;
        mappedWorldUuid = uuidMap.get(candidate);
      }
      if (!mappedWorldUuid) continue;

      const worldParts = mappedWorldUuid.split(".");
      const worldDocType = worldParts[0] ?? "";
      const worldDocId = worldParts[worldParts.length - 1] ?? "";
      if (res.type !== "document" || res.documentUuid !== mappedWorldUuid) {
        res.type = "document";
        res.documentUuid = mappedWorldUuid;
        changed = true;
      }
      if (Object.hasOwn(res, "documentCollection") && res.documentCollection !== undefined && worldDocType) {
        if (res.documentCollection !== worldDocType) {
          res.documentCollection = worldDocType;
          changed = true;
        }
      }
      if (Object.hasOwn(res, "documentId") && res.documentId !== undefined && worldDocId) {
        if (res.documentId !== worldDocId) {
          res.documentId = worldDocId;
          changed = true;
        }
      }
    }
  }

  if (documentType === "Scene" && Array.isArray(cloned.notes)) {
    for (const note of cloned.notes) {
      if (!isPlainObject(note) || typeof note.entryId !== "string" || !note.entryId.trim()) continue;
      const rawEntryId = note.entryId.trim();
      let newWorldId = null;
      const mappedUuid = uuidMap.get(rawEntryId);
      if (mappedUuid) {
        newWorldId = mappedUuid.split(".").pop() ?? null;
      } else {
        newWorldId = shortIdMap.get(rawEntryId) ?? null;
      }
      if (newWorldId && note.entryId !== newWorldId) {
        note.entryId = newWorldId;
        changed = true;
      }
    }
  }

  return { data: cloned, changed };
}

/**
 * Remove disabled third-party `flags.core.sheetClass` while preserving built-in `core.` and `dnd5e.` sheets.
 * @param {Record<string, any>} docData
 * @param {string} docLabel
 * @param {string[]} warnings
 */
function stripUnsupportedSheetClasses(docData, docLabel, warnings) {
  const topSheet = docData.flags?.core?.sheetClass;
  if (typeof topSheet === "string" && topSheet.trim()) {
    const cls = topSheet.trim();
    if (!cls.startsWith("core.") && !cls.startsWith("dnd5e.")) {
      delete docData.flags.core.sheetClass;
      warnings.push(`Removed unavailable third-party sheetClass "${cls}" from ${docLabel}`);
    }
  }
  if (Array.isArray(docData.pages)) {
    for (const page of docData.pages) {
      if (!isPlainObject(page)) continue;
      const pageSheet = page.flags?.core?.sheetClass;
      if (typeof pageSheet === "string" && pageSheet.trim()) {
        const cls = pageSheet.trim();
        if (!cls.startsWith("core.") && !cls.startsWith("dnd5e.")) {
          delete page.flags.core.sheetClass;
          warnings.push(
            `Removed unavailable third-party page sheetClass "${cls}" from ${docLabel} (${String(page.name ?? page._id ?? "page")})`,
          );
        }
      }
    }
  }
}

/**
 * Strip transient metadata and rewrite UUIDs into a clean base payload before applying final stamps.
 * @param {Record<string, unknown>} rawDoc
 * @param {ColdIndexEntry} entry
 * @param {ReadonlyMap<string, string>} uuidMap
 * @param {ReadonlyMap<string, string>} shortIdMap
 * @returns {{ data: Record<string, any>, warnings: string[] }}
 */
function prepareMutableBody(rawDoc, entry, uuidMap, shortIdMap) {
  /** @type {string[]} */
  const warnings = [];
  const cloned = clonePlainData(isPlainObject(rawDoc) ? rawDoc : {});
  const cleanedSheet = clonePlainData(cloned);
  stripUnsupportedSheetClasses(cleanedSheet, entry.name || entry.uuid, warnings);

  const uuidRewritten = rewriteDocumentUuids(cleanedSheet, uuidMap);
  const special = rewriteSpecialDocumentLinks(uuidRewritten, entry.documentType, uuidMap, shortIdMap);
  const data = special.data;

  delete data._id;
  delete data.sort;
  delete data.ownership;

  if (entry.documentType === "Scene") {
    data.active = false;
    data.navigation = false;
  }

  return { data, warnings };
}

/**
 * Prepare a standalone/closure compendium document payload for `DocClass.createDocuments(..., { keepEmbeddedIds: true })`.
 * @param {Record<string, unknown>} rawDoc
 * @param {ColdIndexEntry} entry
 * @param {{
 *   snapshotId: string,
 *   contentHash?: string | null,
 *   rootSourceUuid: string,
 *   role: "root" | "dependency",
 *   folderId?: string | null,
 *   thawedAt?: string,
 *   uuidMap: ReadonlyMap<string, string>,
 *   shortIdMap?: ReadonlyMap<string, string>,
 * }} context
 * @returns {{ data: Record<string, any>, warnings: string[] }}
 */
export function prepareThawDocumentData(rawDoc, entry, context) {
  const shortIdMap = context.shortIdMap ?? new Map();
  const { data, warnings } = prepareMutableBody(rawDoc, entry, context.uuidMap, shortIdMap);

  data.folder = context.folderId ?? null;
  data._stats = { compendiumSource: entry.uuid };

  /** @type {ColdFishThawFlag} */
  const thawFlag = {
    schemaVersion: 1,
    sourceUuid: entry.uuid,
    sourceModuleId: entry.moduleId,
    sourceCollection: entry.collection,
    snapshotId: context.snapshotId,
    contentHash: context.contentHash ?? null,
    thawedAt: context.thawedAt ?? new Date().toISOString(),
    role: context.role,
    rootSourceUuid: context.rootSourceUuid,
  };

  data.flags = isPlainObject(data.flags) ? data.flags : {};
  data.flags["cold-fish"] = thawFlag;

  return { data, warnings };
}

/**
 * Compute minimal top-level update fields needed when cyclic/self references resolve at the end of Phase 1.
 * Returns `null` when no field differs between `beforeUuidMap` and `fullUuidMap`.
 * @param {Record<string, unknown>} rawDoc
 * @param {ColdIndexEntry} entry
 * @param {string} documentType
 * @param {ReadonlyMap<string, string>} beforeUuidMap
 * @param {ReadonlyMap<string, string>} fullUuidMap
 * @param {ReadonlyMap<string, string>} [shortIdMap]
 * @returns {Record<string, unknown> | null}
 */
export function buildCycleBackpatch(
  rawDoc,
  entry,
  documentType,
  beforeUuidMap,
  fullUuidMap,
  shortIdMap = new Map(),
) {
  const effectiveEntry =
    entry.documentType === documentType ? entry : { ...entry, documentType };
  const beforeWorldIds = new Set(
    [...beforeUuidMap.values()].map(u => u.split(".").pop()).filter(Boolean),
  );
  const beforeShortIdMap = new Map(
    [...shortIdMap.entries()].filter(([, worldId]) => beforeWorldIds.has(worldId)),
  );
  const before = prepareMutableBody(rawDoc, effectiveEntry, beforeUuidMap, beforeShortIdMap).data;
  const after = prepareMutableBody(rawDoc, effectiveEntry, fullUuidMap, shortIdMap).data;

  /** @type {Record<string, unknown>} */
  const patch = {};
  let hasDiff = false;
  for (const key of Object.keys(after)) {
    if (MUTABLE_SKIP_KEYS.has(key)) continue;
    if (!deepEqual(before[key], after[key])) {
      patch[key] = after[key];
      hasDiff = true;
    }
  }
  return hasDiff ? patch : null;
}
