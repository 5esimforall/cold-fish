import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readFile } from "node:fs/promises";
import { validateVaultRegistry } from "../module/scripts/domain/vault-contract.mjs";
import {
  activateVaultSnapshot,
  buildVaultSnapshot,
  deleteVaultSnapshot,
  inspectVaultSnapshot,
  listVaultSnapshots,
  readVaultRegistry,
} from "../module/tools/lib/vault-store.mjs";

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

async function createFixtureDataRoot() {
  const rootDir = await mkdtemp(join(tmpdir(), "coldfish-fixture-"));
  const dataRoot = join(rootDir, "Data");
  const worldDir = join(dataRoot, "worlds", "testworld");

  await mkdir(join(worldDir, "data", "settings"), { recursive: true });
  await mkdir(join(dataRoot, "systems", "dnd5e", "packs", "spells"), { recursive: true });
  await writeFile(join(dataRoot, "systems", "dnd5e", "system.json"), JSON.stringify({ id: "dnd5e", packs: [] }));
  await writeFile(join(worldDir, "world.json"), JSON.stringify({ id: "testworld", packs: [] }));
  await writeFile(
    join(worldDir, "data", "settings", "000001.log"),
    writeWalEntries([
      {
        key: "!settings!cfg1",
        value: {
          key: "core.moduleConfiguration",
          value: JSON.stringify({
            "t1-book": true,
            "t2-book": true,
            "t3-custom": true,
          }),
        },
      },
    ]),
  );

  // Tier 1 zero-JS module
  const t1Dir = join(dataRoot, "modules", "t1-book");
  await mkdir(join(t1Dir, "packs", "items"), { recursive: true });
  await writeFile(
    join(t1Dir, "module.json"),
    JSON.stringify({
      id: "t1-book",
      title: "Tier 1 Book",
      version: "1.0.0",
      flags: { dnd5e: { sourceBooks: { T1BK: "Tier One Tome" } } },
      packs: [
        {
          name: "items",
          label: "T1 Items",
          type: "Item",
          path: "packs/items",
          flags: { dnd5e: { sourceBook: "T1BK" } },
        },
      ],
    }),
  );
  await writeFile(
    join(t1Dir, "packs", "items", "000001.log"),
    writeWalEntries([
      {
        key: "!items!it1",
        value: {
          _id: "it1",
          name: "Moon Ring",
          type: "equipment",
          img: "modules/t1-book/moon.webp",
          system: {
            identifier: "moon-ring",
            rarity: "uncommon",
            source: { book: "T1BK", page: "9" },
            description: { value: "<p>Ref @UUID[Compendium.t1-book.items.Item.it2]{Star Gem}</p>" },
          },
        },
      },
      {
        key: "!items!it2",
        value: {
          _id: "it2",
          name: "Star Gem",
          type: "loot",
          system: { identifier: "star-gem", description: { value: "<p>Shiny</p>" } },
        },
      },
    ]),
  );

  // Tier 2 welcome-popup module
  const t2Dir = join(dataRoot, "modules", "t2-book");
  await mkdir(join(t2Dir, "packs", "monsters"), { recursive: true });
  await writeFile(
    join(t2Dir, "module.json"),
    JSON.stringify({
      id: "t2-book",
      title: "Tier 2 Book",
      version: "1.0.0",
      esmodules: ["welcome.mjs"],
      packs: [{ name: "monsters", label: "T2 Monsters", type: "Actor", path: "packs/monsters" }],
    }),
  );
  await writeFile(
    join(t2Dir, "welcome.mjs"),
    'Hooks.once("ready", () => { console.log("welcome"); });',
  );
  await writeFile(
    join(t2Dir, "packs", "monsters", "000001.log"),
    writeWalEntries([
      {
        key: "!actors!m1",
        value: { _id: "m1", name: "Cave Slime", type: "npc", system: {} },
      },
    ]),
  );

  // Tier 3 blocked module (custom documentTypes)
  const t3Dir = join(dataRoot, "modules", "t3-custom");
  await mkdir(join(t3Dir, "packs", "boons"), { recursive: true });
  await writeFile(
    join(t3Dir, "module.json"),
    JSON.stringify({
      id: "t3-custom",
      title: "Tier 3 Custom",
      version: "1.0.0",
      documentTypes: { Item: { boon: {} } },
      esmodules: ["main.mjs"],
      packs: [{ name: "boons", label: "Boons", type: "Item", path: "packs/boons" }],
    }),
  );
  await writeFile(join(t3Dir, "main.mjs"), "CONFIG.TOIT = {};");
  await writeFile(
    join(t3Dir, "packs", "boons", "000001.log"),
    writeWalEntries([{ key: "!items!b1", value: { _id: "b1", name: "Boon 1", type: "t3-custom.boon" } }]),
  );

  const transDir = join(rootDir, "translations");
  await mkdir(transDir, { recursive: true });
  await writeFile(
    join(transDir, "t1-book.items.json"),
    JSON.stringify({
      label: "T1 物品",
      entries: { "Moon Ring": { name: "月之戒", description: "<p>中文</p>" } },
    }),
  );

  return { rootDir, dataRoot, transDir };
}

