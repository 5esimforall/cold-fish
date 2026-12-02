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
import { activateVaultSnapshot, buildVaultSnapshot } from "../module/tools/lib/vault-store.mjs";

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

const EMBEDDED_FIELD_BY_NAME = {
  JournalEntryPage: "pages",
  Item: "items",
  TableResult: "results",
  Note: "notes",
  ActiveEffect: "effects",
  Token: "tokens",
  Tile: "tiles",
  Drawing: "drawings",
  AmbientLight: "lights",
  Wall: "walls",
  AmbientSound: "sounds",
  MeasuredTemplate: "templates",
  Region: "regions",
};
const EMBEDDED_COLLECTION_FIELDS = new Set(Object.values(EMBEDDED_FIELD_BY_NAME));

function applyFoundryDotPatch(target, patch) {
  for (const [rawKey, rawVal] of Object.entries(patch)) {
    const parts = rawKey.split(".");
    let cur = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!cur[seg] || typeof cur[seg] !== "object" || Array.isArray(cur[seg])) {
        cur[seg] = {};
      }
      cur = cur[seg];
    }
    const last = parts[parts.length - 1];
    if (last.startsWith("-=")) {
      delete cur[last.slice(2)];
    } else {
      cur[last] = structuredClone(rawVal);
    }
  }
}

function runV13TableResultMigration(doc) {
  if (!Array.isArray(doc.results)) return;
  for (const res of doc.results) {
    if (
      res &&
      typeof res === "object" &&
      res.type === "document" &&
      Object.hasOwn(res, "documentId") &&
      Object.hasOwn(res, "documentCollection")
    ) {
      res.name = typeof res.text === "string" ? res.text : "";
      res.text = "";
    }
  }
}

function wrapEmbeddedCollection(arr) {
  return {
    contents: arr,
    get(id) {
      return arr.find(item => item?._id === id || item?.id === id);
    },
    values() {
      return arr.values();
    },
    [Symbol.iterator]() {
      return arr.values();
    },
  };
}

