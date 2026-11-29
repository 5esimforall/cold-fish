// @ts-check

import { parseCompendiumUuid } from "./closure.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewActorAbility} ColdPreviewActorAbility
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewActorEmbeddedItem} ColdPreviewActorEmbeddedItem
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewActorSection} ColdPreviewActorSection
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewBadge} ColdPreviewBadge
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewDepRef} ColdPreviewDepRef
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewGenericSection} ColdPreviewGenericSection
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewItemSection} ColdPreviewItemSection
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewJournalPage} ColdPreviewJournalPage
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewJournalSection} ColdPreviewJournalSection
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewKind} ColdPreviewKind
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewModel} ColdPreviewModel
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewRollTableResult} ColdPreviewRollTableResult
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewRollTableSection} ColdPreviewRollTableSection
 * @typedef {import('../../../types/vault.d.ts').ColdPreviewSceneSection} ColdPreviewSceneSection
 */

const ABILITY_ORDER = ["str", "dex", "con", "int", "wis", "cha"];
const ACTIVE_ACTIVATION_TYPES = new Set([
  "action",
  "bonus",
  "reaction",
  "legendary",
  "lair",
  "mythic",
  "minute",
  "hour",
  "day",
  "special",
]);

const CR_XP_TABLE = new Map([
  [0, 10],
  [0.125, 25],
  [0.25, 50],
  [0.5, 100],
  [1, 200],
  [2, 450],
  [3, 700],
  [4, 1100],
  [5, 1800],
  [6, 2300],
  [7, 2900],
  [8, 3900],
  [9, 5000],
  [10, 5900],
  [11, 7200],
  [12, 8400],
  [13, 10000],
  [14, 11500],
  [15, 13000],
  [16, 15000],
  [17, 18000],
  [18, 20000],
  [19, 22000],
  [20, 25000],
  [21, 33000],
  [22, 41000],
  [23, 50000],
  [24, 62000],
  [25, 75000],
  [26, 90000],
  [27, 105000],
  [28, 120000],
  [29, 135000],
  [30, 155000],
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finiteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

const DANGEROUS_HTML_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "svg",
  "math",
  "template",
  "meta",
  "base",
  "link",
  "applet",
  "frame",
  "frameset",
]);

const DANGEROUS_CONTAINER_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "form",
  "svg",
  "math",
  "template",
  "applet",
  "frameset",
]);

const BLOCKED_HTML_ATTRS = new Set([
  "srcdoc",
  "formaction",
  "background",
  "dynsrc",
  "lowsrc",
]);

const URL_HTML_ATTRS = new Set([
  "href",
  "src",
  "xlink:href",
  "action",
  "poster",
  "cite",
]);

const SAFE_RASTER_DATA_URI_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i;

const SLASH_ATTR_RE = /^\/[a-zA-Z_:@][a-zA-Z0-9_.:-]*\s*=/;

const NAMED_HTML_ENTITIES = new Map([
  ["colon", ":"],
  ["tab", "\t"],
  ["newline", "\n"],
  ["amp", "&"],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
  ["nbsp", " "],
  ["semi", ";"],
]);

/**
 * Decode numeric (`&#106;`, `&#x6a;`) and common named HTML entities for URL protocol inspection.
 * @param {string} raw
 * @returns {string}
 */
function decodeHtmlEntitiesForUrl(raw) {
  return raw
    .replace(/&#x0*([0-9a-fA-F]+);?/gi, (_m, hex) => {
      const cp = Number.parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "";
      return String.fromCodePoint(cp);
    })
    .replace(/&#0*([0-9]+);?/g, (_m, dec) => {
      const cp = Number.parseInt(dec, 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return "";
      return String.fromCodePoint(cp);
    })
    .replace(/&([a-z]+);/gi, (match, name) => {
      const mapped = NAMED_HTML_ENTITIES.get(name.toLowerCase());
      return mapped !== undefined ? mapped : match;
    });
}

/**
 * Check whether `raw` is a safe base64-encoded raster image `data:` URI (excludes SVG/HTML).
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isSafeRasterDataUri(raw) {
  if (typeof raw !== "string") return false;
  const decoded = decodeHtmlEntitiesForUrl(raw);
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, "");
  return SAFE_RASTER_DATA_URI_RE.test(compact);
}

/**
 * Inspect a URL attribute value after decoding HTML entities and stripping control/whitespace chars.
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isSafeHtmlAttributeUrl(raw) {
  if (typeof raw !== "string") return false;
  const decoded = decodeHtmlEntitiesForUrl(raw);
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, "").toLowerCase();
  if (!compact) return true;
  if (compact.startsWith("javascript:") || compact.startsWith("vbscript:")) {
    return false;
  }
  if (compact.startsWith("data:")) {
    return SAFE_RASTER_DATA_URI_RE.test(compact);
  }
  return true;
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isTagSpace(ch) {
  return ch.charCodeAt(0) <= 0x20;
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isTagAlpha(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isTagNameChar(ch) {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    ch === "-" ||
    ch === ":"
  );
}

/**
 * Locate the end index (exclusive) of a matching closing `</tagLower>` tag, or `-1` if unclosed.
 * @param {string} input
 * @param {string} tagLower
 * @param {number} fromIndex
 * @returns {number}
 */
