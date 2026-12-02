import test from "node:test";
import assert from "node:assert/strict";

import { createBrowserSealer } from "../module/scripts/runtime/browser-sealer.mjs";

function makeMemoryStore(initialRegistry = null) {
  let registry =
    initialRegistry ?? {
      schemaVersion: 1,
      activeSnapshotId: null,
      updatedAt: new Date(0).toISOString(),
      snapshots: [],
    };
  const files = new Map();
  const writeOrder = [];

  return {
    files,
    writeOrder,
    getRegistry: () => registry,
    createStore: () => ({
      async snapshotExists(snapshotId) {
        return registry.snapshots?.some(s => s.snapshotId === snapshotId) || files.has(`${snapshotId}/manifest.json`);
      },
      async readRegistry() {
        return JSON.parse(JSON.stringify(registry));
      },
      async writeSnapshotFile(snapshotId, relPath, content) {
        const full = `${snapshotId}/${relPath}`;
        files.set(full, content);
        writeOrder.push(full);
      },
      async writeRegistry(next) {
        registry = JSON.parse(JSON.stringify(next));
        writeOrder.push("registry.json");
      },
    }),
  };
}

test("browser-sealer enforces GM + FILES_UPLOAD permissions", async () => {
  const mem = makeMemoryStore();
  let user = { isGM: false, can: () => true };
  const sealer = createBrowserSealer({
    vaultClient: {
      fetchManifest: async () => {
        throw new Error("404");
      },
      fetchCatalog: async () => [],
      fetchRegistry: async () => ({ ok: false, storePath: "cold-fish", registry: null, notFound: true }),
    },
    resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: null }),
    createStore: mem.createStore,
    getUser: () => user,
  });

  await assert.rejects(() => sealer.auditLiveWorld(), /COLDFISH\.Seal\.Error\.GmOnly/);
  await assert.rejects(() => sealer.sealColdSnapshot({ moduleIds: ["a"] }), /COLDFISH\.Seal\.Error\.GmOnly/);
  await assert.rejects(() => sealer.archiveSnapshot("s1"), /COLDFISH\.Seal\.Error\.GmOnly/);

  user = { isGM: true, can: perm => perm !== "FILES_UPLOAD" };
  await assert.rejects(() => sealer.auditLiveWorld(), /COLDFISH\.Seal\.Error\.UploadDenied/);
});

