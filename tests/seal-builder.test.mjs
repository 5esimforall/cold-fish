import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  classifyScriptsWithReader,
  extractCustomDocumentTypes,
  resolveModuleRelativePath,
  scanDocumentCompendiumRefs,
} from "../module/scripts/domain/audit-core.mjs";
import { filterLiveInboundRefs } from "../module/scripts/domain/admission.mjs";
import {
  archiveRegistrySnapshot,
  assembleSnapshotArtifacts,
  mergeRegistrySnapshot,
  normalizeRuntimeDocument,
  suggestSnapshotId,
} from "../module/scripts/domain/seal-builder.mjs";
import { sha256Hex, sha256HexChunks } from "../module/scripts/domain/sha256.mjs";

function nodeSha256(chunks) {
  const hash = createHash("sha256");
  for (const c of chunks) {
    hash.update(c);
  }
  return hash.digest("hex");
}

test("pure-JS sha256Hex and sha256HexChunks match node:crypto across empty, UTF-8, and block boundaries", () => {
  const cases = [
    "",
    "abc",
    "寒冰箭 · Cold Bolt ❄️",
    "x".repeat(55),
    "x".repeat(56),
    "x".repeat(63),
    "x".repeat(64),
    "中".repeat(43),
    "a".repeat(128),
  ];

  for (const input of cases) {
    assert.equal(sha256Hex(input), nodeSha256([input]), `Mismatch for length ${input.length}`);
  }

  const chunked = ["header:", "中文分片-", JSON.stringify({ entries: { a: 1, b: "测试" } }), "z".repeat(71)];
  assert.equal(sha256HexChunks(chunked), nodeSha256(chunked));
});

test("audit-core resolves relative script paths safely, classifies hops, and scans V12/V13 refs", async () => {
  assert.equal(resolveModuleRelativePath("scripts/main.mjs", "./helper.mjs"), "scripts/helper.mjs");
  assert.equal(resolveModuleRelativePath("scripts/sub/a.mjs", "../b.mjs"), "scripts/b.mjs");
  assert.equal(resolveModuleRelativePath("escaped.mjs", "../alpha-evil/runtime.mjs"), null);
  assert.equal(resolveModuleRelativePath("scripts/a.mjs", "../../evil.mjs"), null);
  assert.equal(resolveModuleRelativePath("scripts/a.mjs", "/abs.mjs"), null);

  const files = new Map([
    ["entry.mjs", 'export { helper } from "./hop1.mjs";\n'],
    ["hop1.mjs", 'export * from "./hop2.mjs";\n'],
    ["hop2.mjs", 'export function helper() { Hooks.on("renderActorSheet", () => {}); }\n'],
    ["escaped.mjs", 'import "../alpha-evil/runtime.mjs";\nconsole.log("glue");\n'],
  ]);

  assert.equal(
    await classifyScriptsWithReader({
      scriptPaths: ["entry.mjs"],
      customDocumentTypes: [],
      readScriptText: async rel => files.get(rel) ?? null,
    }),
    "runtime",
  );
  assert.equal(
    await classifyScriptsWithReader({
      scriptPaths: ["escaped.mjs"],
      customDocumentTypes: [],
      readScriptText: async rel => files.get(rel) ?? null,
    }),
    "lightweight-glue",
  );

  assert.deepEqual(extractCustomDocumentTypes({ documentTypes: { Item: { boon: {}, title: {} } } }), [
    "Item.boon",
    "Item.title",
  ]);
  assert.deepEqual(extractCustomDocumentTypes({ documentTypes: { Item: ["title", "boon"] } }), [
    "Item.boon",
    "Item.title",
  ]);
  assert.deepEqual(extractCustomDocumentTypes({ documentTypes: { Actor: new Set(["hero"]) } }), ["Actor.hero"]);

  const inbound = [];
  const intra = [];
  scanDocumentCompendiumRefs(
    {
      _id: "doc1",
      _stats: { compendiumSource: "Compendium.ignored.items.Item.prev" },
      system: { description: { value: "@UUID[Compendium.target-mod.spells.Item.sp1]" } },
      results: [{ _id: "r1", documentCollection: "v12-mod.loot", documentId: "lt1" }],
      flags: { "cold-fish": { sourceUuid: "Compendium.self-mod.items.Item.x" } },
    },
    {
      sourceModuleOrWorld: "world:w1/items",
      sourceDocKey: "!items!doc1",
      selfModuleId: "self-mod",
      packName: "items",
      primaryId: "doc1",
      recordInbound: true,
      onInbound: (targetMod, ref) => inbound.push({ targetMod, ref }),
      onIntra: addr => intra.push(addr),
    },
  );
  assert.equal(intra.length, 0);
  assert.deepEqual(
    inbound.map(r => [r.targetMod, r.ref.targetUuid]),
    [
      ["ignored", "Compendium.ignored.items.Item.prev"],
      ["target-mod", "Compendium.target-mod.spells.Item.sp1"],
      ["v12-mod", "Compendium.v12-mod.loot.lt1"],
    ],
  );
  const filtered = filterLiveInboundRefs(inbound.map(r => r.ref));
  assert.equal(filtered.ignoredProvenanceCount, 1);
  assert.deepEqual(
    filtered.liveRefs.map(r => r.targetUuid),
    ["Compendium.target-mod.spells.Item.sp1", "Compendium.v12-mod.loot.lt1"],
  );
});

