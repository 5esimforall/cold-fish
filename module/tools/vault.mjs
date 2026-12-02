// @ts-check

import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { auditFoundryData } from "./lib/auditor.mjs";
import {
  activateVaultSnapshot,
  buildVaultSnapshot,
  deleteVaultSnapshot,
  inspectVaultSnapshot,
  listVaultSnapshots,
} from "./lib/vault-store.mjs";

const USAGE = `Cold Fish Vault CLI

Run from the installed cold-fish module directory (or pass <moduleDir>/tools/vault.mjs to node):

Usage:
  node tools/vault.mjs audit --data-root <FoundryData> --world <worldId> [--json]
  node tools/vault.mjs build --store <dir> --id <snapshotId> --data-root <FoundryData> --world <worldId> [--tiers tier1,tier2] [--modules id1,id2] [--translations-dir <dir>] [--json]
  node tools/vault.mjs list --store <dir> [--json]
  node tools/vault.mjs inspect --store <dir> --id <snapshotId> [--json]
  node tools/vault.mjs activate --store <dir> --id <snapshotId> [--json]
  node tools/vault.mjs delete --store <dir> --id <snapshotId> [--active <activeId>] [--json]
`;

const MULTI_VALUE_FLAGS = new Set(["translations-dir"]);
const BOOLEAN_FLAGS = new Set(["json"]);

/**
 * Parse CLI arguments into command and typed flag values.
 * @param {readonly string[]} argv
 * @returns {{ command: string, flags: Record<string, string | boolean | string[]> }}
 */