function createFakeWorldEnv({
  initialCollections = {},
  folders = {},
  failOnCreateCall = null,
  canCreate = true,
  isGM = true,
  supportsUpdateEmbeddedDocuments = true,
  simulatePhase1Migration = true,
  useEmbeddedCollectionObjects = false,
} = {}) {
  let seq = 1;
  const collections = new Map();
  const folderMap = new Map(Object.entries(folders));
  const createCalls = [];
  const updateCalls = [];
  const embeddedUpdateCalls = [];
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
          const embeddedArrays = new Map();

          for (const fieldName of EMBEDDED_COLLECTION_FIELDS) {
            if (Array.isArray(clonedData[fieldName])) {
              for (const subdoc of clonedData[fieldName]) {
                if (subdoc && typeof subdoc === "object") {
                  if (!subdoc._id) {
                    subdoc._id = `gen_${docType.toLowerCase()}_${seq++}`;
                  }
                  if (simulatePhase1Migration) {
                    subdoc._v13EmbeddedDefault = true;
                  }
                }
              }
              embeddedArrays.set(fieldName, clonedData[fieldName]);
              if (useEmbeddedCollectionObjects) {
                clonedData[fieldName] = wrapEmbeddedCollection(clonedData[fieldName]);
              }
            }
          }

          if (
            simulatePhase1Migration &&
            clonedData.system &&
            typeof clonedData.system === "object" &&
            !Array.isArray(clonedData.system)
          ) {
            clonedData.system._v13Migrated = true;
          }

          const doc = {
            ...clonedData,
            id,
            _id: id,
            uuid: worldUuid,
            sheet: { renderedCount: 0, render() { this.renderedCount += 1; } },
            async update(patch) {
              updateCalls.push({ docType, worldUuid, patch: structuredClone(patch) });
              for (const [k, v] of Object.entries(patch)) {
                if (EMBEDDED_COLLECTION_FIELDS.has(k) && Array.isArray(v)) {
                  const arr = embeddedArrays.get(k) ?? (Array.isArray(doc[k]) ? doc[k] : []);
                  if (!embeddedArrays.has(k)) {
                    embeddedArrays.set(k, arr);
                    doc[k] = useEmbeddedCollectionObjects ? wrapEmbeddedCollection(arr) : arr;
                  }
                  for (const elemPatch of v) {
                    const existing =
                      elemPatch && typeof elemPatch === "object" && elemPatch._id
                        ? arr.find(item => item && item._id === elemPatch._id)
                        : null;
                    if (existing) {
                      applyFoundryDotPatch(existing, elemPatch);
                    } else {
                      // Realistic EmbeddedCollectionField._updateDiff creates duplicate when _id is unknown
                      arr.push(structuredClone(elemPatch));
                    }
                  }
                } else {
                  applyFoundryDotPatch(doc, { [k]: v });
                }
              }
              if (docType === "RollTable") {
                runV13TableResultMigration({ results: embeddedArrays.get("results") ?? doc.results });
              }
              return doc;
            },
            async delete() {
              deleteCalls.push({ docType, worldUuid });
              const idx = list.indexOf(doc);
              if (idx >= 0) list.splice(idx, 1);
            },
          };

          if (supportsUpdateEmbeddedDocuments) {
            doc.updateEmbeddedDocuments = async (embeddedName, updates) => {
              embeddedUpdateCalls.push({
                docType,
                worldUuid,
                embeddedName,
                updates: structuredClone(updates),
              });
              const fieldName = EMBEDDED_FIELD_BY_NAME[embeddedName];
              const arr = embeddedArrays.get(fieldName) ?? (Array.isArray(doc[fieldName]) ? doc[fieldName] : null);
              if (!fieldName || !Array.isArray(arr)) {
                throw new Error(`Unsupported embedded collection ${embeddedName} on ${docType}`);
              }
              for (const elemPatch of updates) {
                if (!elemPatch || typeof elemPatch._id !== "string" || !elemPatch._id) {
                  throw new Error(`Embedded update missing _id for ${embeddedName}`);
                }
                const target = arr.find(item => item && item._id === elemPatch._id);
                if (!target) {
                  throw new Error(`Unknown _id "${elemPatch._id}" in updateEmbeddedDocuments(${embeddedName})`);
                }
                applyFoundryDotPatch(target, elemPatch);
              }
              if (docType === "RollTable" && embeddedName === "TableResult") {
                runV13TableResultMigration({ results: arr });
              }
              return arr;
            };
          }

          if (docType === "RollTable") {
            runV13TableResultMigration({ results: embeddedArrays.get("results") ?? doc.results });
          }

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
    getFolder: folderId => folderMap.get(folderId) ?? null,
    getUser: () => ({ id: "u1", isGM }),
    collections,
    createCalls,
    updateCalls,
    embeddedUpdateCalls,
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

  // RollTable V12/V13 link rewrite strips legacy V12 migration triggers and backfills name only when blank
  const rtRes = rewriteSpecialDocumentLinks(
    {
      results: [
        { _id: "r1", type: "pack", text: "Frost Wolf", documentCollection: "t2-cold.actors", documentId: "act1" },
      ],
    },
    "RollTable",
    uuidMap,
    shortIdMap,
  );
  assert.equal(rtRes.changed, true);
  assert.equal(rtRes.data.results[0].type, "document");
  assert.equal(rtRes.data.results[0].documentUuid, "Actor.wAct1");
  assert.equal(rtRes.data.results[0].name, "Frost Wolf");
  assert.equal(Object.hasOwn(rtRes.data.results[0], "documentCollection"), false);
  assert.equal(Object.hasOwn(rtRes.data.results[0], "documentId"), false);
  assert.equal(Object.hasOwn(rtRes.data.results[0], "text"), false);

  // Cycle backpatch diff produces granular dot-path leaf updates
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
    system: {
      identifier: "item-a",
      description: { value: "<p>@UUID[Compendium.t2-cold.actors.Actor.act2]{Second}</p>" },
    },
  };
  const patch = buildCycleBackpatch(
    cyclicItem,
    { ...entry, uuid: "Compendium.t2-cold.items.Item.a", documentType: "Item", id: "a", name: "Item A" },
    "Item",
    uuidMap,
    fullMap,
  );
  assert.ok(patch);
  assert.deepEqual(patch.topLevelUpdate, {
    "system.description.value": "<p>@UUID[Actor.wAct2]{Second}</p>",
  });
  assert.deepEqual(patch.embeddedUpdates, []);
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
      assert.equal(createdTbl.results[0].name, "Frost Wolf");
      assert.equal(createdTbl.results[0].documentUuid, createdActor.uuid);
      assert.equal(Object.hasOwn(createdTbl.results[0], "documentCollection"), false);
      assert.equal(Object.hasOwn(createdTbl.results[0], "documentId"), false);
      assert.equal(Object.hasOwn(createdTbl.results[0], "text"), false);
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

