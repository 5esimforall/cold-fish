import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildCanonicalUuidMap,
  buildCycleBackpatch,
  prepareThawDocumentData,
  rewriteSpecialDocumentLinks,
} from "../module/scripts/domain/thaw-prepare.mjs";
import { createColdThawer } from "../module/scripts/runtime/thawer.mjs";
import { createVaultClient } from "../module/scripts/runtime/vault-loader.mjs";
import { activateVaultSnapshot, buildVaultSnapshot } from "../tools/lib/vault-store.mjs";

function encodeVarint(n) {
  const bytes = [];
  let v = n;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function writeWalEntries(ops) {
  const header = Buffer.alloc(12);
  header.writeBigUInt64LE(1n, 0);
  header.writeUInt32LE(ops.length, 8);
  const parts = [header];
  for (const op of ops) {
    parts.push(Buffer.from([1]));
    const k = Buffer.from(op.key, "utf8");
    const v = Buffer.from(JSON.stringify(op.value), "utf8");
    parts.push(encodeVarint(k.length), k, encodeVarint(v.length), v);
  }
  const payload = Buffer.concat(parts);
  const recHeader = Buffer.alloc(7);
  recHeader.writeUInt32LE(0, 0);
  recHeader.writeUInt16LE(payload.length, 4);
  recHeader.writeUInt8(1, 6);
  return Buffer.concat([recHeader, payload]);
}

function createDiskFetch(dataRoot) {
  return async url => {
    const cleaned = String(url).replace(/^\/+/, "");
    const diskPath = join(dataRoot, cleaned);
    try {
      const body = await readFile(diskPath, "utf8");
      return {
        ok: true,
        status: 200,
        async text() {
          return body;
        },
        async json() {
          return JSON.parse(body);
        },
      };
    } catch {
      return {
        ok: false,
        status: 404,
        async text() {
          return "Not Found";
        },
        async json() {
          throw new Error("404");
        },
      };
    }
  };
}

function createFakeWorldEnv({ initialCollections = {}, failOnCreateCall = null, canCreate = true, isGM = true } = {}) {
  let seq = 1;
  const collections = new Map();
  const createCalls = [];
  const updateCalls = [];
  const deleteCalls = [];

  for (const [docType, docs] of Object.entries(initialCollections)) {
    collections.set(docType, [...docs]);
  }

  function ensureList(docType) {
    let list = collections.get(docType);
    if (!list) {
      list = [];
      collections.set(docType, list);
    }
    return list;
  }

  function getWorldCollection(docType) {
    return {
      contents: ensureList(docType),
      values() {
        return ensureList(docType).values();
      },
    };
  }

  function getDocumentClass(docType) {
    return {
      documentName: docType,
      canUserCreate: () => canCreate,
      async createDocuments(payloads, context = {}) {
        const callIndex = createCalls.length + 1;
        createCalls.push({ docType, payloads, context });
        if (failOnCreateCall !== null && callIndex === failOnCreateCall) {
          throw new Error(`Simulated create failure at call ${callIndex}`);
        }
        const list = ensureList(docType);
        const created = [];
        for (const payload of payloads) {
          const id = `w_${docType.toLowerCase()}_${seq++}`;
          const worldUuid = `${docType}.${id}`;
          const clonedData = structuredClone(payload);
          const doc = {
            ...clonedData,
            id,
            _id: id,
            uuid: worldUuid,
            sheet: { renderedCount: 0, render() { this.renderedCount += 1; } },
            async update(patch) {
              updateCalls.push({ docType, worldUuid, patch: structuredClone(patch) });
              Object.assign(doc, structuredClone(patch));
              return doc;
            },
            async delete() {
              deleteCalls.push({ docType, worldUuid });
              const idx = list.indexOf(doc);
              if (idx >= 0) list.splice(idx, 1);
            },
          };
          list.push(doc);
          created.push(doc);
        }
        return created;
      },
    };
  }

  return {
    getWorldCollection,
    getDocumentClass,
    getUser: () => ({ id: "u1", isGM }),
    collections,
    createCalls,
    updateCalls,
    deleteCalls,
  };
}

async function createThawFixtureVault() {
  const rootDir = await mkdtemp(join(tmpdir(), "coldfish-thaw-"));
  const dataRoot = join(rootDir, "Data");
  const storeDir = join(dataRoot, "cold-fish");
  const worldDir = join(dataRoot, "worlds", "testworld");

  await mkdir(join(worldDir, "data", "settings"), { recursive: true });
  await mkdir(join(dataRoot, "systems", "dnd5e"), { recursive: true });
  await writeFile(join(dataRoot, "systems", "dnd5e", "system.json"), JSON.stringify({ id: "dnd5e", packs: [] }));
  await writeFile(join(worldDir, "world.json"), JSON.stringify({ id: "testworld", packs: [] }));
  await writeFile(
    join(worldDir, "data", "settings", "000001.log"),
    writeWalEntries([
      {
        key: "!settings!cfg1",
        value: {
          key: "core.moduleConfiguration",
          value: JSON.stringify({ "t2-cold": true }),
        },
      },
    ]),
  );

  const modDir = join(dataRoot, "modules", "t2-cold");
  for (const sub of ["items", "actors", "tables", "journals", "adventures"]) {
    await mkdir(join(modDir, "packs", sub), { recursive: true });
  }
  await writeFile(
    join(modDir, "module.json"),
    JSON.stringify({
      id: "t2-cold",
      title: "Tier 2 Cold Pack",
      version: "1.2.0",
      esmodules: ["welcome.mjs"],
      packs: [
        { name: "items", label: "Items", type: "Item", path: "packs/items" },
        { name: "actors", label: "Actors", type: "Actor", path: "packs/actors" },
        { name: "tables", label: "Tables", type: "RollTable", path: "packs/tables" },
        { name: "journals", label: "Journals", type: "JournalEntry", path: "packs/journals" },
        { name: "adventures", label: "Adventures", type: "Adventure", path: "packs/adventures" },
      ],
    }),
  );
  await writeFile(join(modDir, "welcome.mjs"), 'Hooks.once("ready", () => console.log("hi"));');

  // Items:
  // - standalone item itStandalone
  // - 3-level closure: sub1 -> feat1 -> spell1 + external hot ref dnd5e
  // - cyclic pair: cycA <-> cycB
  // - missing ref item: broken1 -> missingItem
  await writeFile(
    join(modDir, "packs", "items", "000001.log"),
    writeWalEntries([
      {
        key: "!items!solo1",
        value: {
          _id: "solo1",
          name: "月光药水",
          type: "consumable",
          flags: { babele: { translated: true, originalName: "Moon Potion" } },
          effects: [{ _id: "efSolo", name: "Glow", disabled: false }],
          system: { identifier: "moon-potion", description: { value: "<p>Glows softly.</p>" } },
        },
      },
      {
        key: "!items!spell1",
        value: {
          _id: "spell1",
          name: "Cold Bolt",
          type: "spell",
          system: { level: 1, school: "evo", description: { value: "<p>Frosty bolt.</p>" } },
        },
      },
      {
        key: "!items!feat1",
        value: {
          _id: "feat1",
          name: "Frost Conduit",
          type: "feat",
          system: {
            description: {
              value:
                "<p>Grants @UUID[Compendium.t2-cold.items.Item.spell1]{Cold Bolt} and @UUID[Compendium.dnd5e.spells.Item.shield]{Shield}.</p>",
            },
          },
        },
      },
      {
        key: "!items!sub1",
        value: {
          _id: "sub1",
          name: "Circle of Cold",
          type: "subclass",
          _stats: { compendiumSource: "Compendium.t2-cold.items.Item.sub1" },
          system: {
            advancement: [
              {
                _id: "adv1",
                type: "ItemGrant",
                configuration: { items: [{ uuid: "Compendium.t2-cold.items.Item.feat1" }] },
              },
            ],
          },
        },
      },
      {
        key: "!items!cycA",
        value: {
          _id: "cycA",
          name: "Cycle Alpha",
          type: "feat",
          system: { description: { value: "<p>Pairs with @UUID[Compendium.t2-cold.items.Item.cycB]{Beta}</p>" } },
        },
      },
      {
        key: "!items!cycB",
        value: {
          _id: "cycB",
          name: "Cycle Beta",
          type: "feat",
          system: { description: { value: "<p>Pairs back with @UUID[Compendium.t2-cold.items.Item.cycA]{Alpha}</p>" } },
        },
      },
      {
        key: "!items!broken1",
        value: {
          _id: "broken1",
          name: "Broken Link Item",
          type: "feat",
          system: { description: { value: "<p>Missing @UUID[Compendium.t2-cold.items.Item.nope]{Nope}</p>" } },
        },
      },
    ]),
  );

  // Actors: act1 (standalone)
  await writeFile(
    join(modDir, "packs", "actors", "000001.log"),
    writeWalEntries([
      {
        key: "!actors!act1",
        value: {
          _id: "act1",
          name: "Frost Wolf",
          type: "npc",
          system: { details: { cr: 1 } },
        },
      },
      {
        key: "!actors.items!act1.wpn1",
        value: { _id: "wpn1", name: "Bite", type: "weapon", system: {} },
      },
    ]),
  );

  // RollTable pointing to act1
  await writeFile(
    join(modDir, "packs", "tables", "000001.log"),
    writeWalEntries([
      {
        key: "!tables!tbl1",
        value: { _id: "tbl1", name: "Winter Encounters", formula: "1d1" },
      },
      {
        key: "!tables.results!tbl1.res1",
        value: {
          _id: "res1",
          range: [1, 1],
          type: "pack",
          name: "Frost Wolf",
          documentUuid: "Compendium.t2-cold.actors.Actor.act1",
          documentCollection: "t2-cold.actors",
          documentId: "act1",
        },
      },
    ]),
  );

  // JournalEntry with Tier 2 custom sheetClass
  await writeFile(
    join(modDir, "packs", "journals", "000001.log"),
    writeWalEntries([
      {
        key: "!journal!jrn1",
        value: {
          _id: "jrn1",
          name: "Tier 2 Journal",
          flags: { core: { sheetClass: "t2-cold.CustomJournalSheet" } },
        },
      },
      {
        key: "!journal.pages!jrn1.pg1",
        value: {
          _id: "pg1",
          name: "Page One",
          type: "text",
          sort: 10,
          flags: { core: { sheetClass: "core.JournalTextPageSheet" } },
          text: { content: "<p>See @UUID[Compendium.t2-cold.items.Item.solo1]{Potion}</p>" },
        },
      },
    ]),
  );

  // Unsupported Adventure type
  await writeFile(
    join(modDir, "packs", "adventures", "000001.log"),
    writeWalEntries([
      {
        key: "!adventures!adv1",
        value: { _id: "adv1", name: "Huge Adventure" },
      },
    ]),
  );

  const manifest = await buildVaultSnapshot({
    storeDir,
    snapshotId: "snap-thaw",
    dataRoot,
    worldId: "testworld",
    tiers: ["tier2"],
    builtAt: "2026-11-29T10:00:00.000Z",
  });
  await activateVaultSnapshot(storeDir, "snap-thaw");

  return { rootDir, dataRoot, manifest };
}

test("thaw-prepare strips transient fields, cleans third-party sheetClass, stamps traceability, rewrites RollTable & Scene links, and diffs cycle patches", () => {
  const uuidMap = buildCanonicalUuidMap([
    { sourceUuid: "Compendium.t2-cold.actors.Actor.act1", worldUuid: "Actor.wAct1" },
    { sourceUuid: "Compendium.t2-cold.journals.JournalEntry.jrn1", worldUuid: "JournalEntry.wJrn1" },
  ]);
  const shortIdMap = new Map([["jrn1", "wJrn1"]]);

  const rawJournal = {
    _id: "jrn1",
    name: "Lore Book",
    folder: "oldCompendiumFolder",
    sort: 4000,
    ownership: { default: 3 },
    flags: {
      core: { sheetClass: "t2-cold.CustomSheet" },
      babele: { translated: true, originalName: "Original Lore" },
    },
    pages: [
      {
        _id: "pg1",
        name: "Page 1",
        flags: { core: { sheetClass: "t2-cold.CustomPage" } },
        text: { content: "<p>Link @UUID[Compendium.t2-cold.actors.Actor.act1]{Wolf}</p>" },
      },
      {
        _id: "pg2",
        name: "Page 2",
        flags: { core: { sheetClass: "dnd5e.JournalSheet5e" } },
        text: { content: "<p>Hot @UUID[Compendium.dnd5e.spells.Item.wish]{Wish}</p>" },
      },
    ],
  };

  const entry = {
    uuid: "Compendium.t2-cold.journals.JournalEntry.jrn1",
    collection: "t2-cold.journals",
    moduleId: "t2-cold",
    packName: "journals",
    documentType: "JournalEntry",
    id: "jrn1",
    name: "Lore Book",
    originalName: null,
    img: null,
    shardPath: "shards/t2-cold.journals/00.json",
    deps: [],
  };

  const prepared = prepareThawDocumentData(rawJournal, entry, {
    snapshotId: "snap-1",
    contentHash: "abc123",
    rootSourceUuid: entry.uuid,
    role: "root",
    folderId: "worldFolder1",
    thawedAt: "2026-11-29T10:00:00.000Z",
    uuidMap,
    shortIdMap,
  });

  assert.equal(prepared.data._id, undefined);
  assert.equal(prepared.data.sort, undefined);
  assert.equal(prepared.data.ownership, undefined);
  assert.equal(prepared.data.folder, "worldFolder1");
  assert.equal(prepared.data.pages[0]._id, "pg1");
  assert.equal(prepared.data.flags.core.sheetClass, undefined);
  assert.equal(prepared.data.flags.babele.originalName, "Original Lore");
  assert.equal(prepared.data.pages[0].flags.core.sheetClass, undefined);
  assert.equal(prepared.data.pages[1].flags.core.sheetClass, "dnd5e.JournalSheet5e");
  assert.equal(prepared.warnings.length, 2);
  assert.equal(prepared.data._stats.compendiumSource, entry.uuid);
  assert.deepEqual(prepared.data.flags["cold-fish"], {
    schemaVersion: 1,
    sourceUuid: entry.uuid,
    sourceModuleId: "t2-cold",
    sourceCollection: "t2-cold.journals",
    snapshotId: "snap-1",
    contentHash: "abc123",
    thawedAt: "2026-11-29T10:00:00.000Z",
    role: "root",
    rootSourceUuid: entry.uuid,
  });
  assert.equal(prepared.data.pages[0].text.content, "<p>Link @UUID[Actor.wAct1]{Wolf}</p>");
  assert.equal(prepared.data.pages[1].text.content, "<p>Hot @UUID[Compendium.dnd5e.spells.Item.wish]{Wish}</p>");

  // Scene active/navigation forced false & note entryId rewritten
  const scenePrepared = prepareThawDocumentData(
    {
      _id: "sc1",
      name: "Snow Pass",
      active: true,
      navigation: true,
      notes: [{ _id: "n1", entryId: "jrn1", pageId: "pg1" }],
    },
    { ...entry, uuid: "Compendium.t2-cold.scenes.Scene.sc1", documentType: "Scene", id: "sc1", name: "Snow Pass" },
    { snapshotId: "snap-1", rootSourceUuid: entry.uuid, role: "root", uuidMap, shortIdMap },
  );
  assert.equal(scenePrepared.data.active, false);
  assert.equal(scenePrepared.data.navigation, false);
  assert.equal(scenePrepared.data.notes[0].entryId, "wJrn1");

  // RollTable V12/V13 link rewrite
  const rtRes = rewriteSpecialDocumentLinks(
    {
      results: [
        { _id: "r1", type: "pack", documentCollection: "t2-cold.actors", documentId: "act1" },
      ],
    },
    "RollTable",
    uuidMap,
    shortIdMap,
  );
  assert.equal(rtRes.changed, true);
  assert.equal(rtRes.data.results[0].type, "document");
  assert.equal(rtRes.data.results[0].documentUuid, "Actor.wAct1");
  assert.equal(rtRes.data.results[0].documentCollection, "Actor");
  assert.equal(rtRes.data.results[0].documentId, "wAct1");

  // Cycle backpatch diff
  const noDiff = buildCycleBackpatch(rawJournal, entry, "JournalEntry", uuidMap, uuidMap, shortIdMap);
  assert.equal(noDiff, null);
  const fullMap = buildCanonicalUuidMap([
    { sourceUuid: "Compendium.t2-cold.actors.Actor.act1", worldUuid: "Actor.wAct1" },
    { sourceUuid: "Compendium.t2-cold.actors.Actor.act2", worldUuid: "Actor.wAct2" },
  ]);
  const cyclicItem = {
    _id: "a",
    name: "Item A",
    flags: { core: { sheetClass: "t2-cold.Removed" } },
    system: { description: { value: "<p>@UUID[Compendium.t2-cold.actors.Actor.act2]{Second}</p>" } },
  };
  const patch = buildCycleBackpatch(
    cyclicItem,
    { ...entry, uuid: "Compendium.t2-cold.items.Item.a", documentType: "Item", id: "a", name: "Item A" },
    "Item",
    uuidMap,
    fullMap,
  );
  assert.ok(patch);
  assert.equal(patch.system.description.value, "<p>@UUID[Actor.wAct2]{Second}</p>");
  assert.equal(patch.flags, undefined);
});

test("createColdThawer handles standalone, multi-level closures, cycles, RollTables, reuse modes, guardrails, and rollback", async () => {
  const { rootDir, dataRoot } = await createThawFixtureVault();
  const client = createVaultClient({ fetchImpl: createDiskFetch(dataRoot) });

  try {
    // 1. Multi-level closure: sub1 -> feat1 -> spell1 + preserved dnd5e hot link
    {
      const env = createFakeWorldEnv();
      const thawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-thaw" }),
        ...env,
      });

      const res = await thawer.thawEntry("Compendium.t2-cold.items.Item.sub1", { openSheet: true });
      assert.equal(res.createdCount, 3);
      assert.equal(res.reusedCount, 0);
      assert.deepEqual(
        res.documents.map(d => d.sourceUuid),
        [
          "Compendium.t2-cold.items.Item.spell1",
          "Compendium.t2-cold.items.Item.feat1",
          "Compendium.t2-cold.items.Item.sub1",
        ],
      );
      assert.equal(env.createCalls[0].context.keepEmbeddedIds, true);
      assert.equal(res.rootDocument.sheet.renderedCount, 1);

      const createdFeat = env.collections.get("Item").find(d => d.name === "Frost Conduit");
      const createdSpell = env.collections.get("Item").find(d => d.name === "Cold Bolt");
      const createdSub = env.collections.get("Item").find(d => d.name === "Circle of Cold");
      assert.ok(createdFeat.system.description.value.includes(`@UUID[${createdSpell.uuid}]{Cold Bolt}`));
      assert.ok(createdFeat.system.description.value.includes("@UUID[Compendium.dnd5e.spells.Item.shield]{Shield}"));
      assert.equal(createdSub.system.advancement[0].configuration.items[0].uuid, createdFeat.uuid);
      assert.equal(createdSub.flags["cold-fish"].role, "root");
      assert.equal(createdFeat.flags["cold-fish"].role, "dependency");
      assert.equal(createdSub._stats.compendiumSource, "Compendium.t2-cold.items.Item.sub1");

      // Idempotent second thaw with reuseExisting: "all" (default)
      const second = await thawer.thawEntry("Compendium.t2-cold.items.Item.sub1");
      assert.equal(second.createdCount, 0);
      assert.equal(second.reusedCount, 3);
      assert.equal(second.rootWorldUuid, createdSub.uuid);

      // reuseExisting: "deps" reuses spell1 + feat1, creates new root sub1
      const depReuse = await thawer.thawEntry("Compendium.t2-cold.items.Item.sub1", { reuseExisting: "deps" });
      assert.equal(depReuse.createdCount, 1);
      assert.equal(depReuse.reusedCount, 2);

      // reuseExisting: "none" creates all 3 fresh
      const freshAll = await thawer.thawEntry("Compendium.t2-cold.items.Item.sub1", { reuseExisting: "none" });
      assert.equal(freshAll.createdCount, 3);
      assert.equal(freshAll.reusedCount, 0);
    }

    // 2. Pre-existing _stats.compendiumSource matching + Journal Tier 2 sheetClass strip + Standalone Actor
    {
      const existingSolo = {
        id: "preSolo",
        uuid: "Item.preSolo",
        name: "Pre-existing Potion",
        _stats: { compendiumSource: "Compendium.t2-cold.items.Item.solo1" },
      };
      const env = createFakeWorldEnv({ initialCollections: { Item: [existingSolo] } });
      const thawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-thaw" }),
        ...env,
      });

      const jrnRes = await thawer.thawEntry("Compendium.t2-cold.journals.JournalEntry.jrn1");
      assert.equal(jrnRes.reusedCount, 1);
      assert.equal(jrnRes.createdCount, 1);
      assert.ok(jrnRes.warnings.some(w => w.includes("t2-cold.CustomJournalSheet")));
      const createdJrn = env.collections.get("JournalEntry")[0];
      assert.equal(createdJrn.flags.core.sheetClass, undefined);
      assert.equal(createdJrn.pages[0]._id, "pg1");
      assert.equal(createdJrn.pages[0].text.content, "<p>See @UUID[Item.preSolo]{Potion}</p>");

      const actRes = await thawer.thawEntry("Compendium.t2-cold.actors.Actor.act1");
      assert.equal(actRes.createdCount, 1);
      assert.equal(actRes.rootDocument.items[0]._id, "wpn1");
    }

    // 3. Cyclic references (cycA <-> cycB) resolved in Phase 2 back-patch + RollTable -> Actor
    {
      const env = createFakeWorldEnv();
      const thawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-thaw" }),
        ...env,
      });

      const cycRes = await thawer.thawEntry("Compendium.t2-cold.items.Item.cycA");
      assert.equal(cycRes.createdCount, 2);
      assert.equal(cycRes.cyclePatchedCount, 1);
      const docA = env.collections.get("Item").find(d => d.name === "Cycle Alpha");
      const docB = env.collections.get("Item").find(d => d.name === "Cycle Beta");
      assert.ok(docA.system.description.value.includes(`@UUID[${docB.uuid}]{Beta}`));
      assert.ok(docB.system.description.value.includes(`@UUID[${docA.uuid}]{Alpha}`));

      const rtRes = await thawer.thawEntry("Compendium.t2-cold.tables.RollTable.tbl1");
      assert.equal(rtRes.createdCount, 2);
      const createdTbl = env.collections.get("RollTable")[0];
      const createdActor = env.collections.get("Actor")[0];
      assert.equal(createdTbl.results[0]._id, "res1");
      assert.equal(createdTbl.results[0].type, "document");
      assert.equal(createdTbl.results[0].documentUuid, createdActor.uuid);
      assert.equal(createdTbl.results[0].documentCollection, "Actor");
      assert.equal(createdTbl.results[0].documentId, createdActor.id);
    }

    // 4. Missing dependency refusal vs explicit allowMissingDeps + Unsupported Adventure + Permission denied
    {
      const env = createFakeWorldEnv();
      const thawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-thaw" }),
        ...env,
      });

      await assert.rejects(
        () => thawer.thawEntry("Compendium.t2-cold.items.Item.broken1"),
        /missing intra-module dependencies/,
      );
      assert.equal(env.createCalls.length, 0);

      const degraded = await thawer.thawEntry("Compendium.t2-cold.items.Item.broken1", {
        allowMissingDeps: true,
      });
      assert.equal(degraded.createdCount, 1);
      assert.equal(degraded.missing.length, 1);
      assert.equal(degraded.warnings.length, 1);

      await assert.rejects(
        () => thawer.thawEntry("Compendium.t2-cold.adventures.Adventure.adv1"),
        /unsupported document type/,
      );
    }

    {
      const noPermEnv = createFakeWorldEnv({ canCreate: false, isGM: false });
      const noPermThawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-thaw" }),
        ...noPermEnv,
      });
      await assert.rejects(
        () => noPermThawer.thawEntry("Compendium.t2-cold.items.Item.solo1"),
        /PermissionDenied/,
      );
      assert.equal(noPermEnv.createCalls.length, 0);
    }

    // 5. Rollback when a mid-closure createDocuments throws
    {
      const failEnv = createFakeWorldEnv({ failOnCreateCall: 3 });
      const failThawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-thaw" }),
        ...failEnv,
      });
      await assert.rejects(
        () => failThawer.thawEntry("Compendium.t2-cold.items.Item.sub1"),
        /Simulated create failure/,
      );
      assert.equal(failEnv.deleteCalls.length, 2);
      assert.equal(failEnv.collections.get("Item").length, 0);
    }
  } finally {
    client.dispose();
    await rm(rootDir, { recursive: true, force: true });
  }
});
