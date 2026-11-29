import test from "node:test";
import assert from "node:assert/strict";

import { extractCatalogFacets, searchCatalogEntries } from "../module/scripts/domain/catalog-index.mjs";
import {
  buildColdPreviewModel,
  sanitizeHtmlFallback,
  sanitizeMediaPath,
} from "../module/scripts/domain/preview-model.mjs";

function makeEntry(overrides = {}) {
  return {
    uuid: "Compendium.t1.items.Item.it1",
    collection: "t1.items",
    moduleId: "t1",
    packName: "items",
    documentType: "Item",
    id: "it1",
    name: "月光戒指",
    originalName: "Moon Ring",
    img: "modules/t1/ring.webp",
    shardPath: "shards/t1.items/00.json",
    deps: [],
    ...overrides,
  };
}

test("buildColdPreviewModel covers Item, Actor, JournalEntry, RollTable, Scene, and Generic views safely", () => {
  // Item (spell)
  const spellDoc = {
    _id: "sp1",
    name: "寒冰射线",
    type: "spell",
    img: "modules/t1/ice.webp",
    flags: { babele: { originalName: "Ray of Ice" } },
    effects: [{ _id: "ef1", name: "Chilled", disabled: false }],
    system: {
      identifier: "ray-of-ice",
      level: 2,
      school: "evo",
      activation: { type: "action", value: 1 },
      range: { value: 60, units: "ft" },
      duration: { value: 1, units: "minute", concentration: true },
      properties: { vocal: true, somatic: true, concentration: true },
      source: { book: "T1 Book", page: "42" },
      description: {
        value: '<p>Hit target</p><script>alert(1)</script><img src="modules/t1/hit.png" onerror="evil()">',
      },
      activities: {
        act1: { name: "Ranged Spell Attack", type: "attack" },
      },
      advancement: [{ _id: "adv1" }],
    },
  };
  const itemModel = buildColdPreviewModel(
    spellDoc,
    makeEntry({ uuid: "Compendium.t1.spells.Item.sp1", deps: ["Compendium.t1.items.Item.it2"] }),
    {
      snapshotId: "snap-1",
      packLabel: "T1 法术",
      lookupEntry: uuid => (uuid.endsWith("it2") ? makeEntry({ uuid, name: "Ice Shard" }) : null),
    },
  );
  assert.equal(itemModel.kind, "Item");
  assert.equal(itemModel.originalName, "Ray of Ice");
  assert.equal(itemModel.sourceLabel, "T1 Book p.42");
  assert.equal(itemModel.item?.spellLevel, 2);
  assert.equal(itemModel.item?.spellSchool, "evo");
  assert.equal(itemModel.item?.duration, "Conc. 1 minute");
  assert.deepEqual(itemModel.item?.properties, ["vocal", "somatic", "concentration"]);
  assert.ok(!itemModel.item?.descriptionHtml.includes("<script>"));
  assert.ok(!itemModel.item?.descriptionHtml.includes("onerror"));
  assert.equal(itemModel.item?.activities.length, 1);
  assert.equal(itemModel.item?.effects.length, 1);
  assert.equal(itemModel.item?.advancementCount, 1);
  assert.equal(itemModel.deps[0]?.name, "Ice Shard");

  // Actor (NPC with CR 1/8, grouped embedded items, token artwork)
  const actorDoc = {
    _id: "np1",
    name: "雪妖精",
    type: "npc",
    img: "",
    prototypeToken: { texture: { src: "modules/t1/token.webp" } },
    system: {
      traits: {
        size: "sm",
        languages: { value: ["common", "sylvan"], custom: "ice speech" },
        dr: { value: ["cold"] },
        di: { value: ["poison"] },
        ci: { value: ["charmed"] },
      },
      attributes: {
        ac: { flat: 14, calc: "natural" },
        hp: { value: 14, max: 14, formula: "4d6" },
        movement: { walk: 25, fly: 40, hover: true, units: "ft" },
        senses: { darkvision: 60, units: "ft" },
      },
      details: {
        cr: 0.125,
        type: { value: "fey", subtype: "sprite" },
        alignment: "Chaotic Neutral",
        biography: { value: "<p>Lives in frost.</p>" },
      },
      abilities: {
        str: { value: 6 },
        dex: { value: 16, save: { value: 5 } },
        con: { value: 10 },
        int: { value: 11 },
        wis: { value: 12 },
        cha: { value: 14 },
      },
    },
    items: [
      { name: "Frost Dagger", type: "weapon", img: "modules/t1/dag.webp" },
      { name: "Chilling Burst", type: "feat", system: { activation: { type: "action" } } },
      { name: "Magic Resistance", type: "feat", system: {} },
      { name: "Fog Cloud", type: "spell" },
      { name: "Winter Cloak", type: "equipment" },
    ],
  };
  const actorModel = buildColdPreviewModel(
    actorDoc,
    makeEntry({ uuid: "Compendium.t1.npcs.Actor.np1", documentType: "Actor", img: null }),
    { snapshotId: "snap-1" },
  );
  assert.equal(actorModel.kind, "Actor");
  assert.equal(actorModel.img, "modules/t1/token.webp");
  assert.equal(actorModel.actor?.cr, "1/8");
  assert.equal(actorModel.actor?.xp, 25);
  assert.equal(actorModel.actor?.creatureType, "fey (sprite)");
  assert.equal(actorModel.actor?.ac, "14 (natural)");
  assert.equal(actorModel.actor?.movement, "25 ft, fly 40 ft (hover)");
  assert.equal(actorModel.actor?.abilities.find(a => a.key === "str")?.mod, -2);
  assert.equal(actorModel.actor?.abilities.find(a => a.key === "dex")?.mod, 3);
  assert.equal(actorModel.actor?.abilities.find(a => a.key === "dex")?.save, 5);
  assert.equal(actorModel.actor?.embeddedItems.actions.length, 2);
  assert.equal(actorModel.actor?.embeddedItems.features.length, 1);
  assert.equal(actorModel.actor?.embeddedItems.spells.length, 1);
  assert.equal(actorModel.actor?.embeddedItems.equipment.length, 1);

  // JournalEntry (sorted pages + fallback heroImg)
  const journalModel = buildColdPreviewModel(
    {
      _id: "j1",
      name: "北境日志",
      pages: [
        { _id: "p2", name: "Map", type: "image", sort: 20, src: "modules/t1/map.webp", image: { caption: "Frost" } },
        { _id: "p1", name: "Intro", type: "text", sort: 10, text: { content: "<p>Hello</p>" } },
      ],
    },
    makeEntry({ uuid: "Compendium.t1.journal.JournalEntry.j1", documentType: "JournalEntry", img: null }),
    { snapshotId: "snap-1" },
  );
  assert.equal(journalModel.kind, "JournalEntry");
  assert.equal(journalModel.heroImg, "modules/t1/map.webp");
  assert.deepEqual(journalModel.journal?.pages.map(p => p.id), ["p1", "p2"]);
  assert.equal(journalModel.journal?.pages[1]?.caption, "Frost");

  // RollTable (both V12 and V13 results, range sorted)
  const rtModel = buildColdPreviewModel(
    {
      _id: "rt1",
      name: "Loot Table",
      formula: "1d6",
      results: [
        { _id: "r2", range: [4, 6], text: "Old Gold", documentCollection: "t1.items", documentId: "it1" },
        { _id: "r1", range: [1, 3], name: "Silver Key", documentUuid: "Compendium.t1.items.Item.key1" },
      ],
    },
    makeEntry({ uuid: "Compendium.t1.tables.RollTable.rt1", documentType: "RollTable" }),
    { snapshotId: "snap-1" },
  );
  assert.equal(rtModel.kind, "RollTable");
  assert.equal(rtModel.rollTable?.results[0]?.rangeLabel, "1-3");
  assert.equal(rtModel.rollTable?.results[0]?.text, "Silver Key");
  assert.equal(rtModel.rollTable?.results[1]?.text, "Old Gold");
  assert.equal(rtModel.rollTable?.results[1]?.documentUuid, "Compendium.t1.items.it1");

  // Scene
  const sceneModel = buildColdPreviewModel(
    {
      _id: "sc1",
      name: "Glacier Hall",
      width: 3000,
      height: 2000,
      grid: { size: 100, distance: 5, units: "ft" },
      environment: { darknessLevel: 0.25 },
      tokenVision: true,
      thumb: "modules/t1/thumb.webp",
      background: { src: "modules/t1/bg.webp" },
      walls: [{}, {}],
      lights: [{}],
      notes: [{ text: "Secret Door", entryId: "Compendium.t1.journal.JournalEntry.j1" }],
    },
    makeEntry({ uuid: "Compendium.t1.scenes.Scene.sc1", documentType: "Scene" }),
    { snapshotId: "snap-1" },
  );
  assert.equal(sceneModel.kind, "Scene");
  assert.equal(sceneModel.img, "modules/t1/thumb.webp");
  assert.equal(sceneModel.heroImg, "modules/t1/bg.webp");
  assert.equal(sceneModel.scene?.gridSize, 100);
  assert.equal(sceneModel.scene?.counts.walls, 2);
  assert.equal(sceneModel.scene?.counts.notes, 1);

  // Generic
  const macroModel = buildColdPreviewModel(
    { _id: "m1", name: "Ping", type: "script", command: "console.log('hi');" },
    makeEntry({ uuid: "Compendium.t1.macros.Macro.m1", documentType: "Macro" }),
    { snapshotId: "snap-1" },
  );
  assert.equal(macroModel.kind, "Generic");
  assert.equal(macroModel.generic?.summaryEntries.length, 2);
});

