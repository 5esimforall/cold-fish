import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  computeCacheHitRate,
  reconcileCatalogFilter,
  searchCatalogEntries,
} from "../module/scripts/domain/catalog-index.mjs";
import { createColdThawer } from "../module/scripts/runtime/thawer.mjs";
import { root } from "../tools/workspace.mjs";

function makeEntry(uuid, overrides = {}) {
  const parts = uuid.split(".");
  return {
    uuid,
    collection: `${parts[1]}.${parts[2]}`,
    moduleId: parts[1],
    packName: parts[2],
    documentType: parts[3],
    id: parts[4],
    name: parts[4],
    originalName: null,
    img: null,
    shardPath: `shards/${parts[1]}.${parts[2]}/00.json`,
    deps: [],
    ...overrides,
  };
}

test("searchCatalogEntries filters thawed vs cold entries and reconcileCatalogFilter preserves valid facets", () => {
  const entries = [
    makeEntry("Compendium.alpha.items.Item.it1", { name: "Moon Ring" }),
    makeEntry("Compendium.alpha.items.Item.it2", { name: "Sun Amulet" }),
    makeEntry("Compendium.beta.actors.Actor.ac1", { name: "Frost Giant" }),
  ];
  const thawedUuids = new Set([
    "Compendium.alpha.items.Item.it1",
    "Compendium.alpha.items.it1",
    "Compendium.beta.actors.ac1",
  ]);

  const onlyThawed = searchCatalogEntries(entries, { thawedState: "thawed" }, { thawedUuids });
  assert.deepEqual(onlyThawed.entries.map(e => e.id), ["it1", "ac1"]);

  const onlyCold = searchCatalogEntries(entries, { thawedState: "cold" }, { thawedUuids });
  assert.deepEqual(onlyCold.entries.map(e => e.id), ["it2"]);

  const reconciled = reconcileCatalogFilter(
    {
      text: "Frost",
      moduleId: "beta",
      collection: "beta.actors",
      documentType: "Actor",
      thawedState: "thawed",
    },
    {
      modules: ["alpha"],
      collections: ["alpha.items"],
      documentTypes: ["Item", "Actor"],
    },
  );
  assert.deepEqual(reconciled, {
    text: "Frost",
    moduleId: null,
    collection: null,
    documentType: "Actor",
    thawedState: "thawed",
  });
});

test("computeCacheHitRate handles zero lookups and fractional percentages accurately", () => {
  assert.equal(computeCacheHitRate({ hits: 0, misses: 0 }), null);
  assert.equal(computeCacheHitRate(null), null);
  assert.equal(computeCacheHitRate({ hits: 2, misses: 1 }), 66.7);
  assert.equal(computeCacheHitRate({ hits: 4, misses: 0 }), 100);
});

test("collectThawedSourceUuids scans world collections for cold-fish flags and compendiumSource", () => {
  const thawer = createColdThawer({
    vaultClient: /** @type {any} */ ({}),
    resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-1" }),
    getWorldCollection(docType) {
      if (docType === "Item") {
        return {
          contents: [
            {
              id: "w1",
              uuid: "Item.w1",
              flags: { "cold-fish": { sourceUuid: "Compendium.alpha.items.Item.it1" } },
            },
          ],
        };
      }
      if (docType === "Actor") {
        return {
          contents: [
            {
              id: "w2",
              uuid: "Actor.w2",
              _stats: { compendiumSource: "Compendium.beta.actors.Actor.ac1" },
            },
          ],
        };
      }
      return { contents: [] };
    },
  });

  const set = thawer.collectThawedSourceUuids();
  assert.equal(set.has("Compendium.alpha.items.Item.it1"), true);
  assert.equal(set.has("Compendium.alpha.items.it1"), true);
  assert.equal(set.has("Compendium.beta.actors.Actor.ac1"), true);
  assert.equal(set.has("Compendium.beta.actors.ac1"), true);
});

