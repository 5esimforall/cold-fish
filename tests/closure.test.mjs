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

test("resolveIntraModuleClosure canonicalizes mixed 4-segment and 5-segment UUIDs and catches 4-segment self-loops", () => {
  const canonicalByShort = new Map([
    ["Compendium.erevan.items.s1", "Compendium.erevan.items.Item.s1"],
    ["Compendium.erevan.items.f1", "Compendium.erevan.items.Item.f1"],
    ["Compendium.erevan.items.cls1", "Compendium.erevan.items.Item.cls1"],
    ["Compendium.erevan.journals.j1", "Compendium.erevan.journals.JournalEntry.j1"],
  ]);
  const normalizeUuid = raw => canonicalByShort.get(raw) ?? raw;

  const graph = new Map([
    [
      "Compendium.erevan.items.Item.cls1",
      [
        "Compendium.erevan.items.f1",
        "Compendium.erevan.items.Item.s1",
      ],
    ],
    [
      "Compendium.erevan.items.Item.f1",
      [
        "Compendium.erevan.items.s1",
      ],
    ],
    ["Compendium.erevan.items.Item.s1", []],
    [
      "Compendium.erevan.journals.JournalEntry.j1",
      [
        "Compendium.erevan.journals.j1",
        "Compendium.erevan.journals.JournalEntry.j1.JournalEntryPage.p2",
      ],
    ],
  ]);

  // Mixed 4-segment and 5-segment DAG produces canonical 5-segment orderedUuids with zero duplicates or fake cycles
  const dagRes = resolveIntraModuleClosure(
    "Compendium.erevan.items.cls1",
    "erevan",
    uuid => graph.get(uuid),
    { normalizeUuid },
  );
  assert.deepEqual(dagRes.orderedUuids, [
    "Compendium.erevan.items.Item.s1",
    "Compendium.erevan.items.Item.f1",
    "Compendium.erevan.items.Item.cls1",
  ]);
  assert.deepEqual(dagRes.cycles, []);
  assert.deepEqual(dagRes.missing, []);

  // 4-segment + embedded 7-segment self-references resolve to canonical self-loops without missing errors
  const selfRes = resolveIntraModuleClosure(
    "Compendium.erevan.journals.j1",
    "erevan",
    uuid => graph.get(uuid),
    { normalizeUuid },
  );
  assert.deepEqual(selfRes.orderedUuids, ["Compendium.erevan.journals.JournalEntry.j1"]);
  assert.deepEqual(selfRes.missing, []);
  assert.deepEqual(selfRes.cycles, [
    ["Compendium.erevan.journals.JournalEntry.j1", "Compendium.erevan.journals.JournalEntry.j1"],
    ["Compendium.erevan.journals.JournalEntry.j1", "Compendium.erevan.journals.JournalEntry.j1"],
  ]);

  // Even without normalizeUuid, visitKey prevents duplicate nodes, fake missing entries, or missed 4-seg self-loops
  const rawGraph = new Map([
    [
      "Compendium.erevan.items.Item.a",
      [
        "Compendium.erevan.items.b",
        "Compendium.erevan.items.Item.b",
        "Compendium.erevan.items.a",
        "Compendium.erevan.items.miss1",
        "Compendium.erevan.items.Item.miss1",
      ],
    ],
    ["Compendium.erevan.items.b", []],
    ["Compendium.erevan.items.Item.b", []],
  ]);
  const rawRes = resolveIntraModuleClosure(
    "Compendium.erevan.items.Item.a",
    "erevan",
    uuid => rawGraph.get(uuid),
  );
  assert.deepEqual(rawRes.orderedUuids, [
    "Compendium.erevan.items.b",
    "Compendium.erevan.items.Item.a",
  ]);
  assert.equal(rawRes.missing.length, 1);
  assert.deepEqual(rawRes.cycles, [
    ["Compendium.erevan.items.Item.a", "Compendium.erevan.items.Item.a"],
  ]);
});

