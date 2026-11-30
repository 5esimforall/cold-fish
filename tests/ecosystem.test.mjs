import test from "node:test";
import assert from "node:assert/strict";

import {
  buildColdDragData,
  buildSealedModulesState,
  buildTruesightPublicationInputs,
  extractCompactIndexMeta,
  formatColdSourceSkipReason,
  isColdDropPayload,
  parseGlobalSearchPacks,
  planColdSourceDisable,
  reconstructIndexDocumentShape,
  resolveVirtualPackSourceBook,
  selectGlobalSearchPacks,
  serializeGlobalSearchPacks,
} from "../module/scripts/domain/ecosystem.mjs";
import { createEcosystemBridge } from "../module/scripts/runtime/ecosystem-bridge.mjs";

function makeSampleManifest(overrides = {}) {
  return {
    schemaVersion: 1,
    snapshotId: "snap-m5",
    contentHash: "a".repeat(64),
    builtAt: "2026-11-29T10:00:00.000Z",
    createdAt: "2026-11-29T10:00:00.000Z",
    tiers: ["tier1", "tier2"],
    includedModules: ["frost-book", "flame-tome"],
    publications: [
      {
        code: "FROST2026",
        title: "Frost Compendium",
        moduleId: "frost-book",
        moduleTitle: "Frost Book",
        kind: "third-party",
      },
    ],
    packs: [
      {
        moduleId: "frost-book",
        moduleTitle: "Frost Book",
        packName: "spells",
        collection: "frost-book.spells",
        documentType: "Item",
        label: "Frost Spells",
        sourceBook: "FROST2026",
        entryCount: 2,
        shardFiles: ["shards/frost-book.spells/00.json"],
        sourceBytes: 200,
      },
      {
        moduleId: "frost-book",
        moduleTitle: "Frost Book",
        packName: "monsters",
        collection: "frost-book.monsters",
        documentType: "Actor",
        label: "Frost Monsters",
        entryCount: 1,
        shardFiles: ["shards/frost-book.monsters/00.json"],
        sourceBytes: 150,
      },
      {
        moduleId: "flame-tome",
        moduleTitle: "Flame Tome",
        packName: "relics",
        collection: "flame-tome.relics",
        documentType: "Item",
        label: "Flame Relics",
        entryCount: 3,
        shardFiles: ["shards/flame-tome.relics/00.json"],
        sourceBytes: 300,
      },
    ],
    totalEntries: 6,
    translatedEntries: 2,
    shardCount: 3,
    indexPath: "index/catalog.json",
    depsPath: "index/deps.json",
    auditPath: "audit/admission.json",
    sourceDigests: {},
    ...overrides,
  };
}

function makeSampleCatalog() {
  return [
    {
      uuid: "Compendium.frost-book.spells.Item.sp01",
      collection: "frost-book.spells",
      moduleId: "frost-book",
      packName: "spells",
      documentType: "Item",
      id: "sp01",
      name: "霜冻新星",
      originalName: "Frost Nova",
      img: "modules/frost-book/icons/nova.webp",
      shardPath: "shards/frost-book.spells/00.json",
      deps: [],
      meta: {
        subType: "spell",
        identifier: "frost-nova",
        source: { book: "FROST2026", page: "42", rules: "2024" },
        level: 0,
        school: "evo",
        activationType: "action",
        properties: ["vocal", "somatic"],
        materials: { cost: 10, consumed: false },
        automation: { chris: { info: { identifier: "frost-nova" } } },
      },
    },
    {
      uuid: "Compendium.frost-book.spells.Item.sp02",
      collection: "frost-book.spells",
      moduleId: "frost-book",
      packName: "spells",
      documentType: "Item",
      id: "sp02",
      name: "Ice Lance",
      originalName: null,
      img: null,
      shardPath: "shards/frost-book.spells/00.json",
      deps: ["Compendium.frost-book.spells.Item.sp01"],
      meta: {
        subType: "spell",
        level: 3,
        rarity: "rare",
        compendiumSource: "Compendium.frost-book.spells.Item.sp02",
      },
    },
    {
      uuid: "Compendium.frost-book.monsters.Actor.ac01",
      collection: "frost-book.monsters",
      moduleId: "frost-book",
      packName: "monsters",
      documentType: "Actor",
      id: "ac01",
      name: "霜巨人",
      originalName: "Frost Giant",
      img: "modules/frost-book/tokens/giant.webp",
      shardPath: "shards/frost-book.monsters/00.json",
      deps: [],
      meta: {
        subType: "npc",
        source: { book: "FROST2026" },
        cr: 0,
        creatureType: "giant",
        size: "huge",
        legendaryActions: 3,
      },
    },
    {
      uuid: "Compendium.flame-tome.relics.Item.re01",
      collection: "flame-tome.relics",
      moduleId: "flame-tome",
      packName: "relics",
      documentType: "Item",
      id: "re01",
      name: "Ember Crown",
      originalName: null,
      img: null,
      shardPath: "shards/flame-tome.relics/00.json",
      deps: [],
      meta: {
        subType: "equipment",
        itemType: { value: "wondrous", subtype: "head" },
        rarity: "veryRare",
        magicalBonus: 1,
        attunement: "required",
      },
    },
  ];
}

