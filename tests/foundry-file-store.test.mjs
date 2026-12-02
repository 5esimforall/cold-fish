import test from "node:test";
import assert from "node:assert/strict";

import { createFoundryVaultStore } from "../module/scripts/runtime/foundry-file-store.mjs";

function createMockFilePicker(options = {}) {
  const dirs = new Set(options.initialDirs ?? []);
  const files = new Map(options.initialFiles ?? []);
  const createdDirs = [];
  const uploads = [];

  const api = {
    async browse(_source, target) {
      const prefix = target ? `${target}/` : "";
      const childDirs = new Set();
      for (const dir of dirs) {
        if (!target && !dir.includes("/")) childDirs.add(dir);
        else if (dir.startsWith(prefix)) {
          const rest = dir.slice(prefix.length);
          if (rest && !rest.includes("/")) childDirs.add(dir);
        }
      }
      const childFiles = [];
      for (const filePath of files.keys()) {
        if (filePath.startsWith(prefix)) {
          const rest = filePath.slice(prefix.length);
          if (rest && !rest.includes("/")) childFiles.push(filePath);
        }
      }
      return { dirs: [...childDirs], files: childFiles };
    },
    async createDirectory(_source, target) {
      if (options.onCreateDirectory) {
        await options.onCreateDirectory(target);
      }
      createdDirs.push(target);
      if (dirs.has(target)) {
        throw new Error(`EEXIST: directory already exists ${target}`);
      }
      dirs.add(target);
      return target;
    },
    async upload(_source, dirPath, file) {
      if (options.onUpload) {
        const override = await options.onUpload(dirPath, file);
        if (override !== undefined) return override;
      }
      const text = await file.text();
      const fullPath = dirPath ? `${dirPath}/${file.name}` : file.name;
      files.set(fullPath, text);
      uploads.push(fullPath);
      return { path: fullPath };
    },
  };

  return { api, dirs, files, createdDirs, uploads };
}

test("createFoundryVaultStore deduplicates nested directory creation, tolerates EEXIST, and cleans failed promises", async () => {
  let failOnce = true;
  const fp = createMockFilePicker({
    initialDirs: ["cold-fish"],
    async onCreateDirectory(target) {
      if (failOnce && target === "cold-fish/snap-1/shards") {
        failOnce = false;
        throw new Error("Transient network error");
      }
    },
  });

  const store = createFoundryVaultStore({
    storePath: "cold-fish",
    filePicker: fp.api,
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });

  await assert.rejects(
    () => store.writeSnapshotFile("snap-1", "shards/mod.items/00.json", "{}"),
    /Transient network error/,
  );

  // Retry succeeds cleanly and concurrent uploads share directory creation promises
  await Promise.all([
    store.writeSnapshotFile("snap-1", "shards/mod.items/00.json", '{"a":1}'),
    store.writeSnapshotFile("snap-1", "shards/mod.items/01.json", '{"a":2}'),
    store.writeSnapshotFile("snap-1", "index/catalog.json", "[]"),
  ]);

  assert.equal(fp.createdDirs.filter(d => d === "cold-fish/snap-1/shards/mod.items").length, 1);
  assert.equal(fp.files.get("cold-fish/snap-1/shards/mod.items/00.json"), '{"a":1}');
  assert.equal(fp.files.get("cold-fish/snap-1/index/catalog.json"), "[]");
});

test("createFoundryVaultStore validates upload responses, path traversal, snapshotExists, and readRegistry errors", async () => {
  const fpSilentFail = createMockFilePicker({
    onUpload: async () => ({}),
  });
  const storeSilent = createFoundryVaultStore({
    storePath: "cold-fish",
    filePicker: fpSilentFail.api,
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });

  await assert.rejects(
    () => storeSilent.writeSnapshotFile("snap-1", "manifest.json", "{}"),
    /Failed to upload/,
  );
  await assert.rejects(
    () => storeSilent.writeSnapshotFile("snap-1", "../escape.json", "{}"),
    /Unsafe snapshot relative path/,
  );

  // Registry 404 initializes empty; 500 throws; FilePicker.browse detects unregistered manifest.json
  const fpExisting = createMockFilePicker({
    initialDirs: ["cold-fish", "cold-fish/unregistered"],
    initialFiles: [["cold-fish/unregistered/manifest.json", "{}"]],
  });
  let status = 404;
  const storeExisting = createFoundryVaultStore({
    storePath: "cold-fish",
    filePicker: fpExisting.api,
    fetchImpl: async () => {
      if (status === 404) return { ok: false, status: 404, json: async () => ({}) };
      if (status === 500) return { ok: false, status: 500, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          schemaVersion: 1,
          activeSnapshotId: "snap-reg",
          updatedAt: "2026-12-01T00:00:00.000Z",
          snapshots: [],
        }),
      };
    },
  });

  const emptyReg = await storeExisting.readRegistry();
  assert.equal(emptyReg.activeSnapshotId, null);
  assert.equal(await storeExisting.snapshotExists("unregistered"), true);
  assert.equal(await storeExisting.snapshotExists("brand-new"), false);

  status = 500;
  await assert.rejects(() => storeExisting.readRegistry(), /HTTP 500/);

  status = 200;
  const loadedReg = await storeExisting.readRegistry();
  assert.equal(loadedReg.activeSnapshotId, "snap-reg");
});