test("thaw-prepare covers V12/V13/Babele RollTable migration, Scene UUID/shortId notes, and granular embedded/dot-path diffs", () => {
  const uuidMap = buildCanonicalUuidMap([
    { sourceUuid: "Compendium.t2-cold.actors.Actor.act1", worldUuid: "Actor.wAct1" },
    { sourceUuid: "Compendium.t2-cold.journals.JournalEntry.jrn1", worldUuid: "JournalEntry.wJrn1" },
    { sourceUuid: "Compendium.t2-cold.items.Item.collid01", worldUuid: "Item.wCollid01" },
  ]);
  // shortIdMap only carries JournalEntry IDs
  const shortIdMap = new Map([["jrn1", "wJrn1"]]);

  const tableEntry = {
    uuid: "Compendium.t2-cold.tables.RollTable.rt1",
    collection: "t2-cold.tables",
    moduleId: "t2-cold",
    packName: "tables",
    documentType: "RollTable",
    id: "rt1",
    name: "Mixed Table",
    originalName: null,
    img: null,
    shardPath: "shards/t2-cold.tables/00.json",
    deps: [],
  };

  // Pure V12, pure V13 (type: "pack"), and Babele Chinese name + English text RollTable results
  const preparedTable = prepareThawDocumentData(
    {
      _id: "rt1",
      name: "Mixed Table",
      results: [
        {
          _id: "rV12",
          type: "pack",
          text: "Frost Wolf",
          documentCollection: "t2-cold.actors",
          documentId: "act1",
        },
        {
          _id: "rV13",
          type: "pack",
          name: "Pure V13 Wolf",
          documentUuid: "Compendium.t2-cold.actors.Actor.act1",
        },
        {
          _id: "rBabele",
          type: "pack",
          name: "寒霜巨狼",
          text: "Frost Wolf",
          documentUuid: "Compendium.t2-cold.actors.Actor.act1",
          documentCollection: "t2-cold.actors",
          documentId: "act1",
        },
      ],
    },
    tableEntry,
    { snapshotId: "snap-1", rootSourceUuid: tableEntry.uuid, role: "root", uuidMap, shortIdMap },
  );

  for (const res of preparedTable.data.results) {
    assert.equal(res.type, "document");
    assert.equal(res.documentUuid, "Actor.wAct1");
    assert.equal(Object.hasOwn(res, "documentCollection"), false);
    assert.equal(Object.hasOwn(res, "documentId"), false);
    assert.equal(Object.hasOwn(res, "text"), false);
  }
  assert.equal(preparedTable.data.results[0].name, "Frost Wolf");
  assert.equal(preparedTable.data.results[1].name, "Pure V13 Wolf");
  assert.equal(preparedTable.data.results[2].name, "寒霜巨狼");

  // Scene.notes[].entryId with Compendium UUID + short ID + non-JournalEntry ID isolation
  const preparedScene = prepareThawDocumentData(
    {
      _id: "sc1",
      name: "Frost Pass",
      notes: [
        { _id: "n1", entryId: "Compendium.t2-cold.journals.JournalEntry.jrn1" },
        { _id: "n2", entryId: "jrn1" },
        { _id: "n3", entryId: "collid01" },
      ],
    },
    {
      ...tableEntry,
      uuid: "Compendium.t2-cold.scenes.Scene.sc1",
      collection: "t2-cold.scenes",
      packName: "scenes",
      documentType: "Scene",
      id: "sc1",
      name: "Frost Pass",
    },
    { snapshotId: "snap-1", rootSourceUuid: tableEntry.uuid, role: "root", uuidMap, shortIdMap },
  );
  assert.equal(preparedScene.data.notes[0].entryId, "wJrn1");
  assert.equal(preparedScene.data.notes[1].entryId, "wJrn1");
  assert.equal(preparedScene.data.notes[2].entryId, "collid01");

  // Multi-page JournalEntry cycle backpatch omits unmodified pages and emits granular field diffs
  const selfJournal = {
    _id: "selfJ",
    name: "Self Journal",
    pages: [
      {
        name: "Page One (missing _id)",
        text: { content: "<p>@UUID[Compendium.t2-cold.journals.JournalEntry.selfJ.JournalEntryPage.pg2]{Next}</p>", markdown: "" },
      },
      {
        _id: "pg2",
        name: "Page Two",
        text: { content: "<p>Static</p>" },
      },
    ],
  };
  const jrnEntry = {
    ...tableEntry,
    uuid: "Compendium.t2-cold.journals.JournalEntry.selfJ",
    collection: "t2-cold.journals",
    packName: "journals",
    documentType: "JournalEntry",
    id: "selfJ",
    name: "Self Journal",
  };
  const fullJournalMap = buildCanonicalUuidMap([
    ...uuidMap.entries(),
  ].map(([k, v]) => ({ sourceUuid: k, worldUuid: v })).concat([
    { sourceUuid: "Compendium.t2-cold.journals.JournalEntry.selfJ", worldUuid: "JournalEntry.wSelfJ" },
  ]));
  const jrnPatch = buildCycleBackpatch(selfJournal, jrnEntry, "JournalEntry", uuidMap, fullJournalMap, shortIdMap);
  assert.ok(jrnPatch);
  assert.deepEqual(jrnPatch.topLevelUpdate, {});
  assert.equal(jrnPatch.embeddedUpdates.length, 1);
  assert.equal(jrnPatch.embeddedUpdates[0].fieldName, "pages");
  assert.equal(jrnPatch.embeddedUpdates[0].embeddedName, "JournalEntryPage");
  assert.equal(jrnPatch.embeddedUpdates[0].updates.length, 1);
  assert.equal(jrnPatch.embeddedUpdates[0].updates[0].rawId, null);
  assert.equal(jrnPatch.embeddedUpdates[0].updates[0].index, 0);
  assert.deepEqual(jrnPatch.embeddedUpdates[0].updates[0].fields, {
    "text.content": "<p>@UUID[JournalEntry.wSelfJ.JournalEntryPage.pg2]{Next}</p>",
  });

  // Cyclic V12 RollTable emits deletion markers for stripped legacy fields in Phase 2
  const cyclicTablePatch = buildCycleBackpatch(
    {
      _id: "rtCyc",
      results: [
        { _id: "r1", type: "pack", text: "Wolf", documentCollection: "t2-cold.actors", documentId: "act1" },
      ],
    },
    tableEntry,
    "RollTable",
    new Map(),
    uuidMap,
  );
  assert.ok(cyclicTablePatch);
  assert.deepEqual(cyclicTablePatch.embeddedUpdates[0].updates[0].fields, {
    type: "document",
    documentUuid: "Actor.wAct1",
    name: "Wolf",
    "-=documentCollection": null,
    "-=documentId": null,
    "-=text": null,
  });
});

