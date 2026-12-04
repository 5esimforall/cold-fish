// Generated from bifrost/src/drop-interceptor.mjs. Edit the source, then run pnpm run sync:shared.
// @ts-check

/**
 * @typedef {import('../../../types/shared/bifrost.d.ts').DropTargetClassLike} DropTargetClassLike
 * @typedef {import('../../../types/shared/bifrost.d.ts').FromDropDataFn} FromDropDataFn
 * @typedef {import('../../../types/shared/bifrost.d.ts').LibWrapperDropTarget} LibWrapperDropTarget
 * @typedef {import('../../../types/shared/bifrost.d.ts').LibWrapperFromDropData} LibWrapperFromDropData
 * @typedef {import('../../../types/shared/bifrost.d.ts').LibWrapperLike} LibWrapperLike
 */
/**
 * @template TMatch
 * @typedef {import('../../../types/shared/bifrost.d.ts').DropInterceptorOptions<TMatch>} DropInterceptorOptions
 */

const LIB_WRAPPER_MODULE_ID = "lib-wrapper";

/**
 * Package ids of every provider that intercepts `fromDropData` through libWrapper.
 * The set lives on `globalThis` so the Bifrost copies bundled by different modules see one another.
 */
const LIB_WRAPPER_PROVIDERS_KEY = Symbol.for("bifrost.dropInterceptor.libWrapperProviders");

/**
 * Document classes each provider marker already intercepts while libWrapper is active.
 * libWrapper rejects a second registration by the same package on the same method, so re-installs skip these.
 * @type {Map<symbol, WeakSet<object>>}
 */
const libWrapperInterceptedClasses = new Map();

/**
 * Resolve the Foundry global document constructor for a standard document type safely.
 * @param {string} docType
 * @returns {unknown}
 */
function getGlobalDocumentClass(docType) {
  switch (docType) {
    case "Item":
      return typeof Item !== "undefined" ? Item : undefined;
    case "Actor":
      return typeof Actor !== "undefined" ? Actor : undefined;
    case "JournalEntry":
      return typeof JournalEntry !== "undefined" ? JournalEntry : undefined;
    case "RollTable":
      return typeof RollTable !== "undefined" ? RollTable : undefined;
    case "Scene":
      return typeof Scene !== "undefined" ? Scene : undefined;
    case "Macro":
      return typeof Macro !== "undefined" ? Macro : undefined;
    case "Playlist":
      return typeof Playlist !== "undefined" ? Playlist : undefined;
    case "Cards":
      return typeof Cards !== "undefined" ? Cards : undefined;
    default:
      return undefined;
  }
}

/**
 * Resolve `CONFIG[docType].documentClass`, the implementation that `X.implementation` and `getDocumentClass` return.
 * @param {string} docType
 * @returns {DropTargetClassLike | undefined}
 */
function getConfiguredDocumentClass(docType) {
  if (typeof CONFIG === "undefined") return undefined;
  const cfg = /** @type {Record<string, { documentClass?: DropTargetClassLike } | undefined>} */ (
    /** @type {unknown} */ (CONFIG)
  );
  return cfg[docType]?.documentClass;
}

/**
 * Collect distinct Foundry document constructors/classes that handle `fromDropData` for `docType`.
 * @param {string} docType
 * @returns {DropTargetClassLike[]}
 */
export function collectDocumentDropTargets(docType) {
  /** @type {Set<DropTargetClassLike>} */
  const unique = new Set();
  const cfgClass = getConfiguredDocumentClass(docType);
  if (cfgClass) unique.add(cfgClass);
  const rootGlobal = /** @type {DropTargetClassLike | undefined} */ (getGlobalDocumentClass(docType));
  if (rootGlobal?.implementation) unique.add(rootGlobal.implementation);
  if (rootGlobal) unique.add(rootGlobal);
  return [...unique];
}

/**
 * Describe the libWrapper targets covering `fromDropData` for `docType`: the configured implementation,
 * plus the core base class when a system subclass replaces it, because some callers (such as the dnd5e
 * item directory) invoke the base class directly.
 * @param {string} docType
 * @returns {LibWrapperDropTarget[]}
 */