test("main.mjs enforces GM snapshot activation permissions and player browse settings", async () => {
  const hooks = new Map();
  const registeredSettings = new Map();
  const registeredMenus = new Map();
  const storedValues = new Map();
  const modRecord = { id: "cold-fish", version: "0.1.0", active: true, api: null };
  let snapshotChangedEvents = 0;

  const prevHooks = globalThis.Hooks;
  const prevGame = globalThis.game;
  const prevUi = globalThis.ui;
  const prevFetch = globalThis.fetch;

  let currentUser = { id: "uPlayer", name: "Player", isGM: false };
  let compendiumRenderCount = 0;

  globalThis.Hooks = {
    on(name, fn) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return list.length;
    },
    once(name, fn) {
      return this.on(name, fn);
    },
    off() {},
    callAll(name) {
      if (name === "coldFishSnapshotChanged") snapshotChangedEvents += 1;
      return true;
    },
  };
  globalThis.ui = {
    notifications: { info() {}, warn() {}, error() {} },
    compendium: {
      render() {
        compendiumRenderCount += 1;
      },
    },
  };
  globalThis.game = {
    get user() {
      return currentUser;
    },
    modules: { get: id => (id === "cold-fish" ? modRecord : undefined) },
    settings: {
      register(ns, key, def) {
        registeredSettings.set(`${ns}.${key}`, def);
        storedValues.set(`${ns}.${key}`, def.default);
      },
      registerMenu(ns, key, def) {
        registeredMenus.set(`${ns}.${key}`, def);
      },
      get(ns, key) {
        return storedValues.get(`${ns}.${key}`);
      },
      async set(ns, key, val) {
        storedValues.set(`${ns}.${key}`, val);
        registeredSettings.get(`${ns}.${key}`)?.onChange?.(val);
      },
    },
    i18n: { localize: key => key, format: key => key },
  };
  globalThis.fetch = async url => {
    if (String(url).endsWith("/cold-fish/registry.json")) {
      const body = JSON.stringify({
        schemaVersion: 1,
        activeSnapshotId: "snap-default",
        updatedAt: "2026-11-29T06:00:00.000Z",
      });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    }
    return { ok: false, status: 404, text: async () => "Not Found", json: async () => ({}) };
  };

  try {
    const mod = await import(`${pathToFileURL(join(root, "module/scripts/main.mjs")).href}?m4perm=${Date.now()}`);
    for (const fn of hooks.get("init")) fn();
    assert.ok(registeredMenus.has("cold-fish.openBrowser"));
    assert.ok(hooks.has("renderCompendiumDirectory"));

    // Non-GM cannot activate snapshots
    await assert.rejects(() => mod.api.activateSnapshot("snap-other"), /GmOnly/);

    // Non-GM cannot open browser when allowPlayerBrowse is false
    await globalThis.game.settings.set("cold-fish", "allowPlayerBrowse", false);
    assert.equal(compendiumRenderCount, 1);
    assert.equal(mod.api.getStatus().allowPlayerBrowse, false);
    await assert.rejects(() => mod.api.openBrowser(), /PlayerDisabled/);

    // GM can switch snapshots, firing coldFishSnapshotChanged and updating resolved snapshot
    currentUser = { id: "uGM", name: "Gamemaster", isGM: true };
    const switched = await mod.api.activateSnapshot("snap-override");
    assert.deepEqual(switched, { snapshotId: "snap-override" });
    assert.equal(snapshotChangedEvents, 1);

    // Reverting to null falls back cleanly to registry.json default
    const reverted = await mod.api.activateSnapshot(null);
    assert.deepEqual(reverted, { snapshotId: "snap-default" });
    assert.equal(snapshotChangedEvents, 2);
  } finally {
    globalThis.Hooks = prevHooks;
    globalThis.game = prevGame;
    globalThis.ui = prevUi;
    globalThis.fetch = prevFetch;
  }
});

