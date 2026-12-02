import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyBabeleTranslation,
  loadBabeleTranslations,
  slugifyEnglishIdentifier,
} from "../module/tools/lib/babele-merge.mjs";

test("slugifyEnglishIdentifier preserves clean English slugs", () => {
  assert.equal(slugifyEnglishIdentifier("Sagittarian Vestments (Plate)"), "sagittarian-vestments-plate");
  assert.equal(slugifyEnglishIdentifier("Émigré Manuscript"), "emigre-manuscript");
});

test("applyBabeleTranslation backfills empty Item identifier before translating name and preserves mechanics", () => {
  const rawItem = {
    _id: "item01",
    name: "Sunfire Blade",
    type: "weapon",
    system: {
      identifier: "",
      damage: { parts: [["2d6", "fire"]] },
      description: { value: "<p>English desc</p>" },
      activities: {
        act1: { _id: "act1", type: "attack", name: "Flame Slash", description: { chatFlavor: "Burns" } },
      },
      advancement: [{ _id: "adv1", title: "Level 3", hint: "Pick one" }],
    },
    effects: [{ _id: "eff1", name: "Burning", description: "Take fire damage" }],
  };

  const packTrans = {
    label: "火器与神兵",
    entries: {
      "Sunfire Blade": {
        name: "阳炎之刃",
        description: "<p>中文说明</p>",
        activities: {
          "Flame Slash": { name: "烈焰斩", chatFlavor: "灼烧目标" },
        },
        advancement: {
          "Level 3": { title: "3级", hint: "择一获得" },
        },
        effects: {
          Burning: { name: "燃烧", description: "承受火焰伤害" },
        },
      },
    },
  };

  const res = applyBabeleTranslation(rawItem, packTrans, { documentType: "Item" });
  assert.equal(res.translated, true);
  assert.equal(res.originalName, "Sunfire Blade");
  assert.equal(res.document.name, "阳炎之刃");
  assert.equal(res.document.system.identifier, "sunfire-blade");
  assert.deepEqual(res.document.system.damage, { parts: [["2d6", "fire"]] });
  assert.equal(res.document.system.description.value, "<p>中文说明</p>");
  assert.equal(res.document.system.activities.act1.name, "烈焰斩");
  assert.equal(res.document.system.activities.act1.description.chatFlavor, "灼烧目标");
  assert.equal(res.document.system.advancement[0].title, "3级");
  assert.equal(res.document.effects[0].name, "燃烧");
  assert.deepEqual(res.document.flags.babele, {
    translated: true,
    hasTranslation: true,
    originalName: "Sunfire Blade",
  });
  // Input must remain unmutated
  assert.equal(rawItem.name, "Sunfire Blade");
  assert.equal(rawItem.system.identifier, "");
});

test("applyBabeleTranslation handles Actor items, JournalEntry pages, RollTable range keys, and untranslated entries", () => {
  const actorRes = applyBabeleTranslation(
    {
      _id: "a1",
      name: "Ash Goblin",
      system: { details: { biography: { value: "EN bio" } } },
      items: [{ _id: "i1", name: "Cinder Dart", system: { identifier: "", description: { value: "EN" } } }],
    },
    {
      entries: {
        "Ash Goblin": {
          name: "灰烬地精",
          description: "中文传记",
          items: { "Cinder Dart": { name: "余烬飞镖", description: "中文飞镖" } },
        },
      },
    },
    { documentType: "Actor" },
  );
  assert.equal(actorRes.document.name, "灰烬地精");
  assert.equal(actorRes.document.system.details.biography.value, "中文传记");
  assert.equal(actorRes.document.items[0].name, "余烬飞镖");
  assert.equal(actorRes.document.items[0].system.identifier, "cinder-dart");

  const tableRes = applyBabeleTranslation(
    {
      _id: "t1",
      name: "Loot Table",
      results: [{ _id: "r1", range: [1, 2], description: "EN row" }],
    },
    {
      entries: {
        "Loot Table": {
          name: "战利品表",
          results: { "1-2": { description: "中文行" } },
        },
      },
    },
    { documentType: "RollTable" },
  );
  assert.equal(tableRes.document.name, "战利品表");
  assert.equal(tableRes.document.results[0].description, "中文行");

  const missRes = applyBabeleTranslation({ _id: "x", name: "Unknown" }, null, { documentType: "Item" });
  assert.equal(missRes.translated, false);
  assert.equal(missRes.originalName, "Unknown");
});

