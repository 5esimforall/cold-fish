import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isValidShardRelPath,
  normalizeVaultStorePath,
  VAULT_SCHEMA_VERSION,
  validateColdCatalog,
  validateColdShardPayload,
} from "../module/scripts/domain/vault-contract.mjs";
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

async function buildFixtureVault() {
  const rootDir = await mkdtemp(join(tmpdir(), "coldfish-loader-"));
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
          value: JSON.stringify({ "pack-alpha": true, "pack-beta": true }),
        },
      },
    ]),
  );

  // Module A: small items pack
  const modADir = join(dataRoot, "modules", "pack-alpha");
  await mkdir(join(modADir, "packs", "items"), { recursive: true });
  await writeFile(
    join(modADir, "module.json"),
    JSON.stringify({
      id: "pack-alpha",
      title: "Pack Alpha",
      version: "1.0.0",
      packs: [{ name: "items", label: "Alpha Items", type: "Item", path: "packs/items" }],
    }),
  );
  await writeFile(
    join(modADir, "packs", "items", "000001.log"),
    writeWalEntries([
      {
        key: "!items!a1",
        value: {
          _id: "a1",
          name: "Dawn Blade",
          type: "weapon",
          system: { identifier: "", description: { value: `<p>${"A".repeat(700)}</p>` } },
        },
      },
    ]),
  );

  // Module B: monsters pack + big journal pack (exceeds tiny test budget)
  const modBDir = join(dataRoot, "modules", "pack-beta");
  await mkdir(join(modBDir, "packs", "monsters"), { recursive: true });
  await mkdir(join(modBDir, "packs", "lore"), { recursive: true });
  await writeFile(
    join(modBDir, "module.json"),
    JSON.stringify({
      id: "pack-beta",
      title: "Pack Beta",
      version: "1.0.0",
      packs: [
        { name: "monsters", label: "Beta Monsters", type: "Actor", path: "packs/monsters" },
        { name: "lore", label: "Beta Lore", type: "JournalEntry", path: "packs/lore" },
      ],
    }),
  );
  await writeFile(
    join(modBDir, "packs", "monsters", "000001.log"),
    writeWalEntries([
      {
        key: "!actors!b1",
        value: {
          _id: "b1",
          name: "Frost Wolf",
          type: "npc",
          system: {
            details: { cr: 0.5, biography: { value: `<p>${"B".repeat(700)}</p>` } },
            attributes: { ac: { flat: 13 }, hp: { value: 18, max: 18, formula: "4d8" } },
          },
        },
      },
    ]),
  );
  await writeFile(
    join(modBDir, "packs", "lore", "000001.log"),
    writeWalEntries([
      {
        key: "!journal!j1",
        value: { _id: "j1", name: "Big Codex" },
      },
      {
        key: "!journal.pages!j1.p1",
        value: {
          _id: "p1",
          name: "Chapter 1",
          type: "text",
          sort: 100,
          text: { content: `<p>${"Z".repeat(2_000)}</p>` },
        },
      },
    ]),
  );

  await buildVaultSnapshot({
    storeDir,
    snapshotId: "snap-one",
    dataRoot,
    worldId: "testworld",
    tiers: ["tier1"],
    builtAt: "2026-11-29T08:00:00.000Z",
  });
  await buildVaultSnapshot({
    storeDir,
    snapshotId: "snap-two",
    dataRoot,
    worldId: "testworld",
    tiers: ["tier1"],
    builtAt: "2026-11-29T09:00:00.000Z",
  });
  await activateVaultSnapshot(storeDir, "snap-one");

  return { rootDir, dataRoot };
}

function createDiskFetch(dataRoot) {
  const requests = [];
  const overrides = new Map();

  async function fetchImpl(url) {
    requests.push(url);
    const cleaned = url.replace(/^\/+/, "");
    if (overrides.has(cleaned)) {
      const custom = overrides.get(cleaned);
      return {
        ok: custom.status >= 200 && custom.status < 300,
        status: custom.status,
        async text() {
          return custom.body;
        },
        async json() {
          return JSON.parse(custom.body);
        },
      };
    }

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
  }

  return { fetchImpl, requests, overrides };
}

