// @ts-check

import { evaluateModuleAdmission, isProvenanceFieldPath } from "./admission.mjs";
import { parseCompendiumUuid } from "./closure.mjs";

/**
 * @typedef {import('../../../types/admission.d.ts').InboundRefEntry} InboundRefEntry
 * @typedef {import('../../../types/admission.d.ts').ScriptClassification} ScriptClassification
 * @typedef {import('../../../types/vault.d.ts').ModuleAuditRecord} ModuleAuditRecord
 * @typedef {import('../../../types/vault.d.ts').VaultAuditReport} VaultAuditReport
 */

export const COMPENDIUM_RE = /Compendium\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*/g;
export const RELATIVE_IMPORT_RE =
  /(?:import\s+(?:[^'"]*?\bfrom\s+)?|export\s+(?:\*(?:\s+as\s+[a-zA-Z0-9_$]+)?|\{[^}'"]*\})\s*from\s+|import\s*\(\s*)["'](\.\.?\/[^"']+\.(?:m?js))["']/g;

export const CORE_OR_AUTOMATION_IDS = new Set([
  "chris-premades",
  "gambits-premades",
  "midi-item-showcase-community",
  "ActiveAuras",
  "boss-loot-assets-premium",
  "dnd5e-animations",
  "jb2a_patreon",
  "tokenmagic",
  "auraeffects",
  "midi-qol",
  "monks-active-tiles",
  "multi-token-edit",
  "perceptive",
  "plutonium-cn",
  "psfx",
  "rest-recovery",
  "splash",
  "autoanimations",
  "automated-conditions-5e",
  "blfx-assets-pack01",
  "boss-splash",
  "canvas3dtokencompendium",
  "dae",
  "dfreds-convenient-effects",
  "dfreds-effects-panel",
  "dice-so-nice",
  "lib-wrapper",
  "socketlib",
  "babele",
  "babele-bilingual-name-guard",
  "quick-insert",
  "slow-insert",
  "truesight",
  "cpr-zh-aliases",
  "gps-zh-aliases",
  "misc-zh-aliases",
  "sequencer",
  "times-up",
  "monks-tokenbar",
  "monks-little-details",
  "monks-scene-navigation",
  "monks-player-settings",
  "item-piles",
  "tidy5e-sheet",
  "bg3-hud-core",
  "bg3-hud-dnd5e",
  "token-action-hud-core",
  "token-action-hud-dnd5e",
  "df-architect",
  "stairways",
  "tile-scroll",
  "z-scatter",
  "mob-attack-tool",
  "region-attacher",
  "salvage-yard",
  "seasons-and-stars",
  "seasons-and-stars-calendar-builder",
  "seasons-and-stars-fantasy",
  "512-map-library",
  "local-asset-library",
  "moulinette",
  "512-zh-fix",
  "plutonium-addon-automation",
  "plutonium-cn-copy-compat",
  "dnd-simplified-chinese-babele-patch",
  "5e_chn",
  "512-library",
  "dnd5e_classpack",
  "dnd5e-collection-2024",
  "aaatransfer",
  "local-native-classes",
  "mm2025-zh-complete",
  "cold-fish",
  "neptunium",
]);

export const RUNTIME_SCRIPT_PATTERNS = [
  /libWrapper\.register\s*\(/,
  /CONFIG\.DND5E\.(?:tools|weaponIds|armorIds|armorClasses|featureTypes|consumableTypes|spellcasting|itemProperties|rules|advancementTypes)\b/,
  /CONFIG\.TextEditor\.enrichers\b/,
  /CONFIG\.(?:MCDM|TOIT|METAMORPHIC)\b/,
  /\bdataModels\b/,
  /\bprepareDerivedData\b|\bonUpdateActivities\b/,
  /game\.modules\.get\([^)]*\)\.api\s*=/,
  /Hooks\.on\w*\(\s*["']render(?:Actor|Item|Character|NPC)Sheet/i,
];

/**
 * Determine module architectural role in the workspace.
 * @param {string} modId
 * @returns {"core-or-automation" | "official-book" | "third-party"}
 */
export function classifyModuleRole(modId) {
  if (CORE_OR_AUTOMATION_IDS.has(modId)) {
    return "core-or-automation";
  }
  if (modId.startsWith("dnd-")) {
    return "official-book";
  }
  return "third-party";
}

/**
 * Extract flattened custom `documentTypes` declared by a module manifest (`["Item.boon", ...]`).
 * Supports raw manifest objects (`{ Item: { boon: {} } }`), arrays (`{ Item: ["boon"] }`), and `Set`s.
 * @param {Record<string, any> | null | undefined} manifest
 * @returns {string[]}
 */
export function extractCustomDocumentTypes(manifest) {
  const dt = manifest?.documentTypes;
  if (!dt || typeof dt !== "object" || Array.isArray(dt)) return [];
  /** @type {Set<string>} */
  const out = new Set();
  for (const [docName, subTypes] of Object.entries(dt)) {
    if (!subTypes || typeof subTypes !== "object") continue;
    if (Array.isArray(subTypes) || subTypes instanceof Set) {
      for (const subType of subTypes) {
        if (typeof subType === "string" && subType.trim()) {
          out.add(`${docName}.${subType.trim()}`);
        }
      }
    } else {
      for (const subType of Object.keys(subTypes)) {
        if (subType.trim()) {
          out.add(`${docName}.${subType.trim()}`);
        }
      }
    }
  }
  return [...out].sort();
}

/**
 * Resolve a module-relative POSIX script path safely, returning `null` if traversal escapes module root.
 * @param {string} baseRelPath
 * @param {string} importRelPath
 * @returns {string | null}
 */
export function resolveModuleRelativePath(baseRelPath, importRelPath) {
  const cleanImport = String(importRelPath ?? "").trim().replace(/\\/g, "/");
  if (!cleanImport || cleanImport.startsWith("/")) return null;

  const cleanBase = String(baseRelPath ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  const baseDirParts = cleanBase.includes("/")
    ? cleanBase.split("/").slice(0, -1).filter(Boolean)
    : [];
  const stack = [...baseDirParts];

  for (const seg of cleanImport.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) {
        return null;
      }
      stack.pop();
      continue;
    }
    stack.push(seg);
  }

  return stack.length > 0 ? stack.join("/") : null;
}

/**
 * Read entry scripts and up to 2 relative import hops to classify script impact.
 * @param {{
 *   scriptPaths: readonly string[],
 *   customDocumentTypes: readonly string[],
 *   readScriptText: (relPath: string) => Promise<string | null>,
 * }} params
 * @returns {Promise<ScriptClassification>}
 */
export async function classifyScriptsWithReader({
  scriptPaths,
  customDocumentTypes,
  readScriptText,
}) {
  if (customDocumentTypes.length > 0) {
    return "runtime";
  }
  if (!scriptPaths.length) {
    return "none";
  }

  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {Array<{ relPath: string, depth: number }>} */
  const queue = [];

  for (const rawRel of scriptPaths) {
    const resolved = resolveModuleRelativePath("", rawRel);
    if (resolved) {
      queue.push({ relPath: resolved, depth: 0 });
    }
  }

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { relPath, depth } = item;
    if (visited.has(relPath)) continue;
    visited.add(relPath);

    let text;
    try {
      text = await readScriptText(relPath);
    } catch {
      continue;
    }
    if (typeof text !== "string") continue;

    for (const pattern of RUNTIME_SCRIPT_PATTERNS) {
      if (pattern.test(text)) {
        return "runtime";
      }
    }

    if (depth < 2) {
      for (const match of text.matchAll(RELATIVE_IMPORT_RE)) {
        const nextRel = resolveModuleRelativePath(relPath, match[1]);
        if (nextRel && !visited.has(nextRel)) {
          queue.push({ relPath: nextRel, depth: depth + 1 });
        }
      }
    }
  }

  return "lightweight-glue";
}

/**
 * Walk a parsed JSON value yielding `(fieldPath, text)` for strings containing `Compendium.`.
 * @param {unknown} obj
 * @param {string} [fieldPath]
 * @returns {Generator<{ fieldPath: string, text: string }>}
 */
export function* walkCompendiumStrings(obj, fieldPath = "") {
  if (typeof obj === "string") {
    if (obj.includes("Compendium.")) {
      yield { fieldPath, text: obj };
    }
    return;
  }
  if (Array.isArray(obj)) {
    const next = fieldPath ? `${fieldPath}[]` : "[]";
    for (const item of obj) {
      yield* walkCompendiumStrings(item, next);
    }
    return;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const next = fieldPath ? `${fieldPath}.${k}` : k;
      yield* walkCompendiumStrings(v, next);
    }
  }
}

/**
 * Scan one serialized document for modern `Compendium.` UUIDs and legacy V12 RollTable links.
 * @param {Record<string, any>} doc
 * @param {{
 *   sourceModuleOrWorld: string,
 *   sourceDocKey: string,
 *   settingKey?: string | null,
 *   selfModuleId?: string | null,
 *   packName?: string | null,
 *   primaryId?: string | null,
 *   recordInbound?: boolean,
 *   isSplitTableResult?: boolean,
 *   onInbound?: (targetMod: string, ref: InboundRefEntry) => void,
 *   onIntra?: (docAddr: string) => void,
 * }} options
 */
export function scanDocumentCompendiumRefs(doc, options) {
  const {
    sourceModuleOrWorld,
    sourceDocKey,
    settingKey = null,
    selfModuleId = null,
    packName = null,
    primaryId = null,
    recordInbound = true,
    isSplitTableResult = false,
    onInbound,
    onIntra,
  } = options;

  /**
   * @param {string} targetMod
   * @param {string} fieldPath
   * @param {string} targetUuid
   */
  const recordTargetRef = (targetMod, fieldPath, targetUuid) => {
    if (!targetMod) return;
    if (selfModuleId && targetMod === selfModuleId) {
      if (!isProvenanceFieldPath(fieldPath)) {
        onIntra?.(`${packName ?? ""}:${primaryId ?? ""}`);
      }
      return;
    }
    if (recordInbound) {
      onInbound?.(targetMod, {
        sourceModuleOrWorld,
        sourceDocKey,
        fieldPath,
        targetUuid,
        ...(settingKey ? { settingKey } : {}),
      });
    }
  };

  for (const { fieldPath, text } of walkCompendiumStrings(doc)) {
    for (const match of text.matchAll(COMPENDIUM_RE)) {
      const parsed = parseCompendiumUuid(match[0]);
      const targetMod = parsed?.moduleId ?? match[0].split(".")[1];
      recordTargetRef(targetMod, fieldPath, match[0]);
    }
  }

  /**
   * @param {unknown} res
   * @param {string} fieldPath
   */
  const inspectLegacyTableResult = (res, fieldPath) => {
    if (!res || typeof res !== "object" || Array.isArray(res)) return;
    const resultObj = /** @type {Record<string, any>} */ (res);
    if (typeof resultObj.documentUuid === "string" && resultObj.documentUuid.includes("Compendium.")) {
      return;
    }
    const col = typeof resultObj.documentCollection === "string" ? resultObj.documentCollection.trim() : "";
    const docId = typeof resultObj.documentId === "string" ? resultObj.documentId.trim() : "";
    if (!col || !docId || !col.includes(".") || col.startsWith("Compendium.")) {
      return;
    }
    const targetUuid = `Compendium.${col}.${docId}`;
    const parsed = parseCompendiumUuid(targetUuid);
    const targetMod = parsed?.moduleId ?? col.split(".")[0];
    recordTargetRef(targetMod, fieldPath, targetUuid);
  };

  if (isSplitTableResult) {
    inspectLegacyTableResult(doc, "documentCollection");
  } else if (Array.isArray(doc?.results)) {
    for (const res of doc.results) {
      inspectLegacyTableResult(res, "results[].documentCollection");
    }
  }
}

/**
 * Evaluate module admission across discovered modules and produce a deterministic `VaultAuditReport`.
 * @param {{
 *   worldId: string,
 *   modules: Iterable<{
 *     moduleId: string,
 *     dirName: string,
 *     title: string,
 *     version: string | null,
 *     role: "core-or-automation" | "official-book" | "third-party",
 *     enabledInWorld: boolean,
 *     packCount: number,
 *     primaryDocs: number,
 *     packsDirBytes: number,
 *     docsWithIntraLiveRefs: number,
 *     intraLiveRefCount: number,
 *     scriptClassification: ScriptClassification,
 *     scriptPaths: string[],
 *     styles: string[],
 *     customDocumentTypes: string[],
 *     requires: string[],
 *     requiredByEnabled: string[],
 *   }>,
 *   inboundByTarget: ReadonlyMap<string, InboundRefEntry[]>,
 * }} params
 * @returns {VaultAuditReport}
 */
export function buildVaultAuditReport({ worldId, modules, inboundByTarget }) {
  /** @type {ModuleAuditRecord[]} */
  const records = [];
  let totalInstalledModules = 0;
  let totalEnabledModules = 0;
  let thirdPartyModules = 0;
  let tier1Modules = 0;
  let tier1Packs = 0;
  let tier2Modules = 0;
  let tier2Packs = 0;
  let blockedThirdPartyModules = 0;
  let blockedThirdPartyPacks = 0;

  for (const mod of modules) {
    totalInstalledModules += 1;
    if (mod.enabledInWorld) totalEnabledModules += 1;
    if (mod.packCount === 0) continue;

    const decision = evaluateModuleAdmission({
      moduleId: mod.moduleId,
      packCount: mod.packCount,
      scriptClassification: mod.scriptClassification,
      scriptPaths: mod.scriptPaths,
      styles: mod.styles,
      customDocumentTypes: mod.customDocumentTypes,
      requires: mod.requires,
      requiredByEnabled: mod.requiredByEnabled,
      inboundRefs: inboundByTarget.get(mod.moduleId) ?? [],
    });

    if (mod.role === "third-party") {
      thirdPartyModules += 1;
      if (decision.tier === "tier1") {
        tier1Modules += 1;
        tier1Packs += mod.packCount;
      } else if (decision.tier === "tier2") {
        tier2Modules += 1;
        tier2Packs += mod.packCount;
      } else {
        blockedThirdPartyModules += 1;
        blockedThirdPartyPacks += mod.packCount;
      }
    }

    records.push({
      moduleId: mod.moduleId,
      dirName: mod.dirName,
      title: mod.title,
      version: mod.version,
      role: mod.role,
      enabledInWorld: mod.enabledInWorld,
      packCount: mod.packCount,
      primaryDocs: mod.primaryDocs,
      packsDirBytes: mod.packsDirBytes,
      docsWithIntraLiveRefs: mod.docsWithIntraLiveRefs,
      intraLiveRefCount: mod.intraLiveRefCount,
      decision,
    });
  }

  records.sort((a, b) => a.moduleId.localeCompare(b.moduleId));

  return {
    schemaVersion: 1,
    worldId,
    summary: {
      worldId,
      totalInstalledModules,
      totalEnabledModules,
      totalPackModules: records.length,
      thirdPartyModules,
      tier1Modules,
      tier1Packs,
      tier2Modules,
      tier2Packs,
      blockedThirdPartyModules,
      blockedThirdPartyPacks,
    },
    modules: records,
  };
}
