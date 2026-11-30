// @ts-check

import { clonePlainData } from "./catalog-index.mjs";
import { parseCompendiumUuid } from "./closure.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntryMeta} ColdIndexEntryMeta
 * @typedef {import('../../../types/vault.d.ts').ColdPackSummary} ColdPackSummary
 * @typedef {import('../../../types/vault.d.ts').ColdSourceDisablePlan} ColdSourceDisablePlan
 * @typedef {import('../../../types/vault.d.ts').ColdSourceDisableSkipped} ColdSourceDisableSkipped
 * @typedef {import('../../../types/vault.d.ts').ColdSourceDisableTarget} ColdSourceDisableTarget
 * @typedef {import('../../../types/vault.d.ts').ColdSourceModuleSnapshot} ColdSourceModuleSnapshot
 * @typedef {import('../../../types/vault.d.ts').ColdVaultSealedModule} ColdVaultSealedModule
 * @typedef {import('../../../types/vault.d.ts').ColdVaultSealedState} ColdVaultSealedState
 * @typedef {import('../../../types/vault.d.ts').TruesightPublicationInput} TruesightPublicationInput
 * @typedef {import('../../../types/vault.d.ts').VaultManifest} VaultManifest
 * @typedef {import('../../../types/vault.d.ts').VaultPublicationRecord} VaultPublicationRecord
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function nonEmptyString(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/**
 * Collect unique non-empty trimmed strings from an unknown array.
 * @param {unknown[]} values
 * @returns {string[]}
 */
function collectUniqueStrings(values) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const val of values) {
    const cleaned = nonEmptyString(val);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {number | undefined}
 */
function finiteNumber(value) {
  if (value === null || value === undefined || value === "") return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

/**
 * Extract compact `ItemGrant` advancement records needed for identity & rule clustering.
 * @param {unknown} rawAdvancement
 * @returns {Array<Record<string, unknown>> | undefined}
 */
function extractCompactItemGrants(rawAdvancement) {
  if (!Array.isArray(rawAdvancement) || rawAdvancement.length === 0) return undefined;
  /** @type {Array<Record<string, unknown>>} */
  const grants = [];
  for (const adv of rawAdvancement) {
    if (!isPlainObject(adv) || adv.type !== "ItemGrant") continue;
    /** @type {Record<string, unknown>} */
    const compact = { type: "ItemGrant" };
    const id = nonEmptyString(adv._id);
    if (id) compact._id = id;
    const level = finiteNumber(adv.level);
    if (level !== undefined) compact.level = level;
    if (adv.optional === true) compact.optional = true;
    const rawItems = adv.configuration?.items;
    if (Array.isArray(rawItems) && rawItems.length > 0) {
      const items = [];
      for (const item of rawItems) {
        if (typeof item === "string") {
          const cleaned = item.trim();
          if (cleaned) items.push(cleaned);
        } else if (isPlainObject(item)) {
          const uuid = nonEmptyString(item.uuid);
          if (uuid) {
            items.push(item.optional === true ? { uuid, optional: true } : { uuid });
          }
        }
      }
      if (items.length > 0) {
        compact.configuration = { items };
      }
    }
    grants.push(compact);
  }
  return grants.length > 0 ? grants : undefined;
}

/**
 * Extract compact automation indicator markers for downstream ecosystem diagnostics.
 * Keeps index size small while preserving identity signals read by Truesight.
 * @param {unknown} rawFlags
 * @returns {ColdIndexEntryMeta["automation"] | undefined}
 */
function extractCompactAutomation(rawFlags) {
  if (!isPlainObject(rawFlags)) return undefined;
  /** @type {NonNullable<ColdIndexEntryMeta["automation"]>} */
  const out = {};

  if (isPlainObject(rawFlags["midi-qol"]) && Object.keys(rawFlags["midi-qol"]).length > 0) {
    out.midi = clonePlainData(rawFlags["midi-qol"]);
  }
  if (isPlainObject(rawFlags.dae) && Object.keys(rawFlags.dae).length > 0) {
    out.dae = clonePlainData(rawFlags.dae);
  }
  if (isPlainObject(rawFlags["chris-premades"]) && Object.keys(rawFlags["chris-premades"]).length > 0) {
    const infoId = nonEmptyString(rawFlags["chris-premades"]?.info?.identifier);
    out.chris = infoId ? { info: { identifier: infoId } } : { info: {} };
  }
  if (
    isPlainObject(rawFlags["cauldron-of-plenty-resources"]) &&
    Object.keys(rawFlags["cauldron-of-plenty-resources"]).length > 0
  ) {
    out.cpr = clonePlainData(rawFlags["cauldron-of-plenty-resources"]);
  }
  if (isPlainObject(rawFlags["gambits-premades"]) && Object.keys(rawFlags["gambits-premades"]).length > 0) {
    const gpsUuid = nonEmptyString(rawFlags["gambits-premades"]?.gpsUuid);
    out.gambits = gpsUuid ? { gpsUuid } : {};
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Extract compact offline index metadata from a merged Foundry document for global search
 * filtering, source provenance, and rule clustering without loading shard bodies at startup.
 * Returns `undefined` when no index-worthy fields are present.
 * @param {unknown} rawDoc
 * @param {string} documentType
 * @returns {ColdIndexEntryMeta | undefined}
 */
export function extractCompactIndexMeta(rawDoc, documentType) {
  if (!isPlainObject(rawDoc)) return undefined;
  /** @type {ColdIndexEntryMeta} */
  const meta = {};

  const subType = nonEmptyString(rawDoc.type);
  if (subType) meta.subType = subType;

  const compendiumSource = nonEmptyString(rawDoc._stats?.compendiumSource);
  if (compendiumSource) meta.compendiumSource = compendiumSource;

  const automation = extractCompactAutomation(rawDoc.flags);
  if (automation) meta.automation = automation;

  const sys = isPlainObject(rawDoc.system) ? rawDoc.system : null;
  if (sys) {
    if (isPlainObject(sys.source)) {
      /** @type {NonNullable<ColdIndexEntryMeta["source"]>} */
      const source = {};
      const book = nonEmptyString(sys.source.book);
      const custom = nonEmptyString(sys.source.custom);
      const page = nonEmptyString(sys.source.page);
      const rules = nonEmptyString(sys.source.rules);
      if (book) source.book = book;
      if (custom) source.custom = custom;
      if (page) source.page = page;
      if (rules) source.rules = rules;
      if (Object.keys(source).length > 0) meta.source = source;
    }

    if (documentType === "Item") {
      const identifier = nonEmptyString(sys.identifier);
      if (identifier) meta.identifier = identifier;

      const level = finiteNumber(sys.level);
      if (level !== undefined) meta.level = level;

      const school = nonEmptyString(sys.school);
      if (school) meta.school = school;

      if (isPlainObject(sys.type)) {
        /** @type {NonNullable<ColdIndexEntryMeta["itemType"]>} */
        const itemType = {};
        const value = nonEmptyString(sys.type.value);
        const subtype = nonEmptyString(sys.type.subtype);
        const baseItem = nonEmptyString(sys.type.baseItem);
        if (value) itemType.value = value;
        if (subtype) itemType.subtype = subtype;
        if (baseItem) itemType.baseItem = baseItem;
        if (Object.keys(itemType).length > 0) meta.itemType = itemType;
      }

      const rarity = nonEmptyString(sys.rarity);
      if (rarity) meta.rarity = rarity;

      const magicalBonus = finiteNumber(sys.magicalBonus);
      if (magicalBonus !== undefined) meta.magicalBonus = magicalBonus;

      const attunement = nonEmptyString(sys.attunement);
      if (attunement) meta.attunement = attunement;

      const activationType = nonEmptyString(sys.activation?.type);
      if (activationType) meta.activationType = activationType;

      if (Array.isArray(sys.properties)) {
        const props = collectUniqueStrings(sys.properties);
        if (props.length > 0) meta.properties = props;
      }

      if (isPlainObject(sys.materials)) {
        /** @type {NonNullable<ColdIndexEntryMeta["materials"]>} */
        const materials = {};
        const cost = finiteNumber(sys.materials.cost);
        if (cost !== undefined) materials.cost = cost;
        if (typeof sys.materials.consumed === "boolean") materials.consumed = sys.materials.consumed;
        if (Object.keys(materials).length > 0) meta.materials = materials;
      }

      const classIdentifier = nonEmptyString(sys.classIdentifier);
      if (classIdentifier) meta.classIdentifier = classIdentifier;

      const requirements = nonEmptyString(sys.requirements);
      if (requirements) meta.requirements = requirements;

      if (isPlainObject(sys.prerequisites)) {
        /** @type {NonNullable<ColdIndexEntryMeta["prerequisites"]>} */
        const prerequisites = {};
        const prereqLevel = finiteNumber(sys.prerequisites.level);
        if (prereqLevel !== undefined) prerequisites.level = prereqLevel;
        if (Array.isArray(sys.prerequisites.items)) {
          const items = collectUniqueStrings(
            sys.prerequisites.items.map(item => (typeof item === "string" ? item : item?.uuid)),
          );
          if (items.length > 0) prerequisites.items = items;
        }
        if (Object.keys(prerequisites).length > 0) meta.prerequisites = prerequisites;
      }

      const itemGrants = extractCompactItemGrants(sys.advancement);
      if (itemGrants) meta.itemGrants = itemGrants;
    } else if (documentType === "Actor") {
      const cr = finiteNumber(sys.details?.cr);
      if (cr !== undefined) meta.cr = cr;

      const creatureType = nonEmptyString(sys.details?.type?.value);
      if (creatureType) meta.creatureType = creatureType;

      const size = nonEmptyString(sys.traits?.size);
      if (size) meta.size = size;

      const legendaryActions = finiteNumber(sys.resources?.legact?.max);
      if (legendaryActions !== undefined && legendaryActions > 0) {
        meta.legendaryActions = legendaryActions;
      }
    }
  }

  return Object.keys(meta).length > 0 ? meta : undefined;
}

/**
 * Parse a comma-separated string or iterable of collection IDs into a deduplicated ordered array.
 * @param {unknown} raw
 * @returns {string[]}
 */
export function parseGlobalSearchPacks(raw) {
  if (typeof raw === "string") {
    return [...new Set(raw.split(",").map(part => part.trim()).filter(Boolean))];
  }
  if (raw && typeof raw === "object" && Symbol.iterator in raw) {
    /** @type {string[]} */
    const out = [];
    const seen = new Set();
    for (const item of /** @type {Iterable<unknown>} */ (raw)) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  }
  return [];
}

/**
 * Serialize global-search collection IDs into the persisted world setting format.
 * @param {unknown} raw
 * @returns {string}
 */
export function serializeGlobalSearchPacks(raw) {
  return parseGlobalSearchPacks(raw).join(",");
}

/**
 * Aggregate sealed module statistics directly from `VaultManifest` without fetching `catalog.json`.
 * Keeps all manifest modules intact regardless of live enabled state so Mod Manager can warn on duplicates.
 * @param {VaultManifest | null | undefined} manifest
 * @returns {ColdVaultSealedState}
 */
export function buildSealedModulesState(manifest) {
  if (!manifest) {
    return {
      active: false,
      snapshotId: null,
      contentHash: null,
      modules: [],
    };
  }

  /** @type {Map<string, ColdVaultSealedModule>} */
  const byModule = new Map();
  for (const pack of manifest.packs ?? []) {
    const existing = byModule.get(pack.moduleId);
    if (existing) {
      existing.packCount += 1;
      existing.entryCount += Number(pack.entryCount) || 0;
      if (!existing.collections.includes(pack.collection)) {
        existing.collections.push(pack.collection);
      }
      if (pack.moduleTitle && existing.title === pack.moduleId) {
        existing.title = pack.moduleTitle;
      }
    } else {
      byModule.set(pack.moduleId, {
        moduleId: pack.moduleId,
        title: pack.moduleTitle || pack.moduleId,
        packCount: 1,
        entryCount: Number(pack.entryCount) || 0,
        collections: [pack.collection],
      });
    }
  }

  for (const modId of manifest.includedModules ?? []) {
    if (!byModule.has(modId)) {
      byModule.set(modId, {
        moduleId: modId,
        title: modId,
        packCount: 0,
        entryCount: 0,
        collections: [],
      });
    }
  }

  const modules = [...byModule.values()]
    .map(item => ({
      ...item,
      collections: [...item.collections].sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => a.moduleId.localeCompare(b.moduleId));

  return {
    active: true,
    snapshotId: manifest.snapshotId,
    contentHash: manifest.contentHash,
    modules,
  };
}

/**
 * Filter opted-in `globalSearchPacks` against the manifest, excluding any packs whose source module
 * is currently active live in the world so entries are never double-indexed.
 * @param {VaultManifest | null | undefined} manifest
 * @param {unknown} allowlist
 * @param {ReadonlySet<string> | Iterable<string> | null} [activeModuleIds]
 * @returns {ColdPackSummary[]}
 */
export function selectGlobalSearchPacks(manifest, allowlist, activeModuleIds = null) {
  if (!manifest || !Array.isArray(manifest.packs) || manifest.packs.length === 0) return [];
  const allowed = new Set(parseGlobalSearchPacks(allowlist));
  if (allowed.size === 0) return [];
  const activeSet =
    activeModuleIds instanceof Set
      ? activeModuleIds
      : activeModuleIds
        ? new Set(activeModuleIds)
        : new Set();
  return manifest.packs.filter(pack => allowed.has(pack.collection) && !activeSet.has(pack.moduleId));
}

/**
 * Reconstruct an index-level Foundry document shape from `ColdIndexEntry` and its compact `meta`.
 * @param {ColdIndexEntry} entry
 * @returns {Record<string, any>}
 */
export function reconstructIndexDocumentShape(entry) {
  const meta = entry.meta ?? {};
  /** @type {Record<string, any>} */
  const flags = {};
  if (entry.originalName) {
    flags.babele = { originalName: entry.originalName };
  }
  if (meta.automation?.midi) {
    flags["midi-qol"] = clonePlainData(meta.automation.midi);
  }
  if (meta.automation?.dae) {
    flags.dae = clonePlainData(meta.automation.dae);
  }
  if (meta.automation?.chris) {
    flags["chris-premades"] = clonePlainData(meta.automation.chris);
  }
  if (meta.automation?.cpr) {
    flags["cauldron-of-plenty-resources"] = clonePlainData(meta.automation.cpr);
  }
  if (meta.automation?.gambits) {
    flags["gambits-premades"] = clonePlainData(meta.automation.gambits);
  }

  /** @type {Record<string, any>} */
  const system = {};
  if (meta.source) {
    system.source = clonePlainData(meta.source);
  }

  if (entry.documentType === "Item") {
    if (meta.identifier !== undefined) system.identifier = meta.identifier;
    if (meta.level !== undefined) system.level = meta.level;
    if (meta.school !== undefined) system.school = meta.school;
    if (meta.itemType) system.type = clonePlainData(meta.itemType);
    if (meta.rarity !== undefined) system.rarity = meta.rarity;
    if (meta.magicalBonus !== undefined) system.magicalBonus = meta.magicalBonus;
    if (meta.attunement !== undefined) system.attunement = meta.attunement;
    if (meta.activationType !== undefined) system.activation = { type: meta.activationType };
    if (meta.properties) system.properties = [...meta.properties];
    if (meta.materials) system.materials = clonePlainData(meta.materials);
    if (meta.classIdentifier !== undefined) system.classIdentifier = meta.classIdentifier;
    if (meta.requirements !== undefined) system.requirements = meta.requirements;
    if (meta.prerequisites) system.prerequisites = clonePlainData(meta.prerequisites);
    if (meta.itemGrants) system.advancement = clonePlainData(meta.itemGrants);
  } else if (entry.documentType === "Actor") {
    if (meta.cr !== undefined || meta.creatureType !== undefined) {
      system.details = {};
      if (meta.cr !== undefined) system.details.cr = meta.cr;
      if (meta.creatureType !== undefined) system.details.type = { value: meta.creatureType };
    }
    if (meta.size !== undefined) {
      system.traits = { size: meta.size };
    }
    if (meta.legendaryActions !== undefined) {
      system.resources = { legact: { max: meta.legendaryActions } };
    }
  }

  /** @type {Record<string, any>} */
  const shaped = {
    _id: entry.id,
    uuid: entry.uuid,
    name: entry.name,
  };
  if (entry.originalName) shaped.originalName = entry.originalName;
  if (meta.subType) shaped.type = meta.subType;
  if (entry.img) shaped.img = entry.img;
  if (Object.keys(flags).length > 0) shaped.flags = flags;
  if (meta.compendiumSource) {
    shaped._stats = { compendiumSource: meta.compendiumSource };
  }
  if (Object.keys(system).length > 0) shaped.system = system;
  return shaped;
}

const I18N_KEY_PATTERN = /^[A-Za-z][\w-]*\.[\w.]+$/;

/**
 * Resolve the effective sourceBook code on a virtual pack so packs without an explicit
 * `dnd5e.sourceBook` bind cleanly to their registered Cold Fish module publication.
 * @param {Pick<ColdPackSummary, "moduleId" | "sourceBook">} packSummary
 * @returns {string}
 */
export function resolveVirtualPackSourceBook(packSummary) {
  return nonEmptyString(packSummary?.sourceBook) ?? packSummary.moduleId;
}

/**
 * Resolve a raw publication title safely with fallback when i18n keys are unlocalized.
 * @param {string} rawTitle
 * @param {string} fallbackTitle
 * @param {((key: string) => string) | null | undefined} localize
 * @returns {string}
 */
function resolvePublicationTitle(rawTitle, fallbackTitle, localize) {
  const cleaned = nonEmptyString(rawTitle) ?? fallbackTitle;
  if (typeof localize === "function" && I18N_KEY_PATTERN.test(cleaned)) {
    const localized = nonEmptyString(localize(cleaned));
    if (localized && localized !== cleaned && !I18N_KEY_PATTERN.test(localized)) {
      return localized;
    }
    return fallbackTitle;
  }
  if (I18N_KEY_PATTERN.test(cleaned)) {
    return fallbackTitle;
  }
  return cleaned;
}

/**
 * Normalize a code segment into an ASCII-safe identifier suffix.
 * @param {string} raw
 * @returns {string}
 */
function slugCode(raw) {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "default";
}

/**
 * Derive Truesight `PublicationInput` records for the currently opted-in cold packs.
 * Emits full `{ id, family, familyLabel, label, title, category, aliases }` objects accepted by
 * Truesight's `PublicationCatalog.add()`.
 * @param {VaultManifest | null | undefined} manifest
 * @param {readonly ColdPackSummary[]} selectedPacks
 * @param {{ localize?: (key: string) => string }} [options]
 * @returns {TruesightPublicationInput[]}
 */
export function buildTruesightPublicationInputs(manifest, selectedPacks, options = {}) {
  if (!manifest || !Array.isArray(selectedPacks) || selectedPacks.length === 0) return [];
  const localize = options?.localize;
  const selectedModules = new Set(selectedPacks.map(pack => pack.moduleId));

  /** @type {Map<string, ColdPackSummary[]>} */
  const packsByModule = new Map();
  for (const pack of selectedPacks) {
    let list = packsByModule.get(pack.moduleId);
    if (!list) {
      list = [];
      packsByModule.set(pack.moduleId, list);
    }
    list.push(pack);
  }

  /** @type {Map<string, VaultPublicationRecord[]>} */
  const explicitByModule = new Map();
  for (const pub of manifest.publications ?? []) {
    if (!selectedModules.has(pub.moduleId)) continue;
    let list = explicitByModule.get(pub.moduleId);
    if (!list) {
      list = [];
      explicitByModule.set(pub.moduleId, list);
    }
    list.push(pub);
  }

  /** @type {Map<string, TruesightPublicationInput>} */
  const out = new Map();

  for (const [modId, explicitList] of explicitByModule.entries()) {
    const modPacks = packsByModule.get(modId) ?? [];
    const fallbackModTitle = nonEmptyString(explicitList[0]?.moduleTitle) ?? nonEmptyString(modPacks[0]?.moduleTitle) ?? modId;
    const singleBookForModule =
      explicitList.length === 1 && modPacks.every(p => nonEmptyString(p.sourceBook) === explicitList[0].code);
    for (const pub of explicitList) {
      const code = nonEmptyString(pub.code) ?? modId;
      const key = `${modId}|${code}`;
      if (out.has(key)) continue;
      const modTitle = nonEmptyString(pub.moduleTitle) ?? fallbackModTitle;
      const resolvedTitle = resolvePublicationTitle(pub.title, modTitle, localize);
      const aliases = collectUniqueStrings([
        code,
        resolvedTitle,
        ...(singleBookForModule ? [modId, modTitle] : []),
      ]);
      out.set(key, {
        id: `cold-fish:${modId}:${slugCode(code)}`,
        family: modId,
        familyLabel: modTitle,
        label: code,
        title: resolvedTitle,
        category: pub.kind ?? "third-party",
        aliases,
      });
    }
  }

  for (const pack of selectedPacks) {
    const code = resolveVirtualPackSourceBook(pack);
    const modTitle = nonEmptyString(pack.moduleTitle) ?? pack.label ?? pack.moduleId;
    const hasMatchingExplicit = (explicitByModule.get(pack.moduleId) ?? []).some(
      pub => pub.code === code,
    );
    if (hasMatchingExplicit) continue;
    const key = `${pack.moduleId}|${code}`;
    if (!out.has(key)) {
      const explicitBook = nonEmptyString(pack.sourceBook);
      const label = explicitBook ?? modTitle;
      const title = modTitle;
      const modExplicitCount = (explicitByModule.get(pack.moduleId) ?? []).length;
      const aliases = collectUniqueStrings([
        code,
        label,
        title,
        ...(modExplicitCount === 0 ? [pack.moduleId] : []),
      ]);
      out.set(key, {
        id: explicitBook ? `cold-fish:${pack.moduleId}:${slugCode(code)}` : `cold-fish:${pack.moduleId}`,
        family: pack.moduleId,
        familyLabel: modTitle,
        label,
        title,
        category: "third-party",
        aliases,
      });
    }
  }

  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Build drag/drop payload for a cold vault entry, reusing an already-thawed visible world document when present.
 * @param {{ uuid: string, documentType: string }} entry
 * @param {string | null | undefined} snapshotId
 * @param {unknown} existingWorldDoc
 * @returns {{ type: string, uuid: string, coldFish?: true, snapshotId?: string }}
 */
export function buildColdDragData(entry, snapshotId, existingWorldDoc) {
  if (isPlainObject(existingWorldDoc) && existingWorldDoc.visible !== false) {
    const existingUuid = nonEmptyString(existingWorldDoc.uuid);
    if (existingUuid) {
      return {
        type: entry.documentType,
        uuid: existingUuid,
      };
    }
  }
  return {
    type: entry.documentType,
    uuid: entry.uuid,
    coldFish: true,
    ...(snapshotId ? { snapshotId } : {}),
  };
}

/**
 * Determine whether a Foundry drop payload targets a cold vault entry and extract its normalized parts.
 * Accepts both explicit `{ coldFish: true, uuid }` payloads and plain `{ type, uuid }` payloads
 * (such as Quick Insert's `CharacterSheetContext`) belonging to known cold vault collections.
 * @param {unknown} data
 * @param {ReadonlySet<string> | null | undefined} knownCollections
 * @returns {{
 *   uuid: string,
 *   collection: string,
 *   moduleId: string,
 *   packName: string,
 *   docId: string,
 *   docType: string | null,
 *   snapshotId: string | null,
 * } | null}
 */
export function isColdDropPayload(data, knownCollections) {
  if (!isPlainObject(data)) return null;
  const rawUuid = nonEmptyString(data.uuid);
  if (!rawUuid) return null;

  const parsed = parseCompendiumUuid(rawUuid);
  if (!parsed) return null;

  const collection = `${parsed.moduleId}.${parsed.packName}`;
  const isExplicitCold = data.coldFish === true;
  const isKnownCollection = knownCollections instanceof Set && knownCollections.has(collection);
  if (!isExplicitCold && !isKnownCollection) return null;

  const dataType = nonEmptyString(data.type) ?? null;
  const docType = parsed.docType ?? dataType;

  return {
    uuid: rawUuid,
    collection,
    moduleId: parsed.moduleId,
    packName: parsed.packName,
    docId: parsed.docId,
    docType,
    snapshotId: nonEmptyString(data.snapshotId) ?? null,
  };
}

/**
 * Plan which currently enabled sealed source modules can be safely disabled without breaking mandatory
 * or non-sealed active dependents. Used directly by Cold Fish's standalone offload fallback and summary UI.
 *
 * @param {ColdVaultSealedState | readonly ColdVaultSealedModule[] | null | undefined} sealedInput
 * @param {Iterable<ColdSourceModuleSnapshot>} installedModules
 * @param {{ snapshotId?: string | null, mandatoryRootIds?: Iterable<string> }} [options]
 * @returns {ColdSourceDisablePlan}
 */
export function planColdSourceDisable(sealedInput, installedModules, options = {}) {
  /** @type {string | null} */
  let snapshotId = options?.snapshotId ?? null;
  /** @type {ColdVaultSealedModule[]} */
  let rawSealed = [];
  if (Array.isArray(sealedInput)) {
    rawSealed = sealedInput;
  } else if (sealedInput && typeof sealedInput === "object") {
    const sealedState = /** @type {ColdVaultSealedState} */ (sealedInput);
    if (snapshotId === null && sealedState.snapshotId !== undefined) {
      snapshotId = sealedState.snapshotId ?? null;
    }
    if (sealedState.active !== false && Array.isArray(sealedState.modules)) {
      rawSealed = sealedState.modules;
    }
  }

  /** @type {Map<string, ColdVaultSealedModule>} */
  const sealedMap = new Map();
  for (const item of rawSealed) {
    const modId = nonEmptyString(item?.moduleId);
    if (!modId) continue;
    sealedMap.set(modId, {
      moduleId: modId,
      title: nonEmptyString(item?.title) ?? modId,
      packCount: Math.max(0, Number(item?.packCount) || 0),
      entryCount: Math.max(0, Number(item?.entryCount) || 0),
      collections: Array.isArray(item?.collections) ? item.collections.map(String) : [],
    });
  }

  /**
   * @type {Map<string, {
   *   id: string,
   *   title: string,
   *   active: boolean,
   *   configured: boolean,
   *   mandatory: boolean,
   *   requires: string[],
   * }>}
   */
  const installedMap = new Map();
  for (const rawMod of installedModules ?? []) {
    const modId = nonEmptyString(rawMod?.id);
    if (!modId) continue;
    const active = Boolean(rawMod.active);
    const configured = typeof rawMod.configured === "boolean" ? rawMod.configured : active;
    installedMap.set(modId, {
      id: modId,
      title: nonEmptyString(rawMod.title) ?? modId,
      active,
      configured,
      mandatory: Boolean(rawMod.mandatory),
      requires: Array.isArray(rawMod.requires) ? rawMod.requires.map(String) : [],
    });
  }

  if (sealedMap.size === 0 || installedMap.size === 0) {
    return {
      snapshotId,
      totalSealed: sealedMap.size,
      alreadyDisabledCount: 0,
      disableable: [],
      skipped: [],
      pendingReload: [],
      totalPacks: 0,
      totalEntries: 0,
    };
  }

  /** @type {Set<string>} */
  const directMandatory = new Set();
  for (const rootId of options?.mandatoryRootIds ?? []) {
    const normalized = nonEmptyString(rootId);
    if (normalized) directMandatory.add(normalized);
  }
  for (const mod of installedMap.values()) {
    if (mod.mandatory) directMandatory.add(mod.id);
  }

  /** @type {Set<string>} */
  const mandatoryClosure = new Set(directMandatory);
  const mandatoryQueue = [...directMandatory];
  while (mandatoryQueue.length > 0) {
    const cur = mandatoryQueue.shift();
    if (!cur) continue;
    const mod = installedMap.get(cur);
    if (!mod) continue;
    for (const reqId of mod.requires) {
      if (!mandatoryClosure.has(reqId)) {
        mandatoryClosure.add(reqId);
        mandatoryQueue.push(reqId);
      }
    }
  }

  /** @type {Map<string, Set<string>>} */
  const dependents = new Map();
  for (const mod of installedMap.values()) {
    for (const reqId of mod.requires) {
      let bucket = dependents.get(reqId);
      if (!bucket) {
        bucket = new Set();
        dependents.set(reqId, bucket);
      }
      bucket.add(mod.id);
    }
  }

  const candidates = [...sealedMap.values()]
    .filter(sealed => installedMap.has(sealed.moduleId))
    .sort((a, b) => {
      const titleA = installedMap.get(a.moduleId)?.title ?? a.title;
      const titleB = installedMap.get(b.moduleId)?.title ?? b.title;
      return titleA.localeCompare(titleB, undefined, { sensitivity: "base" });
    });

  let alreadyDisabledCount = 0;
  /** @type {ColdSourceDisableTarget[]} */
  const disableable = [];
  /** @type {ColdSourceDisableSkipped[]} */
  const skipped = [];
  /** @type {ColdSourceDisableTarget[]} */
  const pendingReload = [];

  for (const sealed of candidates) {
    const mod = installedMap.get(sealed.moduleId);
    if (!mod) continue;

    if (!mod.configured && !mod.active) {
      alreadyDisabledCount += 1;
      continue;
    }

    if (!mod.configured && mod.active) {
      pendingReload.push({
        id: mod.id,
        title: mod.title,
        packCount: sealed.packCount,
        entryCount: sealed.entryCount,
      });
      continue;
    }

    if (directMandatory.has(mod.id)) {
      skipped.push({
        id: mod.id,
        title: mod.title,
        reason: "mandatory",
        blockers: [],
      });
      continue;
    }

    const queue = [mod.id];
    const seen = new Set([mod.id]);
    /** @type {Map<string, { id: string, title: string }>} */
    const mandatoryBlockers = new Map();
    /** @type {Map<string, { id: string, title: string }>} */
    const externalBlockers = new Map();

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;
      for (const depId of dependents.get(current) ?? []) {
        if (seen.has(depId)) continue;
        seen.add(depId);
        const dep = installedMap.get(depId);
        if (!dep) continue;
        const depMandatory = mandatoryClosure.has(dep.id);
        if (!dep.configured && !depMandatory) continue;
        if (depMandatory) {
          mandatoryBlockers.set(dep.id, { id: dep.id, title: dep.title });
        } else if (!sealedMap.has(dep.id)) {
          externalBlockers.set(dep.id, { id: dep.id, title: dep.title });
        }
        queue.push(dep.id);
      }
    }

    const sortBlockers = (/** @type {Map<string, { id: string, title: string }>} */ map) =>
      [...map.values()].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }));

    if (mandatoryBlockers.size > 0) {
      skipped.push({
        id: mod.id,
        title: mod.title,
        reason: "requiredByMandatory",
        blockers: sortBlockers(mandatoryBlockers),
      });
      continue;
    }

    if (mandatoryClosure.has(mod.id)) {
      skipped.push({
        id: mod.id,
        title: mod.title,
        reason: "mandatory",
        blockers: [],
      });
      continue;
    }

    if (externalBlockers.size > 0) {
      skipped.push({
        id: mod.id,
        title: mod.title,
        reason: "activeDependent",
        blockers: sortBlockers(externalBlockers),
      });
      continue;
    }

    disableable.push({
      id: mod.id,
      title: mod.title,
      packCount: sealed.packCount,
      entryCount: sealed.entryCount,
    });
  }

  let totalPacks = 0;
  let totalEntries = 0;
  for (const target of disableable) {
    totalPacks += target.packCount;
    totalEntries += target.entryCount;
  }

  return {
    snapshotId,
    totalSealed: sealedMap.size,
    alreadyDisabledCount,
    disableable,
    skipped,
    pendingReload,
    totalPacks,
    totalEntries,
  };
}

/**
 * Format a skipped cold source module entry for confirmation dialogs and management UI.
 * @param {ColdSourceDisableSkipped} item
 * @param {(key: string, data?: Record<string, unknown>) => string} formatFn
 * @returns {string}
 */
export function formatColdSourceSkipReason(item, formatFn) {
  const blockers = item.blockers.map(b => b.title).join(", ");
  if (item.reason === "mandatory") {
    return formatFn("COLDFISH.Offload.SkippedMandatory", { title: item.title });
  }
  if (item.reason === "requiredByMandatory") {
    return formatFn("COLDFISH.Offload.SkippedRequiredByMandatory", { title: item.title, blockers });
  }
  return formatFn("COLDFISH.Offload.SkippedDependent", { title: item.title, blockers });
}
