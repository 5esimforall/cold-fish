// @ts-check

import {
  buildColdDragData,
  buildSealedModulesState,
  buildTruesightPublicationInputs,
  isColdDropPayload,
  parseGlobalSearchPacks,
  reconstructIndexDocumentShape,
  resolveVirtualPackSourceBook,
  selectGlobalSearchPacks,
} from "../domain/ecosystem.mjs";
import { buildCanonicalUuidMap, isSupportedThawDocumentType, prepareThawDocumentData, SUPPORTED_THAW_DOCUMENT_TYPES } from "../domain/thaw-prepare.mjs";
import { collectDocumentDropTargets, installDocumentDropInterceptor } from "../shared/drop-interceptor.mjs";
import { createQuickInsertBridge } from "../shared/quick-insert-bridge.mjs";
import { createTruesightPackBridge } from "../shared/truesight-pack-bridge.mjs";

/**
 * @typedef {import('../../../types/foundry.d.ts').ColdDocumentClassLike} ColdDocumentClassLike
 * @typedef {import('../../../types/foundry.d.ts').QuickInsertApi} QuickInsertApi
 * @typedef {import('../../../types/shared/bifrost.d.ts').QuickInsertApiLike} QuickInsertApiLike
 * @typedef {import('../../../types/shared/bifrost.d.ts').TruesightCatalogApiLike} TruesightCatalogApiLike
 * @typedef {import('../../../types/shared/bifrost.d.ts').VirtualPackSpec} VirtualPackSpec
 * @typedef {import('../../../types/shared/bifrost.d.ts').VirtualSearchItemSpec} VirtualSearchItemSpec
 * @typedef {import('../../../types/vault.d.ts').ColdDocumentReadResult} ColdDocumentReadResult
 * @typedef {import('../../../types/vault.d.ts').ColdEcosystemSyncSummary} ColdEcosystemSyncSummary
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdPackSummary} ColdPackSummary
 * @typedef {import('../../../types/vault.d.ts').ColdVaultSealedState} ColdVaultSealedState
 * @typedef {import('../../../types/vault.d.ts').ThawOptions} ThawOptions
 * @typedef {import('../../../types/vault.d.ts').ThawResult} ThawResult
 * @typedef {import('../../../types/vault.d.ts').TruesightPublicationInput} TruesightPublicationInput
 * @typedef {import('../../../types/vault.d.ts').VaultManifest} VaultManifest
 */

const PROVIDER_ID = "cold-fish";
const DROP_SYMBOL_KEY = "coldFish.wrappedFromDropData";

const EMPTY_SEALED_STATE = Object.freeze({
  active: false,
  snapshotId: null,
  contentHash: null,
  modules: [],
});

/** @type {Record<string, string>} */
const DOC_TYPE_ICONS = {
  Actor: "fa-solid fa-user",
  Item: "fa-solid fa-suitcase",
  JournalEntry: "fa-solid fa-book-open",
  RollTable: "fa-solid fa-table-list",
  Scene: "fa-solid fa-map",
  Macro: "fa-solid fa-terminal",
  Playlist: "fa-solid fa-music",
  Cards: "fa-solid fa-clone",
};

/**
 * @param {string} docType
 * @returns {string}
 */
function iconClassForDocType(docType) {
  return DOC_TYPE_ICONS[docType] ?? "fa-solid fa-snowflake";
}

/**
 * Resolve installed Foundry modules that are currently active live.
 * @returns {Set<string>}
 */
function defaultGetActiveModuleIds() {
  /** @type {Set<string>} */
  const active = new Set();
  const modules = typeof game !== "undefined" ? game?.modules : undefined;
  if (!modules || typeof modules[Symbol.iterator] !== "function") return active;
  for (const mod of modules) {
    if (mod?.active && typeof mod.id === "string" && mod.id) {
      active.add(mod.id);
    }
  }
  return active;
}