test("loadBabeleTranslations merges directories in precedence order and ignores missing dirs", async () => {
  const dirA = await mkdtemp(join(tmpdir(), "coldfish-tr-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "coldfish-tr-b-"));
  try {
    await writeFile(
      join(dirA, "mod.pack.json"),
      JSON.stringify({
        label: "Old Label",
        entries: { Alpha: { name: "甲-旧" }, Beta: { name: "乙" } },
      }),
    );
    await writeFile(
      join(dirB, "mod.pack.json"),
      `\uFEFF${JSON.stringify({
        label: "New Label",
        entries: { Alpha: { name: "甲-新" } },
      })}`,
    );

    const loaded = await loadBabeleTranslations([dirA, join(dirA, "nonexistent"), dirB]);
    const pack = loaded.get("mod.pack");
    assert.ok(pack);
    assert.equal(pack.label, "New Label");
    assert.equal(pack.entries.Alpha.name, "甲-新");
    assert.equal(pack.entries.Beta.name, "乙");
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("applyBabeleTranslation handles V13 RollTable string/object results, document vs text results, and legacy text", () => {
  const tableDoc = {
    _id: "rt1",
    name: "Mixed Table",
    results: [
      { _id: "rTextV13", type: "text", range: [1, 2], description: "Find copper" },
      { _id: "rTextV12", type: 0, range: [3, 4], text: "Find silver" },
      { _id: "rDocV13", type: "document", range: [5, 6], name: "Longsword", documentUuid: "Compendium.m.i.Item.1" },
      { _id: "rPack", type: "pack", range: [7, 8], name: "Shield", documentCollection: "m.i", documentId: "2" },
    ],
  };

  const res = applyBabeleTranslation(
    tableDoc,
    {
      entries: {
        "Mixed Table": {
          name: "混合表",
          results: {
            "1-2": "找到铜币",
            "3-4": { text: "找到银币" },
            "5-6": "长剑",
            Shield: { text: "盾牌", description: "坚固盾牌" },
          },
        },
      },
    },
    { documentType: "RollTable" },
  );

  assert.equal(res.translated, true);
  assert.equal(res.document.name, "混合表");

  // Text V13: string translation goes to description, text is untouched
  assert.equal(res.document.results[0].description, "找到铜币");
  assert.equal(res.document.results[0].text, undefined);

  // Text V12 (had text without description): match.text writes description AND updates text
  assert.equal(res.document.results[1].description, "找到银币");
  assert.equal(res.document.results[1].text, "找到银币");

  // Document V13: string translation writes name
  assert.equal(res.document.results[2].name, "长剑");
  assert.equal(res.document.results[2].description, undefined);

  // Pack document result: match.text writes name, match.description writes description
  assert.equal(res.document.results[3].name, "盾牌");
  assert.equal(res.document.results[3].description, "坚固盾牌");
});

test("applyBabeleTranslation handles Actor tokenName and prototypeToken.name sync", () => {
  // Explicit tokenName
  const explicitToken = applyBabeleTranslation(
    { _id: "a1", name: "Goblin", prototypeToken: { name: "Goblin" } },
    { entries: { Goblin: { name: "地精", tokenName: "地精指示物" } } },
    { documentType: "Actor" },
  );
  assert.equal(explicitToken.translated, true);
  assert.equal(explicitToken.document.name, "地精");
  assert.equal(explicitToken.document.prototypeToken.name, "地精指示物");

  // Sync prototypeToken.name when matching originalName or empty
  const syncedMatch = applyBabeleTranslation(
    { _id: "a2", name: "Goblin", prototypeToken: { name: "Goblin" } },
    { entries: { Goblin: { name: "地精" } } },
    { documentType: "Actor" },
  );
  assert.equal(syncedMatch.document.prototypeToken.name, "地精");

  const syncedEmpty = applyBabeleTranslation(
    { _id: "a3", name: "Goblin", prototypeToken: { name: "" } },
    { entries: { Goblin: { name: "地精" } } },
    { documentType: "Actor" },
  );
  assert.equal(syncedEmpty.document.prototypeToken.name, "地精");

  // Preserve customized token name when different from originalName
  const customKept = applyBabeleTranslation(
    { _id: "a4", name: "Goblin", prototypeToken: { name: "Goblin Boss" } },
    { entries: { Goblin: { name: "地精" } } },
    { documentType: "Actor" },
  );
  assert.equal(customKept.document.prototypeToken.name, "Goblin Boss");
});

test("applyBabeleTranslation does not mark empty {} placeholders as translated across document types", () => {
  const cases = [
    {
      docType: "Item",
      doc: { _id: "i1", name: "Dagger", system: { identifier: "" } },
      entry: {},
    },
    {
      docType: "Actor",
      doc: { _id: "a1", name: "Wolf", prototypeToken: { name: "Wolf" }, items: [{ _id: "it1", name: "Bite" }] },
      entry: { items: { Bite: {} } },
    },
    {
      docType: "JournalEntry",
      doc: { _id: "j1", name: "Lore", pages: [{ _id: "p1", name: "Intro", text: { content: "EN" } }] },
      entry: { pages: { Intro: {} } },
    },
    {
      docType: "RollTable",
      doc: { _id: "t1", name: "Table", results: [{ _id: "r1", range: [1, 2], description: "Row" }] },
      entry: { results: { "1-2": {} } },
    },
    {
      docType: "Scene",
      doc: { _id: "s1", name: "Tavern" },
      entry: { name: "Tavern" },
    },
  ];

  for (const c of cases) {
    const res = applyBabeleTranslation(
      c.doc,
      { entries: { [c.doc.name]: c.entry } },
      { documentType: c.docType },
    );
    assert.equal(res.translated, false, `Expected ${c.docType} placeholder not to count as translated`);
    assert.equal(res.document.flags?.babele?.translated, undefined);
    if (c.docType === "Item") {
      assert.equal(res.document.system.identifier, "");
    }
  }
});