test("domain ecosystem metadata extraction and reconstruction round-trip cleanly", () => {
  const spellMeta = extractCompactIndexMeta(
    {
      _id: "sp01",
      name: "霜冻新星",
      type: "spell",
      _stats: { compendiumSource: "Compendium.frost-book.spells.Item.sp01" },
      flags: {
        "chris-premades": { info: { identifier: "frost-nova" } },
        "gambits-premades": { gpsUuid: "gps-1" },
      },
      system: {
        identifier: "frost-nova",
        source: { book: "FROST2026", page: "12", rules: "2024" },
        level: 0,
        school: "evo",
        type: { value: "class", subtype: "arcane" },
        activation: { type: "action" },
        properties: ["vocal", "vocal", "somatic"],
        materials: { cost: 25, consumed: false },
        prerequisites: { level: 5, items: ["feat-1", { uuid: "Compendium.x.y.Item.z" }] },
        advancement: [
          { type: "ScaleValue", level: 1 },
          {
            _id: "adv1",
            type: "ItemGrant",
            level: 3,
            optional: true,
            configuration: { items: [{ uuid: "Compendium.frost-book.spells.Item.sp01" }] },
          },
        ],
      },
    },
    "Item",
  );

  assert.equal(spellMeta?.level, 0);
  assert.deepEqual(spellMeta?.properties, ["vocal", "somatic"]);
  assert.equal(spellMeta?.itemGrants?.length, 1);
  assert.equal(spellMeta?.automation?.chris?.info?.identifier, "frost-nova");
  assert.equal(spellMeta?.automation?.gambits?.gpsUuid, "gps-1");

  const actorMeta = extractCompactIndexMeta(
    {
      type: "npc",
      system: {
        source: { book: "FROST2026" },
        details: { cr: 0, type: { value: "beast" } },
        traits: { size: "sm" },
        resources: { legact: { max: 2 } },
      },
    },
    "Actor",
  );
  assert.equal(actorMeta?.cr, 0);
  assert.equal(actorMeta?.creatureType, "beast");
  assert.equal(actorMeta?.size, "sm");
  assert.equal(actorMeta?.legendaryActions, 2);

  assert.equal(extractCompactIndexMeta({ name: "Plain Journal" }, "JournalEntry"), undefined);

  const shaped = reconstructIndexDocumentShape({
    uuid: "Compendium.frost-book.spells.Item.sp01",
    collection: "frost-book.spells",
    moduleId: "frost-book",
    packName: "spells",
    documentType: "Item",
    id: "sp01",
    name: "霜冻新星",
    originalName: "Frost Nova",
    img: null,
    shardPath: "shards/frost-book.spells/00.json",
    deps: [],
    meta: spellMeta,
  });
  assert.equal(shaped.type, "spell");
  assert.equal(shaped.flags?.babele?.originalName, "Frost Nova");
  assert.equal(shaped.flags?.["chris-premades"]?.info?.identifier, "frost-nova");
  assert.equal(shaped.system?.level, 0);
  assert.equal(shaped.system?.activation?.type, "action");
  assert.equal(shaped.system?.advancement?.[0]?.type, "ItemGrant");
});

