import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { files, readModules, root } from "../tools/workspace.mjs";

test("module manifest, styles, and i18n language files match workspace contract", async () => {
  const modules = await readModules();
  assert.equal(modules.length, 1);

  const [{ directory, manifest }] = modules;
  assert.equal(manifest.id, "cold-fish");
  assert.equal(manifest.compatibility.minimum, "13");
  assert.equal(manifest.compatibility.maximum, "13");
  assert.deepEqual(manifest.styles, ["styles/shared/theme.css", "styles/cold-fish.css"]);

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

test("workspace fvtt-dev launcher discovers cold-fish module", async t => {
  const workspaceRoot = resolve(root, "../..");
  const launcherPath = join(workspaceRoot, "tools/fvtt-dev.mjs");
  if (!existsSync(launcherPath)) {
    t.skip("Standalone checkout without parent fvtt workspace");
    return;
  }
  const fvttDev = await import(pathToFileURL(launcherPath).href);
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
      "auditLiveWorld",
      "sealColdSnapshot",
      "archiveSnapshot",
      "openBrowser",
      "inspectSealedSourceModules",
      "disableSealedSourceModules",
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

test("disableSealedSourceModules delegates to Mod Manager when active and falls back safely when inactive", async () => {
  const hooks = new Map();
  const modManagerCalls = [];
  const socketEmits = [];
  let reloadCalls = 0;
  let modManagerActive = true;
  let userIsGM = true;
  let dialogResult = false;
  const confirmCalls = [];

  const sealedManifest = {
    schemaVersion: 1,
    snapshotId: "snap-offload",
    contentHash: "c".repeat(64),
    builtAt: "2026-11-29T06:00:00.000Z",
    createdAt: "2026-11-29T06:00:00.000Z",
    tiers: ["tier1"],
    includedModules: ["sealed-safe", "sealed-protected"],
    packs: [
      {
        moduleId: "sealed-safe",
        moduleTitle: "Sealed Safe",
        packName: "items",
        collection: "sealed-safe.items",
        documentType: "Item",
        label: "Items",
        entryCount: 12,
        shardFiles: ["shards/sealed-safe.items/00.json"],
        sourceBytes: 100,
      },
      {
        moduleId: "sealed-protected",
        moduleTitle: "Sealed Protected",
        packName: "actors",
        collection: "sealed-protected.actors",
        documentType: "Actor",
        label: "Actors",
        entryCount: 4,
        shardFiles: ["shards/sealed-protected.actors/00.json"],
        sourceBytes: 80,
      },
    ],
    totalEntries: 16,
    translatedEntries: 0,
    shardCount: 2,
    indexPath: "index/catalog.json",
    depsPath: "index/deps.json",
    auditPath: "audit/admission.json",
    sourceDigests: {},
  };

  let moduleConfig = {
    "cold-fish": true,
    "mod-manager": true,
    "sealed-safe": true,
    "sealed-protected": true,
    "hot-keep": true,
  };
  const modulesMap = new Map([
    ["cold-fish", { id: "cold-fish", title: "Cold Fish", active: true, relationships: { requires: [] }, api: null }],
    [
      "mod-manager",
      {
        id: "mod-manager",
        title: "Mod Manager",
        get active() {
          return modManagerActive;
        },
        relationships: { requires: [] },
        api: {
          apiVersion: 1,
          open: async opts => {
            modManagerCalls.push(opts);
            return { opened: true };
          },
        },
      },
    ],
    ["sealed-safe", { id: "sealed-safe", title: "Sealed Safe", active: true, relationships: { requires: [] } }],
    ["sealed-protected", { id: "sealed-protected", title: "Sealed Protected", active: true, relationships: { requires: [] } }],
    [
      "hot-keep",
      {
        id: "hot-keep",
        title: "Hot Keep",
        active: true,
        relationships: { requires: [{ id: "sealed-protected", type: "module" }] },
      },
    ],
  ]);

  const prevHooks = globalThis.Hooks;
  const prevGame = globalThis.game;
  const prevFetch = globalThis.fetch;
  const prevFoundry = globalThis.foundry;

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
  globalThis.foundry = {
    applications: {
      api: {
        DialogV2: {
          async wait(opts) {
            confirmCalls.push(opts);
            return dialogResult;
          },
          async confirm(opts) {
            return this.wait(opts);
          },
        },
      },
    },
    utils: {
      debouncedReload: () => {
        reloadCalls += 1;
      },
    },
  };
  globalThis.game = {
    modules: modulesMap,
    world: { relationships: { requires: [] } },
    system: { relationships: { requires: [] } },
    user: {
      get isGM() {
        return userIsGM;
      },
      can: () => userIsGM,
    },
    socket: {
      emit: (eventName, payload) => socketEmits.push([eventName, payload]),
    },
    settings: {
      register() {},
      get(ns, key) {
        if (ns === "core" && key === "moduleConfiguration") return { ...moduleConfig };
        if (ns === "cold-fish" && key === "activeSnapshotId") return "snap-offload";
        if (ns === "cold-fish" && key === "vaultStorePath") return "cold-fish";
        return "";
      },
      async set(ns, key, val) {
        if (ns === "core" && key === "moduleConfiguration") moduleConfig = { ...val };
      },
    },
    i18n: {
      localize: key => key,
      format: (key, data = {}) => `${key}:${JSON.stringify(data)}`,
    },
  };
  globalThis.fetch = async url => {
    if (String(url).endsWith("/cold-fish/snap-offload/manifest.json")) {
      const body = JSON.stringify(sealedManifest);
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    }
    return { ok: false, status: 404, text: async () => "Not Found", json: async () => ({}) };
  };

  try {
    const mod = await import(`${pathToFileURL(join(root, "module/scripts/main.mjs")).href}?t=${Date.now()}`);
    for (const fn of hooks.get("init")) fn();

    // 1. Primary path delegates to Mod Manager and does not write moduleConfiguration
    const delegated = await mod.api.disableSealedSourceModules();
    assert.equal(delegated.delegated, true);
    assert.equal(delegated.via, "mod-manager");
    assert.deepEqual(modManagerCalls, [{ action: "disable-cold-vault" }]);
    assert.equal(moduleConfig["sealed-safe"], true);

    // 2. Fallback cancel preserves moduleConfiguration
    modManagerActive = false;
    dialogResult = false;
    const cancelled = await mod.api.disableSealedSourceModules();
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.via, "cold-fish-fallback");
    assert.equal(confirmCalls.length, 1);
    assert.equal(confirmCalls[0].rejectClose, false);
    assert.equal(moduleConfig["sealed-safe"], true);

    // 3. Fallback confirm disables only safe sealed modules and prompts reload
    dialogResult = true;
    const saved = await mod.api.disableSealedSourceModules();
    assert.equal(saved.ok, true);
    assert.equal(saved.cancelled, false);
    assert.deepEqual(saved.disabledIds, ["sealed-safe"]);
    assert.equal(saved.reloaded, true);
    assert.equal(moduleConfig["sealed-safe"], false);
    assert.equal(moduleConfig["sealed-protected"], true);
    assert.equal(moduleConfig["hot-keep"], true);
    assert.equal(reloadCalls, 1);
    assert.deepEqual(socketEmits, [["reload", undefined]]);

    // 4. Non-GM user is rejected cleanly
    userIsGM = false;
    await assert.rejects(() => mod.api.disableSealedSourceModules(), /COLDFISH\.Offload\.Error\.PermissionDenied/);
  } finally {
    globalThis.Hooks = prevHooks;
    globalThis.game = prevGame;
    globalThis.fetch = prevFetch;
    globalThis.foundry = prevFoundry;
  }
});

/**
 * Replace comments, quoted strings, template literals, and regex literals with spaces
 * so identifier checks never false-positive on regex/string tables like `RUNTIME_SCRIPT_PATTERNS`.
 */
function stripCommentsAndLiterals(source) {
  let out = "";
  let i = 0;
  let canStartRegex = true;

  const isRegexTriggerKeyword = word =>
    /^(?:return|else|case|throw|typeof|void|delete|in|instanceof|yield|await|of|new)$/.test(word);

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < source.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += " ";
      i += 1;
      while (i < source.length) {
        const cur = source[i];
        if (cur === "\\") {
          out += "  ";
          i += 2;
          continue;
        }
        out += cur === "\n" ? "\n" : " ";
        i += 1;
        if (cur === quote) break;
      }
      canStartRegex = false;
      continue;
    }

    if (ch === "/" && canStartRegex) {
      out += " ";
      i += 1;
      let inClass = false;
      while (i < source.length) {
        const cur = source[i];
        if (cur === "\\") {
          out += "  ";
          i += 2;
          continue;
        }
        if (cur === "[") inClass = true;
        else if (cur === "]") inClass = false;
        out += cur === "\n" ? "\n" : " ";
        i += 1;
        if (!inClass && cur === "/") break;
      }
      while (i < source.length && /[a-z]/i.test(source[i])) {
        out += " ";
        i += 1;
      }
      canStartRegex = false;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let word = ch;
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) {
        word += source[j];
        j += 1;
      }
      out += word;
      i = j;
      canStartRegex = isRegexTriggerKeyword(word);
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) {
      canStartRegex = /[=([{,:;!&|?~+\-*%^<>]/.test(ch);
    } else if (ch === "\n") {
      canStartRegex = true;
    }
    i += 1;
  }

  return out;
}

function extractImportSpecifiers(source) {
  const noComments = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const specifiers = [];
  const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\bfrom\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let match;
    while ((match = re.exec(noComments)) !== null) {
      specifiers.push(match[1]);
    }
  }
  return { codeOnly: stripCommentsAndLiterals(source), specifiers };
}

test("module runtime and domain scripts respect layer boundaries", async () => {
  const scriptsRoot = join(root, "module", "scripts");
  const domainRoot = join(scriptsRoot, "domain");

  for await (const filePath of files(scriptsRoot)) {
    if (!filePath.endsWith(".mjs")) continue;
    const source = await readFile(filePath, "utf8");
    const { codeOnly, specifiers } = extractImportSpecifiers(source);

    for (const spec of specifiers) {
      assert.ok(!spec.startsWith("node:"), `Forbidden node: import "${spec}" in ${filePath}`);
      assert.ok(!/(?:^|\/)tools(?:\/|$)/.test(spec), `Forbidden tools/ import "${spec}" in ${filePath}`);
      assert.ok(spec.startsWith("./") || spec.startsWith("../"), `Expected relative import "${spec}" in ${filePath}`);
      const resolved = resolve(dirname(filePath), spec);
      assert.ok(
        resolved.startsWith(`${scriptsRoot}/`),
        `Import "${spec}" escapes module/scripts boundary in ${filePath}`,
      );
    }

    if (filePath.startsWith(`${domainRoot}/`)) {
      for (const spec of specifiers) {
        assert.ok(!/(?:^|\/)runtime(?:\/|$)/.test(spec), `Domain module cannot import runtime "${spec}" in ${filePath}`);
      }
      assert.equal(
        /\b(?:game|Hooks|CONFIG|foundry|canvas|ui)\b/.test(codeOnly),
        false,
        `Domain module cannot access Foundry globals in ${filePath}`,
      );
    }
  }
});
