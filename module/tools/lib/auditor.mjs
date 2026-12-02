// @ts-check

import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  buildVaultAuditReport,
  classifyModuleRole,
  classifyScriptsWithReader,
  extractCustomDocumentTypes,
  scanDocumentCompendiumRefs,
} from "../../scripts/domain/audit-core.mjs";
import { readLevelDb } from "./leveldb-reader.mjs";

/**
 * @typedef {import('../../../types/admission.d.ts').InboundRefEntry} InboundRefEntry
 * @typedef {import('../../../types/admission.d.ts').ScriptClassification} ScriptClassification
 * @typedef {import('../../../types/vault.d.ts').VaultAuditReport} VaultAuditReport
 */

export { classifyModuleRole, extractCustomDocumentTypes };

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
 * Read entry scripts and up to 2 relative import hops to classify script impact.
 * @param {string} moduleDir
 * @param {readonly string[]} scriptPaths
 * @param {readonly string[]} customDocumentTypes
 * @returns {Promise<ScriptClassification>}
 */
export async function classifyModuleScripts(moduleDir, scriptPaths, customDocumentTypes) {
  const moduleRoot = resolve(moduleDir);
  // Derive platform path separator via join() since types/node-builtins.d.ts omits path.sep.
  const pathSep = join("a", "b").slice(1, 2);
  const modulePrefix = moduleRoot.endsWith(pathSep) ? moduleRoot : moduleRoot + pathSep;
  return classifyScriptsWithReader({
    scriptPaths,
    customDocumentTypes,
    readScriptText: async relPath => {
      const filePath = resolve(moduleRoot, relPath);
      if (filePath !== moduleRoot && !filePath.startsWith(modulePrefix)) {
        return null;
      }
      try {
        return await readFile(filePath, "utf8");
      } catch {
        return null;
      }
    },
  });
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

      scanDocumentCompendiumRefs(doc, {
        sourceModuleOrWorld,
        sourceDocKey: key,
        settingKey,
        selfModuleId,
        packName,
        primaryId: meta.primaryId,
        recordInbound,
        isSplitTableResult: key.startsWith("!tables.results!"),
        onInbound: (targetMod, ref) => pushInbound(targetMod, ref),
        onIntra: docAddr => {
          intraDocIds.add(docAddr);
          intraLiveCount += 1;
        },
      });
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
  return buildVaultAuditReport({
    worldId,
    modules: modules.values(),
    inboundByTarget,
  });
}