test("domain ecosystem pack selection, sealed summary, publications, and drop payloads", () => {
  const manifest = makeSampleManifest();
  assert.deepEqual(parseGlobalSearchPacks(" a.b , c.d , a.b , "), ["a.b", "c.d"]);
  assert.equal(serializeGlobalSearchPacks(["a.b", " ", "a.b", "c.d"]), "a.b,c.d");

  const sealed = buildSealedModulesState(manifest);
  assert.equal(sealed.active, true);
  assert.equal(sealed.snapshotId, "snap-m5");
  assert.deepEqual(sealed.modules, [
    {
      moduleId: "flame-tome",
      title: "Flame Tome",
      packCount: 1,
      entryCount: 3,
      collections: ["flame-tome.relics"],
    },
    {
      moduleId: "frost-book",
      title: "Frost Book",
      packCount: 2,
      entryCount: 3,
      collections: ["frost-book.monsters", "frost-book.spells"],
    },
  ]);

  const selected = selectGlobalSearchPacks(
    manifest,
    ["frost-book.spells", "frost-book.monsters", "flame-tome.relics"],
    new Set(["flame-tome"]),
  );
  assert.deepEqual(
    selected.map(p => p.collection),
    ["frost-book.spells", "frost-book.monsters"],
  );

  const pubs = buildTruesightPublicationInputs(manifest, selected);
  assert.deepEqual(pubs, [
    {
      id: "cold-fish:frost-book",
      family: "frost-book",
      familyLabel: "Frost Book",
      label: "Frost Book",
      title: "Frost Book",
      category: "third-party",
      aliases: ["frost-book", "Frost Book"],
    },
    {
      id: "cold-fish:frost-book:frost2026",
      family: "frost-book",
      familyLabel: "Frost Book",
      label: "FROST2026",
      title: "Frost Compendium",
      category: "third-party",
      aliases: ["FROST2026", "Frost Compendium"],
    },
  ]);

  const singlePackPubs = buildTruesightPublicationInputs(manifest, [manifest.packs[0]]);
  assert.deepEqual(singlePackPubs, [
    {
      id: "cold-fish:frost-book:frost2026",
      family: "frost-book",
      familyLabel: "Frost Book",
      label: "FROST2026",
      title: "Frost Compendium",
      category: "third-party",
      aliases: ["FROST2026", "Frost Compendium", "frost-book", "Frost Book"],
    },
  ]);

  assert.equal(resolveVirtualPackSourceBook(manifest.packs[0]), "FROST2026");
  assert.equal(resolveVirtualPackSourceBook(manifest.packs[1]), "frost-book");

  // Multi-book module and i18n-key fallback behave cleanly without alias collisions
  const twoBookManifest = makeSampleManifest({
    includedModules: ["ghmg"],
    publications: [
      { code: "GHMG1", title: "GHMG.BOOK", moduleId: "ghmg", moduleTitle: "Grim Monster Grimoire", kind: "third-party" },
      { code: "GHMG2", title: "Localized Volume 2", moduleId: "ghmg", moduleTitle: "Grim Monster Grimoire", kind: "third-party" },
    ],
    packs: [
      {
        moduleId: "ghmg",
        moduleTitle: "Grim Monster Grimoire",
        packName: "a",
        collection: "ghmg.a",
        documentType: "Item",
        label: "Pack A",
        sourceBook: "GHMG1",
        entryCount: 1,
        shardFiles: ["shards/ghmg.a/00.json"],
        sourceBytes: 50,
      },
      {
        moduleId: "ghmg",
        moduleTitle: "Grim Monster Grimoire",
        packName: "b",
        collection: "ghmg.b",
        documentType: "Actor",
        label: "Pack B",
        entryCount: 1,
        shardFiles: ["shards/ghmg.b/00.json"],
        sourceBytes: 50,
      },
    ],
  });
  const ghPubs = buildTruesightPublicationInputs(twoBookManifest, twoBookManifest.packs, {
    localize: k => (k === "GHMG.BOOK" ? "GHMG.BOOK" : k),
  });
  assert.equal(ghPubs.find(p => p.label === "GHMG1")?.title, "Grim Monster Grimoire");
  assert.equal(ghPubs.some(p => p.id === "cold-fish:ghmg"), true);
  assert.equal(ghPubs.find(p => p.id === "cold-fish:ghmg")?.aliases.includes("ghmg"), true);
  assert.equal(ghPubs.find(p => p.label === "GHMG1")?.aliases.includes("ghmg"), false);
  assert.equal(ghPubs.find(p => p.label === "GHMG2")?.aliases.includes("ghmg"), false);

  assert.deepEqual(
    buildColdDragData({ uuid: "Compendium.a.b.Item.1", documentType: "Item" }, "snap-m5", {
      uuid: "Item.world1",
      visible: true,
    }),
    { type: "Item", uuid: "Item.world1" },
  );
  assert.deepEqual(
    buildColdDragData({ uuid: "Compendium.a.b.Item.1", documentType: "Item" }, "snap-m5", null),
    { type: "Item", uuid: "Compendium.a.b.Item.1", coldFish: true, snapshotId: "snap-m5" },
  );

  const known = new Set(["frost-book.spells"]);
  assert.equal(isColdDropPayload({ type: "Item", uuid: "Item.world1" }, known), null);
  assert.equal(isColdDropPayload({ type: "Item", uuid: "Compendium.live.pack.Item.x" }, known), null);
  assert.deepEqual(
    isColdDropPayload({ type: "Item", uuid: "Compendium.frost-book.spells.Item.sp01" }, known)?.collection,
    "frost-book.spells",
  );
  assert.deepEqual(
    isColdDropPayload(
      { type: "Actor", uuid: "Compendium.other.actors.Actor.a1", coldFish: true, snapshotId: "snap-x" },
      known,
    ),
    {
      uuid: "Compendium.other.actors.Actor.a1",
      collection: "other.actors",
      moduleId: "other",
      packName: "actors",
      docId: "a1",
      docType: "Actor",
      snapshotId: "snap-x",
    },
  );
});

