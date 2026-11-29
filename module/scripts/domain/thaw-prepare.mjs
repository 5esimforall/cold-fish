// @ts-check

import { clonePlainData } from "./catalog-index.mjs";
import { parseCompendiumUuid, rewriteDocumentUuids } from "./closure.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdFishThawFlag} ColdFishThawFlag
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 *
 * @typedef {{
 *   rawId: string | null,
 *   index: number,
 *   fields: Record<string, unknown>,
 * }} EmbeddedElementBackpatch
 *
 * @typedef {{
 *   fieldName: string,
 *   embeddedName: string,
 *   updates: EmbeddedElementBackpatch[],
 * }} EmbeddedCollectionBackpatch
 *
 * @typedef {{
 *   topLevelUpdate: Record<string, unknown>,
 *   embeddedUpdates: EmbeddedCollectionBackpatch[],
 * }} CycleBackpatch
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
const EMBEDDED_ELEMENT_SKIP_KEYS = new Set(["_id"]);

/** @type {Record<string, string>} */
const EMBEDDED_COLLECTION_NAMES = {
  pages: "JournalEntryPage",
  items: "Item",
  results: "TableResult",
  notes: "Note",
  effects: "ActiveEffect",
  tokens: "Token",
  tiles: "Tile",
  drawings: "Drawing",
  lights: "AmbientLight",
  walls: "Wall",
  sounds: "AmbientSound",
  templates: "MeasuredTemplate",
  regions: "Region",
};

/**
 * Resolve Foundry V13 embedded document name for a top-level embedded collection field.
 * @param {string} documentType
 * @param {string} fieldName
 * @returns {string | null}
 */
