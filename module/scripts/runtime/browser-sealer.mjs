// @ts-check

import { filterLiveInboundRefs } from "../domain/admission.mjs";
import {
  buildVaultAuditReport,
  classifyModuleRole,
  classifyScriptsWithReader,
  extractCustomDocumentTypes,
  scanDocumentCompendiumRefs,
} from "../domain/audit-core.mjs";
import { estimateUtf8Bytes } from "../domain/catalog-index.mjs";
import {
  archiveRegistrySnapshot,
  assembleSnapshotArtifacts,
  extractModulePublications,
  mergeRegistrySnapshot,
  normalizeRuntimeDocument,
  suggestSnapshotId,
} from "../domain/seal-builder.mjs";
import { sha256Hex, sha256HexChunks } from "../domain/sha256.mjs";
import {
  DEFAULT_VAULT_STORE_PATH,
  isValidSnapshotId,
  normalizeVaultStorePath,
  validateColdShardPayload,
} from "../domain/vault-contract.mjs";
import { createFoundryVaultStore } from "./foundry-file-store.mjs";
import { resolveDataRoute } from "./vault-loader.mjs";

/**
 * @typedef {import('../../../types/admission.d.ts').InboundRefEntry} InboundRefEntry
 * @typedef {import('../../../types/admission.d.ts').ScriptClassification} ScriptClassification
 * @typedef {import('../../../types/vault.d.ts').BrowserSealOptions} BrowserSealOptions
 * @typedef {import('../../../types/vault.d.ts').BrowserSealResult} BrowserSealResult
 * @typedef {import('../../../types/vault.d.ts').BrowserSealer} BrowserSealer
 * @typedef {import('../../../types/vault.d.ts').CarriedForwardModuleSummary} CarriedForwardModuleSummary
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdShardPayload} ColdShardPayload
 * @typedef {import('../../../types/vault.d.ts').ColdVaultClient} ColdVaultClient
 * @typedef {import('../../../types/vault.d.ts').FoundryFilePickerLike} FoundryFilePickerLike
 * @typedef {import('../../../types/vault.d.ts').LiveAuditWarning} LiveAuditWarning
 * @typedef {import('../../../types/vault.d.ts').LiveWorldAuditResult} LiveWorldAuditResult
 * @typedef {import('../../../types/vault.d.ts').SealProgressEvent} SealProgressEvent
 * @typedef {import('../../../types/vault.d.ts').VaultDataStore} VaultDataStore
 * @typedef {import('../../../types/vault.d.ts').VaultManifest} VaultManifest
 * @typedef {import('../../../types/vault.d.ts').VaultRegistry} VaultRegistry
 */

const DEFAULT_UPLOAD_CONCURRENCY = 6;

const WORLD_COLLECTION_KEYS = [
  "actors",
  "items",
  "journal",
  "tables",
  "scenes",
  "macros",
  "playlists",
  "cards",
];

/**
 * @param {AbortSignal | undefined} signal
 */
function checkAborted(signal) {
  if (!signal?.aborted) return;
  if (typeof DOMException !== "undefined") {
    throw new DOMException("Aborted", "AbortError");
  }
  const err = new Error("Aborted");
  err.name = "AbortError";
  throw err;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function toStringArray(value) {
  if (!value) return [];
  const items = Array.isArray(value)
    ? value
    : typeof (/** @type {Iterable<unknown>} */ (value)?.[Symbol.iterator]) === "function"
      ? [.../** @type {Iterable<unknown>} */ (value)]
      : [];
  /** @type {string[]} */
  const out = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    }
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function extractStylePaths(value) {
  if (!value) return [];
  const items = Array.isArray(value)
    ? value
    : typeof (/** @type {Iterable<unknown>} */ (value)?.[Symbol.iterator]) === "function"
      ? [.../** @type {Iterable<unknown>} */ (value)]
      : [];
  /** @type {string[]} */
  const out = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === "object" && typeof (/** @type {{ src?: unknown }} */ (item)).src === "string") {
      const src = String((/** @type {{ src: string }} */ (item)).src).trim();
      if (src) out.push(src);
    }
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function extractRequiresIds(value) {
  if (!value) return [];
  const items = Array.isArray(value)
    ? value
    : typeof (/** @type {Iterable<unknown>} */ (value)?.[Symbol.iterator]) === "function"
      ? [.../** @type {Iterable<unknown>} */ (value)]
      : [];
  /** @type {string[]} */
  const out = [];
  for (const item of items) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === "object" && typeof (/** @type {{ id?: unknown }} */ (item)).id === "string") {
      const id = String((/** @type {{ id: string }} */ (item)).id).trim();
      if (id) out.push(id);
    }
  }
  return out;
}

/**
 * Infer `<dirName>` and strip any leading `modules/<dirName>/` prefix from script/style paths.
 * @param {string} modId
 * @param {readonly string[]} rawPaths
 * @returns {{ dirName: string, stripPrefix: (raw: string) => string }}
 */
