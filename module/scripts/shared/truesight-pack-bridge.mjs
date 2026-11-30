// Generated from bifrost/src/truesight-pack-bridge.mjs. Edit the source, then run pnpm run sync:shared.
// @ts-check

/**
 * @typedef {import('../../../types/shared/bifrost.d.ts').TruesightCatalogApiLike} TruesightCatalogApiLike
 * @typedef {import('../../../types/shared/bifrost.d.ts').TruesightPackBridge} TruesightPackBridge
 * @typedef {import('../../../types/shared/bifrost.d.ts').TruesightPackBridgeOptions} TruesightPackBridgeOptions
 * @typedef {import('../../../types/shared/bifrost.d.ts').TruesightPublicationInputLike} TruesightPublicationInputLike
 * @typedef {import('../../../types/shared/bifrost.d.ts').TruesightSyncResult} TruesightSyncResult
 * @typedef {import('../../../types/shared/bifrost.d.ts').VirtualPackLike} VirtualPackLike
 * @typedef {import('../../../types/shared/bifrost.d.ts').VirtualPackSpec} VirtualPackSpec
 */

/**
 * Default Truesight catalog lookup via global `game.modules`.
 * @returns {TruesightCatalogApiLike | undefined}
 */
function defaultGetTruesightCatalog() {
  const g = typeof game !== "undefined"
    ? /** @type {{ modules?: { get?: (id: string) => { active?: boolean, api?: { catalog?: unknown } } } }} */ (
        /** @type {unknown} */ (game)
      )
    : undefined;
  const mod = g?.modules?.get?.("truesight");
  return mod?.active ? /** @type {TruesightCatalogApiLike | undefined} */ (mod.api?.catalog) : undefined;
}

/**
 * Convert a `VirtualPackSpec` into the read-only pack contract expected by Truesight's `registerPackProvider`.
 * @param {VirtualPackSpec} spec
 * @returns {VirtualPackLike}
 */
function toVirtualPackLike(spec) {
  const delivery = spec.delivery === "cold" || spec.delivery === "fallback" ? spec.delivery : undefined;
  let metadata = spec.metadata;
  if (delivery && metadata && typeof metadata === "object") {
    const existingFlags = metadata.flags && typeof metadata.flags === "object" ? metadata.flags : undefined;
    const existingTs = existingFlags?.truesight && typeof existingFlags.truesight === "object"
      ? existingFlags.truesight
      : undefined;
    metadata = {
      ...metadata,
      flags: {
        ...existingFlags,
        truesight: {
          ...existingTs,
          delivery,
        },
      },
    };
  }

  return {
    collection: spec.collection,
    get visible() {
      return Boolean(spec.isVisible());
    },
    documentName: spec.documentName,
    title: spec.title,
    metadata,
    index: spec.index,
    async getIndex() {
      return spec.index;
    },
    async getDocument(docId) {
      if (typeof spec.getDocument === "function") {
        return spec.getDocument(docId);
      }
      return null;
    },
  };
}

/**
 * Create a read-only bridge to Truesight's `registerPublications` and `registerPackProvider`.
 * Registers publications before virtual packs so initial source resolution picks them up cleanly.
 * @param {TruesightPackBridgeOptions} options
 * @returns {TruesightPackBridge}
 */
export function createTruesightPackBridge(options) {
  if (!options || typeof options.providerId !== "string" || !options.providerId.trim()) {
    throw new Error("createTruesightPackBridge requires a non-empty providerId");
  }
  const providerId = options.providerId.trim();
  const getTruesightCatalog = options.getTruesightCatalog ?? defaultGetTruesightCatalog;

  function clear() {
    const tsCatalog = getTruesightCatalog();
    if (!tsCatalog) return;
    tsCatalog.unregisterPackProvider?.(providerId);
    tsCatalog.unregisterPublications?.(providerId);
  }

  return {
    sync({ enabled, packs, publications = [] }) {
      const tsCatalog = getTruesightCatalog();
      if (!tsCatalog || typeof tsCatalog.registerPackProvider !== "function") {
        return { registered: false, publicationCount: 0 };
      }

      if (!enabled || !Array.isArray(packs) || packs.length === 0) {
        tsCatalog.unregisterPackProvider?.(providerId);
        tsCatalog.unregisterPublications?.(providerId);
        return { registered: false, publicationCount: 0 };
      }

      const pubList = Array.isArray(publications) ? [...publications] : [];
      if (pubList.length > 0 && typeof tsCatalog.registerPublications === "function") {
        tsCatalog.registerPublications(providerId, pubList);
      } else {
        tsCatalog.unregisterPublications?.(providerId);
      }

      /** @type {Map<string, VirtualPackLike>} */
      const packMap = new Map();
      for (const spec of packs) {
        if (!spec?.collection) continue;
        packMap.set(spec.collection, toVirtualPackLike(spec));
      }

      if (packMap.size === 0) {
        tsCatalog.unregisterPackProvider?.(providerId);
        return { registered: false, publicationCount: 0 };
      }

      tsCatalog.registerPackProvider(providerId, packMap);
      return {
        registered: true,
        publicationCount: pubList.length,
      };
    },
    clear,
  };
}
