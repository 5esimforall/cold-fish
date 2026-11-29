// @ts-check

import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { evaluateModuleAdmission, isProvenanceFieldPath } from "../../module/scripts/domain/admission.mjs";
import { parseCompendiumUuid } from "../../module/scripts/domain/closure.mjs";
import { readLevelDb } from "./leveldb-reader.mjs";

/**
 * @typedef {import('../../types/admission.d.ts').InboundRefEntry} InboundRefEntry
 * @typedef {import('../../types/admission.d.ts').ScriptClassification} ScriptClassification
 * @typedef {import('../../types/vault.d.ts').ModuleAuditRecord} ModuleAuditRecord
 * @typedef {import('../../types/vault.d.ts').VaultAuditReport} VaultAuditReport
 */

const COMPENDIUM_RE = /Compendium\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*/g;
const RELATIVE_IMPORT_RE =
  /(?:import\s+(?:[^'"]*?\bfrom\s+)?|export\s+(?:\*(?:\s+as\s+[a-zA-Z0-9_$]+)?|\{[^}'"]*\})\s*from\s+|import\s*\(\s*)["'](\.\.?\/[^"']+\.(?:m?js))["']/g;

const CORE_OR_AUTOMATION_IDS = new Set([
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

const RUNTIME_SCRIPT_PATTERNS = [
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
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function pathIsDir(targetPath) {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {string} filePath
 * @returns {Promise<any>}
 */
async function readJsonBom(filePath) {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw.replace(/^\uFEFF/, ""));
}

/**
 * Recursively compute size in bytes of regular files inside `dirPath`.
 * @param {string} dirPath
 * @returns {Promise<number>}
 */
async function dirSizeBytes(dirPath) {
  if (!(await pathIsDir(dirPath))) return 0;
  let total = 0;
  for (const entry of await readdir(dirPath, { withFileTypes: true })) {
    const fp = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await dirSizeBytes(fp);
    } else if (entry.isFile()) {
      total += (await stat(fp)).size;
    }
  }
  return total;
}

/**
 * Extract flattened custom `documentTypes` declared by a module manifest (`["Item.boon", ...]`).
 * @param {Record<string, any>} manifest
 * @returns {string[]}
 */
export function extractCustomDocumentTypes(manifest) {
  const dt = manifest?.documentTypes;
  if (!dt || typeof dt !== "object" || Array.isArray(dt)) return [];
  /** @type {string[]} */
  const out = [];
  for (const [docName, subTypes] of Object.entries(dt)) {
    if (!subTypes || typeof subTypes !== "object") continue;
    for (const subType of Object.keys(subTypes)) {
      out.push(`${docName}.${subType}`);
    }
  }
  return out.sort();
}

/**
 * Read entry scripts and up to 2 relative import hops to classify script impact.
 * @param {string} moduleDir
 * @param {readonly string[]} scriptPaths
 * @param {readonly string[]} customDocumentTypes
 * @returns {Promise<ScriptClassification>}
 */
export async function classifyModuleScripts(moduleDir, scriptPaths, customDocumentTypes) {
  if (customDocumentTypes.length > 0) {
    return "runtime";
  }
  if (!scriptPaths.length) {
    return "none";
  }

  const visited = new Set();
  /** @type {Array<{ filePath: string, depth: number }>} */
  const queue = scriptPaths.map(rel => ({ filePath: resolve(moduleDir, rel), depth: 0 }));
  const moduleRoot = resolve(moduleDir);
  // Derive platform path separator via join() since types/node-builtins.d.ts omits path.sep.
  const pathSep = join("a", "b").slice(1, 2);
  const modulePrefix = moduleRoot.endsWith(pathSep) ? moduleRoot : moduleRoot + pathSep;

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { filePath, depth } = item;
    if (visited.has(filePath) || (filePath !== moduleRoot && !filePath.startsWith(modulePrefix))) continue;
    visited.add(filePath);

    let text;
    try {
      text = await readFile(filePath, "utf8");
    } catch {
      continue;
    }

    for (const pattern of RUNTIME_SCRIPT_PATTERNS) {
      if (pattern.test(text)) {
        return "runtime";
      }
    }

    if (depth < 2) {
      for (const match of text.matchAll(RELATIVE_IMPORT_RE)) {
        const nextFile = resolve(dirname(filePath), match[1]);
        if (!visited.has(nextFile)) {
          queue.push({ filePath: nextFile, depth: depth + 1 });
        }
      }
    }
  }

  return "lightweight-glue";
}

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
 * Walk a parsed JSON value yielding `(fieldPath, text)` for strings containing `Compendium.`.
 * @param {unknown} obj
 * @param {string} [fieldPath]
 * @returns {Generator<{ fieldPath: string, text: string }>}
 */
function* walkCompendiumStrings(obj, fieldPath = "") {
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
 * Extract primary document ID from a LevelDB key (`!actors.items!A.B` -> `A`).
 * @param {string} key
 * @returns {{ primaryId: string, isPrimary: boolean } | null}
 */
function parseDbKeyMeta(key) {
  if (!key.startsWith("!") || key.startsWith("!folders!")) return null;
  const second = key.indexOf("!", 1);
  if (second === -1) return null;
  const scope = key.slice(1, second);
  const idPart = key.slice(second + 1);
  const dotIdx = idPart.indexOf(".");
  return {
    primaryId: dotIdx === -1 ? idPart : idPart.slice(0, dotIdx),
    isPrimary: !scope.includes("."),
  };
}

/**
 * Scan all pack-bearing modules and world/system databases under `dataRoot` to produce
 * an offline admission report for Cold Fish.
 * @param {{ dataRoot: string, worldId: string }} options
 * @returns {Promise<VaultAuditReport>}
 */
export async function auditFoundryData({ dataRoot, worldId }) {
  const modulesDir = join(dataRoot, "modules");
  const systemsDir = join(dataRoot, "systems");
  const worldDir = join(dataRoot, "worlds", worldId);

  // 1. Read world module configuration
  const settingsRaw = await readLevelDb(join(worldDir, "data", "settings"));
  /** @type {Record<string, boolean>} */
  let moduleConfig = {};
  for (const buf of settingsRaw.values()) {
    const doc = JSON.parse(buf.toString("utf8"));
    if (doc.key === "core.moduleConfiguration") {
      moduleConfig = typeof doc.value === "string" ? JSON.parse(doc.value) : (doc.value ?? {});
      break;
    }
  }

  // 2. Discover installed modules
  /** @type {Map<string, any>} */
  const modules = new Map();
  for (const entry of (await readdir(modulesDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const mdir = join(modulesDir, entry.name);
    const mjsonPath = join(mdir, "module.json");
    let manifest;
    try {
      manifest = await readJsonBom(mjsonPath);
    } catch {
      continue;
    }
    if (typeof manifest?.id !== "string" || !manifest.id) continue;

    const modId = manifest.id;
    const packs = Array.isArray(manifest.packs) ? manifest.packs : [];
    const scriptPaths = [
      ...(Array.isArray(manifest.scripts) ? manifest.scripts : []),
      ...(Array.isArray(manifest.esmodules) ? manifest.esmodules : []),
    ].filter(s => typeof s === "string");
    /** @type {any[]} */
    const rawStyles = Array.isArray(manifest.styles) ? manifest.styles : [];
    const styles = rawStyles
      .map(s => (typeof s === "string" ? s : typeof s?.src === "string" ? s.src : null))
      .filter(Boolean);
    const rels = manifest.relationships ?? {};
    /** @type {any[]} */
    const rawRequires = Array.isArray(rels.requires) ? rels.requires : [];
    const requires = rawRequires
      .map(r => (typeof r?.id === "string" ? r.id : null))
      .filter(Boolean);
    const customDocumentTypes = extractCustomDocumentTypes(manifest);
    const enabledInWorld = Boolean(moduleConfig[modId]);

    modules.set(modId, {
      moduleId: modId,
      dirName: entry.name,
      moduleDir: mdir,
      title: typeof manifest.title === "string" ? manifest.title : modId,
      version: typeof manifest.version === "string" ? manifest.version : null,
      role: classifyModuleRole(modId),
      enabledInWorld,
      packs,
      packCount: packs.length,
      scriptPaths,
      styles,
      requires,
      customDocumentTypes,
      requiredByEnabled: /** @type {string[]} */ ([]),
      scriptClassification: /** @type {ScriptClassification} */ ("none"),
      packsDirBytes: 0,
      primaryDocs: 0,
      docsWithIntraLiveRefs: 0,
      intraLiveRefCount: 0,
    });
  }

  for (const mod of modules.values()) {
    if (!mod.enabledInWorld) continue;
    for (const reqId of mod.requires) {
      const target = modules.get(reqId);
      if (target) {
        target.requiredByEnabled.push(mod.moduleId);
      }
    }
  }

  // Classify scripts and compute pack bytes for pack-bearing modules
  for (const mod of modules.values()) {
    if (mod.packCount === 0) continue;
    mod.scriptClassification = await classifyModuleScripts(
      mod.moduleDir,
      mod.scriptPaths,
      mod.customDocumentTypes,
    );
    mod.packsDirBytes = await dirSizeBytes(join(mod.moduleDir, "packs"));
  }

  // 3. Scan world data, system packs, and module packs for inbound & intra-module refs
  /** @type {Map<string, InboundRefEntry[]>} */
  const inboundByTarget = new Map();

  /**
   * @param {string} targetMod
   * @param {InboundRefEntry} ref
   */
  function pushInbound(targetMod, ref) {
    let list = inboundByTarget.get(targetMod);
    if (!list) {
      list = [];
      inboundByTarget.set(targetMod, list);
    }
    list.push(ref);
  }

  /**
   * @param {string} dbDir
   * @param {string} sourceModuleOrWorld
   * @param {{ selfModuleId?: string, packName?: string, recordInbound?: boolean }} opts
   */
  async function scanDbDir(dbDir, sourceModuleOrWorld, { selfModuleId, packName, recordInbound = true } = {}) {
    if (!(await pathIsDir(dbDir))) return { primaryDocs: 0, intraDocIds: new Set(), intraLiveCount: 0 };
    const raw = await readLevelDb(dbDir);
    let primaryDocs = 0;
    /** @type {Set<string>} */
    const intraDocIds = new Set();
    let intraLiveCount = 0;

    for (const [key, valBuf] of raw.entries()) {
      const meta = parseDbKeyMeta(key);
      if (!meta) continue;
      if (meta.isPrimary) primaryDocs += 1;

      const doc = JSON.parse(valBuf.toString("utf8"));
      const settingKey = sourceModuleOrWorld.endsWith("/settings") && typeof doc.key === "string"
        ? doc.key
        : null;

      /**
       * @param {string} targetMod
       * @param {string} fieldPath
       * @param {string} targetUuid
       */
      const recordTargetRef = (targetMod, fieldPath, targetUuid) => {
        if (!targetMod) return;
        if (selfModuleId && targetMod === selfModuleId) {
          if (!isProvenanceFieldPath(fieldPath)) {
            intraDocIds.add(`${packName ?? ""}:${meta.primaryId}`);
            intraLiveCount += 1;
          }
          return;
        }
        if (recordInbound) {
          pushInbound(targetMod, {
            sourceModuleOrWorld,
            sourceDocKey: key,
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
       * Inspect a RollTable result object for legacy V12 `documentCollection` + `documentId` links.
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

      if (key.startsWith("!tables.results!")) {
        inspectLegacyTableResult(doc, "documentCollection");
      } else if (Array.isArray(doc.results)) {
        for (const res of doc.results) {
          inspectLegacyTableResult(res, "results[].documentCollection");
        }
      }
    }

    return { primaryDocs, intraDocIds, intraLiveCount };
  }

  // World data/*
  const worldDataDir = join(worldDir, "data");
  if (await pathIsDir(worldDataDir)) {
    for (const sub of (await readdir(worldDataDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!sub.isDirectory()) continue;
      await scanDbDir(join(worldDataDir, sub.name), `world:${worldId}/${sub.name}`);
    }
  }

  // World packs/*
  const worldManifest = await readJsonBom(join(worldDir, "world.json"));
  for (const wp of worldManifest.packs ?? []) {
    if (typeof wp?.path === "string") {
      await scanDbDir(join(worldDir, wp.path), `world:${worldId}/pack/${wp.name ?? wp.path}`);
    }
  }

  // System packs (dnd5e)
  const systemRoot = join(systemsDir, "dnd5e");
  if (await pathIsDir(systemRoot)) {
    const sysManifest = await readJsonBom(join(systemRoot, "system.json"));
    for (const sp of sysManifest.packs ?? []) {
      if (typeof sp?.path === "string") {
        await scanDbDir(join(systemRoot, sp.path), `dnd5e.${sp.name ?? sp.path}`);
      }
    }
  }

  // Installed module packs
  for (const mod of modules.values()) {
    if (mod.packCount === 0) continue;
    let totalPrimary = 0;
    let totalIntraRefs = 0;
    const intraPrimaryDocs = new Set();

    for (const pack of mod.packs) {
      if (typeof pack?.path !== "string") continue;
      const res = await scanDbDir(join(mod.moduleDir, pack.path), `${mod.moduleId}.${pack.name ?? pack.path}`, {
        selfModuleId: mod.moduleId,
        packName: String(pack.name ?? pack.path),
        recordInbound: mod.enabledInWorld,
      });
      totalPrimary += res.primaryDocs;
      totalIntraRefs += res.intraLiveCount;
      for (const docAddr of res.intraDocIds) {
        intraPrimaryDocs.add(docAddr);
      }
    }

    mod.primaryDocs = totalPrimary;
    mod.docsWithIntraLiveRefs = intraPrimaryDocs.size;
    mod.intraLiveRefCount = totalIntraRefs;
  }

  // 4. Evaluate admission per pack-bearing module
  /** @type {ModuleAuditRecord[]} */
  const records = [];
  let totalEnabledModules = 0;
  let thirdPartyModules = 0;
  let tier1Modules = 0;
  let tier1Packs = 0;
  let tier2Modules = 0;
  let tier2Packs = 0;
  let blockedThirdPartyModules = 0;
  let blockedThirdPartyPacks = 0;

  for (const mod of modules.values()) {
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
      totalInstalledModules: modules.size,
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