test("sanitizeHtmlFallback and sanitizeMediaPath neutralize dangerous payloads", () => {
  const dirty = '<p><a href="javascript:alert(1)" onclick="steal()">Click</a><iframe src="https://x"></iframe></p>';
  const clean = sanitizeHtmlFallback(dirty);
  assert.ok(!clean.includes("javascript:"));
  assert.ok(!clean.includes("onclick"));
  assert.ok(!clean.includes("<iframe"));

  assert.equal(sanitizeMediaPath(" javascript:alert(1) "), null);
  assert.equal(sanitizeMediaPath("data:text/html,<script>1</script>"), null);
  assert.equal(sanitizeMediaPath(" modules/t1/art.webp "), "modules/t1/art.webp");
});

test("catalog-index searchCatalogEntries and extractCatalogFacets filter accurately and return isolated clones", () => {
  const entries = [
    makeEntry({
      uuid: "Compendium.alpha.items.Item.1",
      collection: "alpha.items",
      moduleId: "alpha",
      name: "霜火法杖",
      originalName: "Staff of Frostfire",
    }),
    makeEntry({
      uuid: "Compendium.alpha.npcs.Actor.2",
      collection: "alpha.npcs",
      moduleId: "alpha",
      documentType: "Actor",
      name: "Frost Giant",
      originalName: "Frost Giant",
    }),
    makeEntry({
      uuid: "Compendium.beta.scenes.Scene.3",
      collection: "beta.scenes",
      moduleId: "beta",
      documentType: "Scene",
      name: "Frozen Cavern",
      originalName: "Frozen Cavern",
    }),
  ];

  const facets = extractCatalogFacets(entries);
  assert.deepEqual(facets.modules, ["alpha", "beta"]);
  assert.deepEqual(facets.documentTypes, ["Actor", "Item", "Scene"]);

  const zhHit = searchCatalogEntries(entries, { text: "霜火" });
  assert.equal(zhHit.total, 1);
  assert.equal(zhHit.entries[0]?.uuid, "Compendium.alpha.items.Item.1");

  const enPaged = searchCatalogEntries(entries, { text: "frost", limit: 1, offset: 1 });
  assert.equal(enPaged.total, 2);
  assert.equal(enPaged.entries.length, 1);
  assert.equal(enPaged.entries[0]?.documentType, "Actor");

  // Mutating returned entry does not mutate original catalog array
  enPaged.entries[0].name = "Mutated";
  enPaged.entries[0].deps.push("injected");
  assert.equal(entries[1].name, "Frost Giant");
  assert.deepEqual(entries[1].deps, []);
});