test("parseCompendiumUuid, resolveIntraModuleClosure, and rewriteDocumentUuids handle 6-segment legacy embedded UUIDs while keeping 5-segment ActiveEffect intact", () => {
  assert.deepEqual(
    parseCompendiumUuid("Compendium.atheron.journals.C2Clfet0ApCc8kVe.JournalEntryPage.yAUVPscgGjjmYne3"),
    {
      raw: "Compendium.atheron.journals.C2Clfet0ApCc8kVe.JournalEntryPage.yAUVPscgGjjmYne3",
      moduleId: "atheron",
      packName: "journals",
      docType: null,
      docId: "C2Clfet0ApCc8kVe",
    },
  );

  assert.deepEqual(
    parseCompendiumUuid("Compendium.milandos-guide-to-magical-marvels.actors.OJFlizokxFfeoeXD.Item.ZSAZlsJfZUHyFPSR"),
    {
      raw: "Compendium.milandos-guide-to-magical-marvels.actors.OJFlizokxFfeoeXD.Item.ZSAZlsJfZUHyFPSR",
      moduleId: "milandos-guide-to-magical-marvels",
      packName: "actors",
      docType: null,
      docId: "OJFlizokxFfeoeXD",
    },
  );

  assert.deepEqual(
    parseCompendiumUuid("Compendium.ec-zamanora-maf.dnd5e-aes-55e.ActiveEffect.pT2JrhDAEAhInzdi"),
    {
      raw: "Compendium.ec-zamanora-maf.dnd5e-aes-55e.ActiveEffect.pT2JrhDAEAhInzdi",
      moduleId: "ec-zamanora-maf",
      packName: "dnd5e-aes-55e",
      docType: "ActiveEffect",
      docId: "pT2JrhDAEAhInzdi",
    },
  );

  const byShort = new Map([
    ["Compendium.atheron.journals.C2Clfet0ApCc8kVe", "Compendium.atheron.journals.JournalEntry.C2Clfet0ApCc8kVe"],
  ]);
  const normalizeUuid = raw => {
    const parsed = parseCompendiumUuid(raw);
    if (!parsed || parsed.docType) return raw;
    return byShort.get(`Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docId}`) ?? raw;
  };
  const graph = new Map([
    [
      "Compendium.atheron.journals.JournalEntry.rootJrn",
      ["Compendium.atheron.journals.C2Clfet0ApCc8kVe.JournalEntryPage.yAUVPscgGjjmYne3"],
    ],
    ["Compendium.atheron.journals.JournalEntry.C2Clfet0ApCc8kVe", []],
  ]);

  const closure = resolveIntraModuleClosure(
    "Compendium.atheron.journals.JournalEntry.rootJrn",
    "atheron",
    uuid => graph.get(uuid),
    { normalizeUuid },
  );
  assert.deepEqual(closure.orderedUuids, [
    "Compendium.atheron.journals.JournalEntry.C2Clfet0ApCc8kVe",
    "Compendium.atheron.journals.JournalEntry.rootJrn",
  ]);
  assert.deepEqual(closure.missing, []);

  const rewritten = rewriteDocumentUuids(
    {
      pages: [
        {
          text: {
            content:
              "<p>@UUID[Compendium.atheron.journals.C2Clfet0ApCc8kVe.JournalEntryPage.yAUVPscgGjjmYne3]{Page} and @UUID[Compendium.milandos-guide-to-magical-marvels.actors.OJFlizokxFfeoeXD.Item.ZSAZlsJfZUHyFPSR]{Item}</p>",
          },
        },
      ],
    },
    {
      "Compendium.atheron.journals.JournalEntry.C2Clfet0ApCc8kVe": "JournalEntry.wJournal12345678",
      "Compendium.milandos-guide-to-magical-marvels.actors.Actor.OJFlizokxFfeoeXD": "Actor.wActor1234567890",
    },
  );
  assert.equal(
    rewritten.pages[0].text.content,
    "<p>@UUID[JournalEntry.wJournal12345678.JournalEntryPage.yAUVPscgGjjmYne3]{Page} and @UUID[Actor.wActor1234567890.Item.ZSAZlsJfZUHyFPSR]{Item}</p>",
  );
});
