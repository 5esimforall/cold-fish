// @ts-check

import {
  DEFAULT_VAULT_STORE_PATH,
  isValidSnapshotId,
  normalizeVaultStorePath,
  VAULT_SCHEMA_VERSION,
  validateVaultRegistry,
} from "../domain/vault-contract.mjs";
import { resolveDataRoute } from "./vault-loader.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdVaultClient} ColdVaultClient
 * @typedef {import('../../../types/vault.d.ts').FoundryFilePickerLike} FoundryFilePickerLike
 * @typedef {import('../../../types/vault.d.ts').VaultDataStore} VaultDataStore
 * @typedef {import('../../../types/vault.d.ts').VaultRegistry} VaultRegistry
 */

/**
 * Resolve Foundry V13's FilePicker implementation without referencing deprecated global identifiers.
 * @param {FoundryFilePickerLike | null} [override]
 * @returns {FoundryFilePickerLike}
 */
export function resolveFoundryFilePicker(override = null) {
  if (override) return override;
  const fp =
    typeof foundry !== "undefined"
      ? (foundry?.applications?.apps?.FilePicker?.implementation ?? foundry?.applications?.apps?.FilePicker)
      : null;
  if (
    !fp ||
    typeof fp.upload !== "function" ||
    typeof fp.createDirectory !== "function" ||
    typeof fp.browse !== "function"
  ) {
    throw new Error("Foundry FilePicker API is unavailable in this environment.");
  }
  return /** @type {FoundryFilePickerLike} */ (/** @type {unknown} */ (fp));
}

/**
 * Normalize a subdirectory entry returned by `FilePicker.browse` into parent-relative + full path tokens.
 * @param {string} parentDir
 * @param {string} rawEntry
 * @returns {string[]}
 */
function expandBrowseDirTokens(parentDir, rawEntry) {
  const cleaned = String(rawEntry ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!cleaned) return [];
  const out = [cleaned];
  if (parentDir && !cleaned.startsWith(`${parentDir}/`) && !cleaned.includes("/")) {
    out.push(`${parentDir}/${cleaned}`);
  }
  return out;
}

/**
 * Normalize a relative file path inside a snapshot while blocking path traversal.
 * @param {string} relPath
 * @returns {string}
 */
function sanitizeRelativeSnapshotPath(relPath) {
  const normalized = String(relPath ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.startsWith("..") || normalized.split("/").some(seg => seg === "..")) {
    throw new Error(`Unsafe snapshot relative path "${relPath}".`);
  }
  return normalized;
}

/**
 * Create a Foundry V13 Data vault store backed by `FilePicker.createDirectory`,
 * `FilePicker.browse`, and `FilePicker.upload`, guarding against silent upload failures.
 * @param {{
 *   storePath?: string,
 *   filePicker?: FoundryFilePickerLike | null,
 *   vaultClient?: Pick<ColdVaultClient, "fetchRegistry"> | null,
 *   fetchImpl?: typeof fetch,
 *   getRoute?: (relPath: string) => string,
 * }} [options]
 * @returns {VaultDataStore}
 */