test("auditLiveWorld scans world, settings, and all active packs with pack.clear lifecycle and warning isolation", async () => {
  const mem = makeMemoryStore({
    schemaVersion: 1,
    activeSnapshotId: "snap-old",
    updatedAt: "2026-11-30T00:00:00.000Z",
    snapshots: [
      {
        snapshotId: "snap-old",
        builtAt: "2026-11-30T00:00:00.000Z",
        contentHash: "a".repeat(64),
        moduleCount: 1,
        packCount: 1,
        totalEntries: 1,
        translatedEntries: 0,
        shardCount: 1,
        tiers: ["tier1"],
      },
    ],
  });

  const clearedCollections = [];
  const packs = [
    {
      collection: "tier1-book.items",
      title: "Tier 1 Items",
      size: 0,
      metadata: { name: "items", type: "Item", packageType: "module", packageName: "tier1-book" },
      async getDocuments() {
        return [
          {
            id: "it1",
            toObject: () => ({ _id: "it1", name: "Sun Blade", system: { description: { value: "" } } }),
          },
        ];
      },
      clear() {
        clearedCollections.push("tier1-book.items");
      },
    },
    {
      collection: "preloaded-hot.actors",
      title: "Preloaded Hot Actors",
      size: 2, // non-empty initially -> must NOT be cleared
      metadata: { name: "actors", type: "Actor", packageType: "module", packageName: "preloaded-hot" },
      async getDocuments() {
        return [
          {
            id: "ac1",
            toObject: () => ({
              _id: "ac1",
              name: "Guardian",
              system: { details: { biography: { value: "@UUID[Compendium.blocked-by-hot.items.Item.rel1]" } } },
            }),
          },
        ];
      },
      clear() {
        clearedCollections.push("preloaded-hot.actors");
      },
    },
    {
      collection: "broken.macros",
      title: "Broken Pack",
      size: 0,
      metadata: { name: "macros", type: "Macro", packageType: "module", packageName: "broken" },
      async getDocuments() {
        throw new Error("v14 schema mismatch");
      },
      clear() {
        clearedCollections.push("broken.macros");
      },
    },
  ];

  const modules = [
    {
      id: "tier1-book",
      title: "Tier 1 Book",
      version: "1.0.0",
      active: true,
      packs: [{ name: "items", type: "Item" }],
      scripts: [],
      esmodules: [],
      styles: [],
      relationships: { requires: [] },
    },
    {
      id: "tier2-glue",
      title: "Tier 2 Glue",
      version: "1.0.0",
      active: true,
      packs: [{ name: "spells", type: "Item" }],
      scripts: ["scripts/welcome.js"],
      esmodules: [],
      styles: ["styles/sheet.css"],
      relationships: { requires: [] },
    },
    {
      id: "custom-dt",
      title: "Custom Doc Types",
      version: "1.0.0",
      active: true,
      packs: [{ name: "boons", type: "Item" }],
      documentTypes: { Item: ["boon"] },
      scripts: [],
      esmodules: [],
      styles: [],
      relationships: { requires: [] },
    },
    {
      id: "blocked-by-hot",
      title: "Blocked By Hot",
      version: "1.0.0",
      active: true,
      packs: [{ name: "items", type: "Item" }],
      scripts: [],
      esmodules: [],
      styles: [],
      relationships: { requires: [] },
    },
    {
      id: "preloaded-hot",
      title: "Preloaded Hot",
      version: "1.0.0",
      active: true,
      packs: [{ name: "actors", type: "Actor" }],
      scripts: ["scripts/runtime.mjs"],
      esmodules: [],
      styles: [],
      relationships: { requires: [] },
    },
    {
      id: "carried-mod",
      title: "Carried Disabled Mod",
      version: "1.0.0",
      active: false,
      packs: [{ name: "monsters", type: "Actor" }],
      scripts: [],
      esmodules: [],
      styles: [],
      relationships: { requires: [] },
    },
  ];

  const progressEvents = [];
  const sealer = createBrowserSealer({
    vaultClient: {
      fetchRegistry: async () => ({ ok: true, storePath: "cold-fish", registry: mem.getRegistry() }),
      fetchCatalog: async () => [],
      fetchManifest: async () => ({
        schemaVersion: 1,
        snapshotId: "snap-old",
        contentHash: "a".repeat(64),
        builtAt: "2026-11-30T00:00:00.000Z",
        createdAt: "2026-11-30T00:00:00.000Z",
        tiers: ["tier1"],
        includedModules: ["carried-mod"],
        packs: [
          {
            moduleId: "carried-mod",
            moduleTitle: "Carried Disabled Mod",
            packName: "monsters",
            collection: "carried-mod.monsters",
            documentType: "Actor",
            label: "Monsters",
            entryCount: 4,
            shardFiles: ["shards/carried-mod.monsters/00.json"],
            sourceBytes: 200,
          },
        ],
        totalEntries: 4,
        translatedEntries: 0,
        shardCount: 1,
        indexPath: "index/catalog.json",
        depsPath: "index/deps.json",
        auditPath: "audit/admission.json",
        sourceDigests: {},
      }),
    },
    resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: "snap-old" }),
    createStore: mem.createStore,
    getUser: () => ({ isGM: true, can: () => true }),
    getModules: () => modules,
    getPacks: () => packs,
    getWorldCollections: () => [
      {
        key: "actors",
        collection: [
          {
            id: "wa1",
            toObject: () => ({
              _id: "wa1",
              name: "Hero",
              system: { details: { biography: { value: "@UUID[Compendium.carried-mod.monsters.Actor.m1]" } } },
            }),
          },
        ],
      },
    ],
    getWorldSettings: () => [
      {
        id: "s1",
        key: "truesight.review",
        value: JSON.stringify({ cached: "Compendium.tier1-book.items.Item.it1" }),
      },
    ],
    getWorldId: () => "arenae",
    getConfiguredModules: () => ({ "tier1-book": true, "tier2-glue": true, "custom-dt": true }),
    fetchImpl: async url => {
      if (String(url).endsWith("/modules/tier2-glue/scripts/welcome.js")) {
        return { ok: true, status: 200, text: async () => 'console.log("welcome");' };
      }
      if (String(url).endsWith("/modules/preloaded-hot/scripts/runtime.mjs")) {
        return { ok: true, status: 200, text: async () => 'Hooks.on("renderActorSheet", () => {});' };
      }
      return { ok: false, status: 404, text: async () => "" };
    },
  });

  const audit = await sealer.auditLiveWorld({ onProgress: evt => progressEvents.push(evt) });
  assert.ok(progressEvents.some(e => e.phase === "audit" && e.completed === packs.length));

  // Cleared initially-empty packs (including broken pack in finally), did NOT clear preloaded pack
  assert.deepEqual(clearedCollections.sort(), ["broken.macros", "tier1-book.items"]);
  assert.equal(audit.warnings.length, 1);
  assert.equal(audit.warnings[0].collection, "broken.macros");

  const byId = new Map(audit.report.modules.map(m => [m.moduleId, m]));
  assert.equal(byId.get("tier1-book").decision.tier, "tier1");
  assert.equal(byId.get("tier2-glue").decision.tier, "tier2");
  assert.equal(byId.get("custom-dt").decision.eligible, false);
  assert.equal(byId.get("blocked-by-hot").decision.eligible, false);
  assert.equal(byId.get("preloaded-hot").decision.eligible, false);

  assert.equal(audit.carriedForwardModules.length, 1);
  assert.equal(audit.carriedForwardModules[0].moduleId, "carried-mod");
  assert.deepEqual(audit.carriedForwardModules[0].inboundLiveRefSources, ["world:arenae/actors"]);
});