export function parseCliArgs(argv) {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) {
    return { command: "help", flags: {} };
  }
  const [command, ...rest] = argv;
  /** @type {Record<string, string | boolean | string[]>} */
  const flags = {};

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument "${token}"`);
    }
    const eqIdx = token.indexOf("=");
    const key = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    if (!key) {
      throw new Error('Invalid empty "--" flag');
    }
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }

    const value = eqIdx === -1 ? rest[i + 1] : token.slice(eqIdx + 1);
    if (value === undefined || (eqIdx === -1 && value.startsWith("--"))) {
      throw new Error(`Missing value for flag "--${key}"`);
    }
    if (eqIdx === -1) i += 1;

    if (MULTI_VALUE_FLAGS.has(key)) {
      const list = Array.isArray(flags[key]) ? flags[key] : [];
      list.push(value);
      flags[key] = list;
    } else {
      flags[key] = value;
    }
  }

  return { command, flags };
}

/**
 * @param {Record<string, string | boolean | string[]>} flags
 * @param {string} name
 * @returns {string}
 */
function requireFlag(flags, name) {
  const val = flags[name];
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`Missing required flag "--${name}"`);
  }
  return val.trim();
}

/**
 * @param {Record<string, string | boolean | string[]>} flags
 * @param {string} name
 * @returns {string | null}
 */
function optionalFlag(flags, name) {
  const val = flags[name];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

/**
 * @param {Record<string, string | boolean | string[]>} flags
 * @param {string} name
 * @returns {string[]}
 */
function csvFlag(flags, name) {
  const val = optionalFlag(flags, name);
  if (!val) return [];
  return val.split(",").map(part => part.trim()).filter(Boolean);
}

/**
 * @param {Record<string, string | boolean | string[]>} flags
 * @param {string} name
 * @returns {string[]}
 */
function multiFlag(flags, name) {
  const val = flags[name];
  if (Array.isArray(val)) return val.map(v => v.trim()).filter(Boolean);
  if (typeof val === "string" && val.trim()) return [val.trim()];
  return [];
}

/**
 * Execute the Cold Fish vault CLI with injectable output stream for unit tests.
 * @param {readonly string[]} argv
 * @param {{ stdout?: (msg: string) => void }} [options]
 * @returns {Promise<number>}
 */
export async function runVaultCli(argv, { stdout = msg => process.stdout.write(`${msg}\n`) } = {}) {
  const { command, flags } = parseCliArgs(argv);
  if (command === "help") {
    stdout(USAGE.trimEnd());
    return 0;
  }

  const asJson = Boolean(flags.json);

  switch (command) {
    case "audit": {
      const dataRoot = requireFlag(flags, "data-root");
      const worldId = requireFlag(flags, "world");
      const report = await auditFoundryData({ dataRoot, worldId });
      if (asJson) {
        stdout(JSON.stringify(report, null, 2));
      } else {
        const s = report.summary;
        stdout(
          `Audit world="${s.worldId}": installed=${s.totalInstalledModules}, enabled=${s.totalEnabledModules}, packModules=${s.totalPackModules}, thirdParty=${s.thirdPartyModules} (tier1=${s.tier1Modules}/${s.tier1Packs}p, tier2=${s.tier2Modules}/${s.tier2Packs}p, blocked=${s.blockedThirdPartyModules}/${s.blockedThirdPartyPacks}p)`,
        );
      }
      return 0;
    }

    case "build": {
      const storeDir = requireFlag(flags, "store");
      const snapshotId = requireFlag(flags, "id");
      const dataRoot = requireFlag(flags, "data-root");
      const worldId = requireFlag(flags, "world");
      const tiers = csvFlag(flags, "tiers");
      const moduleIds = csvFlag(flags, "modules");
      const translationDirs = multiFlag(flags, "translations-dir");

      const manifest = await buildVaultSnapshot({
        storeDir,
        snapshotId,
        dataRoot,
        worldId,
        tiers: tiers.length ? tiers : ["tier1", "tier2"],
        moduleIds,
        translationDirs,
      });

      if (asJson) {
        stdout(JSON.stringify(manifest, null, 2));
      } else {
        stdout(
          `Built cold vault "${manifest.snapshotId}" (${manifest.contentHash.slice(0, 12)}): modules=${manifest.includedModules.length}, packs=${manifest.packs.length}, entries=${manifest.totalEntries}, translated=${manifest.translatedEntries}, shards=${manifest.shardCount}`,
        );
      }
      return 0;
    }

    case "list": {
      const storeDir = requireFlag(flags, "store");
      const list = await listVaultSnapshots(storeDir);
      if (asJson) {
        stdout(JSON.stringify(list, null, 2));
      } else if (list.snapshots.length === 0) {
        stdout(`No snapshots found in "${storeDir}".`);
      } else {
        for (const item of list.snapshots) {
          const mark = item.active ? "*" : " ";
          stdout(
            `${mark} ${item.snapshotId}  modules=${item.moduleCount} packs=${item.packCount} entries=${item.totalEntries} translated=${item.translatedEntries} shards=${item.shardCount} hash=${item.contentHash.slice(0, 12)}`,
          );
        }
      }
      return 0;
    }

    case "inspect": {
      const storeDir = requireFlag(flags, "store");
      const snapshotId = requireFlag(flags, "id");
      const inspected = await inspectVaultSnapshot(storeDir, snapshotId);
      if (asJson) {
        stdout(JSON.stringify(inspected, null, 2));
      } else {
        stdout(
          `Snapshot "${inspected.snapshotId}" active=${inspected.active} healthy=${inspected.healthy} modules=${inspected.manifest.includedModules.length} packs=${inspected.manifest.packs.length} entries=${inspected.manifest.totalEntries} missing=${inspected.missingFiles.length}`,
        );
      }
      return inspected.healthy ? 0 : 1;
    }

    case "activate": {
      const storeDir = requireFlag(flags, "store");
      const snapshotId = requireFlag(flags, "id");
      const registry = await activateVaultSnapshot(storeDir, snapshotId);
      if (asJson) {
        stdout(JSON.stringify(registry, null, 2));
      } else {
        stdout(`Activated cold vault snapshot "${registry.activeSnapshotId}".`);
      }
      return 0;
    }

    case "delete": {
      const storeDir = requireFlag(flags, "store");
      const snapshotId = requireFlag(flags, "id");
      const activeSnapshotId = optionalFlag(flags, "active");
      const res = await deleteVaultSnapshot(storeDir, snapshotId, { activeSnapshotId });
      if (asJson) {
        stdout(JSON.stringify(res, null, 2));
      } else {
        stdout(`Deleted cold vault snapshot "${res.deleted}".`);
      }
      return 0;
    }

    default:
      throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  }
}

/**
 * Check whether this module was executed directly (resolving symlinks).
 * @returns {boolean}
 */
function isCliEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isCliEntrypoint()) {
  runVaultCli(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    err => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
