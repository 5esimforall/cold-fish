// Generated from bifrost/src/scroll-feed.mjs. Edit the source, then run pnpm run sync:shared.
// @ts-check

/**
 * @template T
 * @typedef {import('../../../types/shared/bifrost.d.ts').ScrollFeedBatch<T>} ScrollFeedBatch
 */

/**
 * @template T
 * @typedef {import('../../../types/shared/bifrost.d.ts').ScrollFeedOptions<T>} ScrollFeedOptions
 */

/**
 * @typedef {import('../../../types/shared/bifrost.d.ts').ScrollFeed} ScrollFeed
 */

const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_THRESHOLD = 320;
/** @type {Promise<void>} */
const SETTLED = Promise.resolve();

/**
 * @param {unknown} value
 * @returns {value is PromiseLike<unknown>}
 */
function isThenable(value) {
  return Boolean(value) && typeof (/** @type {{ then?: unknown }} */ (value).then) === "function";
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInteger(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/**
 * Cut one batch out of an in-memory sequence for a feed `load` callback.
 * @template T
 * @param {readonly T[]} items
 * @param {number} start
 * @param {number} count
 * @returns {ScrollFeedBatch<T>}
 */
export function sliceFeedBatch(items, start, count) {
  return { items: items.slice(start, start + count), total: items.length };
}

/**
 * Create a waterfall feed over one ordered sequence. The feed renders the first batch into a scrolling container and
 * appends the next batch whenever the reader scrolls within `threshold` pixels of the end of the loaded items, so long
 * lists read as one continuous column without page controls.
 *
 * `load(start, count)` returns the requested slice and the sequence length, either directly or as a Promise. With a
 * direct `load`, every call that loads (`reset`, `ensureLoaded`, scrolling) has rendered its rows before it returns;
 * the returned Promise only reports completion. A `reset` invalidates batches still in flight, so a slow response for
 * an earlier query never lands in the current list.
 *
 * `render` receives each batch with its sequence position: `start === 0` replaces everything shown (including the empty
 * state when `total === 0`), and a later `start` appends. A hidden or not-yet-attached container has no height, so the
 * feed waits until it is laid out before filling it.
 *
 * @template T
 * @param {ScrollFeedOptions<T>} options
 * @returns {ScrollFeed}
 */
export function createScrollFeed(options) {
  if (!options || typeof options !== "object") throw new Error("createScrollFeed requires an options object");
  const { scroller, content = null, load, render, onError = null } = options;
  if (!scroller) throw new Error("createScrollFeed requires a scroller");
  if (typeof load !== "function" || typeof render !== "function") {
    throw new Error("createScrollFeed requires load and render callbacks");
  }
  const batchSize = positiveInteger(options.batchSize, DEFAULT_BATCH_SIZE);
  const threshold = typeof options.threshold === "number" && options.threshold >= 0
    ? options.threshold
    : DEFAULT_THRESHOLD;

  let loaded = 0;
  let total = 0;
  let generation = 0;
  let disposed = false;
  /** A failed load stops automatic loading until the next reset or explicit request. */
  let stalled = false;
  /** @type {Promise<void> | null} */
  let pending = null;
  let frame = 0;

  /** @param {number} count */
  const roundToBatch = count => Math.max(1, Math.ceil(count / batchSize)) * batchSize;

  /**
   * Distance in pixels from the bottom of the visible area to the end of the loaded items; `Infinity` while the
   * container has no layout (hidden, detached, or a non-browser host).
   * @returns {number}
   */
  const remaining = () => {
    const viewport = scroller.clientHeight;
    if (!(typeof viewport === "number" && viewport > 0)) return Infinity;
    const distance = content
      ? (content.getBoundingClientRect?.()?.bottom ?? NaN) - (scroller.getBoundingClientRect?.()?.bottom ?? NaN)
      : scroller.scrollHeight - scroller.scrollTop - viewport;
    return Number.isFinite(distance) ? distance : Infinity;
  };

  /** @param {unknown} error */
  const fail = error => {
    stalled = true;
    if (onError) onError(error);
    else console.error("bifrost | Scroll feed failed to load a batch", error);
  };

  /**
   * @param {number} batchGeneration
   * @param {number} start
   * @param {ScrollFeedBatch<T> | null | undefined} batch
   */
  const accept = (batchGeneration, start, batch) => {
    if (disposed || batchGeneration !== generation) return;
    const items = Array.isArray(batch?.items) ? batch.items : [];
    const reported = typeof batch?.total === "number" && Number.isFinite(batch.total) ? Math.floor(batch.total) : 0;
    loaded = start + items.length;
    // An empty batch before the reported end would otherwise be requested forever.
    total = items.length === 0 ? start : Math.max(loaded, reported);
    render({ items, start, total });
  };

  /**
   * @param {number} start
   * @param {number} count
   * @returns {Promise<void>}
   */
  const fetchBatch = (start, count) => {
    const batchGeneration = generation;
    /** @type {ScrollFeedBatch<T> | Promise<ScrollFeedBatch<T>>} */
    let result;
    try {
      result = load(start, count);
    } catch (error) {
      fail(error);
      return SETTLED;
    }
    if (!isThenable(result)) {
      accept(batchGeneration, start, result);
      return SETTLED;
    }
    /** @type {Promise<void>} */
    const request = Promise.resolve(result).then(
      batch => {
        if (pending === request) pending = null;
        accept(batchGeneration, start, batch);
        check();
      },
      error => {
        if (pending === request) pending = null;
        if (!disposed && batchGeneration === generation) fail(error);
      },
    );
    pending = request;
    return request;
  };

  /** Load batches while the loaded items end within `threshold` of the visible area. */
  function check() {
    while (!disposed && !stalled && !pending && loaded < total && remaining() < threshold) {
      fetchBatch(loaded, batchSize);
    }
  }

  /** Defer layout-driven checks to the next frame so appended rows never resize inside a ResizeObserver callback. */
  const scheduleCheck = () => {
    if (disposed || frame) return;
    if (typeof requestAnimationFrame !== "function") {
      check();
      return;
    }
    frame = requestAnimationFrame(() => {
      frame = 0;
      check();
    });
  };

  const onScroll = () => check();
  scroller.addEventListener?.("scroll", onScroll, { passive: true });
  const resizeObserver = typeof ResizeObserver === "function" && typeof scroller.getBoundingClientRect === "function"
    ? new ResizeObserver(scheduleCheck)
    : null;
  resizeObserver?.observe(/** @type {Element} */ (/** @type {unknown} */ (scroller)));

  /** @type {ScrollFeed} */
  const feed = {
    get loadedCount() {
      return loaded;
    },
    get total() {
      return total;
    },
    get loading() {
      return pending !== null;
    },
    reset({ minCount = 0 } = {}) {
      if (disposed) return SETTLED;
      generation += 1;
      pending = null;
      stalled = false;
      const done = fetchBatch(0, roundToBatch(Math.max(1, Math.floor(Number(minCount) || 0))));
      check();
      return done;
    },
    ensureLoaded(index) {
      if (disposed || !Number.isInteger(index) || index < 0) return Promise.resolve(false);
      if (index < loaded) return Promise.resolve(true);
      if (pending) return pending.then(() => feed.ensureLoaded(index));
      if (index >= total) return Promise.resolve(false);
      stalled = false;
      return fetchBatch(loaded, roundToBatch(index + 1 - loaded)).then(() => index < loaded);
    },
    check,
    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      pending = null;
      scroller.removeEventListener?.("scroll", onScroll);
      resizeObserver?.disconnect();
      if (frame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      frame = 0;
    },
  };
  return feed;
}