/**
 * Build a transient non-persisted Foundry document instance from a cold read result.
 * @param {ColdDocumentReadResult} readRes
 * @param {unknown} docCtor
 * @returns {unknown}
 */
function toTransientDocument(readRes, docCtor) {
  const uuidMap = buildCanonicalUuidMap([{ sourceUuid: readRes.entry.uuid, worldUuid: readRes.entry.uuid }]);
  const prepared = prepareThawDocumentData(readRes.document, readRes.entry, {
    snapshotId: readRes.snapshotId,
    rootSourceUuid: readRes.entry.uuid,
    role: "root",
    uuidMap,
  });
  if (typeof docCtor === "function") {
    const Ctor = /** @type {new (data: Record<string, unknown>) => unknown} */ (docCtor);
    return new Ctor(prepared.data);
  }
  return prepared.data;
}

/**
 * @param {ColdVaultSealedState} a
 * @param {ColdVaultSealedState} b
 * @returns {boolean}
 */
function sealedStatesEqual(a, b) {
  return (
    a.active === b.active &&
    a.snapshotId === b.snapshotId &&
    a.contentHash === b.contentHash &&
    a.modules.length === b.modules.length
  );
}

/**
 * Runtime integration bridge for:
 * - Passive Mod Manager Cold Vault awareness (`getSealedModules` / `loadSealedModules`)
 * - Opt-in Quick Insert indexing (`QuickInsert:IndexCompleted` + dynamic diff updates)
 * - Opt-in Truesight read-only virtual pack provider + publication metadata (consumed by Slow Insert)
 * - Universal Drop-to-Thaw via `DocumentClass.fromDropData` (with player standalone-Item fallback)
 *
 * All integrations are 100% optional at runtime with zero hard dependencies.
 * @param {{
 *   vaultClient: {
 *     fetchManifest: (storePath: string, snapshotId: string) => Promise<VaultManifest>,
 *     fetchCatalog: (storePath: string, snapshotId: string) => Promise<ColdIndexEntry[]>,
 *     readDocument: (storePath: string, snapshotId: string, uuid: string) => Promise<ColdDocumentReadResult>,
 *   },
 *   resolveActiveSnapshot: () => Promise<{ storePath: string, snapshotId: string | null }>,
 *   canBrowse: () => boolean,
 *   canThawDocumentType: (docType: string) => boolean,
 *   getGlobalSearchPacks: () => string[],
 *   openPreview: (uuid: string, options?: { snapshotId?: string | null }) => Promise<unknown>,
 *   thawEntry: (uuid: string, options?: ThawOptions) => Promise<ThawResult>,
 *   findExistingWorldDocument: (sourceUuid: string, docType: string) => { uuid: string, id: string, document: unknown } | null,
 *   localize?: (key: string, data?: Record<string, unknown>) => string,
 *   notify?: (level: "info" | "warn" | "error", msg: string) => void,
 *   getQuickInsert?: () => QuickInsertApi | undefined,
 *   getTruesightCatalog?: () => any,
 *   getActiveModuleIds?: () => Set<string>,
 *   hasLivePack?: (collection: string) => boolean,
 *   getDocumentDropTargets?: (docType: string) => ColdDocumentClassLike[],
 * }} deps
 */
