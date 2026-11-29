// @ts-check

import { isProvenanceFieldPath } from "./admission.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ClosureResolution} ClosureResolution
 * @typedef {import('../../../types/vault.d.ts').CompendiumRefHit} CompendiumRefHit
 * @typedef {import('../../../types/vault.d.ts').CompendiumUuidParts} CompendiumUuidParts
 */

const COMPENDIUM_UUID_GLOBAL_RE = /Compendium\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+/g;

const KNOWN_PRIMARY_DOCUMENT_TYPES = new Set([
  "Actor",
  "Adventure",
  "Cards",
  "ChatMessage",
  "Combat",
  "FogExploration",
  "Folder",
  "Item",
  "JournalEntry",
  "Macro",
  "Playlist",
  "RollTable",
  "Scene",
  "Setting",
  "User",
]);

const KNOWN_EMBEDDED_DOCUMENT_TYPES = new Set([
  "ActiveEffect",
  "Activity",
  "ActorDelta",
  "AmbientLight",
  "AmbientSound",
  "Card",
  "Combatant",
  "CombatantGroup",
  "Drawing",
  "Item",
  "JournalEntryCategory",
  "JournalEntryPage",
  "MeasuredTemplate",
  "Note",
  "PlaylistSound",
  "Region",
  "RegionBehavior",
  "TableResult",
  "Tile",
  "Token",
  "Wall",
]);

/**
 * Parse a Foundry Compendium UUID string into structured segments.
 * Supports V10+ (`Compendium.<mod>.<pack>.<Type>.<id>...`), legacy 4-segment primary UUIDs,
 * and legacy 6-segment embedded UUIDs without primary docType (`Compendium.<mod>.<pack>.<id>.<EmbeddedType>.<subId>...`).
 * @param {string} uuid
 * @returns {CompendiumUuidParts | null}
 */
export function parseCompendiumUuid(uuid) {
  if (typeof uuid !== "string") return null;
  const trimmed = uuid.trim();
  if (!trimmed.startsWith("Compendium.")) return null;

  const segments = trimmed.split(".");
  if (segments.length < 4 || segments.some(seg => !/^[a-zA-Z0-9_-]+$/.test(seg))) {
    return null;
  }

  const [, moduleId, packName] = segments;
  if (segments.length === 4) {
    return {
      raw: trimmed,
      moduleId,
      packName,
      docType: null,
      docId: segments[3],
    };
  }

  if (
    segments.length >= 6 &&
    !KNOWN_PRIMARY_DOCUMENT_TYPES.has(segments[3]) &&
    KNOWN_EMBEDDED_DOCUMENT_TYPES.has(segments[4])
  ) {
    return {
      raw: trimmed,
      moduleId,
      packName,
      docType: null,
      docId: segments[3],
    };
  }

  return {
    raw: trimmed,
    moduleId,
    packName,
    docType: segments[3],
    docId: segments[4],
  };
}

/**
 * Build the canonical primary-document Compendium UUID for an embedded or primary reference.
 * @param {CompendiumUuidParts} parts
 * @returns {string}
 */
function primaryDocumentUuid(parts) {
  return parts.docType
    ? `Compendium.${parts.moduleId}.${parts.packName}.${parts.docType}.${parts.docId}`
    : `Compendium.${parts.moduleId}.${parts.packName}.${parts.docId}`;
}

/**
 * Recursively collect all live Compendium UUID references inside a document payload,
 * skipping provenance fields (`_stats.compendiumSource`, `flags.core.sourceId`, etc.).
 * @param {unknown} documentData
 * @returns {CompendiumRefHit[]}
 */
