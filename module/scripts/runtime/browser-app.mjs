// @ts-check

import {
  computeCacheHitRate,
  isCatalogEntryThawed,
  reconcileCatalogFilter,
} from "../domain/catalog-index.mjs";
import { buildColdDragData, formatColdSourceSkipReason, parseGlobalSearchPacks } from "../domain/ecosystem.mjs";
import { sanitizeMediaPath } from "../domain/preview-model.mjs";
import { isSupportedThawDocumentType } from "../domain/thaw-prepare.mjs";
import { resolveDataRoute } from "./vault-loader.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').BrowserSealOptions} BrowserSealOptions
 * @typedef {import('../../../types/vault.d.ts').BrowserSealResult} BrowserSealResult
 * @typedef {import('../../../types/vault.d.ts').ColdCatalogFacets} ColdCatalogFacets
 * @typedef {import('../../../types/vault.d.ts').ColdCatalogFilter} ColdCatalogFilter
 * @typedef {import('../../../types/vault.d.ts').ColdEcosystemSyncSummary} ColdEcosystemSyncSummary
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdPackSummary} ColdPackSummary
 * @typedef {import('../../../types/vault.d.ts').ColdSourceDisablePlan} ColdSourceDisablePlan
 * @typedef {import('../../../types/vault.d.ts').ColdSourceDisableResult} ColdSourceDisableResult
 * @typedef {import('../../../types/vault.d.ts').LiveWorldAuditResult} LiveWorldAuditResult
 * @typedef {import('../../../types/vault.d.ts').LruCacheStats} LruCacheStats
 * @typedef {import('../../../types/vault.d.ts').ModuleAuditRecord} ModuleAuditRecord
 * @typedef {import('../../../types/vault.d.ts').SealProgressEvent} SealProgressEvent
 * @typedef {import('../../../types/vault.d.ts').ThawOptions} ThawOptions
 * @typedef {import('../../../types/vault.d.ts').ThawResult} ThawResult
 * @typedef {import('../../../types/vault.d.ts').VaultManifest} VaultManifest
 * @typedef {import('../../../types/vault.d.ts').VaultRegistry} VaultRegistry
 * @typedef {import('../../../types/vault.d.ts').VaultRegistryFetchResult} VaultRegistryFetchResult
 * @typedef {import('../../../types/vault.d.ts').VaultRegistrySnapshotEntry} VaultRegistrySnapshotEntry
 */

const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 120;
const WORLD_REFRESH_DEBOUNCE_MS = 60;

const WATCHED_WORLD_DOC_HOOKS = /** @type {const} */ ([
  "createItem",
  "deleteItem",
  "createActor",
  "deleteActor",
  "createJournalEntry",
  "deleteJournalEntry",
  "createRollTable",
  "deleteRollTable",
  "createScene",
  "deleteScene",
  "createMacro",
  "deleteMacro",
  "createPlaylist",
  "deletePlaylist",
  "createCards",
  "deleteCards",
]);

/** @typedef {"coldFishSnapshotChanged" | "coldFishGlobalSearchChanged" | "updateSetting" | (typeof WATCHED_WORLD_DOC_HOOKS)[number]} BrowserHookName */

/**
 * @param {string} tag
 * @param {string | null} [text]
 * @param {string | null} [cls]
 * @returns {HTMLElement}
 */
function el(tag, text = null, cls = null) {
  const node = document.createElement(tag);
  if (text !== null && text !== undefined) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
}

/**
 * Safely read numeric scrollTop across real DOM and test mock elements.
 * @param {unknown} node
 * @returns {number}
 */
function readScrollTop(node) {
  const candidate = /** @type {{ scrollTop?: unknown } | null} */ (node);
  return candidate && typeof candidate.scrollTop === "number" && Number.isFinite(candidate.scrollTop)
    ? candidate.scrollTop
    : 0;
}

/**
 * Safely restore numeric scrollTop across real DOM and test mock elements.
 * @param {unknown} node
 * @param {number} value
 */
function writeScrollTop(node, value) {
  const candidate = /** @type {{ scrollTop?: unknown } | null} */ (node);
  if (candidate && typeof candidate.scrollTop === "number") {
    candidate.scrollTop = Math.max(0, value);
  }
}

/**
 * @param {number} bytes
 * @returns {string}
 */
function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * @param {string} iso
 * @returns {string}
 */
function formatTimestamp(iso) {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toISOString().replace("T", " ").slice(0, 19);
}

/**
 * @param {string} docType
 * @returns {string}
 */
function iconClassForDocType(docType) {
  switch (docType) {
    case "Actor":
      return "fa-solid fa-user-secret";
    case "Item":
      return "fa-solid fa-suitcase";
    case "JournalEntry":
      return "fa-solid fa-book-open";
    case "RollTable":
      return "fa-solid fa-table-list";
    case "Scene":
      return "fa-solid fa-map";
    case "Macro":
      return "fa-solid fa-terminal";
    case "Playlist":
      return "fa-solid fa-music";
    case "Cards":
      return "fa-solid fa-clone";
    default:
      return "fa-solid fa-snowflake";
  }
}

/**
 * Detect active partner modules cleanly with zero hard dependency.
 * @returns {Array<{ name: string, active: boolean }>}
 */
function detectEcosystemPartners() {
  const modules = typeof game !== "undefined" ? game?.modules : undefined;
  const isModActive = (/** @type {string} */ id) => Boolean(modules?.get?.(id)?.active);
  return [
    { name: "Quick Insert", active: Boolean(globalThis.QuickInsert || isModActive("quick-insert")) },
    { name: "Truesight", active: isModActive("truesight") },
    { name: "Slow Insert", active: isModActive("slow-insert") },
    { name: "Mod Manager", active: isModActive("mod-manager") },
  ];
}

/**
 * @returns {typeof foundry.applications.api.ApplicationV2}
 */
function getApplicationV2Base() {
  return /** @type {typeof foundry.applications.api.ApplicationV2} */ (
    typeof foundry !== "undefined" && foundry?.applications?.api?.ApplicationV2
      ? foundry.applications.api.ApplicationV2
      : class {}
  );
}

/**
 * Build the Foundry V13 ApplicationV2 singleton for browsing cold packs, monitoring shard LRU telemetry,
 * and switching immutable cold snapshots (GM).
 * @param {{
 *   resolveActiveSnapshot: (snapshotId?: string | null) => Promise<{ storePath: string, snapshotId: string | null }>,
 *   getSettings: () => { vaultStorePath: string, activeSnapshotId: string | null, cacheBudgetMb: number, cacheIdleMinutes: number, allowPlayerBrowse: boolean },
 *   listSnapshots: () => Promise<VaultRegistryFetchResult>,
 *   activateSnapshot: (snapshotId: string | null) => Promise<{ snapshotId: string | null }>,
 *   getManifest: (snapshotId?: string | null) => Promise<VaultManifest>,
 *   getCatalogFacets: (options?: { snapshotId?: string | null }) => Promise<ColdCatalogFacets>,
 *   searchCatalog: (filter?: ColdCatalogFilter, options?: { snapshotId?: string | null }) => Promise<{ total: number, entries: ColdIndexEntry[] }>,
 *   openPreview: (uuid: string, options?: { snapshotId?: string | null }) => Promise<unknown>,
 *   thawEntry: (uuid: string, options?: ThawOptions) => Promise<ThawResult>,
 *   findExistingWorldDocument: (sourceUuid: string, documentType: string) => { uuid: string, id: string, document: unknown } | null,
 *   collectThawedSourceUuids: () => Set<string>,
 *   canThawDocumentType?: (docType: string) => boolean,
 *   getCacheStats: () => LruCacheStats,
 *   pruneCache: () => number,
 *   clearShardCache: () => void,
 *   getGlobalSearchPacks?: () => string[],
 *   setGlobalSearchPacks?: (collections: string[]) => Promise<string[]>,
 *   getEcosystemStatus?: () => ColdEcosystemSyncSummary,
 *   inspectSealedSourceModules?: (options?: { snapshotId?: string | null, force?: boolean }) => Promise<ColdSourceDisablePlan>,
 *   disableSealedSourceModules?: (options?: { snapshotId?: string | null, preferFallback?: boolean }) => Promise<ColdSourceDisableResult>,
 *   hasModManagerApi?: () => boolean,
 *   promptWorldReload?: (pendingCount: number) => Promise<boolean>,
 *   runLiveAudit?: (options?: { onProgress?: (event: SealProgressEvent) => void, signal?: AbortSignal }) => Promise<LiveWorldAuditResult>,
 *   sealColdSnapshot?: (options: BrowserSealOptions) => Promise<BrowserSealResult>,
 *   archiveSnapshot?: (snapshotId: string, options?: { promoteDefaultTo?: string | null }) => Promise<VaultRegistry>,
 *   confirmAction?: (options: { title: string, content: HTMLElement | string, yesLabel: string, noLabel: string }) => Promise<boolean>,
 *   getUser?: () => { id?: string, isGM?: boolean } | null | undefined,
 *   getRoute?: (relPath: string) => string,
 *   localize?: (key: string) => string,
 *   format?: (key: string, data?: Record<string, unknown>) => string,
 *   notify?: (level: "info" | "warn" | "error", msg: string) => void,
 * }} deps
 */
