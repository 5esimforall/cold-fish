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
