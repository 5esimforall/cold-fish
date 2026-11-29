import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { readModules, root } from "../tools/workspace.mjs";

test("module manifest and i18n language files match workspace contract", async () => {
  const modules = await readModules();
  assert.equal(modules.length, 1);

  const [{ directory, manifest }] = modules;
  assert.equal(manifest.id, "cold-fish");
  assert.equal(manifest.compatibility.minimum, "13");
  assert.equal(manifest.compatibility.maximum, "13");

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

test("main entrypoint registers settings and exposes apiVersion 1", async () => {
  const hooks = new Map();
  const registeredSettings = new Map();
  const storedValues = new Map();
  const modRecord = { id: "cold-fish", version: "0.1.0", active: true, api: null };

  const prevHooks = globalThis.Hooks;
  const prevGame = globalThis.game;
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
      },
    },
    i18n: { localize: key => key, format: key => key },
  };

  try {
    const mod = await import(`${pathToFileURL(join(root, "module/scripts/main.mjs")).href}?t=${Date.now()}`);
    assert.ok(hooks.has("init"));
    assert.ok(hooks.has("ready"));

    for (const fn of hooks.get("init")) fn();
    assert.equal(modRecord.api, mod.api);
    assert.equal(modRecord.api.apiVersion, 1);
    assert.ok(registeredSettings.has("cold-fish.vaultStorePath"));
    assert.ok(registeredSettings.has("cold-fish.activeSnapshotId"));
    assert.ok(registeredSettings.has("cold-fish.globalSearchPacks"));
    assert.ok(registeredSettings.has("cold-fish.cacheBudgetMb"));
    assert.ok(registeredSettings.has("cold-fish.cacheIdleMinutes"));

    const initialStatus = mod.getStatus();
    assert.equal(initialStatus.moduleId, "cold-fish");
    assert.equal(initialStatus.ready, false);
    assert.equal(initialStatus.vaultStorePath, "cold-fish");
    assert.equal(initialStatus.activeSnapshotId, null);
    assert.deepEqual(initialStatus.globalSearchPacks, []);
    assert.equal(initialStatus.cacheBudgetMb, 24);
    assert.equal(initialStatus.cacheIdleMinutes, 10);
    assert.equal(initialStatus.cacheStats.entries, 0);

    await storedValues.set("cold-fish.activeSnapshotId", "vault-2026-11-29");
    await storedValues.set("cold-fish.globalSearchPacks", "erevan.erevan-bestiary, larsene-ledger.items, erevan.erevan-bestiary");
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
  }
});