export function collectLibWrapperDropTargets(docType) {
  /** @type {LibWrapperDropTarget[]} */
  const targets = [];
  const configured = getConfiguredDocumentClass(docType);
  if (configured) {
    targets.push({ target: `CONFIG.${docType}.documentClass.fromDropData`, DocumentClass: configured });
  }
  const base = /** @type {DropTargetClassLike | undefined} */ (getGlobalDocumentClass(docType));
  if (base && base !== configured) {
    targets.push({ target: `${docType}.fromDropData`, DocumentClass: base });
  }
  return targets;
}

/**
 * Return the libWrapper API when the `lib-wrapper` module is active in the current world.
 * @returns {LibWrapperLike | undefined}
 */
export function getActiveLibWrapper() {
  const modules = typeof game !== "undefined"
    ? /** @type {{ modules?: { get?: (id: string) => { active?: boolean } | undefined } } | undefined} */ (
        /** @type {unknown} */ (game)
      )?.modules
    : undefined;
  if (!modules?.get?.(LIB_WRAPPER_MODULE_ID)?.active) return undefined;
  const api = /** @type {{ libWrapper?: LibWrapperLike }} */ (/** @type {unknown} */ (globalThis)).libWrapper;
  return typeof api?.register === "function" ? api : undefined;
}

/**
 * Route one `fromDropData` call: the provider handles payloads it matches and delegates the rest.
 * @template TMatch
 * @param {DropInterceptorOptions<TMatch>} options
 * @param {string} docType
 * @param {DropTargetClassLike} DocumentClass
 * @param {Record<string, unknown>} data
 * @param {Record<string, unknown> | undefined} dropOptions
 * @param {FromDropDataFn} originalFromDropData
 * @returns {Promise<unknown>}
 */
function routeDrop(options, docType, DocumentClass, data, dropOptions, originalFromDropData) {
  const matched = options.match(data, docType, DocumentClass);
  if (!matched) {
    return originalFromDropData.call(DocumentClass, data, dropOptions);
  }
  return options.handle({
    data,
    options: dropOptions,
    docType,
    matched,
    DocumentClass,
    originalFromDropData,
  });
}

/**
 * Replace `DocumentClass.fromDropData` with a marked wrapper that delegates to the function it replaced.
 * @template TMatch
 * @param {DropInterceptorOptions<TMatch>} options
 * @param {symbol} marker
 * @param {string} docType
 * @param {DropTargetClassLike} DocumentClass
 * @returns {boolean} Whether a new wrapper was assigned
 */
function assignDirectInterceptor(options, marker, docType, DocumentClass) {
  const originalFromDropData = DocumentClass.fromDropData;
  if (typeof originalFromDropData !== "function") return false;
  if (/** @type {any} */ (originalFromDropData)[marker]) return false;

  /**
   * @this {DropTargetClassLike}
   * @param {Record<string, unknown>} data
   * @param {Record<string, unknown>} [dropOptions]
   */
  const wrappedFromDropData = async function bifrostFromDropData(data, dropOptions) {
    return routeDrop(options, docType, this, data, dropOptions, originalFromDropData);
  };

  /** @type {any} */ (wrappedFromDropData)[marker] = true;
  DocumentClass.fromDropData = wrappedFromDropData;
  return true;
}

/**
 * Let libWrapper know that Bifrost drop providers sharing `targets` may stop the chain for one another:
 * each provider only handles its own payloads, so a handled drop skipping a peer is expected.
 * @param {LibWrapperLike} libWrapper
 * @param {string} packageId
 * @param {string[]} targets
 */