test("vault-contract validators enforce safe store paths, shard paths, payloads, and catalogs", () => {
  assert.equal(normalizeVaultStorePath(" cold-fish/ "), "cold-fish");
  assert.equal(normalizeVaultStorePath("vaults\\sub"), "vaults/sub");
  assert.throws(() => normalizeVaultStorePath(null), /non-empty/);
  assert.throws(() => normalizeVaultStorePath(""), /Invalid vault store path/);
  assert.throws(() => normalizeVaultStorePath("../escape"), /Unsafe/);
  assert.throws(() => normalizeVaultStorePath(".hidden/vault"), /Unsafe/);
  assert.throws(() => normalizeVaultStorePath("https://evil.test/v"), /Invalid/);

  assert.equal(isValidShardRelPath("shards/t1-book.items/00.json"), true);
  assert.equal(isValidShardRelPath("shards/../secret/00.json"), false);
  assert.equal(isValidShardRelPath("index/catalog.json"), false);

  const validShard = validateColdShardPayload({
    schemaVersion: VAULT_SCHEMA_VERSION,
    collection: "t1.items",
    shardId: "00",
    entries: { "Compendium.t1.items.Item.1": { name: "A" } },
  });
  assert.equal(validShard.shardId, "00");
  assert.throws(() => validateColdShardPayload({ schemaVersion: 2 }), /schemaVersion/);
  assert.throws(
    () => validateColdShardPayload({ schemaVersion: 1, collection: "t1.items", shardId: "zz", entries: {} }),
    /shardId/,
  );

  const validCatalog = validateColdCatalog([
    {
      uuid: "Compendium.t1.items.Item.1",
      collection: "t1.items",
      moduleId: "t1",
      packName: "items",
      documentType: "Item",
      id: "1",
      name: "Item 1",
      originalName: null,
      img: null,
      shardPath: "shards/t1.items/00.json",
      deps: [],
    },
  ]);
  assert.equal(validCatalog.length, 1);
  assert.throws(() => validateColdCatalog({}), /array/);
  assert.throws(
    () =>
      validateColdCatalog([
        {
          uuid: "Compendium.t1.items.Item.1",
          collection: "t1.items",
          moduleId: "t1",
          packName: "items",
          documentType: "Item",
          id: "1",
          name: "Bad Shard",
          shardPath: "../bad.json",
          deps: [],
        },
      ]),
    /invalid shardPath/,
  );
});

