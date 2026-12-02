// @ts-check

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Strip UTF-8 BOM if present and parse JSON.
 * @param {string} rawText
 * @returns {any}
 */
function parseJsonBom(rawText) {
  return JSON.parse(rawText.replace(/^\uFEFF/, ""));
}

/**
 * Check whether `value` is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Deep clone plain JSON data safely.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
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
 * Load Babele `<collection>.json` translation files from ordered directories.
 * Later directories take precedence per entry key (preserving folder/label updates).
 * @param {readonly string[]} translationDirs
 * @returns {Promise<Map<string, { label?: string, folders?: Record<string, string>, entries: Record<string, any> }>>}
 */
export async function loadBabeleTranslations(translationDirs) {
  /** @type {Map<string, { label?: string, folders?: Record<string, string>, entries: Record<string, any> }>} */
  const byCollection = new Map();

  for (const dirPath of translationDirs ?? []) {
    if (!dirPath) continue;
    let info;
    try {
      info = await stat(dirPath);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;

    const files = (await readdir(dirPath)).filter(f => f.endsWith(".json")).sort();
    for (const filename of files) {
      const collection = filename.slice(0, -5);
      let parsed;
      try {
        parsed = parseJsonBom(await readFile(join(dirPath, filename), "utf8"));
      } catch {
        continue;
      }
      if (!isObject(parsed)) continue;

      const existing = byCollection.get(collection) ?? { entries: {} };
      const next = {
        label: typeof parsed.label === "string" ? parsed.label : existing.label,
        folders: isObject(parsed.folders)
          ? { ...(existing.folders ?? {}), ...parsed.folders }
          : existing.folders,
        entries: {
          ...existing.entries,
          ...(isObject(parsed.entries) ? parsed.entries : {}),
        },
      };
      byCollection.set(collection, next);
    }
  }

  return byCollection;
}

/**
 * Look up a translation record by document `_id` first, then exact `name`.
 * @param {Record<string, any> | undefined} entries
 * @param {Record<string, any>} doc
 * @returns {Record<string, any> | null}
 */
function findEntryTranslation(entries, doc) {
  if (!isObject(entries)) return null;
  if (typeof doc._id === "string" && isObject(entries[doc._id])) {
    return entries[doc._id];
  }
  if (typeof doc.name === "string" && isObject(entries[doc.name])) {
    return entries[doc.name];
  }
  return null;
}

/**
 * Stamp standard Babele translation metadata onto a translated document object.
 * @param {Record<string, any>} target
 * @param {string | null} originalName
 */
function stampBabeleFlag(target, originalName) {
  if (!originalName) return;
  target.flags = isObject(target.flags) ? target.flags : {};
  target.flags.babele = {
    ...(isObject(target.flags.babele) ? target.flags.babele : {}),
    translated: true,
    hasTranslation: true,
    originalName,
  };
}

/**
 * Translate Item activities (`system.activities`) without touching numeric/mechanical properties.
 * @param {Record<string, any>} systemObj
 * @param {Record<string, any>} transActivities
 * @returns {boolean}
 */
function mergeActivitiesTranslation(systemObj, transActivities) {
  if (!isObject(systemObj.activities) || !isObject(transActivities)) return false;
  let changed = false;
  for (const [actId, act] of Object.entries(systemObj.activities)) {
    if (!isObject(act)) continue;
    const match =
      (isObject(transActivities[actId]) && transActivities[actId]) ||
      (typeof act.name === "string" && isObject(transActivities[act.name]) && transActivities[act.name]) ||
      (typeof act.type === "string" && isObject(transActivities[act.type]) && transActivities[act.type]) ||
      null;
    if (!match) continue;
    if (typeof match.name === "string" && match.name && act.name !== match.name) {
      act.name = match.name;
      changed = true;
    }
    if (
      typeof match.chatFlavor === "string" &&
      match.chatFlavor &&
      (act.description?.chatFlavor ?? "") !== match.chatFlavor
    ) {
      act.description = isObject(act.description) ? act.description : {};
      act.description.chatFlavor = match.chatFlavor;
      changed = true;
    }
    if (
      typeof match.condition === "string" &&
      match.condition &&
      (act.activation?.condition ?? "") !== match.condition
    ) {
      act.activation = isObject(act.activation) ? act.activation : {};
      act.activation.condition = match.condition;
      changed = true;
    }
  }
  return changed;
}

/**
 * Translate embedded ActiveEffects (`effects[]`) by ID or name.
 * @param {unknown} effects
 * @param {Record<string, any>} transEffects
 * @returns {boolean}
 */
function mergeEffectsTranslation(effects, transEffects) {
  if (!Array.isArray(effects) || !isObject(transEffects)) return false;
  let changed = false;
  for (const eff of effects) {
    if (!isObject(eff)) continue;
    const match =
      (typeof eff._id === "string" && isObject(transEffects[eff._id]) && transEffects[eff._id]) ||
      (typeof eff.name === "string" && isObject(transEffects[eff.name]) && transEffects[eff.name]) ||
      null;
    if (!match) continue;
    if (typeof match.name === "string" && match.name && eff.name !== match.name) {
      eff.name = match.name;
      changed = true;
    }
    if (
      typeof match.description === "string" &&
      match.description &&
      (eff.description ?? "") !== match.description
    ) {
      eff.description = match.description;
      changed = true;
    }
  }
  return changed;
}

/**
 * Translate Item advancement display titles and hints.
 * @param {unknown} advancement
 * @param {Record<string, any>} transAdv
 * @returns {boolean}
 */
function mergeAdvancementTranslation(advancement, transAdv) {
  if (!isObject(transAdv)) return false;
  let changed = false;
  const list = Array.isArray(advancement)
    ? advancement
    : isObject(advancement)
      ? Object.values(advancement)
      : [];
  for (const adv of list) {
    if (!isObject(adv)) continue;
    const match =
      (typeof adv._id === "string" && isObject(transAdv[adv._id]) && transAdv[adv._id]) ||
      (typeof adv.title === "string" && isObject(transAdv[adv.title]) && transAdv[adv.title]) ||
      null;
    if (!match) continue;
    if (typeof match.title === "string" && match.title && adv.title !== match.title) {
      adv.title = match.title;
      changed = true;
    }
    if (typeof match.hint === "string" && match.hint && (adv.hint ?? "") !== match.hint) {
      adv.hint = match.hint;
      changed = true;
    }
  }
  return changed;
}

/**
 * Apply Babele translation fields onto an Item document (or embedded Actor Item).
 * Ensures missing `system.identifier` is backfilled from the original English name when translated.
 * @param {Record<string, any>} item
 * @param {Record<string, any>} trans
 * @returns {boolean}
 */
function mergeItemFields(item, trans) {
  const originalName = typeof item.name === "string" ? item.name : "";
  let changed = false;

  if (isObject(item.system)) {
    if (
      typeof trans.description === "string" &&
      trans.description &&
      (item.system.description?.value ?? "") !== trans.description
    ) {
      item.system.description = isObject(item.system.description) ? item.system.description : {};
      item.system.description.value = trans.description;
      changed = true;
    }
    if (
      typeof trans.unidentifiedDescription === "string" &&
      trans.unidentifiedDescription &&
      (item.system.unidentified?.description ?? "") !== trans.unidentifiedDescription
    ) {
      item.system.unidentified = isObject(item.system.unidentified) ? item.system.unidentified : {};
      item.system.unidentified.description = trans.unidentifiedDescription;
      changed = true;
    }
    if (
      typeof trans.requirements === "string" &&
      trans.requirements &&
      (item.system.requirements ?? "") !== trans.requirements
    ) {
      item.system.requirements = trans.requirements;
      changed = true;
    }
    if (
      typeof trans.materials === "string" &&
      trans.materials &&
      (item.system.materials?.value ?? "") !== trans.materials
    ) {
      item.system.materials = isObject(item.system.materials) ? item.system.materials : {};
      item.system.materials.value = trans.materials;
      changed = true;
    }
    if (isObject(trans.activities) && mergeActivitiesTranslation(item.system, trans.activities)) {
      changed = true;
    }
    if (
      isObject(trans.advancement) &&
      mergeAdvancementTranslation(item.system.advancement, trans.advancement)
    ) {
      changed = true;
    }
  }
  if (isObject(trans.effects) && mergeEffectsTranslation(item.effects, trans.effects)) {
    changed = true;
  }
  if (typeof trans.name === "string" && trans.name && item.name !== trans.name) {
    item.name = trans.name;
    changed = true;
  }

  if (changed) {
    if (isObject(item.system)) {
      const curId = item.system.identifier;
      if (typeof curId !== "string" || !curId.trim()) {
        const slug = slugifyEnglishIdentifier(originalName);
        if (slug) {
          item.system.identifier = slug;
        }
      }
    }
    stampBabeleFlag(item, originalName || null);
  }

  return changed;
}

/**
 * Look up a RollTable result translation (either string or object) by `_id`, `"<r0>-<r1>"`,
 * `res.name`, or `res.text`.
 * @param {Record<string, any>} transResults
 * @param {Record<string, any>} res
 * @returns {string | Record<string, any> | null}
 */
function findRollTableResultTranslation(transResults, res) {
  if (!isObject(transResults)) return null;
  const rangeKey =
    Array.isArray(res.range) && res.range.length >= 2 ? `${res.range[0]}-${res.range[1]}` : null;
  const keys = [
    typeof res._id === "string" ? res._id : null,
    rangeKey,
    typeof res.name === "string" ? res.name : null,
    typeof res.text === "string" ? res.text : null,
  ];
  for (const key of keys) {
    if (!key) continue;
    const candidate = transResults[key];
    if (typeof candidate === "string" && candidate.length > 0) {
      return candidate;
    }
    if (isObject(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Apply offline Babele translation to a reassembled Compendium document without mutating input.
 * @param {Record<string, any>} docData
 * @param {{ label?: string, entries?: Record<string, any> } | null | undefined} packTranslation
 * @param {{ documentType: string }} options
 * @returns {{
 *   document: Record<string, any>,
 *   originalName: string | null,
 *   translated: boolean,
 *   translationLabel: string | null,
 * }}
 */
export function applyBabeleTranslation(docData, packTranslation, { documentType }) {
  const cloned = cloneJson(docData);
  const originalName = typeof cloned.name === "string" && cloned.name ? cloned.name : null;
  const translationLabel = typeof packTranslation?.label === "string" ? packTranslation.label : null;

  const trans = findEntryTranslation(packTranslation?.entries, cloned);
  if (!trans) {
    return {
      document: cloned,
      originalName,
      translated: false,
      translationLabel,
    };
  }

  let changed = false;

  if (documentType === "Item") {
    changed = mergeItemFields(cloned, trans);
  } else if (documentType === "Actor") {
    if (
      isObject(cloned.system) &&
      typeof trans.description === "string" &&
      trans.description &&
      (cloned.system.details?.biography?.value ?? "") !== trans.description
    ) {
      cloned.system.details = isObject(cloned.system.details) ? cloned.system.details : {};
      cloned.system.details.biography = isObject(cloned.system.details.biography)
        ? cloned.system.details.biography
        : {};
      cloned.system.details.biography.value = trans.description;
      changed = true;
    }
    if (Array.isArray(cloned.items) && isObject(trans.items)) {
      for (const item of cloned.items) {
        if (!isObject(item)) continue;
        const itemTrans = findEntryTranslation(trans.items, item);
        if (itemTrans && mergeItemFields(item, itemTrans)) {
          changed = true;
        }
      }
    }
    if (isObject(trans.effects) && mergeEffectsTranslation(cloned.effects, trans.effects)) {
      changed = true;
    }
    const nameChanged = typeof trans.name === "string" && Boolean(trans.name) && cloned.name !== trans.name;
    if (nameChanged) {
      cloned.name = trans.name;
      changed = true;
    }
    if (isObject(cloned.prototypeToken)) {
      if (typeof trans.tokenName === "string" && trans.tokenName) {
        if (cloned.prototypeToken.name !== trans.tokenName) {
          cloned.prototypeToken.name = trans.tokenName;
          changed = true;
        }
      } else if (
        nameChanged &&
        (!cloned.prototypeToken.name || cloned.prototypeToken.name === originalName)
      ) {
        if (cloned.prototypeToken.name !== trans.name) {
          cloned.prototypeToken.name = trans.name;
          changed = true;
        }
      }
    }
  } else if (documentType === "JournalEntry") {
    if (Array.isArray(cloned.pages) && isObject(trans.pages)) {
      for (const page of cloned.pages) {
        if (!isObject(page)) continue;
        const pageTrans = findEntryTranslation(trans.pages, page);
        if (!pageTrans) continue;
        if (typeof pageTrans.name === "string" && pageTrans.name && page.name !== pageTrans.name) {
          page.name = pageTrans.name;
          changed = true;
        }
        if (
          typeof pageTrans.text === "string" &&
          pageTrans.text &&
          (page.text?.content ?? "") !== pageTrans.text
        ) {
          page.text = isObject(page.text) ? page.text : {};
          page.text.content = pageTrans.text;
          changed = true;
        }
      }
    }
    if (typeof trans.name === "string" && trans.name && cloned.name !== trans.name) {
      cloned.name = trans.name;
      changed = true;
    }
  } else if (documentType === "RollTable") {
    if (
      typeof trans.description === "string" &&
      trans.description &&
      (cloned.description ?? "") !== trans.description
    ) {
      cloned.description = trans.description;
      changed = true;
    }
    if (Array.isArray(cloned.results) && isObject(trans.results)) {
      for (const res of cloned.results) {
        if (!isObject(res)) continue;
        const match = findRollTableResultTranslation(trans.results, res);
        if (!match) continue;
        const isDocumentResult =
          res.type === "document" ||
          res.type === "pack" ||
          Boolean(res.documentUuid || res.documentId);

        if (typeof match === "string") {
          if (isDocumentResult) {
            if (res.name !== match) {
              res.name = match;
              changed = true;
            }
          } else if ((res.description ?? "") !== match) {
            res.description = match;
            changed = true;
          }
          continue;
        }

        if (isDocumentResult) {
          const nextName =
            typeof match.name === "string" && match.name
              ? match.name
              : typeof match.text === "string" && match.text
                ? match.text
                : null;
          if (nextName !== null && res.name !== nextName) {
            res.name = nextName;
            changed = true;
          }
          if (
            typeof match.description === "string" &&
            match.description &&
            (res.description ?? "") !== match.description
          ) {
            res.description = match.description;
            changed = true;
          }
        } else {
          if (typeof match.name === "string" && match.name && res.name !== match.name) {
            res.name = match.name;
            changed = true;
          }
          const hadTextWithoutDescription =
            typeof res.text === "string" &&
            res.text.length > 0 &&
            (typeof res.description !== "string" || res.description.length === 0);
          const nextDesc =
            typeof match.description === "string" && match.description
              ? match.description
              : typeof match.text === "string" && match.text
                ? match.text
                : null;
          if (nextDesc !== null && (res.description ?? "") !== nextDesc) {
            res.description = nextDesc;
            changed = true;
          }
          if (
            typeof match.text === "string" &&
            match.text &&
            hadTextWithoutDescription &&
            res.text !== match.text
          ) {
            res.text = match.text;
            changed = true;
          }
        }
      }
    }
    if (typeof trans.name === "string" && trans.name && cloned.name !== trans.name) {
      cloned.name = trans.name;
      changed = true;
    }
  } else {
    if (typeof trans.name === "string" && trans.name && cloned.name !== trans.name) {
      cloned.name = trans.name;
      changed = true;
    }
  }

  if (changed) {
    stampBabeleFlag(cloned, originalName);
  }

  return {
    document: cloned,
    originalName,
    translated: changed,
    translationLabel,
  };
}
