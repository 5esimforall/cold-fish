import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseCliArgs, runVaultCli } from "../module/tools/vault.mjs";
import { packageModules } from "../tools/package.mjs";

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

async function createPurePackFixture(dataRoot, worldId = "w1") {
  const worldDir = join(dataRoot, "worlds", worldId);
  await mkdir(join(worldDir, "data", "settings"), { recursive: true });
  await mkdir(join(dataRoot, "systems", "dnd5e"), { recursive: true });
  await writeFile(join(dataRoot, "systems", "dnd5e", "system.json"), JSON.stringify({ id: "dnd5e", packs: [] }));
  await writeFile(join(worldDir, "world.json"), JSON.stringify({ id: worldId, packs: [] }));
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
}

test("vault CLI end-to-end lifecycle: audit -> build -> list -> inspect -> activate -> delete protection", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "coldfish-cli-"));
  const dataRoot = join(rootDir, "Data");
  const storeDir = join(rootDir, "vault-store");

  try {
    await createPurePackFixture(dataRoot, "w1");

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

test("packaged cold-fish archive runs vault CLI standalone outside repo and through symlink", async () => {
  const workRoot = await mkdtemp(join(tmpdir(), "coldfish-pkg-cli-"));
  const distDir = join(workRoot, "dist");
  const extractDir = join(workRoot, "extracted");
  const unrelatedCwd = join(workRoot, "elsewhere");
  const dataRoot = join(workRoot, "FoundryData");
  const storeDir = join(dataRoot, "cold-fish");
  const linkDir = join(workRoot, "linked-cold-fish");

  try {
    const archives = await packageModules(distDir);
    assert.equal(archives.length, 1);
    const [archive] = archives;

    await mkdir(extractDir, { recursive: true });
    await mkdir(unrelatedCwd, { recursive: true });
    execFileSync("unzip", ["-q", archive, "-d", extractDir]);

    const extractedModDir = join(extractDir, "cold-fish");
    const extractedVaultPath = join(extractedModDir, "tools", "vault.mjs");

    for (const relPath of [
      "README.md",
      "tools/vault.mjs",
      "tools/lib/auditor.mjs",
      "tools/lib/babele-merge.mjs",
      "tools/lib/leveldb-reader.mjs",
      "tools/lib/vault-store.mjs",
    ]) {
      const info = await stat(join(extractedModDir, relPath));
      assert.ok(info.isFile(), `Expected packaged file ${relPath}`);
    }

    for (const devScript of ["check.mjs", "package.mjs", "sync-shared.mjs", "workspace.mjs"]) {
      await assert.rejects(() => stat(join(extractedModDir, "tools", devScript)));
    }

    await createPurePackFixture(dataRoot, "w1");
    const runStandaloneCli = (vaultScriptPath, args) =>
      execFileSync(process.execPath, [vaultScriptPath, ...args], {
        cwd: unrelatedCwd,
        encoding: "utf8",
      });

    const helpOut = runStandaloneCli(extractedVaultPath, ["--help"]);
    assert.match(helpOut, /Cold Fish Vault CLI/);
    assert.match(helpOut, /node tools\/vault\.mjs/);

    const auditJson = JSON.parse(
      runStandaloneCli(extractedVaultPath, ["audit", "--data-root", dataRoot, "--world", "w1", "--json"]),
    );
    assert.equal(auditJson.summary.tier1Modules, 1);

    const buildJson = JSON.parse(
      runStandaloneCli(extractedVaultPath, [
        "build",
        "--store",
        storeDir,
        "--id",
        "v-standalone",
        "--data-root",
        dataRoot,
        "--world",
        "w1",
        "--json",
      ]),
    );
    assert.equal(buildJson.totalEntries, 1);

    const activateOut = runStandaloneCli(extractedVaultPath, [
      "activate",
      "--store",
      storeDir,
      "--id",
      "v-standalone",
    ]);
    assert.match(activateOut, /v-standalone/);

    const inspectJson = JSON.parse(
      runStandaloneCli(extractedVaultPath, ["inspect", "--store", storeDir, "--id", "v-standalone", "--json"]),
    );
    assert.equal(inspectJson.healthy, true);

    await symlink(extractedModDir, linkDir);
    const listJson = JSON.parse(
      runStandaloneCli(join(linkDir, "tools", "vault.mjs"), ["list", "--store", storeDir, "--json"]),
    );
    assert.equal(listJson.activeSnapshotId, "v-standalone");
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
});