function createMinimalDomNode(tag = "div") {
  const children = [];
  const attrs = new Map();
  const classes = new Set();
  return {
    tagName: tag.toUpperCase(),
    children,
    style: {},
    hidden: false,
    disabled: false,
    value: "",
    textContent: "",
    innerHTML: "",
    get firstElementChild() {
      return children[0] ?? null;
    },
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
      contains: c => classes.has(c),
    },
    set className(val) {
      classes.clear();
      for (const c of String(val ?? "").split(/\s+/).filter(Boolean)) classes.add(c);
    },
    get className() {
      return [...classes].join(" ");
    },
    append(...nodes) {
      children.push(...nodes);
    },
    replaceChildren(...nodes) {
      children.length = 0;
      children.push(...nodes);
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    addEventListener() {},
    focus() {},
    remove() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
}

test("main.mjs blocks all cold API methods when allowPlayerBrowse is false and closes open apps on toggle", async () => {
  const hooks = new Map();
  const registeredSettings = new Map();
  const registeredMenus = new Map();
  const storedValues = new Map();
  const modRecord = { id: "cold-fish", version: "0.1.0", active: true, api: null };

  const prevHooks = globalThis.Hooks;
  const prevGame = globalThis.game;
  const prevUi = globalThis.ui;
  const prevFetch = globalThis.fetch;
  const prevFoundry = globalThis.foundry;
  const prevDocument = globalThis.document;

  const currentUser = { id: "uPlayer", name: "Player", isGM: false };
  let compendiumRenderCount = 0;
  let warnCount = 0;

  globalThis.document = {
    createElement: tag => createMinimalDomNode(tag),
  };

  class FakeApplicationV2 {
    constructor(options = {}) {
      this.options = options;
      this.rendered = false;
      this.element = createMinimalDomNode("div");
      this.closeCalls = 0;
    }
    async render() {
      this.rendered = true;
      const html = await this._renderHTML?.();
      if (html && this.element) this._replaceHTML?.(html, this.element);
      this._onRender?.({}, { isFirstRender: true });
      return this;
    }
    async close() {
      this.closeCalls += 1;
      this.rendered = false;
      await this._onClose?.({});
      return this;
    }
    async _renderHTML() {
      return createMinimalDomNode("div");
    }
    _replaceHTML() {}
    _onRender() {}
    _onClose() {}
  }

  globalThis.foundry = {
    applications: { api: { ApplicationV2: FakeApplicationV2 } },
  };
  globalThis.Hooks = {
    on(name, fn) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return list.length;
    },
    once(name, fn) {
      return this.on(name, fn);
    },
    off() {},
    callAll() {
      return true;
    },
  };
  globalThis.ui = {
    notifications: {
      info() {},
      warn() {
        warnCount += 1;
      },
      error() {},
    },
    compendium: {
      render() {
        compendiumRenderCount += 1;
      },
    },
  };
  globalThis.game = {
    get user() {
      return currentUser;
    },
    modules: { get: id => (id === "cold-fish" ? modRecord : undefined) },
    settings: {
      register(ns, key, def) {
        registeredSettings.set(`${ns}.${key}`, def);
        storedValues.set(`${ns}.${key}`, def.default);
      },
      registerMenu(ns, key, def) {
        registeredMenus.set(`${ns}.${key}`, def);
      },
      get(ns, key) {
        return storedValues.get(`${ns}.${key}`);
      },
      async set(ns, key, val) {
        storedValues.set(`${ns}.${key}`, val);
        registeredSettings.get(`${ns}.${key}`)?.onChange?.(val);
      },
    },
    i18n: { localize: key => key, format: key => key },
  };

  const hash = "a".repeat(64);
  const catalogPayload = [
    {
      uuid: "Compendium.alpha.items.Item.it1",
      collection: "alpha.items",
      moduleId: "alpha",
      packName: "items",
      documentType: "Item",
      id: "it1",
      name: "Frost Ring",
      originalName: null,
      img: null,
      shardPath: "shards/alpha.items/00.json",
      deps: [],
    },
  ];
  const manifestPayload = {
    schemaVersion: 1,
    snapshotId: "snap-default",
    contentHash: hash,
    builtAt: "2026-11-29T06:00:00.000Z",
    createdAt: "2026-11-29T06:00:00.000Z",
    tiers: ["tier1"],
    includedModules: ["alpha"],
    packs: [
      {
        moduleId: "alpha",
        packName: "items",
        collection: "alpha.items",
        documentType: "Item",
        label: "Alpha Items",
        entryCount: 1,
        shardFiles: ["shards/alpha.items/00.json"],
        sourceBytes: 100,
      },
    ],
    totalEntries: 1,
    translatedEntries: 0,
    shardCount: 1,
    indexPath: "index/catalog.json",
    depsPath: "index/deps.json",
    auditPath: "index/audit.json",
    sourceDigests: {},
  };
  const shardPayload = {
    schemaVersion: 1,
    collection: "alpha.items",
    shardId: "00",
    entries: {
      "Compendium.alpha.items.Item.it1": {
        _id: "it1",
        name: "Frost Ring",
        type: "loot",
        system: { description: { value: "<p>Cold</p>" } },
      },
    },
  };

  globalThis.fetch = async url => {
    const target = String(url);
    const respondJson = obj => {
      const body = JSON.stringify(obj);
      return { ok: true, status: 200, text: async () => body, json: async () => obj };
    };
    if (target.endsWith("/cold-fish/registry.json")) {
      return respondJson({
        schemaVersion: 1,
        activeSnapshotId: "snap-default",
        updatedAt: "2026-11-29T06:00:00.000Z",
      });
    }
    if (target.endsWith("/snap-default/manifest.json")) return respondJson(manifestPayload);
    if (target.endsWith("/snap-default/index/catalog.json")) return respondJson(catalogPayload);
    if (target.endsWith("/snap-default/index/deps.json")) return respondJson({});
    if (target.endsWith("/snap-default/shards/alpha.items/00.json")) return respondJson(shardPayload);
    return { ok: false, status: 404, text: async () => "Not Found", json: async () => ({}) };
  };

  try {
    const mod = await import(`${pathToFileURL(join(root, "module/scripts/main.mjs")).href}?m4close=${Date.now()}`);
    for (const fn of hooks.get("init")) fn();

    // Open browser and preview while player browsing is allowed
    const browserApp = await mod.api.openBrowser();
    const previewApp = await mod.api.openPreview("Compendium.alpha.items.Item.it1");
    assert.equal(browserApp.rendered, true);
    assert.equal(previewApp.rendered, true);
    assert.equal(mod.api.getCacheStats().entries, 1);
    assert.equal(mod.api.getStatus().catalogLoaded, true);

    // Disable allowPlayerBrowse -> open windows close, caches clear, compendium refreshes
    await globalThis.game.settings.set("cold-fish", "allowPlayerBrowse", false);
    assert.equal(browserApp.closeCalls, 1);
    assert.equal(previewApp.closeCalls, 1);
    assert.equal(browserApp.rendered, false);
    assert.equal(previewApp.rendered, false);
    assert.equal(mod.api.getCacheStats().entries, 0);
    assert.equal(mod.api.getStatus().catalogLoaded, false);
    assert.equal(compendiumRenderCount, 1);

    // All 11 cold read/preview/thaw API methods reject for non-GM when disabled
    const uuid = "Compendium.alpha.items.Item.it1";
    await assert.rejects(() => mod.api.listSnapshots(), /PlayerDisabled/);
    await assert.rejects(() => mod.api.getManifest(), /PlayerDisabled/);
    await assert.rejects(() => mod.api.searchCatalog({}), /PlayerDisabled/);
    await assert.rejects(() => mod.api.getCatalogFacets(), /PlayerDisabled/);
    await assert.rejects(() => mod.api.getCatalogEntry(uuid), /PlayerDisabled/);
    await assert.rejects(() => mod.api.readDocument(uuid), /PlayerDisabled/);
    await assert.rejects(() => mod.api.buildPreviewModel(uuid), /PlayerDisabled/);
    await assert.rejects(() => mod.api.openPreview(uuid), /PlayerDisabled/);
    await assert.rejects(() => mod.api.planThaw(uuid), /PlayerDisabled/);
    await assert.rejects(() => mod.api.thawEntry(uuid), /PlayerDisabled/);
    await assert.rejects(() => mod.api.openBrowser(), /PlayerDisabled/);

    // Menu launcher catches rejection cleanly without throwing unhandled errors
    const LauncherCls = registeredMenus.get("cold-fish.openBrowser").type;
    const launcher = new LauncherCls();
    await launcher.render();
    assert.ok(warnCount >= 3);
  } finally {
    globalThis.Hooks = prevHooks;
    globalThis.game = prevGame;
    globalThis.ui = prevUi;
    globalThis.fetch = prevFetch;
    globalThis.foundry = prevFoundry;
    globalThis.document = prevDocument;
  }
});
