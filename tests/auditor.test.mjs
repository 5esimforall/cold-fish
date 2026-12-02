import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { auditFoundryData, classifyModuleScripts } from "../module/tools/lib/auditor.mjs";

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

test("classifyModuleScripts follows export-from re-exports and blocks sibling path-prefix escapes", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "coldfish-audit-scripts-"));
  const modDir = join(rootDir, "alpha");
  const evilSiblingDir = join(rootDir, "alpha-evil");

  try {
    await mkdir(modDir, { recursive: true });
    await mkdir(evilSiblingDir, { recursive: true });

    // Case 1: export * from / export { ... } from reaches runtime script
    await writeFile(join(modDir, "entry.mjs"), 'export { helper } from "./hop1.mjs";\n');
    await writeFile(join(modDir, "hop1.mjs"), 'export * from "./hop2.mjs";\n');
    await writeFile(
      join(modDir, "hop2.mjs"),
      'export function helper() { Hooks.on("renderActorSheet", () => {}); }\n',
    );
    assert.equal(await classifyModuleScripts(modDir, ["entry.mjs"], []), "runtime");

    // Case 2: import from sibling directory sharing moduleRoot string prefix ("alpha-evil") is ignored
    await writeFile(join(evilSiblingDir, "runtime.mjs"), 'libWrapper.register("x", "y", () => {});\n');
    await writeFile(
      join(modDir, "escaped.mjs"),
      'import "../alpha-evil/runtime.mjs";\nconsole.log("glue");\n',
    );
    assert.equal(await classifyModuleScripts(modDir, ["escaped.mjs"], []), "lightweight-glue");
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test("auditFoundryData detects V12 RollTable documentCollection + documentId for cross-module blockers and intra-module counts", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "coldfish-audit-v12-"));
  const dataRoot = join(rootDir, "Data");
  const worldDir = join(dataRoot, "worlds", "w1");

  try {
    await mkdir(join(worldDir, "data", "settings"), { recursive: true });
    await mkdir(join(worldDir, "data", "tables"), { recursive: true });
    await mkdir(join(dataRoot, "systems", "dnd5e"), { recursive: true });
    await writeFile(join(dataRoot, "systems", "dnd5e", "system.json"), JSON.stringify({ id: "dnd5e", packs: [] }));
    await writeFile(join(worldDir, "world.json"), JSON.stringify({ id: "w1", packs: [] }));
    await writeFile(
      join(worldDir, "data", "settings", "000001.log"),
      writeWalEntries([
        {
          key: "!settings!cfg",
          value: {
            key: "core.moduleConfiguration",
            value: JSON.stringify({
              "target-mod": true,
              "intra-mod": true,
              "caller-mod": true,
            }),
          },
        },
      ]),
    );

    // World RollTable with inline V12 result targeting target-mod
    await writeFile(
      join(worldDir, "data", "tables", "000001.log"),
      writeWalEntries([
        {
          key: "!tables!wt1",
          value: {
            _id: "wt1",
            name: "World Loot",
            results: [
              { _id: "r1", type: 2, documentCollection: "target-mod.items", documentId: "it1" },
              { _id: "r2", type: 1, documentCollection: "Item", documentId: "worldItem1" },
            ],
          },
        },
      ]),
    );

    // target-mod (blocked by world RollTable V12 inbound ref)
    const targetDir = join(dataRoot, "modules", "target-mod");
    await mkdir(join(targetDir, "packs", "items"), { recursive: true });
    await writeFile(
      join(targetDir, "module.json"),
      JSON.stringify({
        id: "target-mod",
        packs: [{ name: "items", type: "Item", path: "packs/items" }],
      }),
    );
    await writeFile(
      join(targetDir, "packs", "items", "000001.log"),
      writeWalEntries([{ key: "!items!it1", value: { _id: "it1", name: "Relic" } }]),
    );

    // intra-mod (has V12 LevelDB-split RollTable pointing to its own pack -> eligible Tier 1 with intra counts)
    const intraDir = join(dataRoot, "modules", "intra-mod");
    await mkdir(join(intraDir, "packs", "items"), { recursive: true });
    await mkdir(join(intraDir, "packs", "tables"), { recursive: true });
    await writeFile(
      join(intraDir, "module.json"),
      JSON.stringify({
        id: "intra-mod",
        packs: [
          { name: "items", type: "Item", path: "packs/items" },
          { name: "tables", type: "RollTable", path: "packs/tables" },
        ],
      }),
    );
    await writeFile(
      join(intraDir, "packs", "items", "000001.log"),
      writeWalEntries([{ key: "!items!i1", value: { _id: "i1", name: "Potion" } }]),
    );
    await writeFile(
      join(intraDir, "packs", "tables", "000001.log"),
      writeWalEntries([
        { key: "!tables!t1", value: { _id: "t1", name: "Potions", results: ["r1"] } },
        {
          key: "!tables.results!t1.r1",
          value: { _id: "r1", type: 2, documentCollection: "intra-mod.items", documentId: "i1" },
        },
      ]),
    );

    // caller-mod (also references target-mod via split !tables.results! entry)
    const callerDir = join(dataRoot, "modules", "caller-mod");
    await mkdir(join(callerDir, "packs", "tables"), { recursive: true });
    await writeFile(
      join(callerDir, "module.json"),
      JSON.stringify({
        id: "caller-mod",
        packs: [{ name: "tables", type: "RollTable", path: "packs/tables" }],
      }),
    );
    await writeFile(
      join(callerDir, "packs", "tables", "000001.log"),
      writeWalEntries([
        { key: "!tables!ct1", value: { _id: "ct1", name: "Cross Table", results: ["cr1"] } },
        {
          key: "!tables.results!ct1.cr1",
          value: { _id: "cr1", type: 2, documentCollection: "target-mod.items", documentId: "it1" },
        },
      ]),
    );

    const report = await auditFoundryData({ dataRoot, worldId: "w1" });
    const byId = new Map(report.modules.map(m => [m.moduleId, m]));

    const target = byId.get("target-mod");
    assert.ok(target);
    assert.equal(target.decision.eligible, false);
    assert.equal(target.decision.tier, "blocked");
    assert.equal(target.decision.liveInboundRefs.length, 2);
    assert.deepEqual(
      target.decision.liveInboundRefs.map(r => r.targetUuid).sort(),
      ["Compendium.target-mod.items.it1", "Compendium.target-mod.items.it1"],
    );

    const intra = byId.get("intra-mod");
    assert.ok(intra);
    assert.equal(intra.decision.eligible, true);
    assert.equal(intra.decision.tier, "tier1");
    assert.equal(intra.docsWithIntraLiveRefs, 1);
    assert.equal(intra.intraLiveRefCount, 1);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