test("vault-store builds deterministic immutable snapshots, checks integrity, activates, and protects active snapshot on delete", async () => {
  const { rootDir, dataRoot, transDir } = await createFixtureDataRoot();
  const storeDir = join(rootDir, "store");
  const storeDirB = join(rootDir, "store-b");

  try {
    const m1 = await buildVaultSnapshot({
      storeDir,
      snapshotId: "snap-1",
      dataRoot,
      worldId: "testworld",
      tiers: ["tier1", "tier2"],
      translationDirs: [transDir],
      builtAt: "2026-11-29T05:00:00.000Z",
    });

    assert.deepEqual(m1.includedModules, ["t1-book", "t2-book"]);
    assert.equal(m1.totalEntries, 3);
    assert.equal(m1.translatedEntries, 1);
    assert.equal(m1.packs.find(p => p.collection === "t1-book.items")?.moduleTitle, "Tier 1 Book");
    assert.equal(m1.packs.find(p => p.collection === "t1-book.items")?.sourceBook, "T1BK");
    assert.deepEqual(m1.publications, [
      {
        code: "T1BK",
        title: "Tier One Tome",
        moduleId: "t1-book",
        moduleTitle: "Tier 1 Book",
        kind: "third-party",
      },
    ]);
    const builtCatalog = JSON.parse(await readFile(join(storeDir, "snap-1", m1.indexPath), "utf8"));
    const moonEntry = builtCatalog.find(e => e.id === "it1");
    assert.equal(moonEntry?.meta?.subType, "equipment");
    assert.equal(moonEntry?.meta?.identifier, "moon-ring");
    assert.equal(moonEntry?.meta?.rarity, "uncommon");
    assert.equal(moonEntry?.meta?.source?.book, "T1BK");

    // Deterministic contentHash across repeated builds
    const m1Copy = await buildVaultSnapshot({
      storeDir: storeDirB,
      snapshotId: "snap-1",
      dataRoot,
      worldId: "testworld",
      tiers: ["tier1", "tier2"],
      translationDirs: [transDir],
      builtAt: "2026-11-29T06:00:00.000Z",
    });
    assert.equal(m1Copy.contentHash, m1.contentHash);

    // Refuse overwrite
    await assert.rejects(
      () =>
        buildVaultSnapshot({
          storeDir,
          snapshotId: "snap-1",
          dataRoot,
          worldId: "testworld",
        }),
      /already exists/,
    );

    // Refuse invalid snapshot ID
    await assert.rejects(
      () =>
        buildVaultSnapshot({
          storeDir,
          snapshotId: "../escape",
          dataRoot,
          worldId: "testworld",
        }),
      /Invalid snapshot id/,
    );

    // Refuse explicitly requested blocked Tier 3 module
    await assert.rejects(
      () =>
        buildVaultSnapshot({
          storeDir,
          snapshotId: "snap-blocked",
          dataRoot,
          worldId: "testworld",
          moduleIds: ["t3-custom"],
        }),
      /blocked from cold migration/,
    );

    const inspected = await inspectVaultSnapshot(storeDir, "snap-1");
    assert.equal(inspected.healthy, true);
    assert.equal(inspected.active, false);

    const regAfterBuild = JSON.parse(await readFile(join(storeDir, "registry.json"), "utf8"));
    assert.equal(regAfterBuild.activeSnapshotId, null);
    assert.deepEqual(regAfterBuild.snapshots.map(s => s.snapshotId), ["snap-1"]);

    const reg = await activateVaultSnapshot(storeDir, "snap-1");
    assert.equal(reg.activeSnapshotId, "snap-1");
    assert.deepEqual(reg.snapshots?.map(s => s.snapshotId), ["snap-1"]);

    // Backwards compatibility for registry payloads omitting snapshots
    assert.equal(
      validateVaultRegistry({
        schemaVersion: 1,
        activeSnapshotId: "snap-1",
        updatedAt: "2026-11-29T05:00:00.000Z",
      }).activeSnapshotId,
      "snap-1",
    );

    const listed = await listVaultSnapshots(storeDir);
    assert.equal(listed.snapshots.length, 1);
    assert.equal(listed.snapshots[0].active, true);

    // Active snapshot delete refusal
    await assert.rejects(() => deleteVaultSnapshot(storeDir, "snap-1"), /Refusing to delete active/);

    // Build second snapshot, switch active, then delete snap-1
    await buildVaultSnapshot({
      storeDir,
      snapshotId: "snap-2",
      dataRoot,
      worldId: "testworld",
      tiers: ["tier1"],
      builtAt: "2026-11-29T07:00:00.000Z",
    });
    await activateVaultSnapshot(storeDir, "snap-2");
    const del = await deleteVaultSnapshot(storeDir, "snap-1");
    assert.equal(del.deleted, "snap-1");
    const regAfterDel = await readVaultRegistry(storeDir);
    assert.deepEqual(regAfterDel.snapshots?.map(s => s.snapshotId), ["snap-2"]);

    // Verify missing shard detection on snap-2
    const m2 = (await inspectVaultSnapshot(storeDir, "snap-2")).manifest;
    await rm(join(storeDir, "snap-2", m2.packs[0].shardFiles[0]));
    const broken = await inspectVaultSnapshot(storeDir, "snap-2");
    assert.equal(broken.healthy, false);
    assert.equal(broken.missingFiles.length, 1);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("vault-store extracts post-Babele deps, V12 RollTable & Scene note deps, normalizes 4-seg UUIDs, removes self-loops, deduplicates moduleIds, and hardens delete/scan", async () => {
  const { rootDir, dataRoot } = await createFixtureDataRoot();
  const storeDir = join(rootDir, "store");
  const modDir = join(dataRoot, "modules", "t1-book");

  try {
    // Expand t1-book with journals, tables, and scenes plus updated items
    await mkdir(join(modDir, "packs", "journals"), { recursive: true });
    await mkdir(join(modDir, "packs", "tables"), { recursive: true });
    await mkdir(join(modDir, "packs", "scenes"), { recursive: true });
    await writeFile(
      join(modDir, "module.json"),
      JSON.stringify({
        id: "t1-book",
        title: "Tier 1 Book",
        version: "1.0.0",
        packs: [
          { name: "items", label: "T1 Items", type: "Item", path: "packs/items" },
          { name: "journals", label: "T1 Journals", type: "JournalEntry", path: "packs/journals" },
          { name: "tables", label: "T1 Tables", type: "RollTable", path: "packs/tables" },
          { name: "scenes", label: "T1 Scenes", type: "Scene", path: "packs/scenes" },
        ],
      }),
    );

    await writeFile(
      join(modDir, "packs", "items", "000001.log"),
      writeWalEntries([
        {
          key: "!items!it1",
          value: {
            _id: "it1",
            name: "Moon Ring",
            type: "equipment",
            system: {
              identifier: "",
              // Includes 4-seg self-ref and 4-seg ref to it2
              description: {
                value:
                  "<p>@UUID[Compendium.t1-book.items.it1]{Self} @UUID[Compendium.t1-book.items.it2]{Gem}</p>",
              },
            },
          },
        },
        {
          key: "!items!it2",
          value: {
            _id: "it2",
            name: "Star Gem",
            type: "loot",
            system: { identifier: "star-gem", description: { value: "<p>Base</p>" } },
          },
        },
        {
          key: "!items!it3",
          value: {
            _id: "it3",
            name: "Sun Crown",
            type: "equipment",
            system: { identifier: "sun-crown", description: { value: "<p>Crown</p>" } },
          },
        },
      ]),
    );

    await writeFile(
      join(modDir, "packs", "journals", "000001.log"),
      writeWalEntries([
        { key: "!journals!j1", value: { _id: "j1", name: "Map Key" } },
        { key: "!journals!j2", value: { _id: "j2", name: "Dungeon Lore" } },
      ]),
    );

    await writeFile(
      join(modDir, "packs", "tables", "000001.log"),
      writeWalEntries([
        {
          key: "!tables!tb1",
          value: {
            _id: "tb1",
            name: "Relic Table",
            results: [
              { _id: "r1", type: 2, range: [1, 1], documentCollection: "t1-book.items", documentId: "it2" },
              {
                _id: "r2",
                type: 2,
                range: [2, 2],
                documentCollection: "Compendium.t1-book.items",
                documentId: "it3",
              },
            ],
          },
        },
      ]),
    );

    await writeFile(
      join(modDir, "packs", "scenes", "000001.log"),
      writeWalEntries([
        {
          key: "!scenes!sc1",
          value: {
            _id: "sc1",
            name: "Sunken Shrine",
            notes: [
              { _id: "n1", entryId: "j1", x: 10, y: 10 },
              { _id: "n2", entryId: "Compendium.t1-book.journals.j2", x: 20, y: 20 },
              { _id: "n3", entryId: "Compendium.external-mod.journals.JournalEntry.jx", x: 30, y: 30 },
            ],
          },
        },
      ]),
    );

    // Babele translation adds a new @UUID ref on it2 -> it3 (not present in original English doc)
    const transDir = join(rootDir, "translations-deps");
    await mkdir(transDir, { recursive: true });
    await writeFile(
      join(transDir, "t1-book.items.json"),
      JSON.stringify({
        entries: {
          "Star Gem": {
            name: "星辰宝石",
            description: "<p>附带 @UUID[Compendium.t1-book.items.it3]{太阳王冠}</p>",
          },
        },
      }),
    );

    // Plant corrupt & mismatched directories in storeDir before building/listing
    await mkdir(join(storeDir, "corrupt-snap"), { recursive: true });
    await writeFile(join(storeDir, "corrupt-snap", "manifest.json"), "{broken json");
    await mkdir(join(storeDir, "mismatch-snap"), { recursive: true });
    await writeFile(
      join(storeDir, "mismatch-snap", "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        snapshotId: "other-id",
        contentHash: "0".repeat(64),
        builtAt: "2026-11-29T00:00:00.000Z",
        createdAt: "2026-11-29T00:00:00.000Z",
        tiers: ["tier1"],
        includedModules: ["t1-book"],
        packs: [],
        totalEntries: 0,
        translatedEntries: 0,
        shardCount: 0,
        indexPath: "index/catalog.json",
        depsPath: "index/deps.json",
        auditPath: "audit/admission.json",
        sourceDigests: {},
      }),
    );

    // Deduplicate moduleIds ["t1-book", "t1-book"]
    const manifest = await buildVaultSnapshot({
      storeDir,
      snapshotId: "deps-snap",
      dataRoot,
      worldId: "testworld",
      moduleIds: ["t1-book", "t1-book"],
      translationDirs: [transDir],
      builtAt: "2026-11-29T08:00:00.000Z",
    });

    assert.deepEqual(manifest.includedModules, ["t1-book"]);
    assert.equal(manifest.totalEntries, 7);

    const deps = JSON.parse(await readFile(join(storeDir, "deps-snap", "index", "deps.json"), "utf8"));
    // 4-seg self-loop removed, 4-seg normalized to 5-seg
    assert.deepEqual(deps["Compendium.t1-book.items.Item.it1"], ["Compendium.t1-book.items.Item.it2"]);
    // Babele-added ref captured & normalized
    assert.deepEqual(deps["Compendium.t1-book.items.Item.it2"], ["Compendium.t1-book.items.Item.it3"]);
    // V12 RollTable results emitted as 5-seg canonical UUIDs
    assert.deepEqual(deps["Compendium.t1-book.tables.RollTable.tb1"], [
      "Compendium.t1-book.items.Item.it2",
      "Compendium.t1-book.items.Item.it3",
    ]);
    // Scene notes bare journal ID & 4-seg UUID normalized to 5-seg; external excluded
    assert.deepEqual(deps["Compendium.t1-book.scenes.Scene.sc1"], [
      "Compendium.t1-book.journals.JournalEntry.j1",
      "Compendium.t1-book.journals.JournalEntry.j2",
    ]);

    // List skips corrupt/mismatched directories cleanly
    const listed = await listVaultSnapshots(storeDir);
    assert.deepEqual(
      listed.snapshots.map(s => s.snapshotId),
      ["deps-snap"],
    );

    // deleteVaultSnapshot rejects non-directory files like registry.json
    await assert.rejects(
      () => deleteVaultSnapshot(storeDir, "registry.json"),
      /not a snapshot directory/,
    );
    const regStillIntact = JSON.parse(await readFile(join(storeDir, "registry.json"), "utf8"));
    assert.equal(regStillIntact.snapshots.length, 1);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