function resolveEmbeddedDocumentName(documentType, fieldName) {
  if (documentType === "Playlist" && fieldName === "sounds") {
    return "PlaylistSound";
  }
  if (documentType === "Cards" && fieldName === "cards") {
    return "Card";
  }
  return Object.hasOwn(EMBEDDED_COLLECTION_NAMES, fieldName)
    ? EMBEDDED_COLLECTION_NAMES[fieldName]
    : null;
}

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
        const trimmed = res.documentUuid.trim();
        mappedWorldUuid = uuidMap.get(trimmed);
        if (!mappedWorldUuid) {
          const parsed = parseCompendiumUuid(trimmed);
          if (parsed) {
            const primary = parsed.docType
              ? `Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docType}.${parsed.docId}`
              : `Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docId}`;
            const mappedPrimary = uuidMap.get(primary);
            if (mappedPrimary && trimmed.startsWith(`${primary}.`)) {
              mappedWorldUuid = `${mappedPrimary}${trimmed.slice(primary.length)}`;
            }
          }
        }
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

      if (res.type !== "document" || res.documentUuid !== mappedWorldUuid) {
        res.type = "document";
        res.documentUuid = mappedWorldUuid;
        changed = true;
      }

      const hasName = typeof res.name === "string" && res.name.trim().length > 0;
      if (!hasName && typeof res.text === "string" && res.text.trim().length > 0) {
        res.name = res.text;
        changed = true;
      }

      if (Object.hasOwn(res, "documentCollection")) {
        delete res.documentCollection;
        changed = true;
      }
      if (Object.hasOwn(res, "documentId")) {
        delete res.documentId;
        changed = true;
      }
      if (Object.hasOwn(res, "text")) {
        delete res.text;
        changed = true;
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

  const special = rewriteSpecialDocumentLinks(cleanedSheet, entry.documentType, uuidMap, shortIdMap);
  const data = rewriteDocumentUuids(special.data, uuidMap);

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
 * Recursively collect minimal Foundry dot-path leaf diffs between `beforeVal` and `afterVal`.
 * Plain objects are traversed key-by-key so unmodified sibling keys are never overwritten.
 * @param {unknown} beforeVal
 * @param {unknown} afterVal
 * @param {string} prefix
 * @param {Record<string, unknown>} out
 * @param {ReadonlySet<string> | null} [skipKeys]
 */
function collectLeafDiffs(beforeVal, afterVal, prefix, out, skipKeys = null) {
  if (deepEqual(beforeVal, afterVal)) {
    return;
  }
  if (isPlainObject(beforeVal) && isPlainObject(afterVal)) {
    for (const key of Object.keys(afterVal)) {
      if (skipKeys?.has(key)) continue;
      const nextVal = afterVal[key];
      if (nextVal === undefined) continue;
      const nextPath = prefix ? `${prefix}.${key}` : key;
      collectLeafDiffs(beforeVal[key], nextVal, nextPath, out);
    }
    for (const key of Object.keys(beforeVal)) {
      if (skipKeys?.has(key)) continue;
      if (beforeVal[key] === undefined) continue;
      if (!Object.hasOwn(afterVal, key) || afterVal[key] === undefined) {
        const delPath = prefix ? `${prefix}.-=${key}` : `-=${key}`;
        out[delPath] = null;
      }
    }
    return;
  }
  if (prefix && afterVal !== undefined) {
    out[prefix] = clonePlainData(afterVal);
  }
}

/**
 * Compute minimal dot-path top-level and embedded collection diffs needed when cyclic/self
 * references resolve at the end of Phase 1. Returns `null` when nothing differs.
 * @param {Record<string, unknown>} rawDoc
 * @param {ColdIndexEntry} entry
 * @param {string} documentType
 * @param {ReadonlyMap<string, string>} beforeUuidMap
 * @param {ReadonlyMap<string, string>} fullUuidMap
 * @param {ReadonlyMap<string, string>} [shortIdMap]
 * @returns {CycleBackpatch | null}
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
  const topLevelUpdate = {};
  /** @type {EmbeddedCollectionBackpatch[]} */
  const embeddedUpdates = [];

  for (const key of Object.keys(after)) {
    if (MUTABLE_SKIP_KEYS.has(key)) continue;
    const afterVal = after[key];
    const beforeVal = before[key];
    if (deepEqual(beforeVal, afterVal)) continue;

    const embeddedName = resolveEmbeddedDocumentName(documentType, key);
    if (
      embeddedName &&
      Array.isArray(beforeVal) &&
      Array.isArray(afterVal) &&
      beforeVal.length === afterVal.length
    ) {
      /** @type {EmbeddedElementBackpatch[]} */
      const updates = [];
      for (let i = 0; i < afterVal.length; i += 1) {
        const beforeItem = beforeVal[i];
        const afterItem = afterVal[i];
        if (deepEqual(beforeItem, afterItem)) continue;
        if (!isPlainObject(beforeItem) || !isPlainObject(afterItem)) continue;

        /** @type {Record<string, unknown>} */
        const fields = {};
        collectLeafDiffs(beforeItem, afterItem, "", fields, EMBEDDED_ELEMENT_SKIP_KEYS);
        if (Object.keys(fields).length === 0) continue;

        const rawAfterId =
          typeof afterItem._id === "string" && afterItem._id.trim() ? afterItem._id.trim() : null;
        const rawBeforeId =
          typeof beforeItem._id === "string" && beforeItem._id.trim() ? beforeItem._id.trim() : null;
        updates.push({
          rawId: rawAfterId ?? rawBeforeId,
          index: i,
          fields,
        });
      }
      if (updates.length > 0) {
        embeddedUpdates.push({
          fieldName: key,
          embeddedName,
          updates,
        });
      }
      continue;
    }

    collectLeafDiffs(beforeVal, afterVal, key, topLevelUpdate);
  }

  for (const key of Object.keys(before)) {
    if (MUTABLE_SKIP_KEYS.has(key)) continue;
    if (before[key] === undefined) continue;
    if (!Object.hasOwn(after, key) || after[key] === undefined) {
      topLevelUpdate[`-=${key}`] = null;
    }
  }

  if (Object.keys(topLevelUpdate).length === 0 && embeddedUpdates.length === 0) {
    return null;
  }

  return {
    topLevelUpdate,
    embeddedUpdates,
  };
}