export function createEcosystemBridge(deps) {
  const {
    vaultClient,
    resolveActiveSnapshot,
    canBrowse,
    canThawDocumentType,
    getGlobalSearchPacks,
    openPreview,
    thawEntry,
    findExistingWorldDocument,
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
    notify = (level, msg) => (typeof ui !== "undefined" ? ui?.notifications?.[level]?.(msg) : undefined),
    getQuickInsert = () => globalThis.QuickInsert,
    getTruesightCatalog = () => {
      const mod = typeof game !== "undefined" ? game?.modules?.get?.("truesight") : undefined;
      return mod?.active ? mod.api?.catalog : undefined;
    },
    getActiveModuleIds = defaultGetActiveModuleIds,
    hasLivePack = collection => Boolean(typeof game !== "undefined" && game?.packs?.get?.(collection)),
    getDocumentDropTargets = docType => /** @type {ColdDocumentClassLike[]} */ (collectDocumentDropTargets(docType)),
  } = deps;

  /** @type {ColdVaultSealedState} */
  let sealedState = { ...EMPTY_SEALED_STATE, modules: [] };
  /** @type {Set<string>} */
  const knownColdCollections = new Set();
  /** @type {Promise<{ storePath: string, snapshotId: string, manifest: VaultManifest } | null> | null} */
  let inflightManifestLoad = null;
  let manifestEpoch = 0;

  let syncSeq = 0;
  /** @type {Promise<ColdEcosystemSyncSummary> | null} */
  let activeSyncPromise = null;
  /** @type {ColdEcosystemSyncSummary} */
  let lastSummary = {
    snapshotId: null,
    canBrowse: false,
    selectedPacks: [],
    quickInsertCount: 0,
    truesightRegistered: false,
    publicationCount: 0,
  };

  /** @type {string} */
  let preparedDatasetKey = "";
  /** @type {string | null} */
  let preparedSnapshotId = null;
  /** @type {TruesightPublicationInput[]} */
  let preparedPublications = [];
  /** @type {Array<{ packSummary: ColdPackSummary, indexMap: Map<string, Record<string, any>>, entries: ColdIndexEntry[], quickSpecs: VirtualSearchItemSpec[] }>} */
  let preparedPackBuckets = [];

  const qiBridge = createQuickInsertBridge({
    markerProp: "coldFish",
    getQuickInsert: () => /** @type {QuickInsertApiLike | undefined} */ (getQuickInsert()),
  });

  const tsBridge = createTruesightPackBridge({
    providerId: PROVIDER_ID,
    getTruesightCatalog: () => /** @type {TruesightCatalogApiLike | undefined} */ (getTruesightCatalog()),
  });

  /**
   * Build a Quick Insert `VirtualSearchItemSpec` for one cold vault entry.
   * @param {ColdIndexEntry} entry
   * @param {ColdPackSummary} packSummary
   * @param {string} snapshotId
   * @param {Record<string, any>} shaped
   * @returns {VirtualSearchItemSpec}
   */
  function buildColdSearchSpec(entry, packSummary, snapshotId, shaped) {
    const packLabel = packSummary.label || entry.collection;
    const itemName = entry.name || entry.id;
    const resolveTagline = () => {
      const tag = localize("COLDFISH.Ecosystem.ColdTag");
      return tag && tag !== "COLDFISH.Ecosystem.ColdTag" ? `${packLabel} · ${tag}` : packLabel;
    };

    return {
      id: entry.id,
      uuid: entry.uuid,
      name: itemName,
      originalName: entry.originalName ?? null,
      documentType: entry.documentType,
      subType: shaped.type,
      img: entry.img ?? undefined,
      collection: entry.collection,
      packName: entry.packName,
      packLabel,
      system: shaped.system,
      flags: shaped.flags,
      _stats: shaped._stats,
      revisionKey: `${snapshotId}|${itemName}|${entry.img ?? ""}|${packLabel}`,
      extraProps: {
        snapshotId,
        _entry: entry,
      },
      getDragData() {
        const existing = findExistingWorldDocument(entry.uuid, entry.documentType);
        return buildColdDragData(entry, snapshotId, existing?.document);
      },
      getIcon() {
        return `<i class="${iconClassForDocType(entry.documentType)} entity-icon"></i>`;
      },
      getJournalLink() {
        return `@UUID[${entry.uuid}]{${itemName}}`;
      },
      getScript() {
        return `fromUuid("${entry.uuid}")`;
      },
      getTagline: resolveTagline,
      getTooltip() {
        return `${shaped.type ? `${shaped.type} · ` : ""}${resolveTagline()}`;
      },
      async show() {
        await openPreview(entry.uuid, { snapshotId });
      },
      async get() {
        const existing = findExistingWorldDocument(entry.uuid, entry.documentType);
        if (existing?.document) return existing.document;
        const resolved = await resolveActiveSnapshot();
        const targetSnap = snapshotId || resolved.snapshotId;
        if (!targetSnap) return null;
        const readRes = await vaultClient.readDocument(resolved.storePath, targetSnap, entry.uuid);
        const dropTargets = getDocumentDropTargets(entry.documentType);
        return toTransientDocument(readRes, dropTargets[0]);
      },
    };
  }

  /**
   * Seed sealed state and `knownColdCollections` cleanly from any already-loaded manifest.
   * @param {VaultManifest | null | undefined} manifest
   */
  function notifyManifestLoaded(manifest) {
    if (!manifest) return;
    sealedState = buildSealedModulesState(manifest);
    for (const pack of manifest.packs ?? []) {
      knownColdCollections.add(pack.collection);
    }
  }

  /**
   * Fetch `manifest.json` (and NEVER `catalog.json`) to refresh sealed state.
   * @param {boolean} [force]
   */
  async function ensureManifestLoaded(force = false) {
    const startEpoch = manifestEpoch;
    if (!force && inflightManifestLoad) {
      return inflightManifestLoad;
    }

    const loadPromise = (async () => {
      const ctx = await resolveActiveSnapshot();
      if (!ctx.snapshotId) {
        if (manifestEpoch === startEpoch) {
          sealedState = { ...EMPTY_SEALED_STATE, modules: [] };
        }
        return null;
      }
      const manifest = await vaultClient.fetchManifest(ctx.storePath, ctx.snapshotId);
      if (manifestEpoch === startEpoch) {
        notifyManifestLoaded(manifest);
      }
      return { storePath: ctx.storePath, snapshotId: ctx.snapshotId, manifest };
    })();

    inflightManifestLoad = loadPromise;
    try {
      return await loadPromise;
    } finally {
      if (inflightManifestLoad === loadPromise) {
        inflightManifestLoad = null;
      }
    }
  }

  /**
   * Return the current cached sealed module state synchronously for Mod Manager.
   * @returns {ColdVaultSealedState}
   */
  function getSealedModules() {
    return {
      active: sealedState.active,
      snapshotId: sealedState.snapshotId,
      contentHash: sealedState.contentHash,
      modules: sealedState.modules.map(m => ({ ...m, collections: [...m.collections] })),
    };
  }

  /**
   * Async loader used by Mod Manager when opening: reads only `manifest.json`, never `catalog.json`.
   * @param {{ snapshotId?: string | null, force?: boolean }} [options]
   * @returns {Promise<ColdVaultSealedState>}
   */
  async function loadSealedModules(options = {}) {
    const before = getSealedModules();
    try {
      if (options?.snapshotId) {
        const ctx = await resolveActiveSnapshot();
        const manifest = await vaultClient.fetchManifest(ctx.storePath, options.snapshotId);
        notifyManifestLoaded(manifest);
      } else {
        await ensureManifestLoaded(Boolean(options?.force));
      }
    } catch {
      return getSealedModules();
    }
    const after = getSealedModules();
    if (!sealedStatesEqual(before, after)) {
      knownColdCollections.clear();
      for (const mod of after.modules) {
        for (const col of mod.collections) {
          knownColdCollections.add(col);
        }
      }
    }
    return after;
  }

  /**
   * Synchronize `searchLib` with the currently prepared cold search items.
   * Must remain synchronous so items are present immediately inside `QuickInsert:IndexCompleted`.
   * @param {QuickInsertApi} [qiOverride]
   * @returns {number}
   */
  function applyQuickInsertSync(qiOverride) {
    const browseAllowed = Boolean(canBrowse());
    const allowSet = new Set(parseGlobalSearchPacks(getGlobalSearchPacks()));

    /** @type {VirtualSearchItemSpec[]} */
    const desiredSpecs = [];
    if (browseAllowed && allowSet.size > 0 && preparedPackBuckets.length > 0) {
      for (const bucket of preparedPackBuckets) {
        if (!allowSet.has(bucket.packSummary.collection)) continue;
        desiredSpecs.push(...bucket.quickSpecs);
      }
    }

    return qiBridge.syncSpecs(
      desiredSpecs,
      /** @type {QuickInsertApiLike | undefined} */ (qiOverride),
    );
  }

  /**
   * Synchronize Truesight read-only virtual pack provider and publication map.
   * Registers publications before packs so initial source resolution picks them up cleanly.
   * @returns {{ registered: boolean, publicationCount: number }}
   */
  function applyTruesightSync() {
    const browseAllowed = Boolean(canBrowse());
    const allowlist = parseGlobalSearchPacks(getGlobalSearchPacks());
    const enabled = browseAllowed && allowlist.length > 0 && preparedPackBuckets.length > 0;

    if (!enabled) {
      return tsBridge.sync({ enabled: false, packs: [], publications: [] });
    }

    /** @type {VirtualPackSpec[]} */
    const packs = preparedPackBuckets.map(({ packSummary, indexMap, entries }) => {
      const packTitle = packSummary.label || packSummary.collection;
      const sourceBook = resolveVirtualPackSourceBook(packSummary);
      const metaFlags = { dnd5e: { sourceBook } };
      return {
        collection: packSummary.collection,
        documentName: packSummary.documentType,
        title: packTitle,
        isVisible: () => Boolean(canBrowse()),
        delivery: "cold",
        metadata: {
          id: packSummary.collection,
          name: packSummary.packName,
          label: packTitle,
          type: packSummary.documentType,
          packageType: "module",
          packageName: packSummary.moduleId,
          flags: metaFlags,
        },
        index: indexMap,
        async getDocument(docId) {
          const entry = entries.find(e => e.id === docId);
          if (!entry) return null;
          return findExistingWorldDocument(entry.uuid, entry.documentType)?.document ?? null;
        },
      };
    });

    return tsBridge.sync({
      enabled: true,
      packs,
      publications: preparedPublications,
    });
  }

  function resetPreparedData() {
    preparedDatasetKey = "";
    preparedSnapshotId = null;
    preparedPublications = [];
    preparedPackBuckets = [];
  }

  /**
   * Clear in-memory caches and active partner registrations when switching snapshots or store paths.
   */
  function clearState() {
    manifestEpoch += 1;
    syncSeq += 1;
    inflightManifestLoad = null;
    sealedState = { ...EMPTY_SEALED_STATE, modules: [] };
    knownColdCollections.clear();
    resetPreparedData();
    qiBridge.clear();
    tsBridge.clear();
  }

  /**
   * Synchronize Quick Insert & Truesight against current settings and active snapshot.
   * When `allowPlayerBrowse === false` or `globalSearchPacks` is empty, does zero catalog fetches.
   * @param {{ snapshotId?: string | null }} [options]
   * @returns {Promise<ColdEcosystemSyncSummary>}
   */
  async function syncEcosystem(options = {}) {
    const seq = ++syncSeq;
    const run = async () => {
      const browseAllowed = Boolean(canBrowse());
      const allowlist = parseGlobalSearchPacks(getGlobalSearchPacks());
      for (const col of allowlist) {
        knownColdCollections.add(col);
      }

      if (!browseAllowed || allowlist.length === 0) {
        resetPreparedData();
        const qiCount = applyQuickInsertSync();
        const tsRes = applyTruesightSync();
        const summary = {
          snapshotId: lastSummary.snapshotId,
          canBrowse: browseAllowed,
          selectedPacks: [],
          quickInsertCount: qiCount,
          truesightRegistered: tsRes.registered,
          publicationCount: tsRes.publicationCount,
        };
        if (seq === syncSeq) lastSummary = summary;
        return summary;
      }

      /** @type {{ storePath: string, snapshotId: string, manifest: VaultManifest } | null} */
      let loadedManifest = null;
      if (options?.snapshotId) {
        const ctx = await resolveActiveSnapshot();
        const manifest = await vaultClient.fetchManifest(ctx.storePath, options.snapshotId);
        notifyManifestLoaded(manifest);
        loadedManifest = { storePath: ctx.storePath, snapshotId: options.snapshotId, manifest };
      } else {
        loadedManifest = await ensureManifestLoaded(false);
      }

      if (seq !== syncSeq) return lastSummary;

      if (!loadedManifest) {
        resetPreparedData();
        const qiCount = applyQuickInsertSync();
        const tsRes = applyTruesightSync();
        const summary = {
          snapshotId: null,
          canBrowse: browseAllowed,
          selectedPacks: [],
          quickInsertCount: qiCount,
          truesightRegistered: tsRes.registered,
          publicationCount: tsRes.publicationCount,
        };
        lastSummary = summary;
        return summary;
      }

      const { storePath, snapshotId, manifest } = loadedManifest;
      const activeModules = getActiveModuleIds();
      const selectedPacks = selectGlobalSearchPacks(manifest, allowlist, activeModules);
      if (selectedPacks.length === 0) {
        resetPreparedData();
        const qiCount = applyQuickInsertSync();
        const tsRes = applyTruesightSync();
        const summary = {
          snapshotId,
          canBrowse: browseAllowed,
          selectedPacks: [],
          quickInsertCount: qiCount,
          truesightRegistered: tsRes.registered,
          publicationCount: tsRes.publicationCount,
        };
        lastSummary = summary;
        return summary;
      }

      const selectedCollections = selectedPacks.map(p => p.collection);
      const nextKey = `${storePath}|${snapshotId}|${manifest.contentHash}|${selectedCollections.join(",")}`;

      if (preparedDatasetKey !== nextKey) {
        const allEntries = await vaultClient.fetchCatalog(storePath, snapshotId);
        if (seq !== syncSeq) return lastSummary;

        const selectedSet = new Set(selectedCollections);
        /** @type {Map<string, ColdIndexEntry[]>} */
        const byCollection = new Map();
        for (const entry of allEntries) {
          knownColdCollections.add(entry.collection);
          if (!selectedSet.has(entry.collection)) continue;
          let bucket = byCollection.get(entry.collection);
          if (!bucket) {
            bucket = [];
            byCollection.set(entry.collection, bucket);
          }
          bucket.push(entry);
        }

        preparedDatasetKey = nextKey;
        preparedSnapshotId = snapshotId;
        preparedPublications = buildTruesightPublicationInputs(manifest, selectedPacks, { localize });
        preparedPackBuckets = selectedPacks.map(packSummary => {
          const entries = byCollection.get(packSummary.collection) ?? [];
          /** @type {Map<string, Record<string, any>>} */
          const indexMap = new Map();
          /** @type {VirtualSearchItemSpec[]} */
          const quickSpecs = [];
          for (const entry of entries) {
            const shaped = reconstructIndexDocumentShape(entry);
            indexMap.set(entry.id, shaped);
            quickSpecs.push(buildColdSearchSpec(entry, packSummary, snapshotId, shaped));
          }
          return {
            packSummary,
            entries,
            indexMap,
            quickSpecs,
          };
        });
      }

      lastSummary = {
        snapshotId,
        canBrowse: browseAllowed,
        selectedPacks: selectedCollections,
        quickInsertCount: 0,
        truesightRegistered: false,
        publicationCount: 0,
      };

      const qiCount = applyQuickInsertSync();
      const tsRes = applyTruesightSync();
      lastSummary = {
        snapshotId,
        canBrowse: browseAllowed,
        selectedPacks: selectedCollections,
        quickInsertCount: qiCount,
        truesightRegistered: tsRes.registered,
        publicationCount: tsRes.publicationCount,
      };
      return lastSummary;
    };

    const pendingSync = run();
    activeSyncPromise = pendingSync;
    try {
      return await pendingSync;
    } finally {
      if (activeSyncPromise === pendingSync) activeSyncPromise = null;
    }
  }

  /**
   * Synchronous handler for `QuickInsert:IndexCompleted`.
   * Re-injects any already-prepared opted-in cold items before Truesight runs its deferred read,
   * and triggers async catalog preparation when configured but not yet hydrated.
   * @param {QuickInsertApi} [qiOverride]
   * @returns {number}
   */
  function onQuickInsertIndexCompleted(qiOverride) {
    const allowlist = parseGlobalSearchPacks(getGlobalSearchPacks());
    if (!canBrowse() || allowlist.length === 0) {
      return 0;
    }
    if (preparedPackBuckets.length > 0 && qiBridge.hasPreparedSpecs()) {
      const injected = qiBridge.reapply(/** @type {QuickInsertApiLike | undefined} */ (qiOverride));
      lastSummary = { ...lastSummary, quickInsertCount: injected };
      return injected;
    }
    if (!activeSyncPromise) {
      void syncEcosystem().catch(() => {});
    }
    return 0;
  }

  /**
   * Install idempotent `fromDropData` interceptors across supported Foundry document classes
   * for Drop-to-Thaw from Quick Insert, Slow Insert, or Cold Catalog rows.
   * With libWrapper active the interceptors are registered as Cold Fish-owned `MIXED` wrappers.
   * @returns {number} Number of newly intercepted document classes/targets
   */
  function installDropInterceptors() {
    return installDocumentDropInterceptor({
      symbolKey: DROP_SYMBOL_KEY,
      packageId: PROVIDER_ID,
      documentTypes: SUPPORTED_THAW_DOCUMENT_TYPES,
      getTargets: getDocumentDropTargets,
      match(data) {
        const cold = isColdDropPayload(data, knownColdCollections);
        if (!cold || hasLivePack(cold.collection)) return null;
        return cold;
      },
      async handle({ docType, matched: cold, DocumentClass }) {
        if (!canBrowse()) {
          notify("warn", localize("COLDFISH.Browser.Error.PlayerDisabled"));
          return null;
        }

        const targetDocType = cold.docType ?? docType;
        if (!isSupportedThawDocumentType(targetDocType)) {
          notify(
            "warn",
            localize("COLDFISH.Thaw.UnsupportedReason", { type: targetDocType }),
          );
          return null;
        }

        const existing = findExistingWorldDocument(cold.uuid, targetDocType);
        if (existing?.document) {
          return existing.document;
        }

        try {
          if (canThawDocumentType(targetDocType)) {
            const res = await thawEntry(cold.uuid, {
              snapshotId: cold.snapshotId,
              openSheet: false,
            });
            return res.rootDocument ?? null;
          }

          // Player fallback: allow dropping standalone Item entries onto owned Character Sheets
          // without requiring world-level ITEM_CREATE permission.
          if (targetDocType === "Item") {
            const ctx = await resolveActiveSnapshot();
            const targetSnap = cold.snapshotId || ctx.snapshotId;
            if (!targetSnap) {
              throw new Error(localize("COLDFISH.Error.NoActiveSnapshot"));
            }
            const readRes = await vaultClient.readDocument(ctx.storePath, targetSnap, cold.uuid);
            if ((readRes.entry.deps?.length ?? 0) === 0 && typeof DocumentClass === "function") {
              return toTransientDocument(readRes, DocumentClass);
            }
          }

          notify("warn", localize("COLDFISH.Thaw.Error.PermissionDenied"));
          return null;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error(`${PROVIDER_ID} | Failed to thaw dropped cold entry "${cold.uuid}"`, error);
          notify("error", msg);
          return null;
        }
      },
    });
  }

  return {
    getSealedModules,
    loadSealedModules,
    notifyManifestLoaded,
    clearState,
    syncEcosystem,
    onQuickInsertIndexCompleted,
    installDropInterceptors,
    getStatusSummary: () => ({ ...lastSummary, selectedPacks: [...lastSummary.selectedPacks] }),
    getKnownCollections: () => new Set(knownColdCollections),
  };
}