function resolveModuleRouteLayout(modId, rawPaths) {
  let dirName = modId;
  for (const raw of rawPaths) {
    const clean = raw.replace(/\\/g, "/").replace(/^\/+/, "");
    const match = /^modules\/([^/]+)\//.exec(clean);
    if (match?.[1]) {
      dirName = match[1];
      break;
    }
  }
  const modulePrefix = `modules/${dirName}/`;
  return {
    dirName,
    stripPrefix: raw => {
      const clean = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
      return clean.startsWith(modulePrefix) ? clean.slice(modulePrefix.length) : clean;
    },
  };
}

/**
 * @param {unknown} doc
 * @returns {Record<string, any>}
 */
function toPlainDocObject(doc) {
  if (doc && typeof doc === "object" && typeof (/** @type {{ toObject?: unknown }} */ (doc)).toObject === "function") {
    return /** @type {{ toObject: (source?: boolean) => Record<string, any> }} */ (doc).toObject(true);
  }
  return doc && typeof doc === "object" ? /** @type {Record<string, any>} */ (doc) : {};
}

/**
 * @param {unknown} collection
 * @returns {unknown[]}
 */
function iterateCollectionValues(collection) {
  if (!collection) return [];
  if (Array.isArray(collection)) return collection;
  if (typeof collection === "object") {
    const col = /** @type {{ values?: () => Iterable<unknown>, contents?: unknown[], [Symbol.iterator]?: () => Iterator<unknown> }} */ (collection);
    if (typeof col.values === "function") return [...col.values()];
    if (Array.isArray(col.contents)) return col.contents;
    if (typeof col[Symbol.iterator] === "function") return [.../** @type {Iterable<unknown>} */ (collection)];
  }
  return [];
}

/**
 * Run async tasks over `items` with bounded concurrency and abort support.
 * @template T
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {AbortSignal | undefined} signal
 * @param {(item: T, index: number) => Promise<void>} worker
 */
async function runWithConcurrency(items, concurrency, signal, worker) {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      checkAborted(signal);
      const idx = cursor;
      cursor += 1;
      await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => next()));
}

/**
 * @returns {Array<{ key: string, collection: unknown }>}
 */
function defaultGetWorldCollections() {
  if (typeof game === "undefined" || !game) return [];
  const g = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (game));
  return WORLD_COLLECTION_KEYS.map(key => ({ key, collection: g[key] }));
}

/**
 * Create the GM-only in-Foundry deep admission auditor and cold snapshot sealer.
 * Scans world documents, settings, and all active `game.packs`, reads runtime Babele
 * translations directly, and uploads immutable cold snapshots via `FilePicker`.
 * @param {{
 *   vaultClient: Pick<ColdVaultClient, "fetchManifest" | "fetchCatalog" | "fetchRegistry">,
 *   resolveActiveSnapshot: () => Promise<{ storePath: string, snapshotId: string | null }>,
 *   getStorePath?: () => string,
 *   onSnapshotActivated?: (snapshotId: string) => Promise<void> | void,
 *   createStore?: (storePath: string) => VaultDataStore,
 *   filePicker?: FoundryFilePickerLike | null,
 *   fetchImpl?: typeof fetch,
 *   getRoute?: (relPath: string) => string,
 *   getUser?: () => { isGM?: boolean, can?: (permission: string) => boolean } | null | undefined,
 *   getModules?: () => unknown,
 *   getPacks?: () => unknown,
 *   getWorldCollections?: () => Array<{ key: string, collection: unknown }>,
 *   getWorldSettings?: () => unknown,
 *   getWorldId?: () => string,
 *   getConfiguredModules?: () => Record<string, boolean>,
 *   localize?: (key: string, data?: Record<string, unknown>) => string,
 *   uploadConcurrency?: number,
 * }} deps
 * @returns {BrowserSealer}
 */