test("sealColdSnapshot reads runtime Babele packs, carries forward old sealed modules, uploads in safe order, and supports abort", async () => {
  const mem = makeMemoryStore({
    schemaVersion: 1,
    activeSnapshotId: "snap-1",
    updatedAt: "2026-11-30T00:00:00.000Z",
    snapshots: [
      {
        snapshotId: "snap-1",
        builtAt: "2026-11-30T00:00:00.000Z",
        contentHash: "b".repeat(64),
        moduleCount: 1,
        packCount: 1,
        totalEntries: 1,
        translatedEntries: 1,
        shardCount: 1,
        tiers: ["tier1"],
      },
    ],
  });

  const activeManifest = {
    schemaVersion: 1,
    snapshotId: "snap-1",
    contentHash: "b".repeat(64),
    builtAt: "2026-11-30T00:00:00.000Z",
    createdAt: "2026-11-30T00:00:00.000Z",
    tiers: ["tier1"],
    includedModules: ["carried-mod"],
    packs: [
      {
        moduleId: "carried-mod",
        moduleTitle: "Carried Mod",
        packName: "monsters",
        collection: "carried-mod.monsters",
        documentType: "Actor",
        label: "怪物",
        entryCount: 1,
        shardFiles: ["shards/carried-mod.monsters/00.json"],
        sourceBytes: 90,
      },
    ],
    totalEntries: 1,
    translatedEntries: 1,
    shardCount: 1,
    indexPath: "index/catalog.json",
    depsPath: "index/deps.json",
    auditPath: "audit/admission.json",
    sourceDigests: { "carried-mod": "old-digest" },
  };

  const activeCatalog = [
    {
      uuid: "Compendium.carried-mod.monsters.Actor.m1",
      collection: "carried-mod.monsters",
      moduleId: "carried-mod",
      packName: "monsters",
      documentType: "Actor",
      id: "m1",
      name: "寒冰幼龙",
      originalName: "White Wyrmling",
      img: null,
      shardPath: "shards/carried-mod.monsters/00.json",
      deps: [],
    },
  ];

  const carriedShard = {
    schemaVersion: 1,
    collection: "carried-mod.monsters",
    shardId: "00",
    entries: {
      "Compendium.carried-mod.monsters.Actor.m1": {
        _id: "m1",
        name: "寒冰幼龙",
        type: "npc",
        flags: { babele: { translated: true, originalName: "White Wyrmling" } },
      },
    },
  };

  const modules = [
    {
      id: "fresh-book",
      title: "Fresh Book",
      version: "1.2.0",
      active: true,
      packs: [{ name: "items", type: "Item" }],
      scripts: [],
      esmodules: [],
      styles: [],
      relationships: { requires: [] },
    },
    {
      id: "carried-mod",
      title: "Carried Mod",
      version: "1.0.0",
      active: false,
      packs: [{ name: "monsters", type: "Actor" }],
      scripts: [],
      esmodules: [],
      styles: [],
      relationships: { requires: [] },
    },
    {
      id: "blocked-mod",
      title: "Blocked Mod",
      version: "1.0.0",
      active: true,
      packs: [{ name: "boons", type: "Item" }],
      documentTypes: { Item: ["boon"] },
      scripts: [],
      esmodules: [],
      styles: [],
      relationships: { requires: [] },
    },
  ];

  const livePacks = [
    {
      collection: "fresh-book.items",
      title: "Fresh Items",
      size: 0,
      indexed: true,
      index: new Map([["it1", { _id: "it1", name: "霜火剑", originalName: "Frostfire Sword" }]]),
      metadata: { name: "items", type: "Item", packageType: "module", packageName: "fresh-book" },
      async getDocuments() {
        return [
          {
            id: "it1",
            toObject: () => ({
              _id: "it1",
              name: "霜火剑",
              type: "weapon",
              system: { identifier: "" },
              flags: { babele: { translated: true, originalName: "Frostfire Sword" } },
            }),
          },
        ];
      },
      clear() {},
    },
  ];

  let resolvedSnap = "snap-1";
  const activatedIds = [];
  const sealer = createBrowserSealer({
    vaultClient: {
      fetchManifest: async () => activeManifest,
      fetchCatalog: async () => activeCatalog,
      fetchRegistry: async () => ({ ok: true, storePath: "cold-fish", registry: mem.getRegistry() }),
    },
    resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: resolvedSnap }),
    createStore: mem.createStore,
    onSnapshotActivated: id => {
      resolvedSnap = id;
      activatedIds.push(id);
    },
    getUser: () => ({ isGM: true, can: () => true }),
    getModules: () => modules,
    getPacks: () => livePacks,
    getWorldCollections: () => [],
    getWorldSettings: () => [],
    getConfiguredModules: () => ({ "fresh-book": true, "blocked-mod": true }),
    fetchImpl: async url => {
      if (String(url).endsWith("/cold-fish/snap-1/shards/carried-mod.monsters/00.json")) {
        return { ok: true, status: 200, json: async () => carriedShard };
      }
      return { ok: false, status: 404, text: async () => "" };
    },
  });

  const audit = await sealer.auditLiveWorld();
  await assert.rejects(() => sealer.sealColdSnapshot({ snapshotId: "snap-1", moduleIds: ["fresh-book"], auditResult: audit }), /SnapshotExists/);
  await assert.rejects(() => sealer.sealColdSnapshot({ snapshotId: "snap-2", moduleIds: ["blocked-mod"], auditResult: audit }), /ModuleBlocked/);
  await assert.rejects(() => sealer.sealColdSnapshot({ snapshotId: "snap-2", moduleIds: [], auditResult: audit }), /NoModulesSelected/);

  const res = await sealer.sealColdSnapshot({
    snapshotId: "snap-2",
    moduleIds: ["fresh-book"],
    carryForwardModuleIds: ["carried-mod"],
    auditResult: audit,
    activate: true,
  });

  assert.equal(res.snapshotId, "snap-2");
  assert.deepEqual(res.manifest.includedModules, ["carried-mod", "fresh-book"]);
  assert.equal(res.manifest.totalEntries, 2);
  assert.equal(res.manifest.translatedEntries, 2);
  assert.deepEqual(activatedIds, ["snap-2"]);

  // Verify crash-safe upload ordering: shards before index/audit, manifest after them, registry.json very last
  const manifestIdx = mem.writeOrder.indexOf("snap-2/manifest.json");
  const catalogIdx = mem.writeOrder.indexOf("snap-2/index/catalog.json");
  const registryIdx = mem.writeOrder.indexOf("registry.json");
  const lastShardIdx = Math.max(
    mem.writeOrder.indexOf("snap-2/shards/carried-mod.monsters/00.json"),
    mem.writeOrder.indexOf("snap-2/shards/fresh-book.items/00.json"),
  );
  assert.ok(lastShardIdx < catalogIdx && catalogIdx < manifestIdx && manifestIdx < registryIdx);

  const writtenCatalog = JSON.parse(mem.files.get("snap-2/index/catalog.json"));
  const freshItem = writtenCatalog.find(e => e.moduleId === "fresh-book");
  assert.equal(freshItem.originalName, "Frostfire Sword");
  const freshShard = JSON.parse(mem.files.get(`snap-2/${freshItem.shardPath}`));
  assert.equal(freshShard.entries[freshItem.uuid].system.identifier, "frostfire-sword");

  // Archive protection & registry-default promotion
  await assert.rejects(() => sealer.archiveSnapshot("snap-2"), /Cannot archive active snapshot/);
  // Simulate world override pointing back to snap-1 while snap-2 remains registry default
  resolvedSnap = "snap-1";
  await assert.rejects(() => sealer.archiveSnapshot("snap-1"), /Cannot archive active snapshot/);
  await assert.rejects(() => sealer.archiveSnapshot("snap-2"), /Cannot archive active snapshot/);
  const promotedArchive = await sealer.archiveSnapshot("snap-2", { promoteDefaultTo: "snap-1" });
  assert.equal(promotedArchive.activeSnapshotId, "snap-1");
  assert.deepEqual(
    promotedArchive.snapshots.map(s => s.snapshotId),
    ["snap-1"],
  );

  // Abort mid-upload leaves registry untouched
  const controller = new AbortController();
  const prevReg = JSON.parse(JSON.stringify(mem.getRegistry()));
  await assert.rejects(
    () =>
      sealer.sealColdSnapshot({
        snapshotId: "snap-aborted",
        moduleIds: ["fresh-book"],
        auditResult: audit,
        signal: controller.signal,
        onProgress: evt => {
          if (evt.phase === "upload") controller.abort();
        },
      }),
    err => err?.name === "AbortError",
  );
  assert.deepEqual(mem.getRegistry(), prevReg);
});
