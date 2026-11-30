// Generated from fvtt-virtual-bridge/src/quick-insert-bridge.mjs. Edit the source, then run pnpm run sync:shared.
// @ts-check

/**
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').QuickInsertApiLike} QuickInsertApiLike
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').QuickInsertBridge} QuickInsertBridge
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').QuickInsertBridgeOptions} QuickInsertBridgeOptions
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').QuickInsertSearchLibLike} QuickInsertSearchLibLike
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').VirtualSearchItemSpec} VirtualSearchItemSpec
 */

export class FallbackSearchItemBase {
  /** @param {Record<string, any>} data */
  constructor(data) {
    this.id = data.id;
    this.uuid = data.uuid;
    this.name = data.name;
    this.documentType = data.documentType;
    this.subType = data.subType;
    this.img = data.img;
    this.system = data.system;
  }
}

/**
 * Detect Quick Insert's `CompendiumSearchItem` class from an already-populated search index
 * without importing Quick Insert internals or mistaking another virtual bridge's subclass for the base.
 * @param {QuickInsertSearchLibLike | null | undefined} searchLib
 * @param {{ markerProp?: string, isForeignItem?: (item: Record<string, unknown>) => boolean }} [options]
 * @returns {any}
 */
export function detectCompendiumSearchItemBase(searchLib, options = {}) {
  const rows = searchLib?.index?.everything;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const markerProp = options.markerProp;
  const isForeignItem = options.isForeignItem;

  for (const row of rows) {
    const item = row && typeof row === "object" && "item" in row
      ? /** @type {Record<string, unknown> | undefined} */ (row.item)
      : /** @type {Record<string, unknown> | undefined} */ (row);
    if (!item || typeof item !== "object") continue;
    if (item.__virtualBridge === true) continue;
    if (markerProp && markerProp in item) continue;
    if (typeof isForeignItem === "function" && isForeignItem(item)) continue;
    const ctor = item.constructor;
    if (!ctor || ctor === Object || ctor === FallbackSearchItemBase) continue;
    if (ctor.name === "CompendiumSearchItem" || ("package" in item && "packageName" in item && "packageId" in item)) {
      return ctor;
    }
  }
  return null;
}

/**
 * Default global Quick Insert lookup via `globalThis`.
 * @returns {QuickInsertApiLike | undefined}
 */
function defaultGetQuickInsert() {
  return /** @type {{ QuickInsert?: QuickInsertApiLike }} */ (globalThis).QuickInsert;
}

/**
 * Create a synchronized bridge between a virtual catalog provider and Quick Insert's `searchLib`.
 * Supports incremental diffs, revision-key updates for existing UUIDs, and synchronous re-injection
 * inside `QuickInsert:IndexCompleted`.
 * @param {QuickInsertBridgeOptions} options
 * @returns {QuickInsertBridge}
 */