export function createBrowserSealer(deps) {
  const {
    vaultClient,
    resolveActiveSnapshot,
    getStorePath = () => DEFAULT_VAULT_STORE_PATH,
    onSnapshotActivated,
    filePicker = null,
    fetchImpl = globalThis.fetch,
    getRoute,
    getUser = () => (typeof game !== "undefined" ? game?.user : undefined),
    getModules = () => (typeof game !== "undefined" ? game?.modules : undefined),
    getPacks = () => (typeof game !== "undefined" ? game?.packs : undefined),
    getWorldCollections = defaultGetWorldCollections,
    getWorldSettings = () => (typeof game !== "undefined" ? game?.settings?.storage?.get?.("world") : undefined),
    getWorldId = () => (typeof game !== "undefined" ? game?.world?.id ?? "world" : "world"),
    getConfiguredModules = () => {
      try {
        const val = typeof game !== "undefined" ? game?.settings?.get?.("core", "moduleConfiguration") : undefined;
        return val && typeof val === "object" ? /** @type {Record<string, boolean>} */ (val) : {};
      } catch {
        return {};
      }
    },
    localize = (key, data) => {
      const i18n = typeof game !== "undefined" ? game?.i18n : undefined;
      if (data && typeof i18n?.format === "function") {
        /** @type {Record<string, string>} */
        const formatted = {};
        for (const [k, v] of Object.entries(data)) {
          if (v !== undefined) formatted[k] = String(v);
        }
        return i18n.format(key, formatted);
      }
      return i18n?.localize?.(key) ?? key;
    },
    uploadConcurrency = DEFAULT_UPLOAD_CONCURRENCY,
  } = deps;

  const createStore =
    deps.createStore ??
    (storePath =>
      createFoundryVaultStore({
        storePath,
        filePicker,
        vaultClient,
        fetchImpl,
        getRoute,
      }));

  function assertCanSeal() {
    const user = getUser();
    if (!user?.isGM) {
      throw new Error(localize("COLDFISH.Seal.Error.GmOnly"));
    }
    if (typeof user.can === "function" && !user.can("FILES_UPLOAD")) {
      throw new Error(localize("COLDFISH.Seal.Error.UploadDenied"));
    }
  }

  /**
   * Fetch a static module asset safely, returning text or `null` when unavailable.
   * @param {string} relPath
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<string | null>}
   */
  async function fetchModuleText(relPath, signal) {
    if (typeof fetchImpl !== "function") return null;
    try {
      const url = resolveDataRoute(relPath, getRoute);
      const res = await fetchImpl(url, { cache: "no-store", signal });
      if (!res.ok) return null;
      return typeof res.text === "function" ? await res.text() : JSON.stringify(await res.json());
    } catch (error) {
      if (error && typeof error === "object" && "name" in error && error.name === "AbortError") {
        throw error;
      }
      return null;
    }
  }

  /**
   * Run a full admission audit against the live world, settings, and all active `game.packs`.
   * @param {{ onProgress?: (event: SealProgressEvent) => void, signal?: AbortSignal }} [options]
   * @returns {Promise<LiveWorldAuditResult>}
   */
  async function auditLiveWorld(options = {}) {
    assertCanSeal();
    const { onProgress, signal } = options;
    checkAborted(signal);

    const worldId = String(getWorldId() || "world");
    const configuredMap = getConfiguredModules();
    const rawModules = iterateCollectionValues(getModules());

    /**
     * @type {Map<string, {
     *   moduleId: string,
     *   dirName: string,
     *   title: string,
     *   version: string | null,
     *   role: "core-or-automation" | "official-book" | "third-party",
     *   enabledInWorld: boolean,
     *   packCount: number,
     *   primaryDocs: number,
     *   packsDirBytes: number,
     *   docsWithIntraLiveRefs: number,
     *   intraLiveRefCount: number,
     *   scriptClassification: ScriptClassification,
     *   scriptPaths: string[],
     *   styles: string[],
     *   customDocumentTypes: string[],
     *   requires: string[],
     *   requiredByEnabled: string[],
     *   rawManifestText: string | null,
     *   manifestData: Record<string, any>,
     * }>}
     */
    const moduleMap = new Map();

    for (const rawMod of rawModules) {
      checkAborted(signal);
      if (!rawMod || typeof rawMod !== "object") continue;
      const mod = /** @type {Record<string, any>} */ (rawMod);
      const modId = typeof mod.id === "string" ? mod.id.trim() : "";
      if (!modId) continue;

      const src = mod._source && typeof mod._source === "object" ? mod._source : null;
      const packs = iterateCollectionValues(mod.packs ?? src?.packs);
      const rawScripts = [
        ...toStringArray(mod.scripts ?? src?.scripts),
        ...toStringArray(mod.esmodules ?? src?.esmodules),
      ];
      const rawStyles = extractStylePaths(mod.styles ?? src?.styles);
      const { dirName, stripPrefix } = resolveModuleRouteLayout(modId, [...rawScripts, ...rawStyles]);
      const scriptPaths = rawScripts.map(stripPrefix).filter(Boolean);
      const styles = rawStyles.map(stripPrefix).filter(Boolean);
      const requires = extractRequiresIds(mod.relationships?.requires ?? src?.relationships?.requires);
      const enabledInWorld = Boolean(mod.active || configuredMap[modId]);

      let fetchedManifest = null;
      let rawManifestText = null;
      if (packs.length > 0) {
        rawManifestText = await fetchModuleText(`modules/${dirName}/module.json`, signal);
        if (rawManifestText) {
          try {
            fetchedManifest = JSON.parse(rawManifestText.replace(/^\uFEFF/, ""));
          } catch {
            fetchedManifest = null;
          }
        }
      }

      const manifestData = fetchedManifest ?? {
        id: modId,
        title: mod.title,
        version: mod.version,
        documentTypes: mod.documentTypes ?? src?.documentTypes,
        flags: mod.flags ?? src?.flags,
        packs,
      };
      const customDocumentTypes = extractCustomDocumentTypes(manifestData);

      moduleMap.set(modId, {
        moduleId: modId,
        dirName,
        title: typeof mod.title === "string" && mod.title.trim() ? mod.title.trim() : modId,
        version: typeof mod.version === "string" ? mod.version : null,
        role: classifyModuleRole(modId),
        enabledInWorld,
        packCount: packs.length,
        primaryDocs: 0,
        packsDirBytes: 0,
        docsWithIntraLiveRefs: 0,
        intraLiveRefCount: 0,
        scriptClassification: "none",
        scriptPaths,
        styles,
        customDocumentTypes,
        requires,
        requiredByEnabled: [],
        rawManifestText,
        manifestData,
      });
    }

    for (const mod of moduleMap.values()) {
      if (!mod.enabledInWorld) continue;
      for (const reqId of mod.requires) {
        const target = moduleMap.get(reqId);
        if (target) {
          target.requiredByEnabled.push(mod.moduleId);
        }
      }
    }

    for (const mod of moduleMap.values()) {
      checkAborted(signal);
      if (mod.packCount === 0) continue;
      mod.scriptClassification = await classifyScriptsWithReader({
        scriptPaths: mod.scriptPaths,
        customDocumentTypes: mod.customDocumentTypes,
        readScriptText: relPath => fetchModuleText(`modules/${mod.dirName}/${relPath}`, signal),
      });
    }

    /** @type {Map<string, InboundRefEntry[]>} */
    const inboundByTarget = new Map();
    /**
     * @param {string} targetMod
     * @param {InboundRefEntry} ref
     */
    const pushInbound = (targetMod, ref) => {
      let list = inboundByTarget.get(targetMod);
      if (!list) {
        list = [];
        inboundByTarget.set(targetMod, list);
      }
      list.push(ref);
    };

    // Scan live world collections
    for (const { key, collection } of getWorldCollections()) {
      checkAborted(signal);
      for (const doc of iterateCollectionValues(collection)) {
        const docObj = toPlainDocObject(doc);
        const docId = String(docObj._id ?? (/** @type {{ id?: unknown }} */ (doc))?.id ?? "");
        scanDocumentCompendiumRefs(docObj, {
          sourceModuleOrWorld: `world:${worldId}/${key}`,
          sourceDocKey: `!${key}!${docId}`,
          recordInbound: true,
          onInbound: pushInbound,
        });
      }
    }

    // Scan live world settings (including truesight.review / quick-insert caches)
    for (const setting of iterateCollectionValues(getWorldSettings())) {
      checkAborted(signal);
      const settingObj = toPlainDocObject(setting);
      const settingKey = typeof settingObj.key === "string" ? settingObj.key : null;
      const settingId = String(settingObj._id ?? (/** @type {{ id?: unknown }} */ (setting))?.id ?? settingKey ?? "");
      scanDocumentCompendiumRefs(settingObj, {
        sourceModuleOrWorld: `world:${worldId}/settings`,
        sourceDocKey: `!settings!${settingId}`,
        settingKey,
        recordInbound: true,
        onInbound: pushInbound,
      });
    }

    // Scan all active hot-layer compendiums (safest full audit)
    const activePacks = iterateCollectionValues(getPacks());
    /** @type {LiveAuditWarning[]} */
    const warnings = [];
    /** @type {Map<string, Set<string>>} */
    const intraPrimaryByModule = new Map();

    for (let i = 0; i < activePacks.length; i += 1) {
      checkAborted(signal);
      const rawPack = activePacks[i];
      if (!rawPack || typeof rawPack !== "object") continue;
      const pack = /** @type {Record<string, any>} */ (rawPack);
      const collection = String(pack.collection ?? pack.metadata?.id ?? "");
      const packName = String(pack.metadata?.name ?? (collection.includes(".") ? collection.split(".")[1] : collection));
      const label = String(pack.title ?? pack.metadata?.label ?? collection);
      onProgress?.({
        phase: "audit",
        completed: i,
        total: activePacks.length,
        currentLabel: label,
      });

      const pkgName =
        pack.metadata?.packageType === "module" && typeof pack.metadata?.packageName === "string"
          ? pack.metadata.packageName
          : null;
      const fallbackMod = collection.includes(".") && moduleMap.has(collection.split(".")[0])
        ? collection.split(".")[0]
        : null;
      const selfModuleId = pkgName ?? fallbackMod;
      const selfMod = selfModuleId ? moduleMap.get(selfModuleId) : undefined;
      const wasEmpty = typeof pack.size === "number" ? pack.size === 0 : true;

      try {
        if (typeof pack.getDocuments !== "function") continue;
        const docs = await pack.getDocuments();
        checkAborted(signal);
        let intraSet = selfMod ? intraPrimaryByModule.get(selfMod.moduleId) : undefined;
        if (selfMod && !intraSet) {
          intraSet = new Set();
          intraPrimaryByModule.set(selfMod.moduleId, intraSet);
        }

        for (const doc of iterateCollectionValues(docs)) {
          const docObj = toPlainDocObject(doc);
          const docId = String(docObj._id ?? (/** @type {{ id?: unknown }} */ (doc))?.id ?? "");
          if (selfMod) {
            selfMod.primaryDocs += 1;
          }
          scanDocumentCompendiumRefs(docObj, {
            sourceModuleOrWorld: collection || `pack:${i}`,
            sourceDocKey: docId,
            selfModuleId,
            packName,
            primaryId: docId,
            recordInbound: true,
            isSplitTableResult: false,
            onInbound: pushInbound,
            onIntra: docAddr => {
              if (!selfMod || !intraSet) return;
              intraSet.add(docAddr);
              selfMod.intraLiveRefCount += 1;
            },
          });
        }
      } catch (error) {
        if (error && typeof error === "object" && "name" in error && error.name === "AbortError") {
          throw error;
        }
        warnings.push({
          collection: collection || label,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (wasEmpty && typeof pack.clear === "function") {
          pack.clear();
        }
      }
    }

    onProgress?.({
      phase: "audit",
      completed: activePacks.length,
      total: activePacks.length,
    });

    for (const [modId, intraSet] of intraPrimaryByModule.entries()) {
      const mod = moduleMap.get(modId);
      if (mod) {
        mod.docsWithIntraLiveRefs = intraSet.size;
      }
    }

    const report = buildVaultAuditReport({
      worldId,
      modules: moduleMap.values(),
      inboundByTarget,
    });

    const storePath = normalizeVaultStorePath(getStorePath());
    const store = createStore(storePath);
    let existingIds = /** @type {string[]} */ ([]);
    try {
      const reg = await store.readRegistry();
      existingIds = (reg.snapshots ?? []).map(s => s.snapshotId);
    } catch {
      existingIds = [];
    }

    let activeSnapshotId = /** @type {string | null} */ (null);
    /** @type {CarriedForwardModuleSummary[]} */
    const carriedForwardModules = [];
    try {
      const resolved = await resolveActiveSnapshot();
      activeSnapshotId = resolved.snapshotId;
      if (activeSnapshotId) {
        const activeManifest = await vaultClient.fetchManifest(resolved.storePath, activeSnapshotId);
        for (const sealedModId of activeManifest.includedModules ?? []) {
          const runtimeMod = moduleMap.get(sealedModId);
          if (runtimeMod?.enabledInWorld) continue;

          const modPacks = (activeManifest.packs ?? []).filter(p => p.moduleId === sealedModId);
          const entryCount = modPacks.reduce((acc, p) => acc + p.entryCount, 0);
          const filteredInbound = filterLiveInboundRefs(inboundByTarget.get(sealedModId) ?? []);
          const inboundLiveRefSources = [
            ...new Set(filteredInbound.liveRefs.map(ref => ref.sourceModuleOrWorld)),
          ].sort();

          carriedForwardModules.push({
            moduleId: sealedModId,
            title: modPacks[0]?.moduleTitle ?? runtimeMod?.title ?? sealedModId,
            packCount: modPacks.length,
            entryCount,
            inboundLiveRefSources,
          });
        }
        carriedForwardModules.sort((a, b) => a.moduleId.localeCompare(b.moduleId));
      }
    } catch {
      activeSnapshotId = null;
    }

    return {
      report,
      warnings,
      activeSnapshotId,
      carriedForwardModules,
      suggestedSnapshotId: suggestSnapshotId(existingIds),
    };
  }

  /**
   * Build and upload a new immutable cold snapshot from live enabled modules (with runtime Babele
   * translations) plus optional disabled modules carried forward from the active snapshot.
   * @param {BrowserSealOptions} options
   * @returns {Promise<BrowserSealResult>}
   */
  async function sealColdSnapshot(options) {
    assertCanSeal();
    const { onProgress, signal } = options ?? {};
    checkAborted(signal);

    const storePath = normalizeVaultStorePath(getStorePath());
    const store = createStore(storePath);
    const auditResult = options?.auditResult ?? (await auditLiveWorld({ onProgress, signal }));

    const snapshotId = options?.snapshotId?.trim() || auditResult.suggestedSnapshotId;
    if (!isValidSnapshotId(snapshotId)) {
      throw new Error(localize("COLDFISH.Seal.Error.InvalidSnapshotId", { id: snapshotId }));
    }
    if (await store.snapshotExists(snapshotId)) {
      throw new Error(localize("COLDFISH.Seal.Error.SnapshotExists", { id: snapshotId }));
    }

    const selectedFreshIds = [...new Set((options?.moduleIds ?? []).map(id => String(id).trim()).filter(Boolean))];
    const freshSet = new Set(selectedFreshIds);
    const selectedCarryIds = [
      ...new Set(
        (options?.carryForwardModuleIds ?? [])
          .map(id => String(id).trim())
          .filter(id => Boolean(id) && !freshSet.has(id)),
      ),
    ];

    if (selectedFreshIds.length + selectedCarryIds.length === 0) {
      throw new Error(localize("COLDFISH.Seal.Error.NoModulesSelected"));
    }

    const auditByModule = new Map(auditResult.report.modules.map(rec => [rec.moduleId, rec]));
    const selectedTiers = new Set();

    for (const modId of selectedFreshIds) {
      const rec = auditByModule.get(modId);
      if (!rec) {
        throw new Error(localize("COLDFISH.Seal.Error.ModuleNotFound", { id: modId }));
      }
      if (!rec.decision.eligible) {
        const detail = rec.decision.blockers.map(b => b.detail).join("; ");
        throw new Error(localize("COLDFISH.Seal.Error.ModuleBlocked", { id: modId, detail }));
      }
      if (!rec.enabledInWorld) {
        throw new Error(localize("COLDFISH.Seal.Error.ModuleNotActive", { id: modId }));
      }
      selectedTiers.add(rec.decision.tier);
    }

    /** @type {VaultManifest | null} */
    let activeManifest = null;
    if (selectedCarryIds.length > 0) {
      if (!auditResult.activeSnapshotId) {
        throw new Error(localize("COLDFISH.Seal.Error.NoActiveSnapshotForCarryForward"));
      }
      activeManifest = await vaultClient.fetchManifest(storePath, auditResult.activeSnapshotId);
      const activeSet = new Set(activeManifest.includedModules ?? []);
      for (const modId of selectedCarryIds) {
        if (!activeSet.has(modId)) {
          throw new Error(localize("COLDFISH.Seal.Error.CarryForwardMissing", { id: modId }));
        }
      }
      for (const tier of activeManifest.tiers ?? []) {
        selectedTiers.add(tier);
      }
    }

    // Index runtime modules and active compendium packs
    /** @type {Map<string, Record<string, any>>} */
    const runtimeModulesById = new Map();
    for (const rawMod of iterateCollectionValues(getModules())) {
      if (rawMod && typeof rawMod === "object" && typeof (/** @type {{ id?: unknown }} */ (rawMod)).id === "string") {
        runtimeModulesById.set((/** @type {{ id: string }} */ (rawMod)).id, /** @type {Record<string, any>} */ (rawMod));
      }
    }

    /** @type {Map<string, Record<string, any>[]>} */
    const packsByModuleId = new Map();
    for (const rawPack of iterateCollectionValues(getPacks())) {
      if (!rawPack || typeof rawPack !== "object") continue;
      const pack = /** @type {Record<string, any>} */ (rawPack);
      const collection = String(pack.collection ?? pack.metadata?.id ?? "");
      const pkgName =
        pack.metadata?.packageType === "module" && typeof pack.metadata?.packageName === "string"
          ? pack.metadata.packageName
          : collection.includes(".") && runtimeModulesById.has(collection.split(".")[0])
            ? collection.split(".")[0]
            : null;
      if (!pkgName) continue;
      let list = packsByModuleId.get(pkgName);
      if (!list) {
        list = [];
        packsByModuleId.set(pkgName, list);
      }
      list.push(pack);
    }
    for (const list of packsByModuleId.values()) {
      list.sort((a, b) => String(a.collection ?? "").localeCompare(String(b.collection ?? "")));
    }

    const totalReadPacks = selectedFreshIds.reduce((sum, id) => sum + (packsByModuleId.get(id)?.length ?? 0), 0);
    let readDone = 0;

    /** @type {Record<string, string>} */
    const sourceDigests = {};
    const moduleInputs = [];

    for (const modId of [...selectedFreshIds].sort()) {
      checkAborted(signal);
      const auditRec = auditByModule.get(modId);
      const runtimeMod = runtimeModulesById.get(modId);
      const src = runtimeMod?._source && typeof runtimeMod._source === "object" ? runtimeMod._source : null;
      const rawScripts = [
        ...toStringArray(runtimeMod?.scripts ?? src?.scripts),
        ...toStringArray(runtimeMod?.esmodules ?? src?.esmodules),
      ];
      const rawStyles = extractStylePaths(runtimeMod?.styles ?? src?.styles);
      const { dirName } = resolveModuleRouteLayout(modId, [...rawScripts, ...rawStyles]);

      const rawManifestText = await fetchModuleText(`modules/${dirName}/module.json`, signal);
      let manifestObj = null;
      if (rawManifestText) {
        try {
          manifestObj = JSON.parse(rawManifestText.replace(/^\uFEFF/, ""));
        } catch {
          manifestObj = null;
        }
      }
      const modTitle = String(manifestObj?.title ?? runtimeMod?.title ?? auditRec?.title ?? modId).trim() || modId;
      const publications = extractModulePublications(
        manifestObj ?? { flags: runtimeMod?.flags ?? src?.flags },
        modId,
        modTitle,
      );

      /** @type {Map<string, Record<string, any>>} */
      const packMetaByName = new Map();
      const rawManifestPacks = Array.isArray(manifestObj?.packs)
        ? manifestObj.packs
        : iterateCollectionValues(runtimeMod?.packs ?? src?.packs);
      for (const mp of rawManifestPacks) {
        if (mp && typeof mp === "object" && typeof mp.name === "string") {
          packMetaByName.set(mp.name, mp);
        }
      }

      const modPacks = packsByModuleId.get(modId) ?? [];
      if (modPacks.length === 0) {
        throw new Error(localize("COLDFISH.Seal.Error.NoLivePacks", { id: modId }));
      }

      /** @type {string[]} */
      const digestChunks = [rawManifestText ?? `${modId}:${auditRec?.version ?? ""}`];
      const packs = [];

      for (const pack of modPacks) {
        checkAborted(signal);
        const collection = String(pack.collection ?? pack.metadata?.id ?? "");
        const packName = String(pack.metadata?.name ?? (collection.includes(".") ? collection.split(".")[1] : collection));
        const documentType = String(pack.documentName ?? pack.metadata?.type ?? "Item");
        const label = String(pack.title ?? pack.metadata?.label ?? packName);
        onProgress?.({
          phase: "read",
          completed: readDone,
          total: totalReadPacks,
          currentLabel: label,
        });

        const wasEmpty = typeof pack.size === "number" ? pack.size === 0 : true;
        try {
          if (!pack.indexed && typeof pack.getIndex === "function") {
            await pack.getIndex({ fields: ["originalName", "flags.babele.originalName"] });
          }

          /** @type {Map<string, string>} */
          const indexOriginalNames = new Map();
          for (const idxEntry of iterateCollectionValues(pack.index)) {
            if (!idxEntry || typeof idxEntry !== "object") continue;
            const rec = /** @type {Record<string, any>} */ (idxEntry);
            const id = typeof rec._id === "string" ? rec._id : typeof rec.id === "string" ? rec.id : "";
            const orig =
              typeof rec.flags?.babele?.originalName === "string" && rec.flags.babele.originalName.trim()
                ? rec.flags.babele.originalName
                : typeof rec.originalName === "string" && rec.originalName.trim()
                  ? rec.originalName
                  : null;
            if (id && orig) {
              indexOriginalNames.set(id, orig);
            }
          }

          const docs = await pack.getDocuments();
          checkAborted(signal);

          let sourceBytes = 0;
          const entries = [];
          for (const doc of iterateCollectionValues(docs)) {
            const docObj = toPlainDocObject(doc);
            const docId = String(docObj._id ?? (/** @type {{ id?: unknown }} */ (doc))?.id ?? "");
            if (!docId) continue;
            const uuid = `Compendium.${collection}.${documentType}.${docId}`;
            const normalized = normalizeRuntimeDocument(docObj, {
              documentType,
              indexOriginalName: indexOriginalNames.get(docId) ?? null,
            });
            sourceBytes += estimateUtf8Bytes(JSON.stringify(normalized.document));
            entries.push({
              docId,
              uuid,
              document: normalized.document,
              originalName: normalized.originalName,
              translated: normalized.translated,
            });
          }

          const manifestPackMeta = packMetaByName.get(packName);
          const sourceBookRaw =
            manifestPackMeta?.flags?.dnd5e?.sourceBook ?? pack.metadata?.flags?.dnd5e?.sourceBook;
          const sourceBook =
            typeof sourceBookRaw === "string" && sourceBookRaw.trim() ? sourceBookRaw.trim() : undefined;

          digestChunks.push(`${collection}:${entries.length}:${sourceBytes}`);
          packs.push({
            packName,
            collection,
            documentType,
            label,
            ...(sourceBook ? { sourceBook } : {}),
            sourceBytes,
            entries,
          });
        } finally {
          if (wasEmpty && typeof pack.clear === "function") {
            pack.clear();
          }
        }

        readDone += 1;
      }

      sourceDigests[modId] = sha256HexChunks(digestChunks);
      moduleInputs.push({
        moduleId: modId,
        title: modTitle,
        publications,
        packs,
      });
    }

    if (totalReadPacks > 0) {
      onProgress?.({ phase: "read", completed: totalReadPacks, total: totalReadPacks });
    }

    // Carry forward selected already-sealed disabled modules from active snapshot
    if (selectedCarryIds.length > 0 && activeManifest) {
      const carrySet = new Set(selectedCarryIds);
      const carryPacks = (activeManifest.packs ?? []).filter(p => carrySet.has(p.moduleId));
      const allCarryShards = [...new Set(carryPacks.flatMap(p => p.shardFiles ?? []))];
      const activeCatalog = await vaultClient.fetchCatalog(storePath, activeManifest.snapshotId);
      checkAborted(signal);

      /** @type {Map<string, ColdIndexEntry[]>} */
      const catalogByCollection = new Map();
      for (const entry of activeCatalog) {
        if (!carrySet.has(entry.moduleId)) continue;
        let bucket = catalogByCollection.get(entry.collection);
        if (!bucket) {
          bucket = [];
          catalogByCollection.set(entry.collection, bucket);
        }
        bucket.push(entry);
      }

      /** @type {Map<string, ColdShardPayload>} */
      const loadedShards = new Map();
      let carryDone = 0;
      await runWithConcurrency(allCarryShards, uploadConcurrency, signal, async shardRelPath => {
        onProgress?.({
          phase: "carry-forward",
          completed: carryDone,
          total: allCarryShards.length,
          currentLabel: shardRelPath,
        });
        if (typeof fetchImpl !== "function") {
          throw new Error("Fetch API is unavailable to carry forward cold shards.");
        }
        const url = resolveDataRoute(`${storePath}/${activeManifest.snapshotId}/${shardRelPath}`, getRoute);
        const res = await fetchImpl(url, { cache: "default", signal });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} loading carry-forward shard ${url}`);
        }
        loadedShards.set(shardRelPath, validateColdShardPayload(await res.json()));
        carryDone += 1;
      });
      onProgress?.({
        phase: "carry-forward",
        completed: allCarryShards.length,
        total: allCarryShards.length,
      });

      for (const modId of [...selectedCarryIds].sort()) {
        const modPacks = carryPacks.filter(p => p.moduleId === modId);
        const modTitle = modPacks[0]?.moduleTitle ?? modId;
        const modPubs = (activeManifest.publications ?? []).filter(pub => pub.moduleId === modId);
        sourceDigests[modId] = activeManifest.sourceDigests?.[modId] ?? sha256Hex(modId);

        const packs = modPacks.map(packSummary => {
          const catEntries = catalogByCollection.get(packSummary.collection) ?? [];
          const entries = catEntries.map(catEntry => {
            const shard = loadedShards.get(catEntry.shardPath);
            const rawDoc = shard?.entries?.[catEntry.uuid];
            if (!rawDoc || typeof rawDoc !== "object" || Array.isArray(rawDoc)) {
              throw new Error(
                `Carry-forward entry "${catEntry.uuid}" missing from "${catEntry.shardPath}" in "${activeManifest.snapshotId}".`,
              );
            }
            const docRecord = /** @type {Record<string, any>} */ (rawDoc);
            const translated = Boolean(
              docRecord.flags?.babele?.translated ||
                docRecord.flags?.babele?.hasTranslation ||
                (catEntry.originalName && catEntry.originalName !== catEntry.name),
            );
            return {
              docId: catEntry.id,
              uuid: catEntry.uuid,
              document: docRecord,
              originalName: catEntry.originalName,
              translated,
            };
          });
          return {
            packName: packSummary.packName,
            collection: packSummary.collection,
            documentType: packSummary.documentType,
            label: packSummary.label,
            ...(packSummary.sourceBook ? { sourceBook: packSummary.sourceBook } : {}),
            sourceBytes: packSummary.sourceBytes,
            entries,
          };
        });

        moduleInputs.push({
          moduleId: modId,
          title: modTitle,
          publications: modPubs,
          packs,
        });
      }
    }

    onProgress?.({ phase: "assemble", completed: 0, total: 1 });
    const builtAt = new Date().toISOString();
    const tiers = ["tier1", "tier2"].filter(t => selectedTiers.has(t));
    const assembled = await assembleSnapshotArtifacts({
      snapshotId,
      builtAt,
      tiers: tiers.length > 0 ? tiers : ["tier1"],
      auditReport: auditResult.report,
      moduleInputs,
      sourceDigests,
      computeSha256Hex: sha256HexChunks,
    });
    onProgress?.({ phase: "assemble", completed: 1, total: 1 });

    /** @type {Array<[string, string]>} */
    const shardTasks = [...assembled.shardFiles.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([relPath, payload]) => [relPath, `${JSON.stringify(payload)}\n`]);

    /** @type {Array<[string, string]>} */
    const indexTasks = [
      [assembled.manifest.indexPath, `${JSON.stringify(assembled.catalog)}\n`],
      [assembled.manifest.depsPath, `${JSON.stringify(assembled.depsMap, null, 2)}\n`],
      [assembled.manifest.auditPath, `${JSON.stringify(assembled.auditReport, null, 2)}\n`],
    ];
    const manifestJson = `${JSON.stringify(assembled.manifest, null, 2)}\n`;
    const totalUploadFiles = shardTasks.length + indexTasks.length + 1;
    let uploadedFiles = 0;

    await runWithConcurrency(shardTasks, uploadConcurrency, signal, async ([relPath, body]) => {
      await store.writeSnapshotFile(snapshotId, relPath, body);
      uploadedFiles += 1;
      onProgress?.({
        phase: "upload",
        completed: uploadedFiles,
        total: totalUploadFiles,
        currentLabel: relPath,
      });
    });

    await runWithConcurrency(indexTasks, uploadConcurrency, signal, async ([relPath, body]) => {
      await store.writeSnapshotFile(snapshotId, relPath, body);
      uploadedFiles += 1;
      onProgress?.({
        phase: "upload",
        completed: uploadedFiles,
        total: totalUploadFiles,
        currentLabel: relPath,
      });
    });

    checkAborted(signal);
    await store.writeSnapshotFile(snapshotId, "manifest.json", manifestJson);
    uploadedFiles += 1;
    onProgress?.({
      phase: "upload",
      completed: uploadedFiles,
      total: totalUploadFiles,
      currentLabel: "manifest.json",
    });

    checkAborted(signal);
    onProgress?.({ phase: "registry", completed: 0, total: 1 });
    const existingRegistry = await store.readRegistry();
    const activate = options?.activate !== false;
    const nextRegistry = mergeRegistrySnapshot(existingRegistry, assembled.registryEntry, { activate });
    await store.writeRegistry(nextRegistry);
    uploadedFiles += 1;
    onProgress?.({ phase: "registry", completed: 1, total: 1 });

    if (activate) {
      await onSnapshotActivated?.(snapshotId);
    }

    return {
      snapshotId,
      manifest: assembled.manifest,
      registry: nextRegistry,
      uploadedFiles,
      carriedForwardModules: selectedCarryIds,
      warnings: auditResult.warnings,
    };
  }

  /**
   * Logically remove a non-active snapshot from `registry.json` (Foundry FilePicker cannot delete disk files).
   * @param {string} snapshotId
   * @param {{ promoteDefaultTo?: string | null }} [options]
   * @returns {Promise<VaultRegistry>}
   */
  async function archiveSnapshot(snapshotId, options = {}) {
    assertCanSeal();
    const resolved = await resolveActiveSnapshot();
    if (resolved.snapshotId === snapshotId) {
      throw new Error(`Cannot archive active snapshot "${snapshotId}"`);
    }
    const storePath = normalizeVaultStorePath(getStorePath());
    const store = createStore(storePath);
    const existingRegistry = await store.readRegistry();
    const nextRegistry = archiveRegistrySnapshot(existingRegistry, snapshotId, {
      promoteDefaultTo: options?.promoteDefaultTo ?? null,
    });
    await store.writeRegistry(nextRegistry);
    return nextRegistry;
  }

  return {
    auditLiveWorld,
    sealColdSnapshot,
    archiveSnapshot,
  };
}