test("runtime ecosystem bridge enforces zero-overhead startup, Quick Insert/Truesight sync, and dynamic removal", async () => {
  const manifest = makeSampleManifest();
  const catalog = makeSampleCatalog();
  let fetchManifestCount = 0;
  let fetchCatalogCount = 0;
  let browseAllowed = true;
  let allowlist = [];
  const activeModules = new Set();
  const openedPreviews = [];

  class FakeCompendiumSearchItem {
    constructor(pack, item) {
      this.package = pack.collection;
      this.packageName = pack.metadata.label;
      this.packageId = pack.metadata.id;
      this.documentType = pack.metadata.type;
      this.id = item._id;
      this.name = item.name;
      this.uuid = `Compendium.${pack.collection}.${item._id}`;
    }
  }

  const fakeSearchLib = {
    index: {
      everything: [
        {
          item: new FakeCompendiumSearchItem(
            { collection: "dnd5e.spells", metadata: { id: "dnd5e.spells", label: "Spells", type: "Item" } },
            { _id: "native1", name: "Fireball" },
          ),
        },
      ],
    },
    addItem(item) {
      this.index.everything.push({ item });
    },
    removeItem(uuid) {
      this.index.everything = this.index.everything.filter(row => row.item.uuid !== uuid);
    },
  };

  let registeredProvider = null;
  let registeredPubs = null;
  let tsUnregistered = 0;
  let tsPubsUnregistered = 0;

  const fakeTruesightCatalog = {
    registerPublications(id, pubs) {
      registeredPubs = { id, pubs };
    },
    unregisterPublications() {
      registeredPubs = null;
      tsPubsUnregistered += 1;
    },
    registerPackProvider(id, provider) {
      registeredProvider = { id, provider };
      return () => true;
    },
    unregisterPackProvider() {
      registeredProvider = null;
      tsUnregistered += 1;
      return true;
    },
  };

  const bridge = createEcosystemBridge({
    vaultClient: {
      async fetchManifest() {
        fetchManifestCount += 1;
        return manifest;
      },
      async fetchCatalog() {
        fetchCatalogCount += 1;
        return catalog;
      },
      async readDocument() {
        throw new Error("Should not read shard during index sync");
      },
    },
    resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: "snap-m5" }),
    canBrowse: () => browseAllowed,
    canThawDocumentType: () => true,
    getGlobalSearchPacks: () => allowlist,
    openPreview: async (uuid, opts) => {
      openedPreviews.push({ uuid, opts });
    },
    thawEntry: async () => {
      throw new Error("Should not thaw on preview/sync");
    },
    findExistingWorldDocument: () => null,
    localize: key => (key === "COLDFISH.Ecosystem.ColdTag" ? "Cold Vault" : key),
    getQuickInsert: () => ({ searchLib: fakeSearchLib }),
    getTruesightCatalog: () => fakeTruesightCatalog,
    getActiveModuleIds: () => activeModules,
  });

  // 1. Default empty whitelist performs zero catalog/manifest fetches
  const emptySummary = await bridge.syncEcosystem();
  assert.equal(fetchManifestCount, 0);
  assert.equal(fetchCatalogCount, 0);
  assert.equal(emptySummary.quickInsertCount, 0);
  assert.equal(emptySummary.truesightRegistered, false);

  // 2. loadSealedModules loads ONLY manifest.json for Mod Manager (never catalog.json)
  const sealed = await bridge.loadSealedModules();
  assert.equal(fetchManifestCount, 1);
  assert.equal(fetchCatalogCount, 0);
  assert.equal(sealed.modules.length, 2);
  assert.equal(bridge.getSealedModules().snapshotId, "snap-m5");

  // 3. Opt in 2 packs ("frost-book.spells", "frost-book.monsters")
  allowlist = ["frost-book.spells", "frost-book.monsters"];
  const syncRes = await bridge.syncEcosystem();
  assert.equal(fetchCatalogCount, 1);
  assert.equal(syncRes.quickInsertCount, 3);
  assert.equal(syncRes.truesightRegistered, true);
  assert.equal(syncRes.publicationCount, 2);

  const injected = fakeSearchLib.index.everything
    .map(r => r.item)
    .filter(item => item.coldFish === true);
  assert.equal(injected.length, 3);
  assert.equal(injected[0] instanceof FakeCompendiumSearchItem, true);
  assert.equal(injected[0].uuid, "Compendium.frost-book.spells.Item.sp01");
  assert.equal(injected[0].subType, "spell");
  assert.equal(injected[0].flags?.babele?.originalName, "Frost Nova");

  await injected[0].show();
  assert.deepEqual(openedPreviews, [{ uuid: "Compendium.frost-book.spells.Item.sp01", opts: { snapshotId: "snap-m5" } }]);

  // Verify Truesight virtual packs Map and dynamic visibility
  assert.equal(registeredProvider.id, "cold-fish");
  assert.equal(registeredProvider.provider instanceof Map, true);
  assert.equal(registeredProvider.provider.size, 2);
  assert.equal(registeredProvider.provider.get("frost-book.spells").visible, true);
  assert.equal(registeredProvider.provider.get("frost-book.spells").metadata.flags.truesight.delivery, "cold");
  assert.equal(registeredProvider.provider.get("frost-book.monsters").metadata.flags.dnd5e.sourceBook, "frost-book");
  assert.equal(registeredProvider.provider.get("frost-book.monsters").metadata.flags.truesight.delivery, "cold");
  assert.equal(registeredPubs.pubs.find(p => p.label === "FROST2026")?.id, "cold-fish:frost-book:frost2026");
  assert.equal(registeredPubs.pubs.find(p => p.id === "cold-fish:frost-book")?.label, "Frost Book");

  // Re-index simulation (QuickInsert replaces searchLib): synchronous onQuickInsertIndexCompleted re-injects cached items
  const rebuiltSearchLib = {
    index: {
      everything: [fakeSearchLib.index.everything[0]],
    },
    addItem(item) {
      this.index.everything.push({ item });
    },
    removeItem(uuid) {
      this.index.everything = this.index.everything.filter(row => row.item.uuid !== uuid);
    },
  };
  const syncCount = bridge.onQuickInsertIndexCompleted({ searchLib: rebuiltSearchLib });
  assert.equal(syncCount, 3);
  assert.equal(rebuiltSearchLib.index.everything.filter(r => r.item.coldFish).length, 3);

  // 4. Uncheck one pack dynamically removes its entries
  allowlist = ["frost-book.spells"];
  await bridge.syncEcosystem();
  assert.equal(registeredProvider.provider.size, 1);

  // 5. allowPlayerBrowse = false dynamically unregisters everything & hides entries
  browseAllowed = false;
  const hiddenSummary = await bridge.syncEcosystem();
  assert.equal(hiddenSummary.quickInsertCount, 0);
  assert.equal(hiddenSummary.truesightRegistered, false);
  assert.equal(registeredProvider, null);
  assert.ok(tsUnregistered >= 1);
  assert.ok(tsPubsUnregistered >= 1);
});