test("normalizeRuntimeDocument preserves Babele originalName, backfills Item identifiers, and passes untranslated docs", () => {
  const translatedItem = normalizeRuntimeDocument(
    {
      _id: "it1",
      name: "阳炎剑",
      type: "weapon",
      system: { identifier: "" },
      flags: { babele: { translated: true, originalName: "Sunfire Blade" } },
    },
    { documentType: "Item" },
  );
  assert.equal(translatedItem.translated, true);
  assert.equal(translatedItem.originalName, "Sunfire Blade");
  assert.equal(translatedItem.document.system.identifier, "sunfire-blade");
  assert.equal(translatedItem.document.flags.babele.hasTranslation, true);

  const actorWithEmbedded = normalizeRuntimeDocument(
    {
      _id: "ac1",
      name: "炎魔领主",
      type: "npc",
      flags: { babele: { originalName: "Balor Lord" } },
      items: [
        {
          _id: "emb1",
          name: "火焰鞭",
          type: "weapon",
          system: { identifier: "" },
          flags: { babele: { originalName: "Flame Whip" } },
        },
        {
          _id: "emb2",
          name: "魔抗",
          type: "feat",
          system: { identifier: "custom-magic-res" },
          flags: { babele: { originalName: "Magic Resistance" } },
        },
      ],
    },
    { documentType: "Actor" },
  );
  assert.equal(actorWithEmbedded.translated, true);
  assert.equal(actorWithEmbedded.document.items[0].system.identifier, "flame-whip");
  assert.equal(actorWithEmbedded.document.items[1].system.identifier, "custom-magic-res");

  const untranslated = normalizeRuntimeDocument(
    { _id: "it2", name: "Plain Dagger", type: "weapon", system: { identifier: "" } },
    { documentType: "Item" },
  );
  assert.equal(untranslated.translated, false);
  assert.equal(untranslated.originalName, "Plain Dagger");
  assert.equal(untranslated.document.system.identifier, "");
});

