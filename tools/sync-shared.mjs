// @ts-check

import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { root } from "./workspace.mjs";

const sharedRepoRoot = resolve(root, "../fvtt-virtual-bridge");

/**
 * Sync shared bridge modules from sibling `fvtt-virtual-bridge` into `cold-fish`,
 * or verify parity when `check` is true. Skips cleanly in standalone checkouts.
 * @param {{ check?: boolean }} [options]
 */
export async function syncShared({ check = false } = {}) {
  const syncScript = join(sharedRepoRoot, "tools/sync.mjs");
  try {
    await access(syncScript);
  } catch {
    return { skipped: true, updated: [], checked: [] };
  }
  const { syncVirtualBridge } = await import(pathToFileURL(syncScript).href);
  const res = await syncVirtualBridge({
    sourceRoot: sharedRepoRoot,
    consumerRoot: root,
    check,
  });
  return { skipped: false, ...res };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = process.argv.includes("--check");
  const result = await syncShared({ check });
  if (result.skipped) {
    console.log("Skipped shared sync: sibling fvtt-virtual-bridge not found");
  } else if (check) {
    console.log(`Verified ${result.checked.length} shared virtual-bridge files in cold-fish`);
  } else {
    console.log(
      `Synced ${result.checked.length} shared virtual-bridge files (${result.updated.length} updated) in cold-fish`,
    );
  }
}