test("fromDropData intercepts cold payloads, respects live packs, reuses world docs, and supports player Item fallback", async () => {
  const manifest = makeSampleManifest();
  const catalog = makeSampleCatalog();
  const livePacks = new Set();
  const notifications = [];
  const thawCalls = [];
  const fallbackOriginalCalls = [];
  let canThaw = true;
  let browseAllowed = true;
  let existingWorld = null;

  class MockItem {
    constructor(data) {
      this.data = data;
      this.isTransient = true;
    }
    static async fromDropData(data) {
      fallbackOriginalCalls.push({ cls: "Item", data });
      return { native: true, uuid: data.uuid };
    }
  }

  class MockActor {
    static async fromDropData(data) {
      fallbackOriginalCalls.push({ cls: "Actor", data });
      return { native: true, uuid: data.uuid };
    }
  }

  const bridge = createEcosystemBridge({
    vaultClient: {
      async fetchManifest() {
        return manifest;
      },
      async fetchCatalog() {
        return catalog;
      },
      async readDocument(_storePath, _snap, uuid) {
        const entry = catalog.find(e => e.uuid === uuid);
        return {
          snapshotId: "snap-m5",
          entry,
          document: { _id: entry.id, name: entry.name, type: entry.meta?.subType ?? "spell", system: {} },
          fromCache: false,
          shardBytes: 120,
          cached: true,
        };
      },
    },
    resolveActiveSnapshot: async () => ({ storePath: "cold-fish", snapshotId: "snap-m5" }),
    canBrowse: () => browseAllowed,
    canThawDocumentType: () => canThaw,
    getGlobalSearchPacks: () => [],
    openPreview: async () => {},
    thawEntry: async (uuid, opts) => {
      thawCalls.push({ uuid, opts });
      return {
        snapshotId: "snap-m5",
        rootSourceUuid: uuid,
        rootWorldUuid: "Item.thawed1",
        rootDocument: { uuid: "Item.thawed1", name: "Thawed Doc" },
        documents: [],
        createdCount: 1,
        reusedCount: 0,
        cyclePatchedCount: 0,
        externalUuids: [],
        missing: [],
        warnings: [],
      };
    },
    findExistingWorldDocument: () => existingWorld,
    localize: key => key,
    notify: (level, msg) => notifications.push({ level, msg }),
    hasLivePack: col => livePacks.has(col),
    getDocumentDropTargets: docType => {
      if (docType === "Item") return [MockItem];
      if (docType === "Actor") return [MockActor];
      return [];
    },
  });

  // Load manifest metadata so knownColdCollections is populated
  await bridge.loadSealedModules();
  assert.equal(bridge.installDropInterceptors(), 2);
  // Idempotent second install
  assert.equal(bridge.installDropInterceptors(), 0);

  // 1. Live non-cold UUID delegates to original fromDropData
  const liveRes = await MockItem.fromDropData({ type: "Item", uuid: "Compendium.dnd5e.spells.Item.fb" });
  assert.deepEqual(liveRes, { native: true, uuid: "Compendium.dnd5e.spells.Item.fb" });

  // 2. If collection became a live pack natively, never intercept
  livePacks.add("frost-book.spells");
  const shadowedRes = await MockItem.fromDropData({ type: "Item", uuid: "Compendium.frost-book.spells.Item.sp01" });
  assert.equal(shadowedRes.native, true);
  livePacks.delete("frost-book.spells");

  // 3. Plain { type, uuid } from CharacterSheetContext matching known cold collection triggers thaw
  const gmThawed = await MockItem.fromDropData({ type: "Item", uuid: "Compendium.frost-book.spells.Item.sp01" });
  assert.equal(gmThawed.uuid, "Item.thawed1");
  assert.equal(thawCalls.length, 1);

  // 4. Existing visible world document reuses immediately without calling thawEntry
  existingWorld = { uuid: "Item.existing1", id: "existing1", document: { uuid: "Item.existing1", reused: true } };
  const reused = await MockItem.fromDropData({ type: "Item", uuid: "Compendium.frost-book.spells.Item.sp01" });
  assert.equal(reused.uuid, "Item.existing1");
  assert.equal(thawCalls.length, 1);
  existingWorld = null;

  // 5. Player standalone-Item drop fallback creates transient Item with provenance without world creation permission
  canThaw = false;
  const playerItem = await MockItem.fromDropData({
    type: "Item",
    uuid: "Compendium.frost-book.spells.Item.sp01",
    coldFish: true,
    snapshotId: "snap-m5",
  });
  assert.equal(playerItem instanceof MockItem, true);
  assert.equal(playerItem.isTransient, true);
  assert.equal(playerItem.data._stats.compendiumSource, "Compendium.frost-book.spells.Item.sp01");
  assert.equal(playerItem.data.flags["cold-fish"].snapshotId, "snap-m5");

  // 6. Player dropping dependent item (deps > 0) or Actor warns cleanly and returns null
  const blockedDependent = await MockItem.fromDropData({
    type: "Item",
    uuid: "Compendium.frost-book.spells.Item.sp02",
  });
  assert.equal(blockedDependent, null);
  assert.equal(notifications.at(-1)?.msg, "COLDFISH.Thaw.Error.PermissionDenied");

  const blockedActor = await MockActor.fromDropData({
    type: "Actor",
    uuid: "Compendium.frost-book.monsters.Actor.ac01",
    coldFish: true,
  });
  assert.equal(blockedActor, null);
  assert.equal(notifications.at(-1)?.msg, "COLDFISH.Thaw.Error.PermissionDenied");

  // 7. Player browse disabled blocks cold drop
  browseAllowed = false;
  const disabledDrop = await MockItem.fromDropData({
    type: "Item",
    uuid: "Compendium.frost-book.spells.Item.sp01",
  });
  assert.equal(disabledDrop, null);
  assert.equal(notifications.at(-1)?.msg, "COLDFISH.Browser.Error.PlayerDisabled");
});