export function extractLiveCompendiumRefs(documentData) {
  /** @type {CompendiumRefHit[]} */
  const hits = [];

  /**
   * @param {unknown} value
   * @param {string} fieldPath
   */
  function visit(value, fieldPath) {
    if (fieldPath && isProvenanceFieldPath(fieldPath)) {
      return;
    }
    if (typeof value === "string") {
      if (!value.includes("Compendium.")) return;
      for (const match of value.matchAll(COMPENDIUM_UUID_GLOBAL_RE)) {
        const parsed = parseCompendiumUuid(match[0]);
        if (parsed) {
          hits.push({
            uuid: parsed.raw,
            fieldPath,
            parts: parsed,
          });
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      const nextPath = fieldPath ? `${fieldPath}[]` : "[]";
      for (const item of value) {
        visit(item, nextPath);
      }
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        const nextPath = fieldPath ? `${fieldPath}.${key}` : key;
        visit(child, nextPath);
      }
    }
  }

  visit(documentData, "");
  return hits;
}

/**
 * Resolve transitive intra-module dependencies in topological order (dependencies before dependents),
 * detecting cycles safely and recording missing internal targets or external hot UUIDs.
 * @param {string} rootUuid
 * @param {string} targetModuleId
 * @param {(uuid: string) => readonly string[] | null | undefined} lookupDeps
 * @param {{ normalizeUuid?: (uuid: string) => string }} [options]
 * @returns {ClosureResolution}
 */
export function resolveIntraModuleClosure(rootUuid, targetModuleId, lookupDeps, options = {}) {
  const normalizeUuid = typeof options?.normalizeUuid === "function" ? options.normalizeUuid : null;

  /** @type {string[]} */
  const orderedUuids = [];
  /** @type {string[]} */
  const missing = [];
  /** @type {string[][]} */
  const cycles = [];
  /** @type {string[]} */
  const externalUuids = [];

  const visiting = new Set();
  const visited = new Set();
  const missingSet = new Set();
  const externalSet = new Set();
  /** @type {string[]} */
  const keyStack = [];
  /** @type {string[]} */
  const uuidStack = [];

  /**
   * @param {string} rawUuid
   */
  function dfs(rawUuid) {
    const candidate = typeof rawUuid === "string" && normalizeUuid
      ? (normalizeUuid(rawUuid) ?? rawUuid)
      : rawUuid;
    const parsed = parseCompendiumUuid(candidate);
    if (!parsed) return;

    const canonical = primaryDocumentUuid(parsed);
    const visitKey = `${parsed.moduleId}.${parsed.packName}.${parsed.docId}`;
    if (parsed.moduleId !== targetModuleId) {
      if (!externalSet.has(candidate)) {
        externalSet.add(candidate);
        externalUuids.push(candidate);
      }
      return;
    }

    if (visiting.has(visitKey)) {
      const cycleStart = keyStack.indexOf(visitKey);
      const cyclePrefix = cycleStart >= 0 ? uuidStack.slice(cycleStart) : uuidStack;
      const closingUuid = cycleStart >= 0 ? uuidStack[cycleStart] : canonical;
      cycles.push([...cyclePrefix, closingUuid]);
      return;
    }
    if (visited.has(visitKey)) {
      return;
    }

    const deps = lookupDeps(canonical);
    if (deps == null) {
      visited.add(visitKey);
      if (!missingSet.has(visitKey)) {
        missingSet.add(visitKey);
        missing.push(canonical);
      }
      return;
    }

    visiting.add(visitKey);
    keyStack.push(visitKey);
    uuidStack.push(canonical);

    for (const depUuid of deps) {
      dfs(depUuid);
    }

    keyStack.pop();
    uuidStack.pop();
    visiting.delete(visitKey);
    visited.add(visitKey);
    orderedUuids.push(canonical);
  }

  dfs(rootUuid);

  return {
    rootUuid,
    targetModuleId,
    orderedUuids,
    missing,
    cycles,
    externalUuids,
  };
}

/**
 * Clone a document payload and rewrite mapped Compendium UUIDs across all live fields
 * (both standalone values and `@UUID[...]` markup), while keeping provenance fields intact.
 * @template {Record<string, unknown>} T
 * @param {T} documentData
 * @param {ReadonlyMap<string, string> | Readonly<Record<string, string>>} uuidMap
 * @returns {T}
 */
export function rewriteDocumentUuids(documentData, uuidMap) {
  /** @type {Map<string, string>} */
  const lookup = uuidMap instanceof Map
    ? new Map(uuidMap)
    : new Map(Object.entries(uuidMap ?? {}));
  /** @type {Map<string, string>} */
  const shortLookup = new Map();
  for (const [key, val] of lookup.entries()) {
    const parsedKey = parseCompendiumUuid(key);
    if (parsedKey && parsedKey.docType && key === primaryDocumentUuid(parsedKey)) {
      const shortKey = `Compendium.${parsedKey.moduleId}.${parsedKey.packName}.${parsedKey.docId}`;
      if (!lookup.has(shortKey) && !shortLookup.has(shortKey)) {
        shortLookup.set(shortKey, val);
      }
    }
  }

  /**
   * @param {string} matched
   * @returns {string}
   */
  function mapMatchedUuid(matched) {
    const direct = lookup.get(matched);
    if (direct !== undefined) {
      return direct;
    }
    const parsed = parseCompendiumUuid(matched);
    if (!parsed) {
      return matched;
    }
    const primary = primaryDocumentUuid(parsed);
    const mappedPrimary = lookup.get(primary) ?? shortLookup.get(primary);
    if (mappedPrimary !== undefined) {
      if (matched === primary) {
        return mappedPrimary;
      }
      if (matched.startsWith(`${primary}.`)) {
        return `${mappedPrimary}${matched.slice(primary.length)}`;
      }
    }
    return matched;
  }

  /**
   * @param {unknown} value
   * @param {string} fieldPath
   * @param {boolean} preserveLiteral
   * @returns {unknown}
   */
  function cloneNode(value, fieldPath, preserveLiteral) {
    const keep = preserveLiteral || (Boolean(fieldPath) && isProvenanceFieldPath(fieldPath));
    if (typeof value === "string") {
      if (keep || !value.includes("Compendium.") || lookup.size === 0) {
        return value;
      }
      return value.replace(COMPENDIUM_UUID_GLOBAL_RE, match => mapMatchedUuid(match));
    }
    if (Array.isArray(value)) {
      const nextPath = fieldPath ? `${fieldPath}[]` : "[]";
      return value.map(item => cloneNode(item, nextPath, keep));
    }
    if (value && typeof value === "object") {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [key, child] of Object.entries(value)) {
        const nextPath = fieldPath ? `${fieldPath}.${key}` : key;
        out[key] = cloneNode(child, nextPath, keep);
      }
      return out;
    }
    return value;
  }

  return /** @type {T} */ (cloneNode(documentData, "", false));
}