export function createQuickInsertBridge(options) {
  if (!options || typeof options.markerProp !== "string" || !options.markerProp.trim()) {
    throw new Error("createQuickInsertBridge requires a non-empty markerProp");
  }
  const markerProp = options.markerProp.trim();
  const getQuickInsert = options.getQuickInsert ?? defaultGetQuickInsert;
  const isForeignItem = options.isForeignItem;

  /** @type {QuickInsertSearchLibLike | null} */
  let lastSearchLib = null;
  /** @type {unknown} */
  let lastSearchIndex = null;
  /** @type {unknown} */
  let lastEverything = null;
  /** @type {any} */
  let cachedItemClass = null;
  /** @type {any} */
  let cachedCompendiumBase = null;

  /** @type {readonly VirtualSearchItemSpec[]} */
  let desiredSpecs = [];
  /** @type {Map<string, string>} */
  const injectedRevisions = new Map();
  /** @type {Map<string, { item: any, rev: string }>} */
  const cachedItems = new Map();

  /**
   * @param {QuickInsertSearchLibLike} searchLib
   * @returns {any}
   */
  function resolveItemClass(searchLib) {
    const detectedBase = detectCompendiumSearchItemBase(searchLib, { markerProp, isForeignItem });
    if (cachedItemClass && cachedCompendiumBase === detectedBase) {
      return cachedItemClass;
    }

    const BaseCtor = detectedBase ?? FallbackSearchItemBase;
    cachedCompendiumBase = detectedBase;

    cachedItemClass = class VirtualBridgeSearchItem extends BaseCtor {
      /** @param {VirtualSearchItemSpec} spec */
      constructor(spec) {
        const packLabel = spec.packLabel || spec.collection;
        if (detectedBase) {
          super(
            {
              collection: spec.collection,
              title: packLabel,
              metadata: {
                id: spec.collection,
                name: spec.packName,
                label: packLabel,
                type: spec.documentType,
              },
              folders: { get: () => null },
            },
            {
              _id: spec.id,
              name: spec.name || spec.id,
              img: spec.img ?? undefined,
              type: spec.subType,
              system: spec.system,
            },
          );
        } else {
          super({
            id: spec.id,
            uuid: spec.uuid,
            name: spec.name || spec.id,
            documentType: spec.documentType,
            subType: spec.subType,
            img: spec.img ?? undefined,
            system: spec.system,
          });
        }

        this.id = spec.id;
        this.uuid = spec.uuid;
        this.name = spec.name || spec.id;
        this.originalName = spec.originalName ?? null;
        this.documentType = spec.documentType;
        this.subType = spec.subType;
        this.img = spec.img ?? undefined;
        this.package = spec.collection;
        this.packageId = spec.packName;
        this.packageName = packLabel;
        this.system = spec.system;
        if (spec.flags !== undefined) this.flags = spec.flags;
        if (spec._stats !== undefined) this._stats = spec._stats;
        this.__virtualBridge = true;
        /** @type {Record<string, unknown>} */ (this)[markerProp] = true;
        if (spec.extraProps && typeof spec.extraProps === "object") {
          Object.assign(this, spec.extraProps);
        }
        /** @type {VirtualSearchItemSpec} */
        this._spec = spec;
      }

      get dragData() {
        return this._spec.getDragData();
      }

      get icon() {
        return this._spec.getIcon();
      }

      get journalLink() {
        return this._spec.getJournalLink();
      }

      get script() {
        return this._spec.getScript();
      }

      get tagline() {
        return this._spec.getTagline();
      }

      get tooltip() {
        return this._spec.getTooltip();
      }

      async show() {
        return this._spec.show();
      }

      async get() {
        return this._spec.get();
      }
    };

    return cachedItemClass;
  }

  /**
   * @param {VirtualSearchItemSpec} spec
   * @returns {string}
   */
  function specRevision(spec) {
    return typeof spec.revisionKey === "string" ? spec.revisionKey : "";
  }

  /**
   * @param {QuickInsertSearchLibLike} searchLib
   */
  function resetSearchLibTrackingIfReplaced(searchLib) {
    const curIndex = searchLib.index ?? null;
    const curEverything = curIndex?.everything ?? null;
    if (lastSearchLib !== searchLib || lastSearchIndex !== curIndex || lastEverything !== curEverything) {
      lastSearchLib = searchLib;
      lastSearchIndex = curIndex;
      lastEverything = curEverything;
      injectedRevisions.clear();
      cachedItemClass = null;
      cachedCompendiumBase = null;
      cachedItems.clear();
    }
  }

  /**
   * @param {QuickInsertApiLike | undefined} qiOverride
   * @param {boolean} [isReapply]
   * @returns {number}
   */
  function applySync(qiOverride, isReapply = false) {
    const qi = qiOverride ?? getQuickInsert();
    const searchLib = qi?.searchLib;
    if (!searchLib || typeof searchLib.addItem !== "function" || typeof searchLib.removeItem !== "function") {
      return 0;
    }

    resetSearchLibTrackingIfReplaced(searchLib);

    if (
      isReapply
      && injectedRevisions.size > 0
      && desiredSpecs.length > 0
      && Array.isArray(searchLib.index?.everything)
      && !searchLib.index.everything.some(row => {
        const item = row && typeof row === "object" && "item" in row
          ? /** @type {Record<string, unknown> | undefined} */ (row.item)
          : /** @type {Record<string, unknown> | undefined} */ (row);
        return Boolean(item && item[markerProp] === true);
      })
    ) {
      injectedRevisions.clear();
    }

    const ItemClass = desiredSpecs.length > 0 ? resolveItemClass(searchLib) : null;

    /** @type {Map<string, { spec: VirtualSearchItemSpec, rev: string }>} */
    const desiredMap = new Map();
    for (const spec of desiredSpecs) {
      if (!spec?.uuid) continue;
      desiredMap.set(spec.uuid, { spec, rev: specRevision(spec) });
    }

    for (const [existingUuid, existingRev] of [...injectedRevisions.entries()]) {
      const next = desiredMap.get(existingUuid);
      if (!next || next.rev !== existingRev) {
        searchLib.removeItem(existingUuid);
        injectedRevisions.delete(existingUuid);
        cachedItems.delete(existingUuid);
      }
    }

    if (ItemClass) {
      for (const [uuid, { spec, rev }] of desiredMap.entries()) {
        if (injectedRevisions.has(uuid)) {
          const existingCached = cachedItems.get(uuid);
          if (existingCached?.item) {
            existingCached.item._spec = spec;
          }
          continue;
        }
        let item;
        const cached = cachedItems.get(uuid);
        if (cached && cached.rev === rev && cached.item?.constructor === ItemClass) {
          item = cached.item;
          item._spec = spec;
        } else {
          item = new ItemClass(spec);
          cachedItems.set(uuid, { item, rev });
        }
        searchLib.addItem(item);
        injectedRevisions.set(uuid, rev);
      }
    }

    return injectedRevisions.size;
  }

  return {
    syncSpecs(specs, qiOverride) {
      desiredSpecs = Array.isArray(specs) ? specs : [];
      return applySync(qiOverride, false);
    },
    reapply(qiOverride) {
      return applySync(qiOverride, true);
    },
    clear(qiOverride) {
      desiredSpecs = [];
      cachedItems.clear();
      return applySync(qiOverride, false);
    },
    getInjectedCount() {
      return injectedRevisions.size;
    },
    hasPreparedSpecs() {
      return desiredSpecs.length > 0;
    },
  };
}