test("planColdSourceDisable protects mandatory, active dependents, and tracks pendingReload vs alreadyDisabled", () => {
  const sealedState = {
    active: true,
    snapshotId: "snap-offload",
    contentHash: "b".repeat(64),
    modules: [
      { moduleId: "sealed-solo", title: "Sealed Solo", packCount: 2, entryCount: 30, collections: [] },
      { moduleId: "sealed-base", title: "Sealed Base", packCount: 1, entryCount: 10, collections: [] },
      { moduleId: "sealed-addon", title: "Sealed Addon", packCount: 3, entryCount: 40, collections: [] },
      { moduleId: "sealed-mand", title: "Sealed Mandatory", packCount: 1, entryCount: 5, collections: [] },
      { moduleId: "sealed-req-by-mand", title: "Sealed Req By Mand", packCount: 1, entryCount: 6, collections: [] },
      { moduleId: "sealed-mid", title: "Sealed Mid", packCount: 1, entryCount: 8, collections: [] },
      { moduleId: "sealed-hot-dep", title: "Sealed Hot Dep", packCount: 1, entryCount: 9, collections: [] },
      { moduleId: "sealed-pending", title: "Sealed Pending", packCount: 2, entryCount: 15, collections: [] },
      { moduleId: "sealed-off", title: "Sealed Off", packCount: 4, entryCount: 60, collections: [] },
    ],
  };

  const installed = [
    { id: "sealed-solo", title: "Sealed Solo", active: true, configured: true, requires: [] },
    { id: "sealed-base", title: "Sealed Base", active: true, configured: true, requires: [] },
    { id: "sealed-addon", title: "Sealed Addon", active: true, configured: true, requires: ["sealed-base"] },
    { id: "sealed-mand", title: "Sealed Mandatory", active: true, configured: true, mandatory: true, requires: ["sealed-req-by-mand"] },
    { id: "sealed-req-by-mand", title: "Sealed Req By Mand", active: true, configured: true, requires: [] },
    { id: "sealed-mid", title: "Sealed Mid", active: true, configured: true, requires: [] },
    { id: "sealed-hot-dep", title: "Sealed Hot Dep", active: true, configured: true, requires: ["sealed-mid"] },
    { id: "hot-consumer", title: "Hot Consumer", active: true, configured: true, requires: ["sealed-hot-dep"] },
    { id: "sealed-pending", title: "Sealed Pending", active: true, configured: false, requires: [] },
    { id: "sealed-off", title: "Sealed Off", active: false, configured: false, requires: [] },
  ];

  const plan = planColdSourceDisable(sealedState, installed);
  assert.equal(plan.snapshotId, "snap-offload");
  assert.equal(plan.totalSealed, 9);
  assert.equal(plan.alreadyDisabledCount, 1);
  assert.deepEqual(plan.pendingReload.map(m => m.id), ["sealed-pending"]);
  assert.deepEqual(plan.disableable.map(m => m.id), ["sealed-addon", "sealed-base", "sealed-solo"]);
  assert.equal(plan.totalPacks, 6);
  assert.equal(plan.totalEntries, 80);
  assert.deepEqual(
    plan.skipped.map(s => ({ id: s.id, reason: s.reason, blockers: s.blockers.map(b => b.id) })),
    [
      { id: "sealed-hot-dep", reason: "activeDependent", blockers: ["hot-consumer"] },
      { id: "sealed-mand", reason: "mandatory", blockers: [] },
      { id: "sealed-mid", reason: "activeDependent", blockers: ["hot-consumer"] },
      { id: "sealed-req-by-mand", reason: "requiredByMandatory", blockers: ["sealed-mand"] },
    ],
  );

  const formatted = plan.skipped.map(item =>
    formatColdSourceSkipReason(item, (key, data) => `${key}:${JSON.stringify(data)}`),
  );
  assert.equal(formatted.length, 4);
  assert.match(formatted[0], /COLDFISH\.Offload\.SkippedDependent.*Hot Consumer/);
  assert.match(formatted[1], /COLDFISH\.Offload\.SkippedMandatory/);
  assert.match(formatted[3], /COLDFISH\.Offload\.SkippedRequiredByMandatory.*Sealed Mandatory/);

  const inactive = planColdSourceDisable({ active: false, snapshotId: "snap-offload", modules: sealedState.modules }, installed);
  assert.equal(inactive.totalSealed, 0);
  assert.deepEqual(inactive.disableable, []);
});