test("createVaultClient loads shards on demand, deduplicates concurrent reads, isolates clones, evicts by byte budget, and expires by TTL", async () => {
  const { rootDir, dataRoot } = await buildFixtureVault();
  const { fetchImpl, requests, overrides } = createDiskFetch(dataRoot);
  let clock = 10_000;

  // Budget accommodates 1 normal shard (~600-800 B) cleanly, forces eviction when loading a second normal shard,
  // and rejects the huge lore shard (> 1,400 B) as uncached oversize.
  const client = createVaultClient({
    fetchImpl,
    now: () => clock,
    cacheOptions: {
      maxEntries: 8,
      maxBytes: 1_400,
      idleTtlMs: 30_000,
    },
  });

  try {
    const regRes = await client.fetchRegistry("cold-fish");
    assert.equal(regRes.ok, true);
    assert.equal(regRes.registry?.activeSnapshotId, "snap-one");

    // Concurrent reads for the same shard share a single HTTP fetch
    const [alpha1, alpha2] = await Promise.all([
      client.readDocument("cold-fish", "snap-one", "Compendium.pack-alpha.items.Item.a1"),
      client.readDocument("cold-fish", "snap-one", "Compendium.pack-alpha.items.a1"),
    ]);
    assert.equal(alpha1.document.name, "Dawn Blade");
    assert.equal(alpha2.document.name, "Dawn Blade");
    assert.equal(alpha1.fromCache, false);
    assert.equal(alpha1.cached, true);
    assert.equal(requests.filter(r => r.includes("/shards/pack-alpha.items/")).length, 1);

    // Mutation isolation + repeat read hits private cache with zero extra fetch
    alpha1.document.name = "Tampered Name";
    const reqCountBeforeHit = requests.length;
    const alphaHit = await client.readDocument("cold-fish", "snap-one", "Compendium.pack-alpha.items.Item.a1");
    assert.equal(alphaHit.fromCache, true);
    assert.equal(alphaHit.document.name, "Dawn Blade");
    assert.equal(requests.length, reqCountBeforeHit);

    // Preview builder returns view-model and stats without exposing mutable cache references
    const preview = await client.buildPreviewModel("cold-fish", "snap-one", "Compendium.pack-alpha.items.Item.a1");
    assert.equal(preview.model.kind, "Item");
    assert.equal(preview.read.fromCache, true);

    // Loading second shard triggers LRU eviction under tight 1,400-byte budget
    const betaRead = await client.readDocument("cold-fish", "snap-one", "Compendium.pack-beta.monsters.Actor.b1");
    assert.equal(betaRead.fromCache, false);
    assert.equal(betaRead.cached, true);
    const statsAfterBeta = client.getCacheStats();
    assert.ok(statsAfterBeta.bytes <= 1_400);
    assert.equal(statsAfterBeta.evictions, 1);
    assert.equal(statsAfterBeta.entries, 1);

    // Oversize shard (> 1,400 B) bypasses cache cleanly without throwing or busting budget
    const loreRead = await client.readDocument("cold-fish", "snap-one", "Compendium.pack-beta.lore.JournalEntry.j1");
    assert.equal(loreRead.cached, false);
    assert.equal(loreRead.fromCache, false);
    assert.ok(loreRead.shardBytes > 1_400);
    assert.equal(loreRead.document.name, "Big Codex");
    const statsAfterOversize = client.getCacheStats();
    assert.equal(statsAfterOversize.rejectedOversize, 1);
    assert.ok(statsAfterOversize.bytes <= 1_400);
    assert.equal(statsAfterOversize.entries, 1);

    // Advance clock past idleTtlMs -> prune evicts stale shard
    clock += 35_000;
    assert.equal(client.pruneCache(), 1);
    assert.equal(client.getCacheStats().entries, 0);
    assert.equal(client.getCacheStats().bytes, 0);
    assert.equal(client.getCacheStats().expired, 1);

    // Re-read snap-one shard then switch snapshot -> old shards cleared cleanly
    await client.readDocument("cold-fish", "snap-one", "Compendium.pack-alpha.items.Item.a1");
    assert.equal(client.getCacheStats().entries, 1);
    await client.readDocument("cold-fish", "snap-two", "Compendium.pack-alpha.items.Item.a1");
    assert.equal(client.getLoadedState().catalogSnapshotId, "snap-two");
    assert.equal(client.getCacheStats().entries, 1);

    // Error handling: missing registry 404, invalid snapshotId, missing UUID, server 500, corrupt JSON
    overrides.set("cold-fish/registry.json", { status: 404, body: "Not Found" });
    const reg404 = await client.fetchRegistry("cold-fish");
    assert.equal(reg404.ok, false);
    assert.equal(reg404.notFound, true);

    await assert.rejects(
      () => client.readDocument("cold-fish", "../bad", "Compendium.pack-alpha.items.Item.a1"),
      /Invalid vault snapshotId/,
    );
    await assert.rejects(
      () => client.readDocument("cold-fish", "snap-one", "Compendium.pack-alpha.items.Item.nope"),
      /not found/,
    );

    client.clearAllCaches();
    overrides.set("cold-fish/snap-one/index/catalog.json", { status: 500, body: "boom" });
    await assert.rejects(() => client.fetchCatalog("cold-fish", "snap-one"), /HTTP 500/);

    client.clearAllCaches();
    overrides.set("cold-fish/snap-one/index/catalog.json", { status: 200, body: "{corrupt" });
    await assert.rejects(() => client.fetchCatalog("cold-fish", "snap-one"));
  } finally {
    client.dispose();
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("createVaultClient automatic idle prune timer runs unref'd and expires stale shards", async () => {
  const { rootDir, dataRoot } = await buildFixtureVault();
  const { fetchImpl } = createDiskFetch(dataRoot);
  let clock = 5_000;

  const client = createVaultClient({
    fetchImpl,
    now: () => clock,
    autoPruneIntervalMs: 15,
    cacheOptions: {
      maxEntries: 4,
      maxBytes: 100_000,
      idleTtlMs: 500,
    },
  });

  try {
    await client.readDocument("cold-fish", "snap-one", "Compendium.pack-alpha.items.Item.a1");
    assert.equal(client.getCacheStats().entries, 1);
    clock += 1_000;
    await new Promise(resolve => setTimeout(resolve, 45));
    assert.equal(client.getCacheStats().entries, 0);
    assert.equal(client.getCacheStats().expired, 1);
  } finally {
    client.dispose();
    await rm(rootDir, { recursive: true, force: true });
  }
});
