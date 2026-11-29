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
} from "../tools/lib/vault-store.mjs";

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
      packs: [{ name: "items", label: "T1 Items", type: "Item", path: "packs/items" }],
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
            identifier: "",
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