function declareLibWrapperPeers(libWrapper, packageId, targets) {
  const store = /** @type {Record<symbol, Set<string> | undefined>} */ (/** @type {unknown} */ (globalThis));
  let providers = store[LIB_WRAPPER_PROVIDERS_KEY];
  if (!providers) {
    providers = new Set();
    store[LIB_WRAPPER_PROVIDERS_KEY] = providers;
  }
  const peers = [...providers].filter(id => id !== packageId);
  if (targets.length > 0 && peers.length > 0 && typeof libWrapper.ignore_conflicts === "function") {
    try {
      libWrapper.ignore_conflicts(packageId, peers, targets);
    } catch (error) {
      console.warn(`${packageId} | libWrapper rejected ignore_conflicts for drop providers`, error);
    }
  }
  providers.add(packageId);
}

/**
 * Register a `MIXED` libWrapper wrapper on each target; a target libWrapper refuses falls back to direct assignment.
 * @template TMatch
 * @param {DropInterceptorOptions<TMatch>} options
 * @param {symbol} marker
 * @param {string} packageId
 * @param {LibWrapperLike} libWrapper
 * @returns {number}
 */
function registerLibWrapperInterceptors(options, marker, packageId, libWrapper) {
  const getTargets = options.getLibWrapperTargets ?? collectLibWrapperDropTargets;
  let intercepted = libWrapperInterceptedClasses.get(marker);
  if (!intercepted) {
    intercepted = new WeakSet();
    libWrapperInterceptedClasses.set(marker, intercepted);
  }

  /** @type {string[]} */
  const registeredTargets = [];
  let interceptedCount = 0;

  for (const docType of options.documentTypes ?? []) {
    for (const { target, DocumentClass } of getTargets(docType)) {
      if (!DocumentClass || typeof DocumentClass.fromDropData !== "function") continue;
      if (intercepted.has(DocumentClass)) continue;
      if (/** @type {any} */ (DocumentClass.fromDropData)[marker]) continue;

      /** @type {LibWrapperFromDropData} */
      const interceptFromDropData = async function bifrostFromDropData(wrapped, data, dropOptions) {
        return routeDrop(options, docType, this, data, dropOptions, wrapped);
      };

      try {
        libWrapper.register(packageId, target, interceptFromDropData, "MIXED");
        registeredTargets.push(target);
      } catch (error) {
        console.warn(`${packageId} | libWrapper could not wrap ${target}; assigning the drop interceptor directly`, error);
        if (!assignDirectInterceptor(options, marker, docType, DocumentClass)) continue;
      }
      intercepted.add(DocumentClass);
      interceptedCount += 1;
    }
  }

  declareLibWrapperPeers(libWrapper, packageId, registeredTargets);
  return interceptedCount;
}

/**
 * Install an idempotent, chain-safe `fromDropData` interceptor across Foundry document classes.
 * With libWrapper active, each target gets a `MIXED` wrapper registered under `packageId`; otherwise the
 * interceptor replaces `fromDropData` directly. In both modes providers using distinct `symbolKey` values
 * chain cleanly, each handling only the drop payloads its `match` accepts.
 * @template TMatch
 * @param {DropInterceptorOptions<TMatch>} options
 * @returns {number} Number of newly intercepted document classes/targets
 */
export function installDocumentDropInterceptor(options) {
  if (!options || typeof options.symbolKey !== "string" || !options.symbolKey.trim()) {
    throw new Error("installDocumentDropInterceptor requires a non-empty symbolKey");
  }
  if (typeof options.packageId !== "string" || !options.packageId.trim()) {
    throw new Error("installDocumentDropInterceptor requires the calling module packageId");
  }
  const marker = Symbol.for(options.symbolKey.trim());
  const packageId = options.packageId.trim();

  const libWrapper = (options.getLibWrapper ?? getActiveLibWrapper)();
  if (libWrapper) {
    return registerLibWrapperInterceptors(options, marker, packageId, libWrapper);
  }

  const getTargets = options.getTargets ?? collectDocumentDropTargets;
  let interceptedCount = 0;
  for (const docType of options.documentTypes ?? []) {
    for (const DocumentClass of getTargets(docType)) {
      if (DocumentClass && assignDirectInterceptor(options, marker, docType, DocumentClass)) {
        interceptedCount += 1;
      }
    }
  }
  return interceptedCount;
}