test("assembleSnapshotArtifacts, suggestSnapshotId, mergeRegistrySnapshot, and archiveRegistrySnapshot enforce invariants", async () => {
  const builtAt = "2026-12-01T12:00:00.000Z";
  const auditReport = {
    schemaVersion: 1,
    worldId: "w1",
    summary: {
      worldId: "w1",
      totalInstalledModules: 1,
      totalEnabledModules: 1,
      totalPackModules: 1,
      thirdPartyModules: 1,
      tier1Modules: 1,
      tier1Packs: 1,
      tier2Modules: 0,
      tier2Packs: 0,
      blockedThirdPartyModules: 0,
      blockedThirdPartyPacks: 0,
    },
    modules: [],
  };

  const assembled = await assembleSnapshotArtifacts({
    snapshotId: "vault-2026-12-01",
    builtAt,
    tiers: ["tier1"],
    auditReport,
    sourceDigests: { "mod-a": "abc" },
    moduleInputs: [
      {
        moduleId: "mod-a",
        title: "Mod A",
        publications: [{ code: "MA", title: "Mod A Book", moduleId: "mod-a", moduleTitle: "Mod A", kind: "third-party" }],
        packs: [
          {
            packName: "items",
            collection: "mod-a.items",
            documentType: "Item",
            label: "Items",
            sourceBytes: 120,
            entries: [
              {
                docId: "i1",
                uuid: "Compendium.mod-a.items.Item.i1",
                document: {
                  _id: "i1",
                  name: "阳炎剑",
                  type: "weapon",
                  system: { description: { value: "@UUID[Compendium.mod-a.items.Item.i2]" } },
                },
                originalName: "Sunfire Blade",
                translated: true,
              },
              {
                docId: "i2",
                uuid: "Compendium.mod-a.items.Item.i2",
                document: { _id: "i2", name: "Scabbard", type: "equipment" },
                originalName: "Scabbard",
                translated: false,
              },
            ],
          },
        ],
      },
    ],
  });

  assert.equal(assembled.manifest.totalEntries, 2);
  assert.equal(assembled.manifest.translatedEntries, 1);
  assert.deepEqual(assembled.depsMap["Compendium.mod-a.items.Item.i1"], ["Compendium.mod-a.items.Item.i2"]);
  assert.equal(assembled.manifest.contentHash.length, 64);

  const date = new Date(2026, 11, 1);
  assert.equal(suggestSnapshotId([], date), "vault-2026-12-01");
  assert.equal(suggestSnapshotId(["vault-2026-12-01", "vault-2026-12-01-2"], date), "vault-2026-12-01-3");

  const reg1 = mergeRegistrySnapshot(
    { schemaVersion: 1, activeSnapshotId: null, updatedAt: new Date(0).toISOString(), snapshots: [] },
    assembled.registryEntry,
    { activate: true, updatedAt: builtAt },
  );
  assert.equal(reg1.activeSnapshotId, "vault-2026-12-01");

  const secondEntry = { ...assembled.registryEntry, snapshotId: "vault-2026-12-02", builtAt: "2026-12-02T00:00:00.000Z" };
  const reg2 = mergeRegistrySnapshot(reg1, secondEntry, { activate: false, updatedAt: "2026-12-02T00:00:00.000Z" });
  assert.equal(reg2.activeSnapshotId, "vault-2026-12-01");
  assert.equal(reg2.snapshots.length, 2);

  assert.throws(() => archiveRegistrySnapshot(reg2, "vault-2026-12-01"), /Cannot archive active snapshot/);
  assert.throws(
    () => archiveRegistrySnapshot(reg2, "vault-2026-12-01", { promoteDefaultTo: "vault-2026-12-01" }),
    /Cannot promote invalid or missing snapshot/,
  );
  assert.throws(
    () => archiveRegistrySnapshot(reg2, "vault-2026-12-01", { promoteDefaultTo: "missing-id" }),
    /Cannot promote invalid or missing snapshot/,
  );
  assert.throws(() => archiveRegistrySnapshot(reg2, "missing-id"), /not found in registry/);

  const reg3 = archiveRegistrySnapshot(reg2, "vault-2026-12-02", { updatedAt: "2026-12-03T00:00:00.000Z" });
  assert.deepEqual(
    reg3.snapshots.map(s => s.snapshotId),
    ["vault-2026-12-01"],
  );

  const reg4 = archiveRegistrySnapshot(reg2, "vault-2026-12-01", {
    promoteDefaultTo: "vault-2026-12-02",
    updatedAt: "2026-12-03T00:00:00.000Z",
  });
  assert.equal(reg4.activeSnapshotId, "vault-2026-12-02");
  assert.deepEqual(
    reg4.snapshots.map(s => s.snapshotId),
    ["vault-2026-12-02"],
  );
});