function findClosingTagEnd(input, tagLower, fromIndex) {
  const len = input.length;
  let pos = fromIndex;
  while (pos < len) {
    const lt = input.indexOf("<", pos);
    if (lt < 0 || lt + 1 >= len) return -1;
    if (input[lt + 1] !== "/") {
      pos = lt + 1;
      continue;
    }
    let nameStart = lt + 2;
    while (nameStart < len && isTagSpace(input[nameStart])) {
      nameStart += 1;
    }
    let nameEnd = nameStart;
    while (nameEnd < len && isTagNameChar(input[nameEnd])) {
      nameEnd += 1;
    }
    if (
      nameEnd > nameStart &&
      input.slice(nameStart, nameEnd).toLowerCase() === tagLower &&
      (nameEnd >= len || isTagSpace(input[nameEnd]) || input[nameEnd] === "/" || input[nameEnd] === ">")
    ) {
      const gt = input.indexOf(">", nameEnd);
      return gt >= 0 ? gt + 1 : len;
    }
    pos = lt + 1;
  }
  return -1;
}

/**
 * Run a single pass stripping comments, dangerous tags, `on*`/unsafe attributes, and unsafe URLs.
 * @param {string} input
 * @returns {string}
 */
function sanitizeHtmlSinglePass(input) {
  const len = input.length;
  const parts = [];
  let i = 0;

  while (i < len) {
    const lt = input.indexOf("<", i);
    if (lt < 0) {
      parts.push(input.slice(i));
      break;
    }
    if (lt > i) {
      parts.push(input.slice(i, lt));
    }

    if (input.startsWith("<!--", lt)) {
      const closeComment = input.indexOf("-->", lt + 4);
      i = closeComment >= 0 ? closeComment + 3 : len;
      continue;
    }

    if (lt + 1 >= len) {
      parts.push("<");
      break;
    }

    const nextCh = input[lt + 1];
    if (nextCh === "!" || nextCh === "?") {
      const gt = input.indexOf(">", lt + 2);
      i = gt >= 0 ? gt + 1 : len;
      continue;
    }

    if (nextCh === "/") {
      let nameStart = lt + 2;
      while (nameStart < len && isTagSpace(input[nameStart])) {
        nameStart += 1;
      }
      if (nameStart < len && isTagAlpha(input[nameStart])) {
        let nameEnd = nameStart + 1;
        while (nameEnd < len && isTagNameChar(input[nameEnd])) {
          nameEnd += 1;
        }
        const tagLower = input.slice(nameStart, nameEnd).toLowerCase();
        const gt = input.indexOf(">", nameEnd);
        i = gt >= 0 ? gt + 1 : len;
        if (!DANGEROUS_HTML_TAGS.has(tagLower) && gt >= 0) {
          parts.push(`</${tagLower}>`);
        }
        continue;
      }
      const gt = input.indexOf(">", lt + 2);
      i = gt >= 0 ? gt + 1 : len;
      continue;
    }

    if (!isTagAlpha(nextCh)) {
      parts.push("<");
      i = lt + 1;
      continue;
    }

    let tagEnd = lt + 2;
    while (tagEnd < len && isTagNameChar(input[tagEnd])) {
      tagEnd += 1;
    }
    if (tagEnd < len && !isTagSpace(input[tagEnd]) && input[tagEnd] !== "/" && input[tagEnd] !== ">") {
      parts.push("<");
      i = lt + 1;
      continue;
    }

    const tagLower = input.slice(lt + 1, tagEnd).toLowerCase();
    /** @type {Array<{ name: string, hasValue: boolean, value: string }>} */
    const keptAttrs = [];
    const seenAttrs = new Set();
    let p = tagEnd;
    let selfClosing = false;
    let closed = false;

    while (p < len) {
      let sawSlash = false;
      while (p < len && (isTagSpace(input[p]) || input[p] === "/")) {
        if (input[p] === "/") sawSlash = true;
        p += 1;
      }
      if (p >= len) break;
      if (input[p] === ">") {
        selfClosing = sawSlash;
        closed = true;
        p += 1;
        break;
      }

      const attrStart = p;
      while (
        p < len &&
        !isTagSpace(input[p]) &&
        input[p] !== "=" &&
        input[p] !== "/" &&
        input[p] !== ">"
      ) {
        p += 1;
      }
      const rawAttrName = input.slice(attrStart, p);

      let afterName = p;
      while (afterName < len && isTagSpace(input[afterName])) {
        afterName += 1;
      }

      let hasValue = false;
      let rawAttrVal = "";
      if (afterName < len && input[afterName] === "=") {
        hasValue = true;
        p = afterName + 1;
        while (p < len && isTagSpace(input[p])) {
          p += 1;
        }
        if (p < len && (input[p] === '"' || input[p] === "'")) {
          const quote = input[p];
          p += 1;
          const valStart = p;
          while (p < len && input[p] !== quote) {
            p += 1;
          }
          rawAttrVal = input.slice(valStart, p);
          if (p < len && input[p] === quote) {
            p += 1;
          }
        } else {
          const valStart = p;
          while (p < len && !isTagSpace(input[p]) && input[p] !== ">") {
            if (input[p] === "/") {
              if (p + 1 < len && input[p + 1] === ">") {
                break;
              }
              if (SLASH_ATTR_RE.test(input.slice(p, p + 64))) {
                break;
              }
            }
            p += 1;
          }
          rawAttrVal = input.slice(valStart, p);
        }
      } else {
        p = afterName;
      }

      if (!rawAttrName || /["'<]/.test(rawAttrName)) continue;
      const attrLower = rawAttrName.toLowerCase();
      if (attrLower.startsWith("on") || BLOCKED_HTML_ATTRS.has(attrLower)) {
        continue;
      }
      if (URL_HTML_ATTRS.has(attrLower) && !isSafeHtmlAttributeUrl(rawAttrVal)) {
        continue;
      }
      if (seenAttrs.has(attrLower)) {
        continue;
      }
      seenAttrs.add(attrLower);
      keptAttrs.push({ name: rawAttrName, hasValue, value: rawAttrVal });
    }

    if (!closed) {
      i = len;
      continue;
    }

    if (DANGEROUS_HTML_TAGS.has(tagLower)) {
      if (DANGEROUS_CONTAINER_TAGS.has(tagLower)) {
        const closeEnd = findClosingTagEnd(input, tagLower, p);
        i = closeEnd >= 0 ? closeEnd : p;
      } else {
        i = p;
      }
      continue;
    }

    const attrsStr = keptAttrs
      .map(a => (a.hasValue ? ` ${a.name}="${a.value.replace(/"/g, "&quot;")}"` : ` ${a.name}`))
      .join("");
    parts.push(`<${tagLower}${attrsStr}${selfClosing ? " /" : ""}>`);
    i = p;
  }

  return parts.join("");
}

/**
 * Normalize a static media path and block unsafe URL schemes.
 * @param {unknown} src
 * @returns {string | null}
 */
export function sanitizeMediaPath(src) {
  if (typeof src !== "string") return null;
  const cleaned = src.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned) return null;
  const compactScheme = cleaned.replace(/\s+/g, "").toLowerCase();
  if (
    compactScheme.startsWith("javascript:") ||
    compactScheme.startsWith("vbscript:") ||
    compactScheme.startsWith("data:")
  ) {
    return null;
  }
  return cleaned;
}

/**
 * Defensive pure-JS HTML sanitizer used outside Foundry or before rich enrichment.
 * Strips dangerous executable containers, comments, inline `on*` handlers, and unsafe URI attributes.
 * @param {unknown} html
 * @returns {string}
 */
export function sanitizeHtmlFallback(html) {
  if (typeof html !== "string" || !html) return "";
  let out = html;
  for (let pass = 0; pass < 32; pass += 1) {
    const next = sanitizeHtmlSinglePass(out);
    if (next === out) break;
    out = next;
  }
  return out.trim();
}

/**
 * Format source citation metadata (`system.source` / `flags`).
 * @param {Record<string, any>} docData
 * @returns {string | null}
 */
function formatSourceLabel(docData) {
  const src = docData.system?.source;
  if (typeof src === "string") {
    return nonEmptyString(src);
  }
  if (isRecord(src)) {
    const custom = nonEmptyString(src.custom);
    const book = nonEmptyString(src.book);
    const page = nonEmptyString(src.page != null ? String(src.page) : null);
    const base = custom ?? book;
    if (base) {
      return page ? `${base} p.${page}` : base;
    }
    if (page) return `p.${page}`;
  }
  const flagSource = nonEmptyString(docData.flags?.dnd5e?.sourceId) ?? nonEmptyString(docData._stats?.compendiumSource);
  return flagSource;
}

/**
 * @param {unknown} propValue
 * @returns {string[]}
 */
function extractStringList(propValue) {
  if (Array.isArray(propValue)) {
    return propValue.map(v => String(v ?? "").trim()).filter(Boolean);
  }
  if (propValue instanceof Set) {
    return [...propValue].map(v => String(v ?? "").trim()).filter(Boolean);
  }
  if (isRecord(propValue)) {
    return Object.entries(propValue)
      .filter(([, enabled]) => Boolean(enabled))
      .map(([key]) => key);
  }
  return [];
}

/**
 * @param {unknown} trait
 * @returns {string | null}
 */
function formatTraitSummary(trait) {
  if (!isRecord(trait)) return nonEmptyString(trait);
  const values = extractStringList(trait.value);
  const custom = nonEmptyString(trait.custom);
  const parts = [...values];
  if (custom) parts.push(custom);
  return parts.length ? parts.join(", ") : null;
}

/**
 * @param {unknown} activation
 * @returns {string | null}
 */
function formatActivation(activation) {
  if (!isRecord(activation)) return null;
  const type = nonEmptyString(activation.type);
  if (!type) return null;
  const val = finiteNumber(activation.value);
  const cond = nonEmptyString(activation.condition);
  const base = val != null && val !== 1 ? `${val} ${type}` : type;
  return cond ? `${base} (${cond})` : base;
}

/**
 * @param {unknown} range
 * @returns {string | null}
 */
function formatRange(range) {
  if (!isRecord(range)) return null;
  const special = nonEmptyString(range.special);
  const units = nonEmptyString(range.units);
  const val = nonEmptyString(range.value != null ? String(range.value) : null);
  const base = val && units ? `${val} ${units}` : units ?? val;
  if (base && special) return `${base} (${special})`;
  return base ?? special;
}

/**
 * @param {unknown} duration
 * @returns {string | null}
 */
function formatDuration(duration) {
  if (!isRecord(duration)) return null;
  const special = nonEmptyString(duration.special);
  const units = nonEmptyString(duration.units);
  const val = nonEmptyString(duration.value != null ? String(duration.value) : null);
  const conc = duration.concentration === true ? "Conc. " : "";
  const base = val && units ? `${val} ${units}` : units ?? val;
  if (base) return `${conc}${base}`;
  return special ? `${conc}${special}` : null;
}

/**
 * @param {unknown} crRaw
 * @returns {string | null}
 */
function formatChallengeRating(crRaw) {
  const cr = finiteNumber(crRaw);
  if (cr === null) return null;
  if (cr === 0.125) return "1/8";
  if (cr === 0.25) return "1/4";
  if (cr === 0.5) return "1/2";
  return String(cr);
}

/**
 * @param {Record<string, any>} docData
 * @returns {ColdPreviewItemSection}
 */
function buildItemSection(docData) {
  const sys = isRecord(docData.system) ? docData.system : {};
  const itemType = nonEmptyString(docData.type) ?? "item";
  const identifier = nonEmptyString(sys.identifier);
  const rarity = nonEmptyString(sys.rarity);

  let price = null;
  if (isRecord(sys.price) && finiteNumber(sys.price.value) !== null) {
    const denom = nonEmptyString(sys.price.denomination) ?? "gp";
    price = `${finiteNumber(sys.price.value)} ${denom}`;
  } else if (finiteNumber(sys.price) !== null) {
    price = `${finiteNumber(sys.price)} gp`;
  }

  let weight = null;
  if (isRecord(sys.weight) && finiteNumber(sys.weight.value) !== null) {
    const units = nonEmptyString(sys.weight.units) ?? "lb";
    weight = `${finiteNumber(sys.weight.value)} ${units}`;
  } else if (finiteNumber(sys.weight) !== null) {
    weight = `${finiteNumber(sys.weight)} lb`;
  }

  let attunement = null;
  if (typeof sys.attunement === "string") {
    attunement = nonEmptyString(sys.attunement);
  } else if (sys.attunement === 1) {
    attunement = "required";
  } else if (sys.attunement === 2) {
    attunement = "attuned";
  }

  const rawActivities = isRecord(sys.activities)
    ? Object.entries(sys.activities)
    : Array.isArray(sys.activities)
      ? sys.activities.map((a, idx) => [String(idx), a])
      : [];
  const activities = rawActivities
    .filter(([, act]) => isRecord(act))
    .map(([actId, act]) => ({
      name: nonEmptyString(act.name) ?? nonEmptyString(act.type) ?? actId,
      type: nonEmptyString(act.type) ?? "activity",
    }));

  const firstActivity = rawActivities.length > 0 && isRecord(rawActivities[0][1]) ? rawActivities[0][1] : null;
  const activation = formatActivation(sys.activation) ?? formatActivation(firstActivity?.activation);
  const range = formatRange(sys.range) ?? formatRange(firstActivity?.range);
  const duration = formatDuration(sys.duration) ?? formatDuration(firstActivity?.duration);

  const effects = Array.isArray(docData.effects)
    ? docData.effects
        .filter(isRecord)
        .map(eff => ({
          name: nonEmptyString(eff.name) ?? nonEmptyString(eff.label) ?? "Effect",
          disabled: Boolean(eff.disabled),
        }))
    : [];

  const advancementList = Array.isArray(sys.advancement)
    ? sys.advancement
    : isRecord(sys.advancement)
      ? Object.values(sys.advancement)
      : [];

  const descRaw =
    nonEmptyString(sys.description?.value) ??
    nonEmptyString(sys.description?.chat) ??
    nonEmptyString(sys.unidentified?.description) ??
    "";

  return {
    itemType,
    identifier,
    rarity,
    price,
    weight,
    attunement,
    spellLevel: itemType === "spell" ? finiteNumber(sys.level) : null,
    spellSchool: itemType === "spell" ? nonEmptyString(sys.school) : null,
    activation,
    range,
    duration,
    properties: extractStringList(sys.properties),
    descriptionHtml: sanitizeHtmlFallback(descRaw),
    activities,
    effects,
    advancementCount: advancementList.length,
  };
}

/**
 * @param {Record<string, any>} docData
 * @returns {ColdPreviewActorSection}
 */
function buildActorSection(docData) {
  const sys = isRecord(docData.system) ? docData.system : {};
  const details = isRecord(sys.details) ? sys.details : {};
  const attrs = isRecord(sys.attributes) ? sys.attributes : {};
  const traits = isRecord(sys.traits) ? sys.traits : {};

  const cr = formatChallengeRating(details.cr);
  const crNum = finiteNumber(details.cr);
  const xp = finiteNumber(details.xp?.value) ?? (crNum !== null ? CR_XP_TABLE.get(crNum) ?? null : null);

  let creatureType = null;
  if (isRecord(details.type)) {
    const custom = nonEmptyString(details.type.custom);
    const val = nonEmptyString(details.type.value);
    const subtype = nonEmptyString(details.type.subtype);
    if (custom) {
      creatureType = custom;
    } else if (val && subtype) {
      creatureType = `${val} (${subtype})`;
    } else {
      creatureType = val ?? subtype;
    }
  } else if (typeof details.type === "string") {
    creatureType = nonEmptyString(details.type);
  }

  let ac = null;
  if (isRecord(attrs.ac)) {
    const flat = finiteNumber(attrs.ac.flat ?? attrs.ac.value);
    const calc = nonEmptyString(attrs.ac.calc);
    const formula = nonEmptyString(attrs.ac.formula);
    if (flat !== null) {
      ac = calc && calc !== "flat" ? `${flat} (${calc})` : String(flat);
    } else if (formula) {
      ac = formula;
    }
  }

  const hp = {
    value: finiteNumber(attrs.hp?.value),
    max: finiteNumber(attrs.hp?.max),
    formula: nonEmptyString(attrs.hp?.formula),
  };

  let movement = null;
  if (isRecord(attrs.movement)) {
    const units = nonEmptyString(attrs.movement.units) ?? "ft";
    const parts = [];
    for (const mode of ["walk", "burrow", "climb", "fly", "swim"]) {
      const speed = finiteNumber(attrs.movement[mode]);
      if (speed !== null && speed > 0) {
        const hover = mode === "fly" && attrs.movement.hover ? " (hover)" : "";
        parts.push(mode === "walk" ? `${speed} ${units}` : `${mode} ${speed} ${units}${hover}`);
      }
    }
    if (parts.length) movement = parts.join(", ");
  }

  let senses = null;
  if (isRecord(attrs.senses)) {
    const units = nonEmptyString(attrs.senses.units) ?? "ft";
    const parts = [];
    for (const sense of ["blindsight", "darkvision", "tremorsense", "truesight"]) {
      const dist = finiteNumber(attrs.senses[sense]);
      if (dist !== null && dist > 0) {
        parts.push(`${sense} ${dist} ${units}`);
      }
    }
    const special = nonEmptyString(attrs.senses.special);
    if (special) parts.push(special);
    if (parts.length) senses = parts.join(", ");
  }

  const abilitiesMap = isRecord(sys.abilities) ? sys.abilities : {};
  /** @type {ColdPreviewActorAbility[]} */
  const abilities = ABILITY_ORDER.map(key => {
    const rawAb = isRecord(abilitiesMap[key]) ? abilitiesMap[key] : {};
    const value = finiteNumber(rawAb.value) ?? 10;
    const mod = Math.floor((value - 10) / 2);
    const save = finiteNumber(rawAb.save?.value ?? rawAb.save);
    return {
      key,
      labelKey: `COLDFISH.Preview.Ability.${key.toUpperCase()}`,
      value,
      mod,
      save,
    };
  });

  /** @type {{ actions: ColdPreviewActorEmbeddedItem[], spells: ColdPreviewActorEmbeddedItem[], features: ColdPreviewActorEmbeddedItem[], equipment: ColdPreviewActorEmbeddedItem[] }} */
  const embeddedItems = {
    actions: [],
    spells: [],
    features: [],
    equipment: [],
  };

  if (Array.isArray(docData.items)) {
    for (const item of docData.items) {
      if (!isRecord(item)) continue;
      const itemType = nonEmptyString(item.type) ?? "feat";
      const entry = {
        name: nonEmptyString(item.name) ?? "Item",
        type: itemType,
        img: sanitizeMediaPath(item.img),
      };
      if (itemType === "spell") {
        embeddedItems.spells.push(entry);
      } else if (itemType === "weapon") {
        embeddedItems.actions.push(entry);
      } else if (
        itemType === "equipment" ||
        itemType === "consumable" ||
        itemType === "tool" ||
        itemType === "loot" ||
        itemType === "container" ||
        itemType === "backpack"
      ) {
        embeddedItems.equipment.push(entry);
      } else if (itemType === "feat") {
        const actType = nonEmptyString(item.system?.activation?.type);
        const hasActivities = isRecord(item.system?.activities) && Object.keys(item.system.activities).length > 0;
        if ((actType && ACTIVE_ACTIVATION_TYPES.has(actType)) || hasActivities) {
          embeddedItems.actions.push(entry);
        } else {
          embeddedItems.features.push(entry);
        }
      } else {
        embeddedItems.features.push(entry);
      }
    }
  }

  return {
    actorType: nonEmptyString(docData.type) ?? "npc",
    cr,
    xp,
    size: nonEmptyString(traits.size),
    creatureType,
    alignment: nonEmptyString(details.alignment),
    ac,
    hp,
    movement,
    senses,
    languages: formatTraitSummary(traits.languages),
    resistances: formatTraitSummary(traits.dr),
    immunities: formatTraitSummary(traits.di),
    conditionImmunities: formatTraitSummary(traits.ci),
    tokenImg: sanitizeMediaPath(docData.prototypeToken?.texture?.src),
    abilities,
    embeddedItems,
    biographyHtml: sanitizeHtmlFallback(details.biography?.value ?? ""),
  };
}

/**
 * @param {Record<string, any>} docData
 * @returns {ColdPreviewJournalSection}
 */
function buildJournalSection(docData) {
  const rawPages = Array.isArray(docData.pages) ? docData.pages.filter(isRecord) : [];
  const sorted = [...rawPages].sort((a, b) => {
    const sa = finiteNumber(a.sort) ?? 0;
    const sb = finiteNumber(b.sort) ?? 0;
    if (sa !== sb) return sa - sb;
    return String(a._id ?? "").localeCompare(String(b._id ?? ""));
  });

  /** @type {ColdPreviewJournalPage[]} */
  const pages = sorted.map((page, idx) => {
    const rawText = nonEmptyString(page.text?.content) ?? nonEmptyString(page.text?.markdown) ?? "";
    const src = sanitizeMediaPath(page.src);
    const pageType = nonEmptyString(page.type) ?? "text";
    return {
      id: nonEmptyString(page._id) ?? `page-${idx}`,
      name: nonEmptyString(page.name) ?? `Page ${idx + 1}`,
      type: pageType,
      level: finiteNumber(page.title?.level) ?? 1,
      sort: finiteNumber(page.sort) ?? idx,
      textHtml: sanitizeHtmlFallback(rawText),
      imageSrc: pageType === "image" ? src : null,
      caption: nonEmptyString(page.image?.caption),
      src,
    };
  });

  return {
    pageCount: pages.length,
    pages,
  };
}

/**
 * @param {Record<string, any>} docData
 * @returns {ColdPreviewRollTableSection}
 */
function buildRollTableSection(docData) {
  const rawResults = Array.isArray(docData.results) ? docData.results.filter(isRecord) : [];
  const sorted = [...rawResults].sort((a, b) => {
    const aMin = finiteNumber(a.range?.[0]) ?? 0;
    const bMin = finiteNumber(b.range?.[0]) ?? 0;
    if (aMin !== bMin) return aMin - bMin;
    const aMax = finiteNumber(a.range?.[1]) ?? aMin;
    const bMax = finiteNumber(b.range?.[1]) ?? bMin;
    if (aMax !== bMax) return aMax - bMax;
    return String(a._id ?? "").localeCompare(String(b._id ?? ""));
  });

  /** @type {ColdPreviewRollTableResult[]} */
  const results = sorted.map((res, idx) => {
    const r0 = finiteNumber(res.range?.[0]) ?? idx + 1;
    const r1 = finiteNumber(res.range?.[1]) ?? r0;
    const rangeLabel = r0 === r1 ? `${r0}` : `${r0}-${r1}`;

    let documentUuid = nonEmptyString(res.documentUuid);
    if (!documentUuid) {
      const col = nonEmptyString(res.documentCollection);
      const docId = nonEmptyString(res.documentId);
      if (col && docId) {
        if (col.startsWith("Compendium.")) {
          documentUuid = `${col}.${docId}`;
        } else {
          documentUuid = col.includes(".") ? `Compendium.${col}.${docId}` : `${col}.${docId}`;
        }
      }
    }

    const text = nonEmptyString(res.name) ?? nonEmptyString(res.text) ?? "";
    const descriptionHtml = sanitizeHtmlFallback(nonEmptyString(res.description) ?? "");

    return {
      id: nonEmptyString(res._id) ?? `res-${idx}`,
      range: [r0, r1],
      rangeLabel,
      text,
      descriptionHtml,
      img: sanitizeMediaPath(res.img),
      documentUuid,
      type: nonEmptyString(res.type),
    };
  });

  return {
    formula: nonEmptyString(docData.formula),
    replacement: docData.replacement !== false,
    displayRoll: docData.displayRoll !== false,
    descriptionHtml: sanitizeHtmlFallback(nonEmptyString(docData.description) ?? ""),
    resultCount: results.length,
    results,
  };
}

/**
 * @param {Record<string, any>} docData
 * @returns {ColdPreviewSceneSection}
 */
function buildSceneSection(docData) {
  const gridObj = isRecord(docData.grid) ? docData.grid : null;
  const countOf = (/** @type {unknown} */ val) => (Array.isArray(val) ? val.length : 0);

  const notes = Array.isArray(docData.notes)
    ? docData.notes
        .filter(isRecord)
        .map(n => ({
          text: nonEmptyString(n.text) ?? nonEmptyString(n.label) ?? "",
          entryId: nonEmptyString(n.entryId),
        }))
        .filter(n => Boolean(n.text || n.entryId))
    : [];

  return {
    width: finiteNumber(docData.width),
    height: finiteNumber(docData.height),
    gridSize: finiteNumber(gridObj ? gridObj.size : docData.grid),
    gridDistance: finiteNumber(gridObj?.distance ?? docData.gridDistance),
    gridUnits: nonEmptyString(gridObj?.units ?? docData.gridUnits),
    darkness: finiteNumber(docData.environment?.darknessLevel ?? docData.darkness) ?? 0,
    tokenVision: Boolean(docData.tokenVision),
    thumb: sanitizeMediaPath(docData.thumb),
    backgroundSrc: sanitizeMediaPath(docData.background?.src ?? docData.img),
    foregroundSrc: sanitizeMediaPath(docData.foreground),
    counts: {
      walls: countOf(docData.walls),
      lights: countOf(docData.lights),
      tokens: countOf(docData.tokens),
      notes: countOf(docData.notes),
      sounds: countOf(docData.sounds),
      tiles: countOf(docData.tiles),
      drawings: countOf(docData.drawings),
      regions: countOf(docData.regions),
    },
    notes,
  };
}

/**
 * @param {Record<string, any>} docData
 * @returns {ColdPreviewGenericSection}
 */
function buildGenericSection(docData) {
  /** @type {Array<{ label: string, value: string }>} */
  const summaryEntries = [];
  if (nonEmptyString(docData.type)) {
    summaryEntries.push({ label: "type", value: String(docData.type) });
  }
  if (Array.isArray(docData.sounds)) {
    summaryEntries.push({ label: "sounds", value: String(docData.sounds.length) });
  }
  if (Array.isArray(docData.cards)) {
    summaryEntries.push({ label: "cards", value: String(docData.cards.length) });
  }
  if (nonEmptyString(docData.command)) {
    summaryEntries.push({ label: "command", value: String(docData.command).slice(0, 240) });
  }
  const descRaw = nonEmptyString(docData.description) ?? nonEmptyString(docData.system?.description?.value) ?? "";
  return {
    summaryEntries,
    descriptionHtml: sanitizeHtmlFallback(descRaw),
  };
}

/**
 * Build a compact, self-contained read-only preview view model from a raw cold document and catalog entry.
 * Never mutates inputs and retains zero references to `docData`.
 * @param {Record<string, any>} docData
 * @param {ColdIndexEntry} indexEntry
 * @param {{
 *   snapshotId: string,
 *   packLabel?: string | null,
 *   lookupEntry?: (uuid: string) => ColdIndexEntry | null | undefined,
 * }} options
 * @returns {ColdPreviewModel}
 */
export function buildColdPreviewModel(docData, indexEntry, options) {
  const safeDoc = isRecord(docData) ? docData : {};
  const snapshotId = options.snapshotId;
  const packLabel = nonEmptyString(options.packLabel) ?? indexEntry.collection;
  const documentType = indexEntry.documentType;
  const name = nonEmptyString(safeDoc.name) ?? indexEntry.name ?? indexEntry.id;
  const originalName =
    nonEmptyString(safeDoc.flags?.babele?.originalName) ??
    nonEmptyString(indexEntry.originalName);
  const subtype = nonEmptyString(safeDoc.type);
  const sourceLabel = formatSourceLabel(safeDoc);

  /** @type {ColdPreviewBadge[]} */
  const badges = [
    { labelKey: "COLDFISH.Preview.Badge.DocType", value: documentType },
    { labelKey: "COLDFISH.Preview.Badge.Pack", value: packLabel },
  ];
  if (subtype) {
    badges.push({ labelKey: "COLDFISH.Preview.Badge.Subtype", value: subtype });
  }

  /** @type {ColdPreviewDepRef[]} */
  const deps = indexEntry.deps.map(depUuid => {
    const resolved = options.lookupEntry ? options.lookupEntry(depUuid) : null;
    return {
      uuid: depUuid,
      name: resolved?.name ?? depUuid.split(".").pop() ?? depUuid,
      documentType: resolved?.documentType ?? parseCompendiumUuid(depUuid)?.docType ?? "Document",
    };
  });

  /** @type {ColdPreviewKind} */
  let kind = "Generic";
  /** @type {string | null} */
  let img = sanitizeMediaPath(safeDoc.img ?? indexEntry.img);
  /** @type {string | null} */
  let heroImg = img;

  /** @type {Partial<Pick<ColdPreviewModel, "item" | "actor" | "journal" | "rollTable" | "scene" | "generic">>} */
  const sections = {};

  if (documentType === "Item") {
    kind = "Item";
    const item = buildItemSection(safeDoc);
    sections.item = item;
    if (item.rarity) {
      badges.push({ labelKey: "COLDFISH.Preview.Badge.Rarity", value: item.rarity });
    }
    if (item.spellLevel !== null) {
      badges.push({ labelKey: "COLDFISH.Preview.Badge.SpellLevel", value: String(item.spellLevel) });
    }
  } else if (documentType === "Actor") {
    kind = "Actor";
    const actor = buildActorSection(safeDoc);
    sections.actor = actor;
    if (actor.cr !== null) {
      badges.push({ labelKey: "COLDFISH.Preview.Badge.CR", value: actor.cr });
    }
    if (actor.size) {
      badges.push({ labelKey: "COLDFISH.Preview.Badge.Size", value: actor.size });
    }
    if (!img && actor.tokenImg) {
      img = actor.tokenImg;
      heroImg = actor.tokenImg;
    }
  } else if (documentType === "JournalEntry") {
    kind = "JournalEntry";
    const journal = buildJournalSection(safeDoc);
    sections.journal = journal;
    badges.push({ labelKey: "COLDFISH.Preview.Badge.Pages", value: String(journal.pageCount) });
    if (!heroImg) {
      const firstImgPage = journal.pages.find(p => Boolean(p.imageSrc));
      if (firstImgPage) {
        heroImg = firstImgPage.imageSrc;
      }
    }
  } else if (documentType === "RollTable") {
    kind = "RollTable";
    const rollTable = buildRollTableSection(safeDoc);
    sections.rollTable = rollTable;
    if (rollTable.formula) {
      badges.push({ labelKey: "COLDFISH.Preview.Badge.Formula", value: rollTable.formula });
    }
    badges.push({ labelKey: "COLDFISH.Preview.Badge.Results", value: String(rollTable.resultCount) });
  } else if (documentType === "Scene") {
    kind = "Scene";
    const scene = buildSceneSection(safeDoc);
    sections.scene = scene;
    img = scene.thumb ?? scene.backgroundSrc ?? img;
    heroImg = scene.backgroundSrc ?? scene.thumb ?? heroImg;
    if (scene.width !== null && scene.height !== null) {
      badges.push({ labelKey: "COLDFISH.Preview.Badge.Dimensions", value: `${scene.width}x${scene.height}` });
    }
    if (scene.gridSize !== null) {
      badges.push({ labelKey: "COLDFISH.Preview.Badge.Grid", value: `${scene.gridSize}px` });
    }
  } else {
    kind = "Generic";
    sections.generic = buildGenericSection(safeDoc);
  }

  return {
    uuid: indexEntry.uuid,
    collection: indexEntry.collection,
    moduleId: indexEntry.moduleId,
    packLabel,
    documentType,
    snapshotId,
    name,
    originalName,
    subtype,
    img,
    heroImg,
    sourceLabel,
    badges,
    deps,
    kind,
    ...sections,
  };
}
