import test from "node:test";
import assert from "node:assert/strict";

import {
  extractLiveCompendiumRefs,
  parseCompendiumUuid,
  resolveIntraModuleClosure,
  rewriteDocumentUuids,
} from "../module/scripts/domain/closure.mjs";

test("parseCompendiumUuid parses modern, embedded, and legacy formats and rejects malformed values", () => {
  assert.deepEqual(
    parseCompendiumUuid("Compendium.erevan.erevan-subclasses.Item.abc123"),
    {
      raw: "Compendium.erevan.erevan-subclasses.Item.abc123",
      moduleId: "erevan",
      packName: "erevan-subclasses",
      docType: "Item",
      docId: "abc123",
    },
  );

  assert.deepEqual(
    parseCompendiumUuid("Compendium.ec-zamanora-botw.ec-zamanora-botw.JournalEntry.j1.JournalEntryPage.p1"),
    {
      raw: "Compendium.ec-zamanora-botw.ec-zamanora-botw.JournalEntry.j1.JournalEntryPage.p1",
      moduleId: "ec-zamanora-botw",
      packName: "ec-zamanora-botw",
      docType: "JournalEntry",
      docId: "j1",
    },
  );

  assert.deepEqual(
    parseCompendiumUuid("Compendium.-pugilist.Pugilist-1.oldId123"),
    {
      raw: "Compendium.-pugilist.Pugilist-1.oldId123",
      moduleId: "-pugilist",
      packName: "Pugilist-1",
      docType: null,
      docId: "oldId123",
    },
  );

  assert.equal(parseCompendiumUuid("Item.worldDocId"), null);
  assert.equal(parseCompendiumUuid("Compendium.onlyTwo.parts"), null);
});

test("extractLiveCompendiumRefs collects live UUIDs while skipping provenance fields", () => {
  const doc = {
    name: "Gravebloom Druid",
    _stats: {
      compendiumSource: "Compendium.erevan.erevan-subclasses.Item.root1",
      duplicateSource: "Compendium.erevan.erevan-subclasses.Item.dup1",
    },
    flags: {
      core: { sourceId: "Compendium.erevan.erevan-subclasses.Item.root1" },
    },
    system: {
      description: {
        value: "<p>See @UUID[Compendium.erevan.erevan-spells.Item.sp1]{Rot} and @UUID[Compendium.dnd5e.spells.Item.bless]{Bless}.</p>",
      },
      advancement: [
        {
          configuration: {
            items: [{ uuid: "Compendium.erevan.erevan-subclass-features.Item.feat1" }],
          },
        },
      ],
    },
  };

  const refs = extractLiveCompendiumRefs(doc);
  assert.deepEqual(
    refs.map(r => r.uuid),
    [
      "Compendium.erevan.erevan-spells.Item.sp1",
      "Compendium.dnd5e.spells.Item.bless",
      "Compendium.erevan.erevan-subclass-features.Item.feat1",
    ],
  );
});

test("resolveIntraModuleClosure orders dependencies before dependents, isolates external refs, and handles cycles/missing", () => {
  const graph = new Map([
    [
      "Compendium.erevan.classes.Item.cls1",
      [
        "Compendium.erevan.features.Item.f1",
        "Compendium.dnd5e.spells.Item.hotSpell",
      ],
    ],
    [
      "Compendium.erevan.features.Item.f1",
      [
        "Compendium.erevan.spells.Item.s1",
        "Compendium.erevan.features.Item.missingFeat",
        "Compendium.erevan.classes.Item.cls1",
      ],
    ],
    [
      "Compendium.erevan.spells.Item.s1",
      [],
    ],
  ]);

  const res = resolveIntraModuleClosure(
    "Compendium.erevan.classes.Item.cls1",
    "erevan",
    uuid => graph.get(uuid),
  );

  assert.deepEqual(res.orderedUuids, [
    "Compendium.erevan.spells.Item.s1",
    "Compendium.erevan.features.Item.f1",
    "Compendium.erevan.classes.Item.cls1",
  ]);
  assert.deepEqual(res.missing, ["Compendium.erevan.features.Item.missingFeat"]);
  assert.deepEqual(res.externalUuids, ["Compendium.dnd5e.spells.Item.hotSpell"]);
  assert.deepEqual(res.cycles, [
    [
      "Compendium.erevan.classes.Item.cls1",
      "Compendium.erevan.features.Item.f1",
      "Compendium.erevan.classes.Item.cls1",
    ],
  ]);
});

test("rewriteDocumentUuids rewrites live links and embedded pages while keeping provenance untouched", () => {
  const original = {
    _stats: {
      compendiumSource: "Compendium.erevan.erevan-subclasses.Item.cls1",
      duplicateSource: "Compendium.erevan.erevan-subclasses.Item.cls1",
    },
    flags: {
      core: { sourceId: "Compendium.erevan.erevan-subclasses.Item.cls1" },
      "cold-fish": { sourceUuid: "Compendium.erevan.erevan-subclasses.Item.cls1" },
    },
    system: {
      description: {
        value: "<p>Grants @UUID[Compendium.erevan.erevan-spells.Item.sp1]{Spell} and @UUID[Compendium.erevan.erevan-journals.JournalEntry.j1.JournalEntryPage.p1]{Lore} plus @UUID[Compendium.dnd5e.spells.Item.hot]{Hot}.</p>",
      },
      advancement: [
        {
          configuration: {
            items: [{ uuid: "Compendium.erevan.erevan-subclass-features.Item.f1" }],
          },
        },
      ],
    },
  };

  const rewritten = rewriteDocumentUuids(original, {
    "Compendium.erevan.erevan-spells.Item.sp1": "Item.worldSpell01",
    "Compendium.erevan.erevan-subclass-features.Item.f1": "Item.worldFeat01",
    "Compendium.erevan.erevan-journals.JournalEntry.j1": "JournalEntry.worldJournal01",
  });

  // Provenance preserved verbatim
  assert.equal(rewritten._stats.compendiumSource, "Compendium.erevan.erevan-subclasses.Item.cls1");
  assert.equal(rewritten._stats.duplicateSource, "Compendium.erevan.erevan-subclasses.Item.cls1");
  assert.equal(rewritten.flags.core.sourceId, "Compendium.erevan.erevan-subclasses.Item.cls1");
  assert.equal(rewritten.flags["cold-fish"].sourceUuid, "Compendium.erevan.erevan-subclasses.Item.cls1");

  // Live links rewritten, external hot link preserved
  assert.equal(
    rewritten.system.description.value,
    "<p>Grants @UUID[Item.worldSpell01]{Spell} and @UUID[JournalEntry.worldJournal01.JournalEntryPage.p1]{Lore} plus @UUID[Compendium.dnd5e.spells.Item.hot]{Hot}.</p>",
  );
  assert.equal(rewritten.system.advancement[0].configuration.items[0].uuid, "Item.worldFeat01");

  // Original input not mutated
  assert.equal(
    original.system.advancement[0].configuration.items[0].uuid,
    "Compendium.erevan.erevan-subclass-features.Item.f1",
  );
});