test("createColdThawer handles V12/V13/Babele RollTables, Scene notes & collision isolation, multi-page JournalEntry without _id, cross-type folderId, 4-seg closure, and non-GM visibility", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "coldfish-reg-"));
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
          value: JSON.stringify({ "t2-reg": true }),
        },
      },
    ]),
  );

  const modDir = join(dataRoot, "modules", "t2-reg");
  for (const sub of ["items", "actors", "tables", "journals", "scenes"]) {
    await mkdir(join(modDir, "packs", sub), { recursive: true });
  }
  await writeFile(
    join(modDir, "module.json"),
    JSON.stringify({
      id: "t2-reg",
      title: "Regression Cold Pack",
      version: "1.0.0",
      packs: [
        { name: "items", label: "Items", type: "Item", path: "packs/items" },
        { name: "actors", label: "Actors", type: "Actor", path: "packs/actors" },
        { name: "tables", label: "Tables", type: "RollTable", path: "packs/tables" },
        { name: "journals", label: "Journals", type: "JournalEntry", path: "packs/journals" },
        { name: "scenes", label: "Scenes", type: "Scene", path: "packs/scenes" },
      ],
    }),
  );

  await writeFile(
    join(modDir, "packs", "items", "000001.log"),
    writeWalEntries([
      {
        key: "!items!collid01",
        value: {
          _id: "collid01",
          name: "Colliding Token Item",
          type: "loot",
          system: { description: { value: "<p>Item sharing id collid01</p>" } },
        },
      },
      {
        key: "!items!item4dep",
        value: {
          _id: "item4dep",
          name: "Mixed 4-Seg Dep Item",
          type: "feat",
          system: {
            description: {
              value:
                "<p>@UUID[Compendium.t2-reg.items.collid01]{Short} and @UUID[Compendium.t2-reg.items.Item.collid01]{Canonical}</p>",
            },
          },
        },
      },
      {
        key: "!items!cycX",
        value: {
          _id: "cycX",
          name: "Cycle X",
          type: "feat",
          system: {
            identifier: "cycle-x",
            description: { value: "<p>@UUID[Compendium.t2-reg.items.Item.cycY]{Y}</p>" },
          },
        },
      },
      {
        key: "!items!cycY",
        value: {
          _id: "cycY",
          name: "Cycle Y",
          type: "feat",
          system: {
            identifier: "cycle-y",
            description: { value: "<p>@UUID[Compendium.t2-reg.items.Item.cycX]{X}</p>" },
          },
        },
      },
    ]),
  );

  await writeFile(
    join(modDir, "packs", "actors", "000001.log"),
    writeWalEntries([
      {
        key: "!actors!act1",
        value: { _id: "act1", name: "Frost Wolf", type: "npc", system: { details: { cr: 1 } } },
      },
    ]),
  );

  await writeFile(
    join(modDir, "packs", "tables", "000001.log"),
    writeWalEntries([
      { key: "!tables!tblV12", value: { _id: "tblV12", name: "V12 Table", formula: "1d1" } },
      {
        key: "!tables.results!tblV12.resV12",
        value: {
          _id: "resV12",
          range: [1, 1],
          type: "pack",
          text: "Frost Wolf",
          documentCollection: "t2-reg.actors",
          documentId: "act1",
        },
      },
      { key: "!tables!tblV13", value: { _id: "tblV13", name: "V13 Table", formula: "1d1" } },
      {
        key: "!tables.results!tblV13.resV13",
        value: {
          _id: "resV13",
          range: [1, 1],
          type: "pack",
          name: "Pure V13 Wolf",
          documentUuid: "Compendium.t2-reg.actors.Actor.act1",
        },
      },
      { key: "!tables!tblBabele", value: { _id: "tblBabele", name: "Babele Table", formula: "1d1" } },
      {
        key: "!tables.results!tblBabele.resBab",
        value: {
          _id: "resBab",
          range: [1, 1],
          type: "pack",
          name: "寒霜巨狼",
          text: "Frost Wolf",
          documentUuid: "Compendium.t2-reg.actors.Actor.act1",
          documentCollection: "t2-reg.actors",
          documentId: "act1",
        },
      },
    ]),
  );

  await writeFile(
    join(modDir, "packs", "journals", "000001.log"),
    writeWalEntries([
      { key: "!journal!jrn1", value: { _id: "jrn1", name: "Map Lore" } },
      {
        key: "!journal.pages!jrn1.pg1",
        value: { _id: "pg1", name: "Intro", type: "text", text: { content: "<p>Lore</p>" } },
      },
      { key: "!journal!selfJrn", value: { _id: "selfJrn", name: "Self Linking Book" } },
      {
        key: "!journal.pages!selfJrn.pgOne",
        value: {
          name: "Page One No ID",
          type: "text",
          sort: 10,
          text: {
            content: "<p>See @UUID[Compendium.t2-reg.journals.JournalEntry.selfJrn.JournalEntryPage.pgTwo]{Two}</p>",
          },
        },
      },
      {
        key: "!journal.pages!selfJrn.pgTwo",
        value: {
          _id: "pgTwo",
          name: "Page Two",
          type: "text",
          sort: 20,
          text: { content: "<p>Unmodified static page</p>" },
        },
      },
    ]),
  );

  await writeFile(
    join(modDir, "packs", "scenes", "000001.log"),
    writeWalEntries([
      {
        key: "!scenes!scn1",
        value: {
          _id: "scn1",
          name: "Glacier Gate",
          drawings: [
            { _id: "drw1", text: "@UUID[Compendium.t2-reg.items.Item.collid01]{Relic}" },
          ],
          notes: [
            { _id: "nt1", entryId: "Compendium.t2-reg.journals.JournalEntry.jrn1" },
            { _id: "nt2", entryId: "jrn1" },
            { _id: "nt3", entryId: "collid01" },
          ],
        },
      },
    ]),
  );

  await buildVaultSnapshot({
    storeDir,
    snapshotId: "snap-reg",
    dataRoot,
    worldId: "testworld",
    tiers: ["tier1", "tier2"],
    builtAt: "2026-11-29T10:00:00.000Z",
  });
  await activateVaultSnapshot(storeDir, "snap-reg");

  const client = createVaultClient({ fetchImpl: createDiskFetch(dataRoot) });

  try {
    // 1. V12, V13, and Babele RollTables + cross-type folderId isolation
    {
      const env = createFakeWorldEnv({
        folders: {
          fldTable: { id: "fldTable", uuid: "Folder.fldTable", type: "RollTable" },
          fldItem: { id: "fldItem", uuid: "Folder.fldItem", type: "Item" },
        },
      });
      const thawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-reg" }),
        ...env,
      });

      const v12Res = await thawer.thawEntry("Compendium.t2-reg.tables.RollTable.tblV12", {
        folderId: "fldTable",
      });
      assert.equal(v12Res.createdCount, 2);
      const actorDoc = env.collections.get("Actor")[0];
      assert.equal(actorDoc.folder, null); // Cross-type dependency must NOT inherit RollTable folder
      const v12Table = v12Res.rootDocument;
      assert.equal(v12Table.folder, "fldTable");
      assert.equal(v12Table.results[0].type, "document");
      assert.equal(v12Table.results[0].name, "Frost Wolf");
      assert.equal(v12Table.results[0].documentUuid, actorDoc.uuid);
      assert.equal(Object.hasOwn(v12Table.results[0], "documentCollection"), false);
      assert.equal(Object.hasOwn(v12Table.results[0], "documentId"), false);
      assert.equal(Object.hasOwn(v12Table.results[0], "text"), false);

      const v13Res = await thawer.thawEntry("Compendium.t2-reg.tables.RollTable.tblV13");
      const v13Table = v13Res.rootDocument;
      assert.equal(v13Table.results[0].type, "document");
      assert.equal(v13Table.results[0].name, "Pure V13 Wolf");
      assert.equal(v13Table.results[0].documentUuid, actorDoc.uuid);

      const babeleRes = await thawer.thawEntry("Compendium.t2-reg.tables.RollTable.tblBabele");
      const babeleTable = babeleRes.rootDocument;
      assert.equal(babeleTable.results[0].type, "document");
      assert.equal(babeleTable.results[0].name, "寒霜巨狼");
      assert.equal(babeleTable.results[0].documentUuid, actorDoc.uuid);
      assert.equal(Object.hasOwn(babeleTable.results[0], "documentCollection"), false);
      assert.equal(Object.hasOwn(babeleTable.results[0], "documentId"), false);
      assert.equal(Object.hasOwn(babeleTable.results[0], "text"), false);

      // 4-segment + 5-segment dependency deduped closure + same-type folderId vs mismatched folderId
      const itemRes = await thawer.thawEntry("Compendium.t2-reg.items.Item.item4dep", {
        folderId: "fldItem",
      });
      assert.equal(itemRes.createdCount, 2);
      for (const doc of env.collections.get("Item")) {
        assert.equal(doc.folder, "fldItem");
      }

      const wrongFolderRes = await thawer.thawEntry("Compendium.t2-reg.items.Item.collid01", {
        reuseExisting: "none",
        folderId: "fldTable",
      });
      assert.equal(wrongFolderRes.rootDocument.folder, null);

      // Phase-2 granular dot-path update preserves Phase-1 V13 system migrations on cyclic Item
      const cycRes = await thawer.thawEntry("Compendium.t2-reg.items.Item.cycX");
      assert.equal(cycRes.cyclePatchedCount, 1);
      const cycXDoc = env.collections.get("Item").find(d => d.name === "Cycle X");
      assert.equal(cycXDoc.system._v13Migrated, true);
      assert.equal(cycXDoc.system.identifier, "cycle-x");
      assert.equal(Object.keys(env.updateCalls[0].patch).length, 1);
      assert.ok(Object.hasOwn(env.updateCalls[0].patch, "system.description.value"));
    }

    // 2. Scene.notes[].entryId with Compendium UUID, short ID, and Item ID collision isolation
    {
      const env = createFakeWorldEnv();
      const thawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-reg" }),
        ...env,
      });

      const scnRes = await thawer.thawEntry("Compendium.t2-reg.scenes.Scene.scn1");
      assert.equal(scnRes.createdCount, 3); // jrn1, collid01, scn1
      const worldJournal = env.collections.get("JournalEntry")[0];
      const worldScene = env.collections.get("Scene")[0];
      assert.equal(worldScene.notes[0].entryId, worldJournal.id);
      assert.equal(worldScene.notes[1].entryId, worldJournal.id);
      assert.equal(worldScene.notes[2].entryId, "collid01"); // Never rewritten to Item's world ID
    }

    // 3. Multi-page JournalEntry self-link Phase 2 (missing _id on page 0 -> zero duplicate pages & minimal diff)
    for (const envOpts of [
      { useEmbeddedCollectionObjects: false, supportsUpdateEmbeddedDocuments: true },
      { useEmbeddedCollectionObjects: true, supportsUpdateEmbeddedDocuments: true },
      { useEmbeddedCollectionObjects: false, supportsUpdateEmbeddedDocuments: false },
    ]) {
      const env = createFakeWorldEnv(envOpts);
      const thawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-reg" }),
        ...env,
      });

      const jrnRes = await thawer.thawEntry("Compendium.t2-reg.journals.JournalEntry.selfJrn");
      assert.equal(jrnRes.createdCount, 1);
      assert.equal(jrnRes.cyclePatchedCount, 1);

      const createdJrn = jrnRes.rootDocument;
      const pages = Array.isArray(createdJrn.pages) ? createdJrn.pages : createdJrn.pages.contents;
      assert.equal(pages.length, 2); // Zero duplicated pages
      assert.match(pages[0]._id, /^gen_journalentry_/);
      assert.equal(
        pages[0].text.content,
        `<p>See @UUID[${createdJrn.uuid}.JournalEntryPage.pgTwo]{Two}</p>`,
      );
      assert.equal(pages[0]._v13EmbeddedDefault, true);
      assert.equal(pages[1]._id, "pgTwo");
      assert.equal(pages[1]._v13EmbeddedDefault, true);

      if (envOpts.supportsUpdateEmbeddedDocuments) {
        assert.equal(env.embeddedUpdateCalls.length, 1);
        assert.equal(env.embeddedUpdateCalls[0].embeddedName, "JournalEntryPage");
        assert.equal(env.embeddedUpdateCalls[0].updates.length, 1);
        assert.equal(env.embeddedUpdateCalls[0].updates[0]._id, pages[0]._id);
      } else {
        assert.equal(env.updateCalls.length, 1);
        assert.equal(env.updateCalls[0].patch.pages.length, 1);
        assert.equal(env.updateCalls[0].patch.pages[0]._id, pages[0]._id);
      }
    }

    // 4. Non-GM visibility filtering in findExistingWorldDocument, collectThawedSourceUuids, and planThaw
    {
      const hiddenVisibleFalse = {
        id: "wVisFalse",
        uuid: "Item.wVisFalse",
        name: "Secret GM Item",
        visible: false,
        flags: { "cold-fish": { sourceUuid: "Compendium.t2-reg.items.Item.collid01" } },
      };
      const hiddenPermFalse = {
        id: "wPermFalse",
        uuid: "Item.wPermFalse",
        name: "GM Permission Item",
        testUserPermission: (_user, perm) => perm === "OWNER",
        _stats: { compendiumSource: "Compendium.t2-reg.items.Item.item4dep" },
      };
      const visiblePermTrue = {
        id: "wPermTrue",
        uuid: "Item.wPermTrue",
        name: "Limited Permission Item",
        testUserPermission: (_user, perm) => perm === "LIMITED",
        flags: { "cold-fish": { sourceUuid: "Compendium.t2-reg.items.Item.cycX" } },
      };
      const visibleFlagTrue = {
        id: "wVisTrue",
        uuid: "Item.wVisTrue",
        name: "Visible Item",
        visible: true,
        _stats: { compendiumSource: "Compendium.t2-reg.items.Item.cycY" },
      };

      const playerEnv = createFakeWorldEnv({
        isGM: false,
        initialCollections: {
          Item: [hiddenVisibleFalse, hiddenPermFalse, visiblePermTrue, visibleFlagTrue],
        },
      });
      const playerThawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-reg" }),
        ...playerEnv,
      });

      assert.equal(
        playerThawer.findExistingWorldDocument("Compendium.t2-reg.items.Item.collid01", "Item"),
        null,
      );
      assert.equal(
        playerThawer.findExistingWorldDocument("Compendium.t2-reg.items.Item.item4dep", "Item"),
        null,
      );
      assert.equal(
        playerThawer.findExistingWorldDocument("Compendium.t2-reg.items.Item.cycX", "Item")?.id,
        "wPermTrue",
      );
      assert.equal(
        playerThawer.findExistingWorldDocument("Compendium.t2-reg.items.Item.cycY", "Item")?.id,
        "wVisTrue",
      );

      const playerSet = playerThawer.collectThawedSourceUuids();
      assert.equal(playerSet.has("Compendium.t2-reg.items.Item.collid01"), false);
      assert.equal(playerSet.has("Compendium.t2-reg.items.Item.item4dep"), false);
      assert.equal(playerSet.has("Compendium.t2-reg.items.Item.cycX"), true);
      assert.equal(playerSet.has("Compendium.t2-reg.items.Item.cycY"), true);

      const playerPlan = await playerThawer.planThaw("Compendium.t2-reg.items.Item.collid01");
      assert.equal(playerPlan.createCount, 1);
      assert.equal(playerPlan.reuseCount, 0);

      // GM sees all thawed documents regardless of player visibility
      const gmEnv = createFakeWorldEnv({
        isGM: true,
        initialCollections: {
          Item: [hiddenVisibleFalse, hiddenPermFalse, visiblePermTrue, visibleFlagTrue],
        },
      });
      const gmThawer = createColdThawer({
        vaultClient: client,
        resolveSnapshotContext: async () => ({ storePath: "cold-fish", snapshotId: "snap-reg" }),
        ...gmEnv,
      });
      assert.equal(
        gmThawer.findExistingWorldDocument("Compendium.t2-reg.items.Item.collid01", "Item")?.id,
        "wVisFalse",
      );
      const gmSet = gmThawer.collectThawedSourceUuids();
      assert.equal(gmSet.has("Compendium.t2-reg.items.Item.collid01"), true);
      assert.equal(gmSet.has("Compendium.t2-reg.items.Item.item4dep"), true);
    }
  } finally {
    client.dispose();
    await rm(rootDir, { recursive: true, force: true });
  }
});
