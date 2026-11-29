import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseCliArgs, runVaultCli } from "../tools/vault.mjs";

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

async function runCliCapture(argv) {
  const lines = [];
  const code = await runVaultCli(argv, { stdout: line => lines.push(line) });
  return { code, text: lines.join("\n") };
}

test("parseCliArgs supports repeated --translations-dir and rejects missing flag values", () => {
  const parsed = parseCliArgs([
    "build",
    "--store",
    "/tmp/s",
    "--id",
    "v1",
    "--translations-dir",
    "/a",
    "--translations-dir=/b",
    "--json",
  ]);
  assert.equal(parsed.command, "build");
  assert.equal(parsed.flags.json, true);
  assert.deepEqual(parsed.flags["translations-dir"], ["/a", "/b"]);

  assert.throws(() => parseCliArgs(["list", "--store"]), /Missing value/);
});

test("vault CLI end-to-end lifecycle: audit -> build -> list -> inspect -> activate -> delete protection", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "coldfish-cli-"));
  const dataRoot = join(rootDir, "Data");
  const worldDir = join(dataRoot, "worlds", "w1");
  const storeDir = join(rootDir, "vault-store");

  try {
    await mkdir(join(worldDir, "data", "settings"), { recursive: true });
    await mkdir(join(dataRoot, "systems", "dnd5e"), { recursive: true });
    await writeFile(join(dataRoot, "systems", "dnd5e", "system.json"), JSON.stringify({ id: "dnd5e", packs: [] }));
    await writeFile(join(worldDir, "world.json"), JSON.stringify({ id: "w1", packs: [] }));
    await writeFile(
      join(worldDir, "data", "settings", "000001.log"),
      writeWalEntries([
        { key: "!settings!m", value: { key: "core.moduleConfiguration", value: JSON.stringify({ "pure-pack": true }) } },
      ]),
    );

    const modDir = join(dataRoot, "modules", "pure-pack");
    await mkdir(join(modDir, "packs", "spells"), { recursive: true });
    await writeFile(
      join(modDir, "module.json"),
      JSON.stringify({
        id: "pure-pack",
        version: "1.0.0",
        packs: [{ name: "spells", label: "Spells", type: "Item", path: "packs/spells" }],
      }),
    );
    await writeFile(
      join(modDir, "packs", "spells", "000001.log"),
      writeWalEntries([{ key: "!items!sp1", value: { _id: "sp1", name: "Cold Bolt", type: "spell" } }]),
    );

    const auditOut = await runCliCapture(["audit", "--data-root", dataRoot, "--world", "w1", "--json"]);
    assert.equal(auditOut.code, 0);
    const auditJson = JSON.parse(auditOut.text);
    assert.equal(auditJson.summary.tier1Modules, 1);

    const build1 = await runCliCapture([
      "build",
      "--store",
      storeDir,
      "--id",
      "v1",
      "--data-root",
      dataRoot,
      "--world",
      "w1",
      "--json",
    ]);
    assert.equal(build1.code, 0);
    assert.equal(JSON.parse(build1.text).totalEntries, 1);

    assert.equal((await runCliCapture(["activate", "--store", storeDir, "--id", "v1"])).code, 0);
    const listOut = await runCliCapture(["list", "--store", storeDir, "--json"]);
    assert.equal(JSON.parse(listOut.text).activeSnapshotId, "v1");

    const inspOut = await runCliCapture(["inspect", "--store", storeDir, "--id", "v1", "--json"]);
    assert.equal(JSON.parse(inspOut.text).healthy, true);

    await assert.rejects(
      () => runCliCapture(["delete", "--store", storeDir, "--id", "v1"]),
      /Refusing to delete active/,
    );

    await runCliCapture(["build", "--store", storeDir, "--id", "v2", "--data-root", dataRoot, "--world", "w1"]);
    await runCliCapture(["activate", "--store", storeDir, "--id", "v2"]);
    assert.equal((await runCliCapture(["delete", "--store", storeDir, "--id", "v1"])).code, 0);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
