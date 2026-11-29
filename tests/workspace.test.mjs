import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { readModules, root } from "../tools/workspace.mjs";

test("module manifest, styles, and i18n language files match workspace contract", async () => {
  const modules = await readModules();
  assert.equal(modules.length, 1);

  const [{ directory, manifest }] = modules;
  assert.equal(manifest.id, "cold-fish");
  assert.equal(manifest.compatibility.minimum, "13");
  assert.equal(manifest.compatibility.maximum, "13");
  assert.deepEqual(manifest.styles, ["styles/cold-fish.css"]);

  const dnd5eRel = manifest.relationships.systems.find(sys => sys.id === "dnd5e");
  assert.equal(dnd5eRel.compatibility.minimum, "5.3.0");
  assert.equal(dnd5eRel.compatibility.maximum, "5.3.999");

  const en = JSON.parse(await readFile(join(directory, "lang/en.json"), "utf8"));
  const cn = JSON.parse(await readFile(join(directory, "lang/cn.json"), "utf8"));
  assert.deepEqual(Object.keys(cn).sort(), Object.keys(en).sort());
  for (const [key, value] of Object.entries(cn)) {
    assert.ok(typeof value === "string" && value.trim().length > 0, `Missing CN value for ${key}`);
  }
});

test("workspace fvtt-dev launcher discovers cold-fish module", async () => {
  const workspaceRoot = resolve(root, "../..");
  const fvttDev = await import(pathToFileURL(join(workspaceRoot, "tools/fvtt-dev.mjs")).href);
  const discovered = fvttDev.discoverWorkspaceModules(workspaceRoot);
  const record = discovered.get("cold-fish");
  assert.ok(record, "Expected discoverWorkspaceModules to find cold-fish");
  assert.equal(record.id, "cold-fish");
  assert.equal(record.sourceDir, join(root, "module"));
});

test("main entrypoint registers settings, exposes M2 apiVersion 1 methods, and resolves snapshots", async () => {
  const hooks = new Map();
  const registeredSettings = new Map();
  const storedValues = new Map();
  const modRecord = { id: "cold-fish", version: "0.1.0", active: true, api: null };

  const prevHooks = globalThis.Hooks;
  const prevGame = globalThis.game;
  const prevFetch = globalThis.fetch;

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
  globalThis.game = {
    modules: { get: id => (id === "cold-fish" ? modRecord : undefined) },
    settings: {
      register(ns, key, def) {
        registeredSettings.set(`${ns}.${key}`, def);
        storedValues.set(`${ns}.${key}`, def.default);
      },
      get(ns, key) {
        return storedValues.get(`${ns}.${key}`);
      },
      async set(ns, key, val) {
        storedValues.set(`${ns}.${key}`, val);
        const def = registeredSettings.get(`${ns}.${key}`);
        def?.onChange?.(val);
      },
    },
    i18n: { localize: key => key, format: key => key },
  };
  globalThis.fetch = async url => {
    if (String(url).endsWith("/cold-fish/registry.json")) {
      const body = JSON.stringify({
        schemaVersion: 1,
        activeSnapshotId: "vault-from-registry",
        updatedAt: "2026-11-29T05:00:00.000Z",
      });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    }
    return { ok: false, status: 404, text: async () => "Not Found", json: async () => ({}) };
  };

  try {
    const mod = await import(`${pathToFileURL(join(root, "module/scripts/main.mjs")).href}?t=${Date.now()}`);
    assert.ok(hooks.has("init"));
    assert.ok(hooks.has("ready"));

    for (const fn of hooks.get("init")) fn();
    assert.equal(modRecord.api, mod.api);
    assert.equal(modRecord.api.apiVersion, 1);
    for (const fnName of [
      "resolveActiveSnapshot",
      "getManifest",
      "searchCatalog",
      "getCatalogFacets",
      "getCatalogEntry",
      "readDocument",
      "buildPreviewModel",
      "openPreview",
      "planThaw",
      "thawEntry",
      "clearShardCache",
      "listSnapshots",
      "activateSnapshot",
      "openBrowser",
    ]) {
      assert.equal(typeof modRecord.api[fnName], "function", `Expected api.${fnName} function`);
    }

    assert.ok(registeredSettings.has("cold-fish.allowPlayerBrowse"));
    const initialStatus = mod.getStatus();
    assert.equal(initialStatus.moduleId, "cold-fish");
    assert.equal(initialStatus.ready, false);
    assert.equal(initialStatus.vaultStorePath, "cold-fish");
    assert.equal(initialStatus.activeSnapshotId, null);
    assert.equal(initialStatus.loadedSnapshotId, null);
    assert.equal(initialStatus.catalogLoaded, false);
    assert.equal(initialStatus.catalogEntries, 0);
    assert.equal(initialStatus.allowPlayerBrowse, true);
    assert.deepEqual(initialStatus.globalSearchPacks, []);
    assert.equal(initialStatus.cacheBudgetMb, 24);
    assert.equal(initialStatus.cacheIdleMinutes, 10);
    assert.equal(initialStatus.cacheStats.entries, 0);

    // Falls back to registry.json when activeSnapshotId setting is blank
    assert.deepEqual(await mod.api.resolveActiveSnapshot(), {
      storePath: "cold-fish",
      snapshotId: "vault-from-registry",
    });

    // Explicit world setting overrides registry.json
    await globalThis.game.settings.set("cold-fish", "activeSnapshotId", "vault-2026-11-29");
    assert.deepEqual(await mod.api.resolveActiveSnapshot(), {
      storePath: "cold-fish",
      snapshotId: "vault-2026-11-29",
    });

    // Updating cacheBudgetMb reconfigures private LRU budget live
    await globalThis.game.settings.set("cold-fish", "cacheBudgetMb", 4);
    assert.equal(mod.api.getCacheStats().maxBytes, 4 * 1024 * 1024);

    await globalThis.game.settings.set(
      "cold-fish",
      "globalSearchPacks",
      "erevan.erevan-bestiary, larsene-ledger.items, erevan.erevan-bestiary",
    );
    for (const fn of hooks.get("ready")) fn();

    const readyStatus = mod.getStatus();
    assert.equal(readyStatus.ready, true);
    assert.equal(readyStatus.activeSnapshotId, "vault-2026-11-29");
    assert.deepEqual(readyStatus.globalSearchPacks, [
      "erevan.erevan-bestiary",
      "larsene-ledger.items",
    ]);
    assert.equal(mod.api.pruneCache(), 0);
    mod.api.clearCache();
    assert.equal(mod.api.getCacheStats().bytes, 0);
  } finally {
    globalThis.Hooks = prevHooks;
    globalThis.game = prevGame;
    globalThis.fetch = prevFetch;
  }
});