export function createFoundryVaultStore({
  storePath = DEFAULT_VAULT_STORE_PATH,
  filePicker = null,
  vaultClient = null,
  fetchImpl = globalThis.fetch,
  getRoute,
} = {}) {
  const base = normalizeVaultStorePath(storePath);
  const fp = resolveFoundryFilePicker(filePicker);

  /** @type {Map<string, Promise<void>>} */
  const dirPromises = new Map();
  /** @type {Map<string, Set<string>>} */
  const knownChildrenByParent = new Map();

  /**
   * @param {string} parentDir
   * @returns {Promise<Set<string>>}
   */
  async function getKnownChildren(parentDir) {
    const existing = knownChildrenByParent.get(parentDir);
    if (existing) return existing;

    /** @type {Set<string>} */
    const children = new Set();
    try {
      const res = await fp.browse("data", parentDir);
      for (const dir of res?.dirs ?? []) {
        for (const token of expandBrowseDirTokens(parentDir, dir)) {
          children.add(token);
        }
      }
    } catch {
      // Directory may not exist yet; creation below will materialize it.
    }
    knownChildrenByParent.set(parentDir, children);
    return children;
  }

  /**
   * @param {string} segPath
   * @param {string} parentDir
   * @returns {Promise<void>}
   */
  async function ensureSegment(segPath, parentDir) {
    const inflight = dirPromises.get(segPath);
    if (inflight) return inflight;

    const task = (async () => {
      if (parentDir) {
        const grandParentSlash = parentDir.lastIndexOf("/");
        const grandParent = grandParentSlash >= 0 ? parentDir.slice(0, grandParentSlash) : "";
        await ensureSegment(parentDir, grandParent);
      }

      const known = await getKnownChildren(parentDir);
      if (known.has(segPath)) {
        return;
      }

      try {
        await fp.createDirectory("data", segPath);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!/eexist|already exists/i.test(msg)) {
          throw error;
        }
      }
      known.add(segPath);
    })();

    dirPromises.set(segPath, task);
    try {
      await task;
    } catch (error) {
      dirPromises.delete(segPath);
      throw error;
    }
  }

  /**
   * @param {string} targetDir
   */
  async function ensureDirectory(targetDir) {
    const clean = String(targetDir ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!clean) return;
    const slash = clean.lastIndexOf("/");
    const parentDir = slash >= 0 ? clean.slice(0, slash) : "";
    await ensureSegment(clean, parentDir);
  }

  /**
   * @param {string} dirPath
   * @param {string} fileName
   * @param {string} content
   */
  async function uploadJsonFile(dirPath, fileName, content) {
    const cleanDir = String(dirPath ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    await ensureDirectory(cleanDir);
    const file = new File([content], fileName, { type: "application/json" });
    const res = await fp.upload("data", cleanDir, file, {}, { notify: false });
    const ok = Boolean(
      res &&
        typeof res === "object" &&
        "path" in res &&
        typeof res.path === "string" &&
        res.path.trim().length > 0,
    );
    if (!ok) {
      throw new Error(`Failed to upload "${cleanDir}/${fileName}" via Foundry FilePicker.`);
    }
  }

  /**
   * @returns {Promise<VaultRegistry>}
   */
  async function readRegistry() {
    if (vaultClient) {
      const res = await vaultClient.fetchRegistry(base);
      if (res.ok && res.registry) return res.registry;
      if (res.notFound) {
        return {
          schemaVersion: VAULT_SCHEMA_VERSION,
          activeSnapshotId: null,
          updatedAt: new Date(0).toISOString(),
          snapshots: [],
        };
      }
      throw new Error(res.error || `Failed to read vault registry at "${base}/registry.json".`);
    }

    if (typeof fetchImpl !== "function") {
      throw new Error("Fetch API is unavailable to read vault registry.");
    }
    const url = resolveDataRoute(`${base}/registry.json`, getRoute);
    const response = await fetchImpl(url, { cache: "no-store" });
    if (response.status === 404) {
      return {
        schemaVersion: VAULT_SCHEMA_VERSION,
        activeSnapshotId: null,
        updatedAt: new Date(0).toISOString(),
        snapshots: [],
      };
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} loading ${url}`);
    }
    return validateVaultRegistry(await response.json());
  }

  /**
   * @param {string} snapshotId
   * @returns {Promise<boolean>}
   */
  async function snapshotExists(snapshotId) {
    if (!isValidSnapshotId(snapshotId)) {
      throw new Error(`Invalid snapshot ID "${snapshotId}".`);
    }
    const reg = await readRegistry();
    if (reg.snapshots?.some(entry => entry.snapshotId === snapshotId)) {
      return true;
    }
    try {
      const browseRes = await fp.browse("data", `${base}/${snapshotId}`);
      const files = browseRes?.files ?? [];
      return files.some(file => {
        const clean = String(file).replace(/\\/g, "/");
        return clean === "manifest.json" || clean.endsWith("/manifest.json");
      });
    } catch {
      return false;
    }
  }

  /**
   * @param {string} snapshotId
   * @param {string} relPath
   * @param {string} content
   */
  async function writeSnapshotFile(snapshotId, relPath, content) {
    if (!isValidSnapshotId(snapshotId)) {
      throw new Error(`Invalid snapshot ID "${snapshotId}".`);
    }
    const cleanRel = sanitizeRelativeSnapshotPath(relPath);
    const fullPath = `${base}/${snapshotId}/${cleanRel}`;
    const lastSlash = fullPath.lastIndexOf("/");
    const dirPath = fullPath.slice(0, lastSlash);
    const fileName = fullPath.slice(lastSlash + 1);
    await uploadJsonFile(dirPath, fileName, content);
  }

  /**
   * @param {VaultRegistry} registry
   */
  async function writeRegistry(registry) {
    const validated = validateVaultRegistry(registry);
    await uploadJsonFile(base, "registry.json", `${JSON.stringify(validated, null, 2)}\n`);
  }

  return {
    snapshotExists,
    readRegistry,
    writeSnapshotFile,
    writeRegistry,
  };
}
