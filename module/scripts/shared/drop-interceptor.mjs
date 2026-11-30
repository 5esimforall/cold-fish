// Generated from fvtt-virtual-bridge/src/drop-interceptor.mjs. Edit the source, then run pnpm run sync:shared.
// @ts-check

/**
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').DropTargetClassLike} DropTargetClassLike
 */
/**
 * @template TMatch
 * @typedef {import('../../../types/shared/virtual-bridge.d.ts').DropInterceptorOptions<TMatch>} DropInterceptorOptions
 */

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
 * Collect distinct Foundry document constructors/classes that handle `fromDropData` for `docType`.
 * @param {string} docType
 * @returns {DropTargetClassLike[]}
 */
export function collectDocumentDropTargets(docType) {
  /** @type {Set<DropTargetClassLike>} */
  const unique = new Set();
  const cfg = typeof CONFIG !== "undefined"
    ? /** @type {Record<string, { documentClass?: DropTargetClassLike } | undefined>} */ (
        /** @type {unknown} */ (CONFIG)
      )
    : undefined;
  const cfgClass = cfg?.[docType]?.documentClass;
  if (cfgClass) unique.add(cfgClass);
  const rootGlobal = /** @type {DropTargetClassLike | undefined} */ (getGlobalDocumentClass(docType));
  if (rootGlobal?.implementation) unique.add(rootGlobal.implementation);
  if (rootGlobal) unique.add(rootGlobal);
  return [...unique];
}

/**
 * Install an idempotent, chain-safe `fromDropData` interceptor across Foundry document classes.
 * Multiple providers using distinct `symbolKey` values coexist cleanly without overwriting one another.
 * @template TMatch
 * @param {DropInterceptorOptions<TMatch>} options
 * @returns {number} Number of newly wrapped document classes/targets
 */
export function installDocumentDropInterceptor(options) {
  if (!options || typeof options.symbolKey !== "string" || !options.symbolKey.trim()) {
    throw new Error("installDocumentDropInterceptor requires a non-empty symbolKey");
  }
  const marker = Symbol.for(options.symbolKey.trim());
  const getTargets = options.getTargets ?? collectDocumentDropTargets;
  const { documentTypes, match, handle } = options;

  let wrappedCount = 0;

  for (const docType of documentTypes ?? []) {
    const targets = getTargets(docType);
    for (const targetCls of targets) {
      if (!targetCls || typeof targetCls.fromDropData !== "function") continue;
      if (/** @type {any} */ (targetCls.fromDropData)[marker]) continue;

      const originalFromDropData = targetCls.fromDropData;
      /**
       * @this {DropTargetClassLike}
       * @param {Record<string, unknown>} data
       * @param {Record<string, unknown>} [dropOptions]
       */
      const wrappedFromDropData = async function virtualBridgeFromDropData(data, dropOptions) {
        const matched = match(data, docType, this);
        if (!matched) {
          return originalFromDropData.call(this, data, dropOptions);
        }
        return handle({
          data,
          options: dropOptions,
          docType,
          matched,
          DocumentClass: this,
          originalFromDropData,
        });
      };

      /** @type {any} */ (wrappedFromDropData)[marker] = true;
      targetCls.fromDropData = wrappedFromDropData;
      wrappedCount += 1;
    }
  }

  return wrappedCount;
}