export function createColdVaultBrowserAppClass(deps) {
  const {
    resolveActiveSnapshot,
    getSettings,
    listSnapshots,
    activateSnapshot,
    getManifest,
    getCatalogFacets,
    searchCatalog,
    openPreview,
    thawEntry,
    findExistingWorldDocument,
    collectThawedSourceUuids,
    canThawDocumentType = () => true,
    getCacheStats,
    pruneCache,
    clearShardCache,
    getGlobalSearchPacks = () => [],
    setGlobalSearchPacks = null,
    getEcosystemStatus = null,
    inspectSealedSourceModules = null,
    disableSealedSourceModules = null,
    hasModManagerApi = null,
    promptWorldReload = null,
    runLiveAudit = null,
    sealColdSnapshot = null,
    archiveSnapshot = null,
    confirmAction = null,
    getUser = () => (typeof game !== "undefined" ? game?.user : undefined),
    getRoute,
    localize = key => (typeof game !== "undefined" ? game?.i18n?.localize?.(key) ?? key : key),
    format = (key, data = {}) => {
      const i18n = typeof game !== "undefined" ? game?.i18n : undefined;
      if (typeof i18n?.format === "function") {
        /** @type {Record<string, string>} */
        const formatted = {};
        for (const [k, v] of Object.entries(data)) {
          if (v !== undefined) formatted[k] = String(v);
        }
        return i18n.format(key, formatted);
      }
      return localize(key);
    },
    notify = (level, msg) => (typeof ui !== "undefined" ? ui?.notifications?.[level]?.(msg) : undefined),
  } = deps;

  const t = (/** @type {string} */ key) => localize(key);
  const tf = (/** @type {string} */ key, /** @type {Record<string, unknown>} */ data) => format(key, data);

  /**
   * @param {{ title: string, content: HTMLElement | string, yesLabel: string, noLabel: string }} options
   * @returns {Promise<boolean>}
   */
  async function confirmWithDialog(options) {
    if (typeof confirmAction === "function") {
      return Boolean(await confirmAction(options));
    }
    const DialogV2 =
      typeof foundry !== "undefined" ? foundry?.applications?.api?.DialogV2 : undefined;
    if (typeof DialogV2?.confirm === "function") {
      return Boolean(
        await DialogV2.confirm({
          modal: true,
          rejectClose: false,
          window: { title: options.title },
          content: /** @type {string} */ (/** @type {unknown} */ (options.content)),
          yes: { label: options.yesLabel },
          no: { label: options.noLabel, default: true },
        }),
      );
    }
    return false;
  }

  /**
   * @param {string | null | undefined} src
   * @returns {string | null}
   */
  function mediaUrl(src) {
    const safe = sanitizeMediaPath(src);
    if (!safe) return null;
    if (/^(https?:)?\//i.test(safe)) return safe;
    return resolveDataRoute(safe, getRoute);
  }

  const BaseApp = getApplicationV2Base();

  return class ColdVaultBrowserApp extends BaseApp {
    static DEFAULT_OPTIONS = {
      id: "cold-fish-browser",
      classes: ["cold-fish-app", "cold-fish-browser"],
      window: {
        title: "COLDFISH.Browser.Title",
        icon: "fa-solid fa-snowflake",
        resizable: true,
        minimizable: true,
      },
      position: {
        width: 920,
        height: 680,
      },
    };

    /**
     * @param {foundry.applications.api.ApplicationV2.DefaultOptions & { initialTab?: "catalog" | "manage" | "seal" }} [options]
     */
    constructor(options = {}) {
      super(options);
      /** @type {"catalog" | "manage" | "seal"} */
      this._activeTab =
        options.initialTab === "manage"
          ? "manage"
          : options.initialTab === "seal"
            ? "seal"
            : "catalog";
      /** @type {ColdCatalogFilter} */
      this._filter = {
        text: "",
        moduleId: null,
        collection: null,
        documentType: null,
        thawedState: "all",
      };
      this._page = 0;
      /** @type {string | null} */
      this._previousSnapshotId = null;
      /** @type {HTMLElement | null} */
      this._shellRoot = null;
      /** @type {HTMLInputElement | null} */
      this._searchInput = null;
      /** @type {((tab: "catalog" | "manage" | "seal") => void) | null} */
      this._setTabImpl = null;
      /** @type {(() => Promise<{ ok: true } | { ok: false, error: string }>) | null} */
      this._refreshSnapshotAndCatalogImpl = null;
      /** @type {(() => Promise<void>) | null} */
      this._refreshWorldThawedImpl = null;
      /** @type {(() => void) | null} */
      this._refreshTelemetryImpl = null;
      /** @type {(() => void) | null} */
      this._refreshGlobalSearchImpl = null;
      /** @type {(() => Promise<void>) | null} */
      this._refreshOffloadStatusImpl = null;
      /** @type {(() => void) | null} */
      this._resetSealStateImpl = null;
      /** @type {AbortController | null} */
      this._sealAbortController = null;
      /** @type {Array<[BrowserHookName, number]>} */
      this._hookIds = [];
      /** @type {ReturnType<typeof setTimeout> | null} */
      this._searchTimer = null;
      /** @type {ReturnType<typeof setTimeout> | null} */
      this._worldRefreshTimer = null;
      this._disposed = false;
      this._switchingSnapshot = false;
    }

    /**
     * Switch active tab cleanly without recreating inputs or losing DOM state.
     * @param {"catalog" | "manage" | "seal"} tab
     */
    setTab(tab) {
      const normalized = tab === "manage" ? "manage" : tab === "seal" ? "seal" : "catalog";
      this._activeTab = normalized;
      this._setTabImpl?.(normalized);
    }

    /**
     * Build the persistent browser shell once per open session and update panels in-place.
     * @returns {Promise<HTMLElement>}
     */
    async _renderHTML() {
      this._disposed = false;
      if (this._shellRoot) {
        return this._shellRoot;
      }

      const root = el("div", null, "cold-fish-browser-root");
      this._shellRoot = root;

      /** @type {string | null} */
      let resolvedSnapshotId = null;
      /** @type {VaultManifest | null} */
      let currentManifest = null;
      /** @type {VaultRegistryFetchResult | null} */
      let registryState = null;
      /** @type {ColdCatalogFacets} */
      let currentFacets = { modules: [], collections: [], documentTypes: [] };
      /** @type {Map<string, string>} */
      let packLabels = new Map();
      /** @type {Set<string>} */
      let thawedUuids = collectThawedSourceUuids();
      let catalogReqSeq = 0;
      let refreshSeq = 0;
      let busyThawUuid = /** @type {string | null} */ (null);
      /** @type {{ level: "info" | "error", text: string } | null} */
      let statusBanner = null;
      /** @type {ColdSourceDisablePlan | null} */
      let currentOffloadPlan = null;
      let busyOffload = false;

      const hasSealFeature = () =>
        Boolean(getUser()?.isGM && typeof runLiveAudit === "function" && typeof sealColdSnapshot === "function");

      // Header with tabs & summary pill
      const headerBar = el("div", null, "cf-browser-header");
      const tabGroup = el("div", null, "cf-tab-group");

      const catalogTabBtn = document.createElement("button");
      catalogTabBtn.type = "button";
      catalogTabBtn.className = "cf-tab-btn";
      catalogTabBtn.setAttribute("data-tab", "catalog");
      catalogTabBtn.textContent = t("COLDFISH.Browser.Tab.Catalog");

      const manageTabBtn = document.createElement("button");
      manageTabBtn.type = "button";
      manageTabBtn.className = "cf-tab-btn";
      manageTabBtn.setAttribute("data-tab", "manage");
      manageTabBtn.textContent = t("COLDFISH.Browser.Tab.Manage");

      /** @type {HTMLButtonElement | null} */
      let sealTabBtn = null;
      if (hasSealFeature()) {
        sealTabBtn = document.createElement("button");
        sealTabBtn.type = "button";
        sealTabBtn.className = "cf-tab-btn";
        sealTabBtn.setAttribute("data-tab", "seal");
        sealTabBtn.textContent = t("COLDFISH.Browser.Tab.Seal");
        tabGroup.append(catalogTabBtn, manageTabBtn, sealTabBtn);
      } else {
        tabGroup.append(catalogTabBtn, manageTabBtn);
      }

      const summaryPill = el("div", "", "cf-header-summary");
      headerBar.append(tabGroup, summaryPill);

      const bannerHost = el("div", null, "cf-browser-banner-host");

      // Panel 1: Catalog
      const catalogPane = el("div", null, "cf-browser-pane cf-catalog-pane");
      const offloadStrip = el("div", null, "cf-offload-strip");
      offloadStrip.hidden = true;

      const filterBar = el("div", null, "cf-filter-bar");
      const searchInput = document.createElement("input");
      searchInput.type = "search";
      searchInput.className = "cf-filter-search";
      searchInput.setAttribute("data-role", "search-input");
      searchInput.setAttribute("aria-label", t("COLDFISH.Browser.Filter.SearchLabel"));
      searchInput.placeholder = t("COLDFISH.Browser.Filter.SearchPlaceholder");
      searchInput.value = this._filter.text ?? "";
      this._searchInput = searchInput;

      const moduleSelect = document.createElement("select");
      moduleSelect.className = "cf-filter-select";
      moduleSelect.setAttribute("data-role", "module-filter");
      moduleSelect.setAttribute("aria-label", t("COLDFISH.Browser.Filter.Module"));

      const packSelect = document.createElement("select");
      packSelect.className = "cf-filter-select";
      packSelect.setAttribute("data-role", "pack-filter");
      packSelect.setAttribute("aria-label", t("COLDFISH.Browser.Filter.Pack"));

      const typeSelect = document.createElement("select");
      typeSelect.className = "cf-filter-select";
      typeSelect.setAttribute("data-role", "type-filter");
      typeSelect.setAttribute("aria-label", t("COLDFISH.Browser.Filter.DocType"));

      const thawedSelect = document.createElement("select");
      thawedSelect.className = "cf-filter-select";
      thawedSelect.setAttribute("data-role", "thawed-filter");
      thawedSelect.setAttribute("aria-label", t("COLDFISH.Browser.Filter.ThawedState"));
      for (const [val, key] of [
        ["all", "COLDFISH.Browser.Filter.StateAll"],
        ["cold", "COLDFISH.Browser.Filter.StateCold"],
        ["thawed", "COLDFISH.Browser.Filter.StateThawed"],
      ]) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = t(key);
        thawedSelect.append(opt);
      }
      thawedSelect.value = this._filter.thawedState ?? "all";

      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "cf-btn";
      resetBtn.setAttribute("data-action", "reset-filters");
      resetBtn.textContent = t("COLDFISH.Browser.Filter.Reset");

      filterBar.append(searchInput, moduleSelect, packSelect, typeSelect, thawedSelect, resetBtn);

      const countLine = el("div", "", "cf-catalog-meta");
      const listHost = el("div", null, "cf-catalog-list");

      const pagerBar = el("div", null, "cf-pager-bar");
      const prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "cf-btn";
      prevBtn.setAttribute("data-action", "prev-page");
      prevBtn.textContent = `← ${t("COLDFISH.Browser.Page.Prev")}`;

      const pageInfo = el("span", "", "cf-page-info");

      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "cf-btn";
      nextBtn.setAttribute("data-action", "next-page");
      nextBtn.textContent = `${t("COLDFISH.Browser.Page.Next")} →`;

      pagerBar.append(prevBtn, pageInfo, nextBtn);
      catalogPane.append(offloadStrip, filterBar, countLine, listHost, pagerBar);

      // Panel 2: Snapshots, Global Search Opt-In & Cache Management
      const managePane = el("div", null, "cf-browser-pane cf-manage-pane");
      const offloadSection = el("section", null, "cf-panel cf-offload-panel");
      offloadSection.hidden = true;
      const telemetrySection = el("section", null, "cf-panel");
      const ecosystemSection = el("section", null, "cf-panel cf-ecosystem-panel");
      const snapshotsSection = el("section", null, "cf-panel");
      managePane.append(offloadSection, telemetrySection, ecosystemSection, snapshotsSection);

      // Panel 3: In-Foundry Admission Scan & Cold Sealing (GM only)
      const sealPane = el("div", null, "cf-browser-pane cf-seal-pane");
      sealPane.hidden = true;

      let draftWhitelist = new Set(parseGlobalSearchPacks(getGlobalSearchPacks()));
      let dirtyWhitelist = false;
      let whitelistQuery = "";
      let busyWhitelist = false;
      let busyArchive = false;
      let savedCatalogScrollTop = 0;
      let savedManageScrollTop = 0;
      let savedWhitelistScrollTop = 0;
      let savedSealScrollTop = 0;
      let savedSealListScrollTop = 0;
      /** @type {HTMLElement | null} */
      let currentWhitelistListEl = null;
      /** @type {HTMLElement | null} */
      let currentSealListEl = null;

      /** @type {LiveWorldAuditResult | null} */
      let currentAudit = null;
      let sealSnapshotId = "";
      let lastSuggestedId = "";
      let sealFilterQuery = "";
      let busyAudit = false;
      let busySeal = false;
      /** @type {SealProgressEvent | null} */
      let sealProgress = null;
      /** @type {{ snapshotId: string, manifest: VaultManifest, warningsCount: number } | null} */
      let lastSealSummary = null;
      /** @type {string | null} */
      let sealError = null;
      /** @type {Set<string>} */
      const selectedFreshModules = new Set();
      /** @type {Set<string>} */
      const selectedCarryModules = new Set();
      /** @type {HTMLElement | null} */
      let sealProgressBoxEl = null;
      /** @type {HTMLElement | null} */
      let sealProgressFillEl = null;
      /** @type {HTMLElement | null} */
      let sealProgressLabelEl = null;

      root.append(headerBar, bannerHost, catalogPane, managePane, sealPane);

      /**
       * Preserve manage pane scroll across in-place section re-renders.
       * @param {() => void} fn
       */
      const withPreservedManageScroll = fn => {
        const prevManageTop = managePane.hidden ? savedManageScrollTop : readScrollTop(managePane);
        fn();
        savedManageScrollTop = prevManageTop;
        if (!managePane.hidden) {
          writeScrollTop(managePane, prevManageTop);
        }
      };

      /**
       * Preserve seal pane & module list scroll across in-place re-renders.
       * @param {() => void} fn
       */
      const withPreservedSealScroll = fn => {
        const prevPaneTop = sealPane.hidden ? savedSealScrollTop : readScrollTop(sealPane);
        const prevListTop =
          currentSealListEl && !sealPane.hidden ? readScrollTop(currentSealListEl) : savedSealListScrollTop;
        fn();
        savedSealScrollTop = prevPaneTop;
        savedSealListScrollTop = prevListTop;
        if (!sealPane.hidden) {
          writeScrollTop(sealPane, prevPaneTop);
          if (currentSealListEl) {
            writeScrollTop(currentSealListEl, prevListTop);
          }
        }
      };

      const renderBanner = () => {
        bannerHost.replaceChildren();
        if (!statusBanner) return;
        const cls = statusBanner.level === "error" ? "cf-banner cf-banner-error" : "cf-banner cf-banner-success";
        bannerHost.append(el("div", statusBanner.text, cls));
      };

      const renderHeaderSummary = () => {
        const stats = getCacheStats();
        const snapText = resolvedSnapshotId ?? t("COLDFISH.Browser.None");
        summaryPill.textContent = tf("COLDFISH.Browser.HeaderSummary", {
          snapshot: snapText,
          entries: stats.entries,
          maxEntries: stats.maxEntries,
          used: formatByteSize(stats.bytes),
          budget: formatByteSize(stats.maxBytes),
        });
      };

      const renderTelemetry = () => withPreservedManageScroll(() => {
        renderHeaderSummary();
        telemetrySection.replaceChildren();

        const titleRow = el("div", null, "cf-section-head");
        titleRow.append(el("h3", t("COLDFISH.Browser.Cache.Title"), "cf-panel-title"));

        const btnRow = el("div", null, "cf-toolbar-actions");
        const refreshStatsBtn = document.createElement("button");
        refreshStatsBtn.type = "button";
        refreshStatsBtn.className = "cf-btn";
        refreshStatsBtn.setAttribute("data-action", "refresh-stats");
        refreshStatsBtn.textContent = t("COLDFISH.Browser.Cache.Refresh");
        refreshStatsBtn.addEventListener("click", () => renderTelemetry());

        const pruneBtn = document.createElement("button");
        pruneBtn.type = "button";
        pruneBtn.className = "cf-btn";
        pruneBtn.setAttribute("data-action", "prune-cache");
        pruneBtn.textContent = t("COLDFISH.Browser.Cache.Prune");
        pruneBtn.addEventListener("click", () => {
          const removed = pruneCache();
          statusBanner = {
            level: "info",
            text: tf("COLDFISH.Browser.Cache.PrunedNotice", { count: removed }),
          };
          renderBanner();
          renderTelemetry();
        });

        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "cf-btn cf-btn-primary";
        clearBtn.setAttribute("data-action", "clear-shard-cache");
        clearBtn.textContent = t("COLDFISH.Browser.Cache.Clear");
        clearBtn.addEventListener("click", () => {
          clearShardCache();
          statusBanner = { level: "info", text: t("COLDFISH.Browser.Cache.ClearedNotice") };
          renderBanner();
          renderTelemetry();
        });

        btnRow.append(refreshStatsBtn, pruneBtn, clearBtn);
        titleRow.append(btnRow);
        telemetrySection.append(titleRow);

        const stats = getCacheStats();
        const hitRate = computeCacheHitRate(stats);
        const pct =
          stats.maxBytes > 0 ? Math.min(100, Math.round((stats.bytes / stats.maxBytes) * 1000) / 10) : 0;

        const meterWrap = el("div", null, "cf-meter-wrap");
        const meterBar = el("div", null, "cf-meter-track");
        const meterFill = el("div", null, "cf-meter-fill");
        meterFill.style.width = `${pct}%`;
        meterBar.append(meterFill);
        meterWrap.append(
          meterBar,
          el(
            "div",
            `${formatByteSize(stats.bytes)} / ${formatByteSize(stats.maxBytes)} (${pct}%)`,
            "cf-meter-label",
          ),
        );
        telemetrySection.append(meterWrap);

        const metricsGrid = el("div", null, "cf-metrics-grid");
        const settings = getSettings();
        const cards = [
          [t("COLDFISH.Browser.Cache.Metric.Shards"), `${stats.entries} / ${stats.maxEntries}`],
          [t("COLDFISH.Browser.Cache.Metric.Bytes"), `${formatByteSize(stats.bytes)} / ${formatByteSize(stats.maxBytes)}`],
          [
            t("COLDFISH.Browser.Cache.Metric.HitRate"),
            hitRate !== null ? `${hitRate}% (${stats.hits}/${stats.hits + stats.misses})` : t("COLDFISH.Browser.Cache.NoLookups"),
          ],
          [t("COLDFISH.Browser.Cache.Metric.Evictions"), String(stats.evictions)],
          [
            t("COLDFISH.Browser.Cache.Metric.Expired"),
            tf("COLDFISH.Browser.Cache.ExpiredValue", {
              count: stats.expired,
              minutes: settings.cacheIdleMinutes,
            }),
          ],
          [t("COLDFISH.Browser.Cache.Metric.Oversize"), String(stats.rejectedOversize)],
        ];
        for (const [label, val] of cards) {
          const card = el("div", null, "cf-metric-card");
          card.append(el("div", val, "cf-metric-val"), el("div", label, "cf-metric-label"));
          metricsGrid.append(card);
        }
        telemetrySection.append(metricsGrid);
      });

      const renderSnapshotsPanel = () => withPreservedManageScroll(() => {
        snapshotsSection.replaceChildren();
        const settings = getSettings();
        const isGM = Boolean(getUser()?.isGM);
        const regActiveId = registryState?.ok ? registryState.registry?.activeSnapshotId ?? null : null;
        const overridden = Boolean(settings.activeSnapshotId);

        const headRow = el("div", null, "cf-section-head");
        headRow.append(el("h3", t("COLDFISH.Browser.Snapshots.Title"), "cf-panel-title"));

        const headActions = el("div", null, "cf-toolbar-actions");
        if (isGM && overridden && regActiveId) {
          const revertBtn = document.createElement("button");
          revertBtn.type = "button";
          revertBtn.className = "cf-btn";
          revertBtn.setAttribute("data-action", "revert-registry-default");
          revertBtn.disabled = this._switchingSnapshot;
          revertBtn.textContent = tf("COLDFISH.Browser.Snapshots.RevertDefault", { id: regActiveId });
          revertBtn.addEventListener("click", async () => {
            await handleSwitchSnapshot(null);
          });
          headActions.append(revertBtn);
        }
        if (isGM && this._previousSnapshotId && this._previousSnapshotId !== resolvedSnapshotId) {
          const rollbackBtn = document.createElement("button");
          rollbackBtn.type = "button";
          rollbackBtn.className = "cf-btn";
          rollbackBtn.setAttribute("data-action", "rollback-previous");
          rollbackBtn.disabled = this._switchingSnapshot;
          rollbackBtn.textContent = tf("COLDFISH.Browser.Snapshots.RollbackPrevious", {
            id: this._previousSnapshotId,
          });
          rollbackBtn.addEventListener("click", async () => {
            const target = this._previousSnapshotId;
            if (target) {
              await handleSwitchSnapshot(target);
            }
          });
          headActions.append(rollbackBtn);
        }

        const refreshSnapBtn = document.createElement("button");
        refreshSnapBtn.type = "button";
        refreshSnapBtn.className = "cf-btn";
        refreshSnapBtn.setAttribute("data-action", "refresh-snapshots");
        refreshSnapBtn.textContent = t("COLDFISH.Browser.Snapshots.Refresh");
        refreshSnapBtn.addEventListener("click", () => void refreshSnapshotAndCatalog());
        headActions.append(refreshSnapBtn);
        headRow.append(headActions);
        snapshotsSection.append(headRow);

        const sourceText = overridden
          ? tf("COLDFISH.Browser.Snapshots.SourceWorldSetting", { id: settings.activeSnapshotId ?? "" })
          : tf("COLDFISH.Browser.Snapshots.SourceRegistry", { id: regActiveId ?? t("COLDFISH.Browser.None") });
        snapshotsSection.append(
          el(
            "div",
            `${t("COLDFISH.Browser.Snapshots.StorePath")}: ${settings.vaultStorePath} · ${sourceText}`,
            "cf-submeta",
          ),
        );

        if (!isGM) {
          snapshotsSection.append(el("div", t("COLDFISH.Browser.Snapshots.GmOnlyNotice"), "cf-readonly-notice"));
          return;
        }

        if (registryState && !registryState.ok) {
          snapshotsSection.append(
            el(
              "div",
              registryState.error ?? t("COLDFISH.Browser.Snapshots.RegistryUnavailable"),
              "cf-banner cf-banner-error",
            ),
          );
          return;
        }

        /** @type {VaultRegistrySnapshotEntry[]} */
        const snapEntries = [...(registryState?.registry?.snapshots ?? [])];
        if (snapEntries.length === 0 && currentManifest) {
          snapEntries.push({
            snapshotId: currentManifest.snapshotId,
            builtAt: currentManifest.builtAt,
            contentHash: currentManifest.contentHash,
            moduleCount: currentManifest.includedModules.length,
            packCount: currentManifest.packs.length,
            totalEntries: currentManifest.totalEntries,
            translatedEntries: currentManifest.translatedEntries,
            shardCount: currentManifest.shardCount,
            tiers: currentManifest.tiers,
          });
        }

        if (snapEntries.length === 0) {
          snapshotsSection.append(el("p", t("COLDFISH.Browser.Snapshots.Empty"), "cf-muted"));
          return;
        }

        const list = el("div", null, "cf-snapshot-list");
        for (const snap of snapEntries) {
          const isActive = snap.snapshotId === resolvedSnapshotId;
          const isRegistryDefault = Boolean(regActiveId && snap.snapshotId === regActiveId);
          const card = el("div", null, `cf-snapshot-card${isActive ? " is-active" : ""}`);
          card.setAttribute("data-snapshot-id", snap.snapshotId);

          const info = el("div", null, "cf-snapshot-info");
          const titleLine = el("div", null, "cf-snapshot-title-row");
          titleLine.append(el("strong", snap.snapshotId));
          if (isActive) {
            titleLine.append(el("span", t("COLDFISH.Browser.Snapshots.ActiveBadge"), "cf-thawed-badge"));
          } else if (isRegistryDefault) {
            titleLine.append(el("span", t("COLDFISH.Browser.Snapshots.RegistryDefaultBadge"), "cf-badge"));
          }
          for (const tier of snap.tiers) {
            titleLine.append(el("span", tier, "cf-badge"));
          }
          info.append(titleLine);

          const metaText = tf("COLDFISH.Browser.Snapshots.CardMeta", {
            modules: snap.moduleCount,
            packs: snap.packCount,
            entries: snap.totalEntries,
            translated: snap.translatedEntries,
            shards: snap.shardCount,
            builtAt: formatTimestamp(snap.builtAt),
            hash: snap.contentHash.slice(0, 12),
          });
          info.append(el("div", metaText, "cf-submeta"));
          card.append(info);

          const actionsWrap = el("div", null, "cf-snapshot-actions");
          const switchBtn = document.createElement("button");
          switchBtn.type = "button";
          switchBtn.className = `cf-btn${isActive ? "" : " cf-btn-primary"}`;
          switchBtn.setAttribute("data-action", "activate-snapshot");
          switchBtn.setAttribute("data-snapshot-id", snap.snapshotId);
          switchBtn.disabled = isActive || this._switchingSnapshot || busyArchive;
          switchBtn.textContent = isActive
            ? t("COLDFISH.Browser.Snapshots.InUse")
            : t("COLDFISH.Browser.Snapshots.Activate");
          switchBtn.addEventListener("click", async () => {
            await handleSwitchSnapshot(snap.snapshotId);
          });
          actionsWrap.append(switchBtn);

          const promoteTarget =
            isRegistryDefault &&
            resolvedSnapshotId &&
            snapEntries.some(entry => entry.snapshotId === resolvedSnapshotId)
              ? resolvedSnapshotId
              : null;
          if (
            isGM &&
            typeof archiveSnapshot === "function" &&
            !isActive &&
            (!isRegistryDefault || Boolean(promoteTarget))
          ) {
            const archiveBtn = document.createElement("button");
            archiveBtn.type = "button";
            archiveBtn.className = "cf-btn";
            archiveBtn.setAttribute("data-action", "archive-snapshot");
            archiveBtn.setAttribute("data-snapshot-id", snap.snapshotId);
            archiveBtn.disabled = this._switchingSnapshot || busyArchive;
            archiveBtn.textContent = t("COLDFISH.Browser.Snapshots.Archive");
            archiveBtn.addEventListener("click", async () => {
              if (this._disposed || busyArchive || this._switchingSnapshot) return;
              let startedArchive = false;
              try {
                const body =
                  isRegistryDefault && promoteTarget
                    ? tf("COLDFISH.Browser.Snapshots.ArchiveDefaultConfirmBody", {
                        id: snap.snapshotId,
                        nextDefault: promoteTarget,
                        storePath: settings.vaultStorePath,
                      })
                    : tf("COLDFISH.Browser.Snapshots.ArchiveConfirmBody", {
                        id: snap.snapshotId,
                        storePath: settings.vaultStorePath,
                      });
                const confirmed = await confirmWithDialog({
                  title: t("COLDFISH.Browser.Snapshots.ArchiveConfirmTitle"),
                  content: body,
                  yesLabel: t("COLDFISH.Browser.Snapshots.ArchiveConfirmYes"),
                  noLabel: t("COLDFISH.Offload.Confirm.No"),
                });
                if (!confirmed || this._disposed) return;
                busyArchive = true;
                startedArchive = true;
                renderSnapshotsPanel();
                await archiveSnapshot(
                  snap.snapshotId,
                  isRegistryDefault && promoteTarget ? { promoteDefaultTo: promoteTarget } : undefined,
                );
                if (this._disposed) return;
                await refreshSnapshotAndCatalog();
                if (this._disposed) return;
                const msg = tf("COLDFISH.Browser.Snapshots.ArchivedNotice", { id: snap.snapshotId });
                statusBanner = { level: "info", text: msg };
                renderBanner();
                notify("info", msg);
              } catch (err) {
                if (this._disposed) return;
                const msg = err instanceof Error ? err.message : String(err);
                statusBanner = { level: "error", text: msg };
                renderBanner();
                notify("error", msg);
              } finally {
                if (startedArchive) {
                  busyArchive = false;
                  if (!this._disposed) renderSnapshotsPanel();
                }
              }
            });
            actionsWrap.append(archiveBtn);
          }

          card.append(actionsWrap);
          list.append(card);
        }
        snapshotsSection.append(list);
      });

      const renderEcosystemPanel = () => withPreservedManageScroll(() => {
        const prevWhitelistTop =
          currentWhitelistListEl && !managePane.hidden
            ? readScrollTop(currentWhitelistListEl)
            : savedWhitelistScrollTop;
        ecosystemSection.replaceChildren();
        const isGM = Boolean(getUser()?.isGM);
        const canEditWhitelist = isGM && typeof setGlobalSearchPacks === "function";

        const headRow = el("div", null, "cf-section-head");
        headRow.append(el("h3", t("COLDFISH.Browser.GlobalSearch.Title"), "cf-panel-title"));

        const headActions = el("div", null, "cf-toolbar-actions");
        if (canEditWhitelist) {
          const clearWhitelistBtn = document.createElement("button");
          clearWhitelistBtn.type = "button";
          clearWhitelistBtn.className = "cf-btn";
          clearWhitelistBtn.setAttribute("data-action", "clear-global-search");
          clearWhitelistBtn.textContent = t("COLDFISH.Browser.GlobalSearch.ClearAll");
          clearWhitelistBtn.disabled =
            busyWhitelist || (draftWhitelist.size === 0 && parseGlobalSearchPacks(getGlobalSearchPacks()).length === 0);
          clearWhitelistBtn.addEventListener("click", async () => {
            if (busyWhitelist || this._disposed || !setGlobalSearchPacks) return;
            busyWhitelist = true;
            draftWhitelist.clear();
            renderEcosystemPanel();
            try {
              const saved = await setGlobalSearchPacks([]);
              if (this._disposed) return;
              draftWhitelist = new Set(parseGlobalSearchPacks(saved));
              dirtyWhitelist = false;
              const msg = tf("COLDFISH.Browser.GlobalSearch.UpdatedNotice", { count: saved.length });
              statusBanner = { level: "info", text: msg };
              renderBanner();
              notify("info", msg);
            } catch (err) {
              if (this._disposed) return;
              const msg = err instanceof Error ? err.message : String(err);
              statusBanner = { level: "error", text: msg };
              renderBanner();
              notify("error", msg);
            } finally {
              busyWhitelist = false;
              if (!this._disposed) renderEcosystemPanel();
            }
          });

          const applyWhitelistBtn = document.createElement("button");
          applyWhitelistBtn.type = "button";
          applyWhitelistBtn.className = "cf-btn cf-btn-primary";
          applyWhitelistBtn.setAttribute("data-action", "apply-global-search");
          applyWhitelistBtn.textContent = t("COLDFISH.Browser.GlobalSearch.Apply");
          applyWhitelistBtn.disabled = busyWhitelist || !currentManifest;
          applyWhitelistBtn.addEventListener("click", async () => {
            if (busyWhitelist || this._disposed || !setGlobalSearchPacks) return;
            busyWhitelist = true;
            renderEcosystemPanel();
            try {
              const saved = await setGlobalSearchPacks([...draftWhitelist]);
              if (this._disposed) return;
              draftWhitelist = new Set(parseGlobalSearchPacks(saved));
              dirtyWhitelist = false;
              const msg = tf("COLDFISH.Browser.GlobalSearch.UpdatedNotice", { count: saved.length });
              statusBanner = { level: "info", text: msg };
              renderBanner();
              notify("info", msg);
            } catch (err) {
              if (this._disposed) return;
              const msg = err instanceof Error ? err.message : String(err);
              statusBanner = { level: "error", text: msg };
              renderBanner();
              notify("error", msg);
            } finally {
              busyWhitelist = false;
              if (!this._disposed) renderEcosystemPanel();
            }
          });

          headActions.append(clearWhitelistBtn, applyWhitelistBtn);
        }
        headRow.append(headActions);
        ecosystemSection.append(headRow);

        const partnerRow = el("div", null, "cf-badge-row cf-partner-row");
        for (const partner of detectEcosystemPartners()) {
          const pill = el(
            "span",
            tf(partner.active ? "COLDFISH.Browser.GlobalSearch.PartnerOnline" : "COLDFISH.Browser.GlobalSearch.PartnerOffline", {
              name: partner.name,
            }),
            `cf-badge${partner.active ? " cf-partner-online" : ""}`,
          );
          partnerRow.append(pill);
        }
        ecosystemSection.append(partnerRow);
        ecosystemSection.append(el("div", t("COLDFISH.Browser.GlobalSearch.Hint"), "cf-submeta"));

        if (!currentManifest) {
          currentWhitelistListEl = null;
          ecosystemSection.append(el("p", t("COLDFISH.Browser.GlobalSearch.NoManifest"), "cf-muted"));
          return;
        }

        const packs = currentManifest.packs ?? [];
        const activeEntryCount = packs
          .filter(pack => draftWhitelist.has(pack.collection))
          .reduce((sum, pack) => sum + (Number(pack.entryCount) || 0), 0);
        const summaryLine = el(
          "div",
          tf("COLDFISH.Browser.GlobalSearch.Summary", {
            count: draftWhitelist.size,
            entries: activeEntryCount,
          }),
          "cf-submeta cf-whitelist-summary",
        );
        ecosystemSection.append(summaryLine);

        if (!canEditWhitelist) {
          currentWhitelistListEl = null;
          ecosystemSection.append(
            el(
              "div",
              tf("COLDFISH.Browser.GlobalSearch.GmOnlyNotice", { count: parseGlobalSearchPacks(getGlobalSearchPacks()).length }),
              "cf-readonly-notice",
            ),
          );
          const readonlyCols = parseGlobalSearchPacks(getGlobalSearchPacks());
          if (readonlyCols.length > 0) {
            const badges = el("div", null, "cf-badge-row");
            for (const col of readonlyCols) {
              badges.append(el("span", packLabels.get(col) ?? col, "cf-badge"));
            }
            ecosystemSection.append(badges);
          }
          return;
        }

        const filterWrap = el("div", null, "cf-whitelist-controls");
        const whitelistSearchInput = document.createElement("input");
        whitelistSearchInput.type = "search";
        whitelistSearchInput.className = "cf-filter-search cf-whitelist-filter";
        whitelistSearchInput.setAttribute("data-role", "whitelist-search");
        whitelistSearchInput.placeholder = t("COLDFISH.Browser.GlobalSearch.FilterPlaceholder");
        whitelistSearchInput.value = whitelistQuery;
        filterWrap.append(whitelistSearchInput);
        ecosystemSection.append(filterWrap);

        const listContainer = el("div", null, "cf-whitelist-list");
        currentWhitelistListEl = listContainer;
        const renderWhitelistPacks = () => {
          listContainer.replaceChildren();
          const query = whitelistQuery.trim().toLowerCase();
          const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
          /** @type {Map<string, ColdPackSummary[]>} */
          const grouped = new Map();
          for (const pack of packs) {
            const haystack = `${pack.moduleId} ${pack.moduleTitle ?? ""} ${pack.collection} ${pack.label} ${pack.documentType}`.toLowerCase();
            if (tokens.some(token => !haystack.includes(token))) continue;
            let bucket = grouped.get(pack.moduleId);
            if (!bucket) {
              bucket = [];
              grouped.set(pack.moduleId, bucket);
            }
            bucket.push(pack);
          }

          if (grouped.size === 0) {
            listContainer.append(el("div", t("COLDFISH.Browser.NoMatches"), "cf-submeta"));
            return;
          }

          for (const [modId, modPacks] of grouped.entries()) {
            const groupCard = el("div", null, "cf-whitelist-group");
            const modTitle = modPacks[0]?.moduleTitle || modId;
            const modHeader = el("div", null, "cf-whitelist-group-head");
            modHeader.append(el("strong", modTitle));
            modHeader.append(el("span", modId, "cf-badge"));
            if (typeof game !== "undefined" && game?.modules?.get?.(modId)?.active) {
              modHeader.append(el("span", t("COLDFISH.Browser.GlobalSearch.ModuleLiveBadge"), "cf-thawed-badge"));
            }
            groupCard.append(modHeader);

            const packGrid = el("div", null, "cf-whitelist-pack-grid");
            for (const pack of modPacks) {
              const rowLabel = document.createElement("label");
              rowLabel.className = "cf-whitelist-item";
              const checkbox = document.createElement("input");
              checkbox.type = "checkbox";
              checkbox.setAttribute("data-role", "global-pack-checkbox");
              checkbox.setAttribute("data-collection", pack.collection);
              checkbox.checked = draftWhitelist.has(pack.collection);
              checkbox.disabled = busyWhitelist;
              checkbox.addEventListener("change", () => {
                if (checkbox.checked) {
                  draftWhitelist.add(pack.collection);
                } else {
                  draftWhitelist.delete(pack.collection);
                }
                dirtyWhitelist = true;
                const nextEntries = packs
                  .filter(p => draftWhitelist.has(p.collection))
                  .reduce((sum, p) => sum + (Number(p.entryCount) || 0), 0);
                summaryLine.textContent = tf("COLDFISH.Browser.GlobalSearch.Summary", {
                  count: draftWhitelist.size,
                  entries: nextEntries,
                });
                const clearBtnEl = ecosystemSection.querySelector('[data-action="clear-global-search"]');
                if (clearBtnEl && "disabled" in clearBtnEl) {
                  clearBtnEl.disabled =
                    busyWhitelist ||
                    (draftWhitelist.size === 0 && parseGlobalSearchPacks(getGlobalSearchPacks()).length === 0);
                }
              });

              const nameSpan = el("span", pack.label || pack.packName, "cf-whitelist-pack-name");
              const typeBadge = el("span", pack.documentType, "cf-badge");
              const countBadge = el(
                "span",
                tf("COLDFISH.Browser.GlobalSearch.PackCount", { count: pack.entryCount }),
                "cf-badge",
              );
              rowLabel.append(checkbox, nameSpan, typeBadge, countBadge);
              packGrid.append(rowLabel);
            }
            groupCard.append(packGrid);
            listContainer.append(groupCard);
          }
        };

        whitelistSearchInput.addEventListener("input", () => {
          whitelistQuery = whitelistSearchInput.value;
          savedWhitelistScrollTop = 0;
          renderWhitelistPacks();
          writeScrollTop(listContainer, 0);
        });

        renderWhitelistPacks();
        ecosystemSection.append(listContainer);
        savedWhitelistScrollTop = prevWhitelistTop;
        writeScrollTop(listContainer, prevWhitelistTop);
        void getEcosystemStatus;
      });

      const populateSelectOptions = () => {
        const modVal = this._filter.moduleId ?? "";
        moduleSelect.replaceChildren();
        const allMods = document.createElement("option");
        allMods.value = "";
        allMods.textContent = t("COLDFISH.Browser.Filter.AllModules");
        moduleSelect.append(allMods);
        for (const modId of currentFacets.modules) {
          const opt = document.createElement("option");
          opt.value = modId;
          opt.textContent = modId;
          moduleSelect.append(opt);
        }
        moduleSelect.value = modVal;

        const packVal = this._filter.collection ?? "";
        packSelect.replaceChildren();
        const allPacks = document.createElement("option");
        allPacks.value = "";
        allPacks.textContent = t("COLDFISH.Browser.Filter.AllPacks");
        packSelect.append(allPacks);
        const visibleCols = modVal
          ? currentFacets.collections.filter(c => c.startsWith(`${modVal}.`))
          : currentFacets.collections;
        for (const col of visibleCols) {
          const opt = document.createElement("option");
          opt.value = col;
          const label = packLabels.get(col);
          opt.textContent = label && label !== col ? `${label} (${col})` : col;
          packSelect.append(opt);
        }
        if (packVal && visibleCols.includes(packVal)) {
          packSelect.value = packVal;
        } else {
          this._filter.collection = null;
          packSelect.value = "";
        }

        const typeVal = this._filter.documentType ?? "";
        typeSelect.replaceChildren();
        const allTypes = document.createElement("option");
        allTypes.value = "";
        allTypes.textContent = t("COLDFISH.Browser.Filter.AllTypes");
        typeSelect.append(allTypes);
        for (const docType of currentFacets.documentTypes) {
          const opt = document.createElement("option");
          opt.value = docType;
          opt.textContent = docType;
          typeSelect.append(opt);
        }
        typeSelect.value = typeVal;
        thawedSelect.value = this._filter.thawedState ?? "all";
        searchInput.value = this._filter.text ?? "";
      };

      /**
       * @param {{ preserveScroll?: boolean }} [options]
       */
      const renderCatalogRows = async ({ preserveScroll = false } = {}) => {
        if (this._disposed) return;
        const reqId = ++catalogReqSeq;
        /** @type {{ uuid: string, action: string } | null} */
        let focusedControl = null;
        if (preserveScroll && typeof document !== "undefined" && document.activeElement) {
          const active = /** @type {any} */ (document.activeElement);
          const action = active?.getAttribute?.("data-action");
          if (action) {
            let cur = active.parentNode ?? null;
            while (cur && cur !== listHost) {
              const rowUuid = cur.getAttribute?.("data-uuid");
              if (rowUuid) {
                if (cur.parentNode === listHost || (typeof listHost.contains === "function" && listHost.contains(cur))) {
                  focusedControl = { uuid: String(rowUuid), action: String(action) };
                }
                break;
              }
              cur = cur.parentNode ?? null;
            }
          }
        }
        const initialScrollTop = preserveScroll
          ? catalogPane.hidden
            ? savedCatalogScrollTop
            : readScrollTop(listHost)
          : 0;
        const applyCatalogScroll = (/** @type {number} */ scrollTop) => {
          savedCatalogScrollTop = scrollTop;
          if (!catalogPane.hidden) {
            writeScrollTop(listHost, scrollTop);
          }
        };

        if (!resolvedSnapshotId) {
          if (hasSealFeature()) {
            const emptyBox = el("div", null, "cf-banner cf-empty-cta");
            emptyBox.append(
              el("div", t("COLDFISH.Error.NoActiveSnapshot")),
              el("div", t("COLDFISH.Browser.EmptySealHint"), "cf-submeta"),
            );
            const openSealBtn = document.createElement("button");
            openSealBtn.type = "button";
            openSealBtn.className = "cf-btn cf-btn-primary";
            openSealBtn.setAttribute("data-action", "open-seal-tab");
            openSealBtn.textContent = t("COLDFISH.Browser.OpenSealTab");
            openSealBtn.addEventListener("click", () => applyTab("seal"));
            emptyBox.append(openSealBtn);
            listHost.replaceChildren(emptyBox);
          } else {
            listHost.replaceChildren(el("div", t("COLDFISH.Error.NoActiveSnapshot"), "cf-banner"));
          }
          applyCatalogScroll(initialScrollTop);
          countLine.textContent = "";
          pageInfo.textContent = "0 / 0";
          prevBtn.disabled = true;
          nextBtn.disabled = true;
          return;
        }

        try {
          const result = await searchCatalog(
            {
              ...this._filter,
              limit: PAGE_SIZE,
              offset: this._page * PAGE_SIZE,
            },
            { snapshotId: resolvedSnapshotId },
          );
          if (this._disposed || reqId !== catalogReqSeq) return;

          const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
          if (this._page >= totalPages) {
            this._page = Math.max(0, totalPages - 1);
            if (result.total > 0) {
              await renderCatalogRows({ preserveScroll: false });
              return;
            }
          }

          const targetScrollTop = preserveScroll
            ? catalogPane.hidden
              ? savedCatalogScrollTop
              : readScrollTop(listHost)
            : 0;

          if (result.total === 0) {
            countLine.textContent = tf("COLDFISH.Browser.CountSummaryZero", { snapshot: resolvedSnapshotId });
            listHost.replaceChildren(el("div", t("COLDFISH.Browser.NoMatches"), "cf-banner"));
            applyCatalogScroll(targetScrollTop);
          } else {
            const from = this._page * PAGE_SIZE + 1;
            const to = Math.min(result.total, from + result.entries.length - 1);
            countLine.textContent = tf("COLDFISH.Browser.CountSummary", {
              total: result.total,
              from,
              to,
              snapshot: resolvedSnapshotId,
            });
            listHost.replaceChildren();
            for (const entry of result.entries) {
              const row = el("div", null, "cf-catalog-row");
              row.setAttribute("data-uuid", entry.uuid);
              if (isSupportedThawDocumentType(entry.documentType)) {
                row.draggable = true;
                row.setAttribute("draggable", "true");
                row.setAttribute("data-draggable", "true");
                row.title = t("COLDFISH.Browser.Row.DragHint");
                row.addEventListener("dragstart", event => {
                  const dt = /** @type {DragEvent} */ (event)?.dataTransfer;
                  if (!dt || typeof dt.setData !== "function") return;
                  const existing = findExistingWorldDocument(entry.uuid, entry.documentType);
                  const dragData = buildColdDragData(entry, resolvedSnapshotId, existing?.document);
                  dt.setData("text/plain", JSON.stringify(dragData));
                  dt.effectAllowed = "copy";
                });
              }

              const thumbSrc = mediaUrl(entry.img);
              if (thumbSrc) {
                const img = document.createElement("img");
                img.src = thumbSrc;
                img.alt = entry.name;
                img.className = "cf-browser-thumb";
                img.loading = "lazy";
                row.append(img);
              } else {
                const fallbackIcon = el("div", null, "cf-browser-thumb-placeholder");
                fallbackIcon.append(el("i", null, iconClassForDocType(entry.documentType)));
                row.append(fallbackIcon);
              }

              const mainCol = el("div", null, "cf-browser-entry-main");
              const titleLine = el("div", null, "cf-browser-entry-title-row");
              titleLine.append(el("strong", entry.name, "cf-browser-entry-name"));
              if (entry.originalName && entry.originalName !== entry.name) {
                titleLine.append(el("span", entry.originalName, "cf-browser-original"));
              }
              const thawed = isCatalogEntryThawed(entry, thawedUuids);
              if (thawed) {
                titleLine.append(el("span", t("COLDFISH.Thaw.Badge.InWorld"), "cf-thawed-badge"));
              }
              mainCol.append(titleLine);

              const metaLine = el("div", null, "cf-badge-row");
              const packTitle = packLabels.get(entry.collection) ?? entry.collection;
              metaLine.append(
                el("span", entry.documentType, "cf-badge"),
                el("span", packTitle, "cf-badge"),
                el("span", entry.moduleId, "cf-badge"),
              );
              if (entry.deps.length > 0) {
                metaLine.append(
                  el("span", tf("COLDFISH.Browser.DepsBadge", { count: entry.deps.length }), "cf-badge"),
                );
              }
              mainCol.append(metaLine);
              row.append(mainCol);

              const actionsCol = el("div", null, "cf-toolbar-actions");
              const previewBtn = document.createElement("button");
              previewBtn.type = "button";
              previewBtn.className = "cf-btn";
              previewBtn.setAttribute("data-action", "preview");
              previewBtn.textContent = t("COLDFISH.Browser.Action.Preview");
              previewBtn.addEventListener("click", async () => {
                try {
                  await openPreview(entry.uuid, { snapshotId: resolvedSnapshotId });
                  if (this._disposed) return;
                  renderTelemetry();
                } catch (err) {
                  if (this._disposed) return;
                  const msg = err instanceof Error ? err.message : String(err);
                  statusBanner = { level: "error", text: msg };
                  renderBanner();
                  notify("error", msg);
                }
              });
              actionsCol.append(previewBtn);

              if (thawed) {
                const openWorldBtn = document.createElement("button");
                openWorldBtn.type = "button";
                openWorldBtn.className = "cf-btn";
                openWorldBtn.setAttribute("data-action", "open-world");
                openWorldBtn.textContent = t("COLDFISH.Thaw.Button.OpenWorld");
                openWorldBtn.addEventListener("click", () => {
                  const existing = findExistingWorldDocument(entry.uuid, entry.documentType);
                  const sheet = /** @type {{ sheet?: { render?: (force?: boolean) => unknown } } | null} */ (
                    existing?.document
                  )?.sheet;
                  sheet?.render?.(true);
                });
                actionsCol.append(openWorldBtn);
              }

              const supported = isSupportedThawDocumentType(entry.documentType);
              const permitted = supported && canThawDocumentType(entry.documentType);
              const thawBtn = document.createElement("button");
              thawBtn.type = "button";
              thawBtn.className = "cf-btn cf-btn-primary";
              thawBtn.setAttribute("data-action", "thaw");
              thawBtn.disabled = !permitted || Boolean(busyThawUuid);
              thawBtn.textContent =
                busyThawUuid === entry.uuid
                  ? t("COLDFISH.Thaw.Button.Thawing")
                  : t("COLDFISH.Browser.Action.Thaw");
              if (!supported) {
                thawBtn.title = tf("COLDFISH.Thaw.UnsupportedReason", { type: entry.documentType });
              } else if (!permitted) {
                thawBtn.title = t("COLDFISH.Thaw.Error.PermissionDenied");
              }
              thawBtn.addEventListener("click", async () => {
                if (!permitted || busyThawUuid || this._disposed) return;
                busyThawUuid = entry.uuid;
                await renderCatalogRows({ preserveScroll: true });
                if (this._disposed) {
                  busyThawUuid = null;
                  return;
                }
                try {
                  const res = await thawEntry(entry.uuid, {
                    snapshotId: resolvedSnapshotId,
                    openSheet: false,
                  });
                  if (this._disposed) return;
                  thawedUuids = collectThawedSourceUuids();
                  const msg = tf("COLDFISH.Thaw.Success", {
                    created: res.createdCount,
                    reused: res.reusedCount,
                  });
                  statusBanner = { level: "info", text: msg };
                  renderBanner();
                  notify("info", msg);
                } catch (err) {
                  if (this._disposed) return;
                  const msg = err instanceof Error ? err.message : String(err);
                  statusBanner = { level: "error", text: msg };
                  renderBanner();
                  notify("error", msg);
                } finally {
                  busyThawUuid = null;
                  if (!this._disposed) {
                    await renderCatalogRows({ preserveScroll: true });
                    if (!this._disposed) {
                      renderTelemetry();
                    }
                  }
                }
              });
              actionsCol.append(thawBtn);
              row.append(actionsCol);
              listHost.append(row);
            }
            applyCatalogScroll(targetScrollTop);
            if (focusedControl) {
              const matchingRow = Array.from(listHost.children ?? []).find(
                child => child.getAttribute?.("data-uuid") === focusedControl.uuid,
              );
              const matchingBtn = /** @type {HTMLElement | undefined} */ (
                matchingRow?.querySelector?.(`[data-action="${focusedControl.action}"]`) ?? undefined
              );
              matchingBtn?.focus?.({ preventScroll: true });
            }
          }

          pageInfo.textContent = `${this._page + 1} / ${totalPages}`;
          prevBtn.disabled = this._page <= 0;
          nextBtn.disabled = this._page + 1 >= totalPages;
        } catch (err) {
          if (this._disposed || reqId !== catalogReqSeq) return;
          const msg = err instanceof Error ? err.message : String(err);
          listHost.replaceChildren(el("div", msg, "cf-banner cf-banner-error"));
          applyCatalogScroll(initialScrollTop);
        }
      };

      /**
       * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
       */
      const refreshSnapshotAndCatalog = async () => {
        if (this._disposed) {
          return { ok: false, error: "Disposed" };
        }
        const reqId = ++refreshSeq;
        /** @type {{ ok: true } | { ok: false, error: string }} */
        let outcome = { ok: true };
        try {
          const [resolved, regRes] = await Promise.all([resolveActiveSnapshot(), listSnapshots()]);
          if (this._disposed || reqId !== refreshSeq) {
            return { ok: false, error: "Superseded" };
          }
          resolvedSnapshotId = resolved.snapshotId;
          registryState = regRes;
          thawedUuids = collectThawedSourceUuids();

          if (resolvedSnapshotId) {
            const [manifest, facets] = await Promise.all([
              getManifest(resolvedSnapshotId),
              getCatalogFacets({ snapshotId: resolvedSnapshotId }),
            ]);
            if (this._disposed || reqId !== refreshSeq) {
              return { ok: false, error: "Superseded" };
            }
            currentManifest = manifest;
            currentFacets = facets;
            packLabels = new Map(manifest.packs.map(p => [p.collection, p.label || p.collection]));
            this._filter = reconcileCatalogFilter(this._filter, facets);
            this._page = 0;
            if (Boolean(getUser()?.isGM) && typeof inspectSealedSourceModules === "function") {
              try {
                const nextOffload = await inspectSealedSourceModules({ snapshotId: resolvedSnapshotId });
                if (this._disposed || reqId !== refreshSeq) return { ok: false, error: "Superseded" };
                currentOffloadPlan = nextOffload;
              } catch {
                currentOffloadPlan = null;
              }
            } else {
              currentOffloadPlan = null;
            }
          } else {
            currentManifest = null;
            currentFacets = { modules: [], collections: [], documentTypes: [] };
            packLabels = new Map();
            currentOffloadPlan = null;
            this._page = 0;
          }
        } catch (err) {
          if (this._disposed || reqId !== refreshSeq) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          const msg = err instanceof Error ? err.message : String(err);
          statusBanner = {
            level: "error",
            text: msg,
          };
          outcome = { ok: false, error: msg };
        }

        if (this._disposed || reqId !== refreshSeq) {
          return { ok: false, error: "Superseded" };
        }
        if (!dirtyWhitelist) {
          draftWhitelist = new Set(parseGlobalSearchPacks(getGlobalSearchPacks()));
        }
        renderBanner();
        renderOffloadViews();
        populateSelectOptions();
        renderTelemetry();
        renderEcosystemPanel();
        renderSnapshotsPanel();
        await renderCatalogRows();
        return outcome;
      };

      const handleSwitchSnapshot = async (/** @type {string | null} */ targetId) => {
        if (this._switchingSnapshot || this._disposed) return;
        const prev = resolvedSnapshotId;
        this._switchingSnapshot = true;
        renderSnapshotsPanel();
        try {
          await activateSnapshot(targetId);
          if (this._disposed) return;
          if (prev && prev !== targetId) {
            this._previousSnapshotId = prev;
          }
          const refreshRes = await refreshSnapshotAndCatalog();
          if (this._disposed) return;
          if (!refreshRes.ok) {
            statusBanner = { level: "error", text: refreshRes.error };
            renderBanner();
            notify("error", refreshRes.error);
            return;
          }
          const msg = tf("COLDFISH.Browser.Snapshots.ActivatedNotice", {
            id: resolvedSnapshotId ?? t("COLDFISH.Browser.None"),
          });
          statusBanner = { level: "info", text: msg };
          renderBanner();
          notify("info", msg);
        } catch (err) {
          if (this._disposed) return;
          const msg = err instanceof Error ? err.message : String(err);
          statusBanner = { level: "error", text: msg };
          renderBanner();
          notify("error", msg);
        } finally {
          this._switchingSnapshot = false;
          if (!this._disposed) {
            renderSnapshotsPanel();
          }
        }
      };

      const formatSealProgressText = (/** @type {SealProgressEvent | null} */ progress) => {
        if (!progress) return "";
        const phaseKey = `COLDFISH.Seal.Phase.${progress.phase}`;
        const base = tf(phaseKey, { completed: progress.completed, total: progress.total });
        return progress.currentLabel ? `${base} · ${progress.currentLabel}` : base;
      };

      const renderSealProgressOnly = () => {
        if (!sealProgressBoxEl || !sealProgressFillEl || !sealProgressLabelEl) return;
        const active = busyAudit || busySeal;
        sealProgressBoxEl.hidden = !active;
        if (!active || !sealProgress) return;
        const pct =
          sealProgress.total > 0
            ? Math.min(100, Math.max(0, Math.round((sealProgress.completed / sealProgress.total) * 1000) / 10))
            : 100;
        sealProgressFillEl.style.width = `${pct}%`;
        sealProgressLabelEl.textContent = formatSealProgressText(sealProgress);
      };

      const populateDefaultSealSelections = (/** @type {LiveWorldAuditResult} */ audit) => {
        selectedFreshModules.clear();
        selectedCarryModules.clear();
        for (const rec of audit.report.modules) {
          if (rec.role === "third-party" && rec.decision.eligible && rec.enabledInWorld) {
            selectedFreshModules.add(rec.moduleId);
          }
        }
        for (const carried of audit.carriedForwardModules) {
          selectedCarryModules.add(carried.moduleId);
        }
      };

      const handleRunAudit = async () => {
        if (busyAudit || busySeal || this._disposed || typeof runLiveAudit !== "function") return;
        busyAudit = true;
        sealError = null;
        sealProgress = { phase: "audit", completed: 0, total: 1 };
        const controller = new AbortController();
        this._sealAbortController = controller;
        renderSealPanel();
        try {
          const audit = await runLiveAudit({
            signal: controller.signal,
            onProgress: evt => {
              if (this._disposed) return;
              sealProgress = evt;
              renderSealProgressOnly();
            },
          });
          if (this._disposed) return;
          currentAudit = audit;
          if (!sealSnapshotId || sealSnapshotId === lastSuggestedId) {
            sealSnapshotId = audit.suggestedSnapshotId;
          }
          lastSuggestedId = audit.suggestedSnapshotId;
          populateDefaultSealSelections(audit);
        } catch (err) {
          if (this._disposed) return;
          if (err && typeof err === "object" && "name" in err && err.name === "AbortError") {
            const msg = t("COLDFISH.Seal.CancelledNotice");
            statusBanner = { level: "info", text: msg };
            renderBanner();
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            sealError = msg;
            statusBanner = { level: "error", text: msg };
            renderBanner();
            notify("error", msg);
          }
        } finally {
          if (this._sealAbortController === controller) {
            this._sealAbortController = null;
          }
          busyAudit = false;
          sealProgress = null;
          if (!this._disposed) renderSealPanel();
        }
      };

      const handleSealSnapshot = async () => {
        if (busyAudit || busySeal || this._disposed || typeof sealColdSnapshot !== "function" || !currentAudit) return;
        const freshIds = [...selectedFreshModules];
        const carryIds = [...selectedCarryModules];
        if (freshIds.length + carryIds.length === 0) {
          const msg = t("COLDFISH.Seal.Error.NoModulesSelected");
          sealError = msg;
          renderSealPanel();
          return;
        }
        const targetId = sealSnapshotId.trim() || currentAudit.suggestedSnapshotId;
        busySeal = true;
        sealError = null;
        lastSealSummary = null;
        sealProgress = { phase: "read", completed: 0, total: Math.max(1, freshIds.length) };
        const controller = new AbortController();
        this._sealAbortController = controller;
        renderSealPanel();
        try {
          const res = await sealColdSnapshot({
            snapshotId: targetId,
            moduleIds: freshIds,
            carryForwardModuleIds: carryIds,
            auditResult: currentAudit,
            activate: true,
            signal: controller.signal,
            onProgress: evt => {
              if (this._disposed) return;
              sealProgress = evt;
              renderSealProgressOnly();
            },
          });
          if (this._disposed) return;
          lastSealSummary = {
            snapshotId: res.snapshotId,
            manifest: res.manifest,
            warningsCount: res.warnings.length,
          };
          sealSnapshotId = "";
          lastSuggestedId = "";
          const msg = tf("COLDFISH.Seal.SuccessNotice", {
            id: res.snapshotId,
            modules: res.manifest.includedModules.length,
            packs: res.manifest.packs.length,
            entries: res.manifest.totalEntries,
            translated: res.manifest.translatedEntries,
          });
          statusBanner = { level: "info", text: msg };
          renderBanner();
          notify("info", msg);
          await refreshSnapshotAndCatalog();
        } catch (err) {
          if (this._disposed) return;
          if (err && typeof err === "object" && "name" in err && err.name === "AbortError") {
            const msg = t("COLDFISH.Seal.CancelledNotice");
            statusBanner = { level: "info", text: msg };
            renderBanner();
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            sealError = msg;
            statusBanner = { level: "error", text: msg };
            renderBanner();
            notify("error", msg);
          }
        } finally {
          if (this._sealAbortController === controller) {
            this._sealAbortController = null;
          }
          busySeal = false;
          sealProgress = null;
          if (!this._disposed) renderSealPanel();
        }
      };

      const renderSealPanel = () => withPreservedSealScroll(() => {
        sealPane.replaceChildren();
        if (!hasSealFeature()) {
          currentSealListEl = null;
          sealProgressBoxEl = null;
          sealProgressFillEl = null;
          sealProgressLabelEl = null;
          return;
        }

        const section = el("section", null, "cf-panel");
        section.append(el("h3", t("COLDFISH.Seal.Title"), "cf-panel-title"));
        section.append(el("div", t("COLDFISH.Seal.Hint"), "cf-submeta"));

        const busyAny = busyAudit || busySeal;
        const toolbar = el("div", null, "cf-seal-toolbar");

        const idField = el("label", null, "cf-seal-field");
        idField.append(el("span", t("COLDFISH.Seal.SnapshotIdLabel"), "cf-seal-field-label"));
        const idInput = document.createElement("input");
        idInput.type = "text";
        idInput.className = "cf-filter-search cf-seal-snapshot-input";
        idInput.setAttribute("data-role", "seal-snapshot-id");
        idInput.placeholder = t("COLDFISH.Seal.SnapshotIdPlaceholder");
        idInput.value = sealSnapshotId;
        idInput.disabled = busyAny;
        idInput.addEventListener("input", () => {
          sealSnapshotId = idInput.value;
        });
        idField.append(idInput);
        toolbar.append(idField);

        const auditBtn = document.createElement("button");
        auditBtn.type = "button";
        auditBtn.className = "cf-btn";
        auditBtn.setAttribute("data-action", "run-live-audit");
        auditBtn.disabled = busyAny;
        auditBtn.textContent = busyAudit ? t("COLDFISH.Seal.Action.Auditing") : t("COLDFISH.Seal.Action.Audit");
        auditBtn.addEventListener("click", () => handleRunAudit());

        const sealBtn = document.createElement("button");
        sealBtn.type = "button";
        sealBtn.className = "cf-btn cf-btn-primary";
        sealBtn.setAttribute("data-action", "seal-selected-modules");
        const syncSealBtnState = () => {
          sealBtn.disabled =
            busyAny || !currentAudit || selectedFreshModules.size + selectedCarryModules.size === 0;
        };
        syncSealBtnState();
        sealBtn.textContent = busySeal ? t("COLDFISH.Seal.Action.Sealing") : t("COLDFISH.Seal.Action.Seal");
        sealBtn.addEventListener("click", () => handleSealSnapshot());

        toolbar.append(auditBtn, sealBtn);

        if (busyAny) {
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "cf-btn";
          cancelBtn.setAttribute("data-action", "cancel-seal-op");
          cancelBtn.textContent = t("COLDFISH.Seal.Action.Cancel");
          cancelBtn.addEventListener("click", () => {
            this._sealAbortController?.abort();
          });
          toolbar.append(cancelBtn);
        }
        section.append(toolbar);

        const progressBox = el("div", null, "cf-seal-progress");
        const progressTrack = el("div", null, "cf-meter-track");
        const progressFill = el("div", null, "cf-meter-fill");
        progressTrack.append(progressFill);
        const progressLabel = el("div", "", "cf-seal-progress-label");
        progressBox.append(progressTrack, progressLabel);
        sealProgressBoxEl = progressBox;
        sealProgressFillEl = progressFill;
        sealProgressLabelEl = progressLabel;
        renderSealProgressOnly();
        section.append(progressBox);

        if (sealError) {
          section.append(el("div", sealError, "cf-banner cf-banner-error"));
        }

        if (lastSealSummary) {
          const postBanner = el("div", null, "cf-banner cf-banner-success cf-seal-post-banner");
          postBanner.append(
            el(
              "span",
              tf("COLDFISH.Seal.SuccessNotice", {
                id: lastSealSummary.snapshotId,
                modules: lastSealSummary.manifest.includedModules.length,
                packs: lastSealSummary.manifest.packs.length,
                entries: lastSealSummary.manifest.totalEntries,
                translated: lastSealSummary.manifest.translatedEntries,
              }),
            ),
          );
          if (currentOffloadPlan && (currentOffloadPlan.disableable.length > 0 || currentOffloadPlan.pendingReload.length > 0)) {
            const offloadBtn = makeOffloadActionButton(currentOffloadPlan);
            if (offloadBtn) postBanner.append(offloadBtn);
          }
          section.append(postBanner);
        }

        if (!currentAudit) {
          currentSealListEl = null;
          section.append(el("div", t("COLDFISH.Seal.EmptyPrompt"), "cf-readonly-notice"));
          sealPane.append(section);
          return;
        }

        const thirdPartyMods = currentAudit.report.modules.filter(rec => rec.role === "third-party");
        const hotPreservedCount = currentAudit.report.modules.length - thirdPartyMods.length;
        const tier1Mods = thirdPartyMods.filter(rec => rec.decision.tier === "tier1");
        const tier2Mods = thirdPartyMods.filter(rec => rec.decision.tier === "tier2");
        const blockedMods = thirdPartyMods.filter(rec => !rec.decision.eligible);
        const carriedMods = currentAudit.carriedForwardModules;

        const summaryBadges = el("div", null, "cf-badge-row");
        summaryBadges.append(
          el("span", tf("COLDFISH.Seal.Summary.Tier1", { count: tier1Mods.length }), "cf-badge"),
          el("span", tf("COLDFISH.Seal.Summary.Tier2", { count: tier2Mods.length }), "cf-badge"),
        );
        if (carriedMods.length > 0) {
          summaryBadges.append(
            el("span", tf("COLDFISH.Seal.Summary.CarryForward", { count: carriedMods.length }), "cf-badge"),
          );
        }
        summaryBadges.append(
          el("span", tf("COLDFISH.Seal.Summary.Blocked", { count: blockedMods.length }), "cf-badge"),
          el("span", tf("COLDFISH.Seal.Summary.HotPreserved", { count: hotPreservedCount }), "cf-badge"),
        );
        if (currentAudit.warnings.length > 0) {
          summaryBadges.append(
            el("span", tf("COLDFISH.Seal.Summary.Warnings", { count: currentAudit.warnings.length }), "cf-badge"),
          );
        }
        section.append(summaryBadges);

        if (currentAudit.warnings.length > 0) {
          const warnBox = el("div", null, "cf-seal-warnings-box");
          warnBox.append(el("strong", tf("COLDFISH.Seal.WarningsTitle", { count: currentAudit.warnings.length })));
          const warnList = document.createElement("ul");
          warnList.className = "cf-offload-skipped-list";
          for (const warn of currentAudit.warnings) {
            const li = document.createElement("li");
            li.textContent = `${warn.collection}: ${warn.error}`;
            warnList.append(li);
          }
          warnBox.append(warnList);
          section.append(warnBox);
        }

        const filterRow = el("div", null, "cf-seal-filter-row");
        const filterInput = document.createElement("input");
        filterInput.type = "search";
        filterInput.className = "cf-filter-search cf-seal-filter-input";
        filterInput.setAttribute("data-role", "seal-filter-input");
        filterInput.placeholder = t("COLDFISH.Seal.FilterPlaceholder");
        filterInput.value = sealFilterQuery;
        filterInput.disabled = busyAny;
        filterRow.append(filterInput);

        const selTier1Btn = document.createElement("button");
        selTier1Btn.type = "button";
        selTier1Btn.className = "cf-btn";
        selTier1Btn.setAttribute("data-action", "select-tier1");
        selTier1Btn.disabled = busyAny;
        selTier1Btn.textContent = t("COLDFISH.Seal.Action.SelectTier1");

        const selTier12Btn = document.createElement("button");
        selTier12Btn.type = "button";
        selTier12Btn.className = "cf-btn";
        selTier12Btn.setAttribute("data-action", "select-tier12");
        selTier12Btn.disabled = busyAny;
        selTier12Btn.textContent = t("COLDFISH.Seal.Action.SelectTier12");

        const selNoneBtn = document.createElement("button");
        selNoneBtn.type = "button";
        selNoneBtn.className = "cf-btn";
        selNoneBtn.setAttribute("data-action", "select-none");
        selNoneBtn.disabled = busyAny;
        selNoneBtn.textContent = t("COLDFISH.Seal.Action.SelectNone");

        filterRow.append(selTier1Btn, selTier12Btn, selNoneBtn);
        section.append(filterRow);

        const listEl = el("div", null, "cf-seal-list");
        currentSealListEl = listEl;

        const renderSealModulesList = () => {
          listEl.replaceChildren();
          const q = sealFilterQuery.trim().toLowerCase();
          const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
          const matchesQuery = (/** @type {string} */ title, /** @type {string} */ id) => {
            if (tokens.length === 0) return true;
            const hay = `${title} ${id}`.toLowerCase();
            return tokens.every(tok => hay.includes(tok));
          };

          /**
           * @param {string} title
           * @param {readonly ModuleAuditRecord[]} recs
           * @param {{ blocked?: boolean }} [opts]
           */
          const appendAuditGroup = (title, recs, opts = {}) => {
            const visible = recs.filter(r => matchesQuery(r.title, r.moduleId));
            if (visible.length === 0) return false;
            const group = el("div", null, "cf-seal-group");
            group.append(el("h4", `${title} (${visible.length})`, "cf-seal-group-title"));
            for (const rec of visible) {
              const selectable = !opts.blocked && rec.enabledInWorld && !busyAny;
              const row = document.createElement("label");
              row.className = `cf-seal-row${opts.blocked ? " is-blocked" : !rec.enabledInWorld ? " is-disabled" : ""}`;
              row.setAttribute("data-module-id", rec.moduleId);

              const checkbox = document.createElement("input");
              checkbox.type = "checkbox";
              checkbox.setAttribute("data-role", "seal-module-checkbox");
              checkbox.setAttribute("data-module-id", rec.moduleId);
              checkbox.checked = !opts.blocked && rec.enabledInWorld && selectedFreshModules.has(rec.moduleId);
              checkbox.disabled = !selectable;
              checkbox.addEventListener("change", () => {
                if (checkbox.checked) {
                  selectedFreshModules.add(rec.moduleId);
                } else {
                  selectedFreshModules.delete(rec.moduleId);
                }
                syncSealBtnState();
              });
              row.append(checkbox);

              const body = el("div", null, "cf-seal-row-body");
              const head = el("div", null, "cf-seal-row-head");
              head.append(el("strong", rec.title), el("span", rec.moduleId, "cf-badge"));
              if (rec.version) {
                head.append(el("span", `v${rec.version}`, "cf-badge"));
              }
              if (!rec.enabledInWorld) {
                head.append(el("span", t("COLDFISH.Seal.Badge.Inactive"), "cf-badge"));
              }
              body.append(head);

              body.append(
                el(
                  "div",
                  tf("COLDFISH.Seal.ModuleMeta", {
                    packs: rec.packCount,
                    docs: rec.primaryDocs,
                    intra: rec.intraLiveRefCount,
                  }),
                  "cf-submeta",
                ),
              );

              if (rec.decision.warnings.length > 0) {
                for (const w of rec.decision.warnings) {
                  body.append(el("div", w.detail, "cf-seal-warning"));
                }
              }
              if (rec.decision.blockers.length > 0) {
                for (const b of rec.decision.blockers) {
                  body.append(el("div", b.detail, "cf-seal-blocker"));
                }
              }

              row.append(body);
              group.append(row);
            }
            listEl.append(group);
            return true;
          };

          let anyRendered = false;
          anyRendered = appendAuditGroup(t("COLDFISH.Seal.Group.Tier1"), tier1Mods) || anyRendered;
          anyRendered = appendAuditGroup(t("COLDFISH.Seal.Group.Tier2"), tier2Mods) || anyRendered;

          const visibleCarried = carriedMods.filter(c => matchesQuery(c.title, c.moduleId));
          if (visibleCarried.length > 0) {
            anyRendered = true;
            const group = el("div", null, "cf-seal-group");
            group.append(
              el(
                "h4",
                `${tf("COLDFISH.Seal.Group.CarryForward", { snapshot: currentAudit?.activeSnapshotId ?? "" })} (${visibleCarried.length})`,
                "cf-seal-group-title",
              ),
            );
            for (const carried of visibleCarried) {
              const row = document.createElement("label");
              row.className = "cf-seal-row";
              row.setAttribute("data-carry-module-id", carried.moduleId);

              const checkbox = document.createElement("input");
              checkbox.type = "checkbox";
              checkbox.setAttribute("data-role", "seal-carry-checkbox");
              checkbox.setAttribute("data-module-id", carried.moduleId);
              checkbox.checked = selectedCarryModules.has(carried.moduleId);
              checkbox.disabled = busyAny;
              checkbox.addEventListener("change", () => {
                if (checkbox.checked) {
                  selectedCarryModules.add(carried.moduleId);
                } else {
                  selectedCarryModules.delete(carried.moduleId);
                }
                syncSealBtnState();
              });
              row.append(checkbox);

              const body = el("div", null, "cf-seal-row-body");
              const head = el("div", null, "cf-seal-row-head");
              head.append(
                el("strong", carried.title),
                el("span", carried.moduleId, "cf-badge"),
                el("span", t("COLDFISH.Seal.Badge.Carried"), "cf-thawed-badge"),
              );
              body.append(head);
              body.append(
                el(
                  "div",
                  tf("COLDFISH.Seal.CarriedMeta", {
                    packs: carried.packCount,
                    entries: carried.entryCount,
                  }),
                  "cf-submeta",
                ),
              );
              if (carried.inboundLiveRefSources.length > 0) {
                body.append(
                  el(
                    "div",
                    tf("COLDFISH.Seal.Badge.InboundWarning", {
                      sources: carried.inboundLiveRefSources.join(", "),
                    }),
                    "cf-seal-warning",
                  ),
                );
              }
              row.append(body);
              group.append(row);
            }
            listEl.append(group);
          }

          anyRendered = appendAuditGroup(t("COLDFISH.Seal.Group.Blocked"), blockedMods, { blocked: true }) || anyRendered;

          if (!anyRendered) {
            listEl.append(el("div", t("COLDFISH.Seal.Group.NoMatches"), "cf-submeta"));
          }
        };

        renderSealModulesList();
        filterInput.addEventListener("input", () => {
          sealFilterQuery = filterInput.value;
          renderSealModulesList();
        });
        selTier1Btn.addEventListener("click", () => {
          selectedFreshModules.clear();
          selectedCarryModules.clear();
          for (const rec of tier1Mods) {
            if (rec.enabledInWorld) selectedFreshModules.add(rec.moduleId);
          }
          for (const c of carriedMods) {
            selectedCarryModules.add(c.moduleId);
          }
          renderSealModulesList();
          syncSealBtnState();
        });
        selTier12Btn.addEventListener("click", () => {
          selectedFreshModules.clear();
          selectedCarryModules.clear();
          for (const rec of [...tier1Mods, ...tier2Mods]) {
            if (rec.enabledInWorld) selectedFreshModules.add(rec.moduleId);
          }
          for (const c of carriedMods) {
            selectedCarryModules.add(c.moduleId);
          }
          renderSealModulesList();
          syncSealBtnState();
        });
        selNoneBtn.addEventListener("click", () => {
          selectedFreshModules.clear();
          selectedCarryModules.clear();
          renderSealModulesList();
          syncSealBtnState();
        });

        section.append(listEl);
        sealPane.append(section);
      });

      const applyTab = (/** @type {"catalog" | "manage" | "seal"} */ tab) => {
        const nextTab = tab === "seal" && !hasSealFeature() ? "catalog" : tab;
        if (!catalogPane.hidden) {
          savedCatalogScrollTop = readScrollTop(listHost);
        }
        if (!managePane.hidden) {
          savedManageScrollTop = readScrollTop(managePane);
          if (currentWhitelistListEl) {
            savedWhitelistScrollTop = readScrollTop(currentWhitelistListEl);
          }
        }
        if (!sealPane.hidden) {
          savedSealScrollTop = readScrollTop(sealPane);
          if (currentSealListEl) {
            savedSealListScrollTop = readScrollTop(currentSealListEl);
          }
        }
        this._activeTab = nextTab;
        const isCatalog = nextTab === "catalog";
        const isManage = nextTab === "manage";
        const isSeal = nextTab === "seal";
        catalogTabBtn.classList.toggle("is-active", isCatalog);
        manageTabBtn.classList.toggle("is-active", isManage);
        sealTabBtn?.classList.toggle("is-active", isSeal);
        catalogTabBtn.setAttribute("aria-pressed", String(isCatalog));
        manageTabBtn.setAttribute("aria-pressed", String(isManage));
        sealTabBtn?.setAttribute("aria-pressed", String(isSeal));
        catalogPane.hidden = !isCatalog;
        managePane.hidden = !isManage;
        sealPane.hidden = !isSeal;
        if (isCatalog) {
          writeScrollTop(listHost, savedCatalogScrollTop);
        } else if (isManage) {
          renderOffloadViews();
          renderTelemetry();
          renderEcosystemPanel();
          renderSnapshotsPanel();
          writeScrollTop(managePane, savedManageScrollTop);
          if (currentWhitelistListEl) {
            writeScrollTop(currentWhitelistListEl, savedWhitelistScrollTop);
          }
        } else {
          renderSealPanel();
          writeScrollTop(sealPane, savedSealScrollTop);
          if (currentSealListEl) {
            writeScrollTop(currentSealListEl, savedSealListScrollTop);
          }
        }
      };

      const makeOffloadActionButton = (/** @type {ColdSourceDisablePlan} */ plan) => {
        const useModManager = Boolean(hasModManagerApi?.());
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "cf-btn cf-btn-primary";
        btn.disabled = busyOffload || !disableSealedSourceModules;
        if (plan.disableable.length > 0) {
          btn.setAttribute("data-action", "offload-sealed-modules");
          btn.textContent = tf(
            useModManager
              ? "COLDFISH.Browser.Offload.DisableInModManager"
              : "COLDFISH.Browser.Offload.DisableFallback",
            { count: plan.disableable.length },
          );
          btn.addEventListener("click", async () => {
            if (busyOffload || this._disposed || typeof disableSealedSourceModules !== "function") return;
            busyOffload = true;
            renderOffloadViews();
            try {
              const res = await disableSealedSourceModules({ snapshotId: resolvedSnapshotId });
              if (this._disposed) return;
              if (!res.delegated && !res.cancelled && !res.reloaded && res.disabledIds.length > 0) {
                const msg = tf("COLDFISH.Offload.SavedNotice", { count: res.disabledIds.length });
                statusBanner = { level: "info", text: msg };
                renderBanner();
                notify("info", msg);
              }
              await refreshOffloadStatus();
            } catch (err) {
              if (this._disposed) return;
              const msg = err instanceof Error ? err.message : String(err);
              statusBanner = { level: "error", text: msg };
              renderBanner();
              notify("error", msg);
            } finally {
              busyOffload = false;
              if (!this._disposed) {
                renderOffloadViews();
                if (this._activeTab === "seal" && lastSealSummary) {
                  renderSealPanel();
                }
              }
            }
          });
          return btn;
        }
        if (plan.pendingReload.length > 0 && typeof promptWorldReload === "function") {
          btn.setAttribute("data-action", "reload-world");
          btn.textContent = t("COLDFISH.Browser.Offload.ReloadWorld");
          btn.addEventListener("click", () => {
            void promptWorldReload(plan.pendingReload.length);
          });
          return btn;
        }
        return null;
      };

      const renderOffloadViews = () => withPreservedManageScroll(() => {
        const isGM = Boolean(getUser()?.isGM);
        const plan = currentOffloadPlan;

        // 1. Contextual strip on Catalog tab (only when actionable disable or pending reload exists)
        offloadStrip.replaceChildren();
        if (!isGM || !plan || (plan.disableable.length === 0 && plan.pendingReload.length === 0)) {
          offloadStrip.hidden = true;
        } else {
          offloadStrip.hidden = false;
          const info = el("div", null, "cf-offload-strip-info");
          info.append(el("i", null, "fa-solid fa-snowflake"));
          const summaryText =
            plan.disableable.length > 0
              ? tf("COLDFISH.Browser.Offload.StripSummary", {
                  count: plan.disableable.length,
                  packs: plan.totalPacks,
                  entries: plan.totalEntries,
                })
              : tf("COLDFISH.Browser.Offload.PendingReloadSummary", {
                  count: plan.pendingReload.length,
                });
          info.append(el("span", summaryText));
          offloadStrip.append(info);
          const actionBtn = makeOffloadActionButton(plan);
          if (actionBtn) offloadStrip.append(actionBtn);
        }

        // 2. Full summary panel on Snapshots & Cache tab
        offloadSection.replaceChildren();
        if (!isGM || !currentManifest || !plan || plan.totalSealed === 0) {
          offloadSection.hidden = true;
          return;
        }
        offloadSection.hidden = false;

        const headRow = el("div", null, "cf-section-head");
        headRow.append(el("h3", t("COLDFISH.Browser.Offload.PanelTitle"), "cf-panel-title"));
        const panelActionBtn = makeOffloadActionButton(plan);
        if (panelActionBtn) {
          headRow.append(panelActionBtn);
        } else if (plan.disableable.length === 0 && plan.pendingReload.length === 0 && plan.skipped.length === 0) {
          headRow.append(
            el(
              "span",
              tf("COLDFISH.Browser.Offload.AllDoneBadge", { count: plan.alreadyDisabledCount }),
              "cf-thawed-badge",
            ),
          );
        }
        offloadSection.append(headRow);

        const badgesRow = el("div", null, "cf-badge-row");
        badgesRow.append(
          el("span", tf("COLDFISH.Browser.Offload.BadgeTotal", { count: plan.totalSealed }), "cf-badge"),
          el("span", tf("COLDFISH.Browser.Offload.BadgeDisabled", { count: plan.alreadyDisabledCount }), "cf-badge"),
        );
        if (plan.disableable.length > 0) {
          badgesRow.append(
            el("span", tf("COLDFISH.Browser.Offload.BadgeDisableable", { count: plan.disableable.length }), "cf-badge"),
          );
        }
        if (plan.pendingReload.length > 0) {
          badgesRow.append(
            el("span", tf("COLDFISH.Browser.Offload.BadgePendingReload", { count: plan.pendingReload.length }), "cf-badge"),
          );
        }
        if (plan.skipped.length > 0) {
          badgesRow.append(
            el("span", tf("COLDFISH.Browser.Offload.BadgeSkipped", { count: plan.skipped.length }), "cf-badge"),
          );
        }
        offloadSection.append(badgesRow);

        if (plan.disableable.length > 0) {
          const hintKey = hasModManagerApi?.()
            ? "COLDFISH.Browser.Offload.HintModManager"
            : "COLDFISH.Browser.Offload.HintFallback";
          offloadSection.append(el("div", t(hintKey), "cf-submeta"));
        } else if (plan.pendingReload.length > 0) {
          offloadSection.append(
            el(
              "div",
              tf("COLDFISH.Browser.Offload.PendingReloadSummary", { count: plan.pendingReload.length }),
              "cf-submeta",
            ),
          );
        }

        if (plan.skipped.length > 0) {
          const skippedList = document.createElement("ul");
          skippedList.className = "cf-offload-skipped-list";
          for (const item of plan.skipped) {
            const li = document.createElement("li");
            li.textContent = formatColdSourceSkipReason(item, (key, data) => tf(key, data ?? {}));
            skippedList.append(li);
          }
          offloadSection.append(skippedList);
        }
      });

      const refreshOffloadStatus = async () => {
        if (this._disposed) return;
        if (!Boolean(getUser()?.isGM) || typeof inspectSealedSourceModules !== "function") {
          currentOffloadPlan = null;
          renderOffloadViews();
          return;
        }
        try {
          currentOffloadPlan = await inspectSealedSourceModules({ snapshotId: resolvedSnapshotId });
        } catch {
          currentOffloadPlan = null;
        }
        if (!this._disposed) {
          renderOffloadViews();
          if (this._activeTab === "seal" && lastSealSummary) {
            renderSealPanel();
          }
        }
      };

      this._setTabImpl = applyTab;
      this._refreshSnapshotAndCatalogImpl = refreshSnapshotAndCatalog;
      this._refreshOffloadStatusImpl = refreshOffloadStatus;
      this._refreshTelemetryImpl = renderTelemetry;
      this._refreshGlobalSearchImpl = () => {
        if (this._disposed) return;
        if (!dirtyWhitelist) {
          draftWhitelist = new Set(parseGlobalSearchPacks(getGlobalSearchPacks()));
        }
        renderEcosystemPanel();
      };
      this._refreshWorldThawedImpl = async () => {
        if (this._disposed) return;
        thawedUuids = collectThawedSourceUuids();
        await renderCatalogRows({ preserveScroll: true });
      };

      this._resetSealStateImpl = () => {
        busyAudit = false;
        busySeal = false;
        busyArchive = false;
        sealProgress = null;
        sealProgressBoxEl = null;
        sealProgressFillEl = null;
        sealProgressLabelEl = null;
        currentSealListEl = null;
      };

      catalogTabBtn.addEventListener("click", () => applyTab("catalog"));
      manageTabBtn.addEventListener("click", () => applyTab("manage"));
      sealTabBtn?.addEventListener("click", () => applyTab("seal"));

      searchInput.addEventListener("input", () => {
        this._filter.text = searchInput.value;
        this._page = 0;
        if (this._searchTimer) clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => {
          this._searchTimer = null;
          if (this._disposed) return;
          void renderCatalogRows();
        }, SEARCH_DEBOUNCE_MS);
      });

      moduleSelect.addEventListener("change", () => {
        this._filter.moduleId = moduleSelect.value || null;
        this._filter.collection = null;
        this._page = 0;
        populateSelectOptions();
        void renderCatalogRows();
      });

      packSelect.addEventListener("change", () => {
        this._filter.collection = packSelect.value || null;
        this._page = 0;
        void renderCatalogRows();
      });

      typeSelect.addEventListener("change", () => {
        this._filter.documentType = typeSelect.value || null;
        this._page = 0;
        void renderCatalogRows();
      });

      thawedSelect.addEventListener("change", () => {
        const val = thawedSelect.value;
        this._filter.thawedState = val === "thawed" || val === "cold" ? val : "all";
        this._page = 0;
        void renderCatalogRows();
      });

      resetBtn.addEventListener("click", () => {
        this._filter = {
          text: "",
          moduleId: null,
          collection: null,
          documentType: null,
          thawedState: "all",
        };
        this._page = 0;
        populateSelectOptions();
        void renderCatalogRows();
      });

      prevBtn.addEventListener("click", () => {
        if (this._page <= 0) return;
        this._page -= 1;
        void renderCatalogRows();
      });

      nextBtn.addEventListener("click", () => {
        this._page += 1;
        void renderCatalogRows();
      });

      applyTab(this._activeTab);
      await refreshSnapshotAndCatalog();
      return root;
    }

    /**
     * @param {HTMLElement} result
     * @param {HTMLElement} content
     */
    _replaceHTML(result, content) {
      if (content.firstElementChild !== result) {
        content.replaceChildren(result);
      }
    }

    /**
     * Register live Foundry hooks on first render and set initial focus cleanly.
     * @param {import('fvtt-types/utils').DeepPartial<foundry.applications.api.ApplicationV2.RenderContext>} context
     * @param {import('fvtt-types/utils').DeepPartial<foundry.applications.api.ApplicationV2.RenderOptions>} [options]
     * @returns {Promise<void>}
     */
    _onRender(context, options = {}) {
      const superResult = super._onRender?.(context, options);
      if (options?.isFirstRender || this._hookIds.length === 0) {
        this._registerLiveHooks();
        if (this._activeTab === "catalog") {
          this._searchInput?.focus();
        }
      }
      return Promise.resolve(superResult);
    }

    _registerLiveHooks() {
      if (this._hookIds.length > 0 || typeof Hooks === "undefined" || typeof Hooks?.on !== "function") return;
      const snapId = Hooks.on("coldFishSnapshotChanged", () => {
        if (this._switchingSnapshot || this._disposed) return;
        void this._refreshSnapshotAndCatalogImpl?.();
      });
      this._hookIds.push(["coldFishSnapshotChanged", snapId]);

      const globalSearchHookId = Hooks.on("coldFishGlobalSearchChanged", () => {
        if (this._disposed) return;
        this._refreshGlobalSearchImpl?.();
      });
      this._hookIds.push(["coldFishGlobalSearchChanged", globalSearchHookId]);

      const settingHookId = Hooks.on("updateSetting", setting => {
        if (this._disposed) return;
        if (setting?.key === "core.moduleConfiguration") {
          void this._refreshOffloadStatusImpl?.();
        }
      });
      this._hookIds.push(["updateSetting", settingHookId]);

      const scheduleThawRefresh = () => {
        if (this._disposed) return;
        if (this._worldRefreshTimer) clearTimeout(this._worldRefreshTimer);
        this._worldRefreshTimer = setTimeout(() => {
          this._worldRefreshTimer = null;
          if (this._disposed) return;
          void this._refreshWorldThawedImpl?.();
        }, WORLD_REFRESH_DEBOUNCE_MS);
      };
      for (const hookName of WATCHED_WORLD_DOC_HOOKS) {
        this._hookIds.push([hookName, Hooks.on(hookName, scheduleThawRefresh)]);
      }
    }

    /**
     * Clean up hooks, timers, and shell references on close to prevent memory retention.
     * @param {import('fvtt-types/utils').DeepPartial<foundry.applications.api.ApplicationV2.RenderOptions>} [options]
     */
    _onClose(options = {}) {
      super._onClose?.(options);
      this._disposed = true;
      this._switchingSnapshot = false;
      this._sealAbortController?.abort();
      this._sealAbortController = null;
      this._resetSealStateImpl?.();
      this._resetSealStateImpl = null;
      if (typeof Hooks !== "undefined" && typeof Hooks?.off === "function") {
        for (const [hookName, hookId] of this._hookIds) {
          Hooks.off(hookName, hookId);
        }
      }
      this._hookIds = [];
      if (this._searchTimer) {
        clearTimeout(this._searchTimer);
        this._searchTimer = null;
      }
      if (this._worldRefreshTimer) {
        clearTimeout(this._worldRefreshTimer);
        this._worldRefreshTimer = null;
      }
      this._shellRoot = null;
      this._searchInput = null;
      this._setTabImpl = null;
      this._refreshSnapshotAndCatalogImpl = null;
      this._refreshWorldThawedImpl = null;
      this._refreshTelemetryImpl = null;
      this._refreshGlobalSearchImpl = null;
      this._refreshOffloadStatusImpl = null;
    }
  };
}
