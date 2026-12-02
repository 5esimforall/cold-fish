// @ts-check

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extractLiveCompendiumRefs, parseCompendiumUuid } from "../../scripts/domain/closure.mjs";
import { extractCompactIndexMeta } from "../../scripts/domain/ecosystem.mjs";
import {
  chooseShardBucketCount,
  isValidSnapshotId,
  shardBucketForKey,
  VAULT_SCHEMA_VERSION,
  validateVaultManifest,
  validateVaultRegistry,
} from "../../scripts/domain/vault-contract.mjs";
import { auditFoundryData } from "./auditor.mjs";
import { applyBabeleTranslation, loadBabeleTranslations } from "./babele-merge.mjs";
import { readCompendiumDocuments } from "./leveldb-reader.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdPackSummary} ColdPackSummary
 * @typedef {import('../../../types/vault.d.ts').ColdShardPayload} ColdShardPayload
 * @typedef {import('../../../types/vault.d.ts').VaultManifest} VaultManifest
 * @typedef {import('../../../types/vault.d.ts').VaultPublicationRecord} VaultPublicationRecord
 * @typedef {import('../../../types/vault.d.ts').VaultRegistry} VaultRegistry
 * @typedef {import('../../../types/vault.d.ts').VaultRegistrySnapshotEntry} VaultRegistrySnapshotEntry
 * @typedef {import('../../../types/vault.d.ts').VaultSnapshotInspectResult} VaultSnapshotInspectResult
 * @typedef {import('../../../types/vault.d.ts').VaultSnapshotListItem} VaultSnapshotListItem
 * @typedef {import('../../../types/vault.d.ts').VaultSnapshotListResult} VaultSnapshotListResult
 */

const REGISTRY_FILE = "registry.json";

/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function exists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} filePath
 * @param {unknown} data
 */
async function writeJsonAtomic(filePath, data) {
  const dir = join(filePath, "..");
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmpPath, filePath);
}

/**
 * Compute deterministic SHA-256 digest of a module's manifest and pack directory file sizes.
 * @param {string} moduleDir
 * @param {readonly { path?: string }[]} packs
 * @returns {Promise<string>}
 */
async function computeModuleSourceDigest(moduleDir, packs) {
  const hash = createHash("sha256");
  const manifestBytes = await readFile(join(moduleDir, "module.json"));
  hash.update(manifestBytes);
  for (const pack of [...packs].sort((a, b) => String(a.path ?? "").localeCompare(String(b.path ?? "")))) {
    if (typeof pack.path !== "string") continue;
    const pdir = join(moduleDir, pack.path);
    if (!(await exists(pdir))) continue;
    for (const fn of (await readdir(pdir)).sort()) {
      if (fn === "LOCK" || fn === "LOG" || fn === "LOG.old") continue;
      const info = await stat(join(pdir, fn));
      if (info.isFile()) {
        hash.update(`${pack.path}/${fn}:${info.size}\n`);
      }
    }
  }
  return hash.digest("hex");
}

/**
 * @param {Record<string, any>} docData
 * @returns {string | null}
 */
function pickDocumentImage(docData) {
  if (typeof docData.img === "string" && docData.img.trim()) return docData.img.trim();
  if (typeof docData.thumb === "string" && docData.thumb.trim()) return docData.thumb.trim();
  if (typeof docData.background?.src === "string" && docData.background.src.trim()) return docData.background.src.trim();
  return null;
}

/**
 * Extract, normalize to canonical 5-segment form, deduplicate, and sort intra-module dependencies
 * from a post-Babele-merge document.
 * @param {{
 *   uuid: string,
 *   moduleId: string,
 *   documentType: string,
 *   docData: Record<string, any>,
 *   collectionToDocType: ReadonlyMap<string, string>,
 *   journalIdToCanonicalUuid: ReadonlyMap<string, string>,
 * }} params
 * @returns {string[]}
 */
function extractIntraModuleDeps({
  uuid,
  moduleId,
  documentType,
  docData,
  collectionToDocType,
  journalIdToCanonicalUuid,
}) {
  /** @type {string[]} */
  const candidates = [];

  for (const ref of extractLiveCompendiumRefs(docData)) {
    if (ref.parts.moduleId === moduleId) {
      candidates.push(ref.uuid);
    }
  }

  if (documentType === "RollTable" && Array.isArray(docData.results)) {
    for (const res of docData.results) {
      if (!res || typeof res !== "object") continue;
      const rawCol = typeof res.documentCollection === "string" ? res.documentCollection.trim() : "";
      const rawDocId = typeof res.documentId === "string" ? res.documentId.trim() : "";
      if (!rawCol || !rawDocId) continue;
      const collection = rawCol.startsWith("Compendium.") ? rawCol.slice("Compendium.".length) : rawCol;
      const targetDocType = collectionToDocType.get(collection);
      if (targetDocType) {
        candidates.push(`Compendium.${collection}.${targetDocType}.${rawDocId}`);
      }
    }
  }

  if (documentType === "Scene" && Array.isArray(docData.notes)) {
    for (const note of docData.notes) {
      if (!note || typeof note !== "object" || typeof note.entryId !== "string") continue;
      const rawEntryId = note.entryId.trim();
      if (!rawEntryId) continue;
      const parsedEntry = parseCompendiumUuid(rawEntryId);
      if (parsedEntry) {
        if (parsedEntry.moduleId === moduleId) {
          candidates.push(parsedEntry.raw);
        }
      } else {
        const canonicalJournal = journalIdToCanonicalUuid.get(rawEntryId);
        if (canonicalJournal) {
          candidates.push(canonicalJournal);
        }
      }
    }
  }

  /** @type {Set<string>} */
  const normalized = new Set();
  for (const rawUuid of candidates) {
    const parsed = parseCompendiumUuid(rawUuid);
    if (!parsed || parsed.moduleId !== moduleId) continue;
    const collection = `${parsed.moduleId}.${parsed.packName}`;
    const docType = parsed.docType ?? collectionToDocType.get(collection) ?? null;
    const canonical = docType
      ? `Compendium.${collection}.${docType}.${parsed.docId}`
      : `Compendium.${collection}.${parsed.docId}`;
    if (canonical !== uuid) {
      normalized.add(canonical);
    }
  }

  return [...normalized].sort();
}

/**
 * Read registry.json safely, returning an empty registry if missing.
 * @param {string} storeDir
 * @returns {Promise<VaultRegistry>}
 */
export async function readVaultRegistry(storeDir) {
  const regPath = join(storeDir, REGISTRY_FILE);
  if (!(await exists(regPath))) {
    return {
      schemaVersion: VAULT_SCHEMA_VERSION,
      activeSnapshotId: null,
      updatedAt: new Date(0).toISOString(),
    };
  }
  const raw = JSON.parse(await readFile(regPath, "utf8"));
  return validateVaultRegistry(raw);
}

/**
 * Build an immutable cold vault snapshot from eligible third-party packs in `dataRoot`.
 * @param {{
 *   storeDir: string,
 *   snapshotId: string,
 *   dataRoot: string,
 *   worldId: string,
 *   tiers?: readonly string[],
 *   moduleIds?: readonly string[],
 *   translationDirs?: readonly string[],
 *   builtAt?: string,
 * }} options
 * @returns {Promise<VaultManifest>}
 */
export async function buildVaultSnapshot(options) {
  const {
    storeDir,
    snapshotId,
    dataRoot,
    worldId,
    tiers = ["tier1", "tier2"],
    moduleIds = [],
    translationDirs = [],
    builtAt = new Date().toISOString(),
  } = options;

  if (!isValidSnapshotId(snapshotId)) {
    throw new Error(`Invalid snapshot id "${String(snapshotId)}"`);
  }

  await mkdir(storeDir, { recursive: true });
  const targetDir = join(storeDir, snapshotId);
  if (await exists(targetDir)) {
    throw new Error(`Snapshot "${snapshotId}" already exists in "${storeDir}" (snapshots are immutable)`);
  }

  const auditReport = await auditFoundryData({ dataRoot, worldId });
  const recordById = new Map(auditReport.modules.map(m => [m.moduleId, m]));

  /** @type {import('../../../types/vault.d.ts').ModuleAuditRecord[]} */
  let selectedRecords = [];
  const uniqueModuleIds = [...new Set(moduleIds)];
  if (uniqueModuleIds.length > 0) {
    for (const modId of uniqueModuleIds) {
      const rec = recordById.get(modId);
      if (!rec) {
        throw new Error(`Requested module "${modId}" not found among pack-bearing modules`);
      }
      if (!rec.decision.eligible) {
        const reasons = rec.decision.blockers.map(b => `${b.code}: ${b.detail}`).join("; ");
        throw new Error(`Module "${modId}" is blocked from cold migration (${reasons})`);
      }
      selectedRecords.push(rec);
    }
  } else {
    const allowedTiers = new Set(tiers);
    selectedRecords = auditReport.modules.filter(
      rec => rec.role === "third-party" && rec.decision.eligible && allowedTiers.has(rec.decision.tier),
    );
  }

  selectedRecords.sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  if (selectedRecords.length === 0) {
    throw new Error("No eligible modules matched selection for cold vault build");
  }

  const translations = await loadBabeleTranslations(translationDirs);

  /** @type {ColdIndexEntry[]} */
  const catalog = [];
  /** @type {Record<string, string[]>} */
  const depsMap = {};
  /** @type {ColdPackSummary[]} */
  const packSummaries = [];
  /** @type {VaultPublicationRecord[]} */
  const publications = [];
  /** @type {Record<string, string>} */
  const sourceDigests = {};
  /** @type {Map<string, ColdShardPayload>} */
  const shardFiles = new Map();
  let translatedEntries = 0;

  for (const modRec of selectedRecords) {
    const modDir = join(dataRoot, "modules", modRec.dirName);
    const modManifest = JSON.parse((await readFile(join(modDir, "module.json"), "utf8")).replace(/^\uFEFF/, ""));
    const modTitle = String(modManifest.title ?? modRec.title ?? modRec.moduleId).trim() || modRec.moduleId;
    const modSourceBooks = modManifest.flags?.dnd5e?.sourceBooks;
    if (modSourceBooks && typeof modSourceBooks === "object" && !Array.isArray(modSourceBooks)) {
      for (const [rawCode, rawInfo] of Object.entries(modSourceBooks)) {
        const code = String(rawCode).trim();
        if (!code) continue;
        const pubTitle =
          typeof rawInfo === "string"
            ? rawInfo.trim()
            : typeof rawInfo?.label === "string"
              ? rawInfo.label.trim()
              : typeof rawInfo?.title === "string"
                ? rawInfo.title.trim()
                : code;
        publications.push({
          code,
          title: pubTitle || code,
          moduleId: modRec.moduleId,
          moduleTitle: modTitle,
          kind: "third-party",
        });
      }
    }
    const modPacks = Array.isArray(modManifest.packs) ? modManifest.packs : [];
    sourceDigests[modRec.moduleId] = await computeModuleSourceDigest(modDir, modPacks);

    /** @type {Map<string, string>} */
    const collectionToDocType = new Map();
    /** @type {Map<string, string>} */
    const journalIdToCanonicalUuid = new Map();
    /**
     * @type {Array<{
     *   packDef: Record<string, any>,
     *   collection: string,
     *   documentType: string,
     *   packTrans: { label?: string, entries?: Record<string, any> } | null,
     *   bucketCount: number,
     *   sourceBytes: number,
     *   entries: Array<{
     *     docId: string,
     *     uuid: string,
     *     merged: ReturnType<typeof applyBabeleTranslation>,
     *   }>,
     * }>}
     */
    const preparedPacks = [];

    // Pass 1: Read all packs of the module, apply Babele translations, and build lookup indices.
    for (const packDef of [...modPacks].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
      if (typeof packDef?.name !== "string" || typeof packDef?.path !== "string") continue;
      const collection = `${modRec.moduleId}.${packDef.name}`;
      const documentType = String(packDef.type ?? "Item");
      const packDir = join(modDir, packDef.path);
      if (!(await exists(packDir))) continue;

      collectionToDocType.set(collection, documentType);

      const { documents } = await readCompendiumDocuments(packDir);
      const bucketCount = chooseShardBucketCount(documents.length);
      const packTrans = translations.get(collection) ?? null;

      let sourceBytes = 0;
      for (const fn of await readdir(packDir)) {
        if (fn === "LOCK" || fn === "LOG" || fn === "LOG.old") continue;
        const info = await stat(join(packDir, fn));
        if (info.isFile()) sourceBytes += info.size;
      }

      const entries = [];
      for (const entry of documents) {
        const docId = entry.id;
        const uuid = `Compendium.${collection}.${documentType}.${docId}`;
        const merged = applyBabeleTranslation(entry.data, packTrans, { documentType });
        if (merged.translated) {
          translatedEntries += 1;
        }
        if (documentType === "JournalEntry" && !journalIdToCanonicalUuid.has(docId)) {
          journalIdToCanonicalUuid.set(docId, uuid);
        }
        entries.push({ docId, uuid, merged });
      }

      preparedPacks.push({
        packDef,
        collection,
        documentType,
        packTrans,
        bucketCount,
        sourceBytes,
        entries,
      });
    }

    // Pass 2: Extract normalized intra-module dependencies from translated documents and emit shards.
    for (const pack of preparedPacks) {
      const { packDef, collection, documentType, packTrans, bucketCount, sourceBytes, entries } = pack;
      /** @type {Map<string, Record<string, Record<string, unknown>>>} */
      const byBucket = new Map();

      for (const { docId, uuid, merged } of entries) {
        const intraDeps = extractIntraModuleDeps({
          uuid,
          moduleId: modRec.moduleId,
          documentType,
          docData: merged.document,
          collectionToDocType,
          journalIdToCanonicalUuid,
        });

        if (intraDeps.length > 0) {
          depsMap[uuid] = intraDeps;
        }

        const bucketId = shardBucketForKey(uuid, bucketCount);
        const shardPath = `shards/${collection}/${bucketId}.json`;
        let bucketEntries = byBucket.get(bucketId);
        if (!bucketEntries) {
          bucketEntries = {};
          byBucket.set(bucketId, bucketEntries);
        }
        bucketEntries[uuid] = merged.document;

        const compactMeta = extractCompactIndexMeta(merged.document, documentType);
        catalog.push({
          uuid,
          collection,
          moduleId: modRec.moduleId,
          packName: packDef.name,
          documentType,
          id: docId,
          name: typeof merged.document.name === "string" ? merged.document.name : docId,
          originalName: merged.originalName,
          img: pickDocumentImage(merged.document),
          shardPath,
          deps: intraDeps,
          ...(compactMeta ? { meta: compactMeta } : {}),
        });
      }

      const packShardPaths = [];
      for (const bucketId of [...byBucket.keys()].sort()) {
        const shardPath = `shards/${collection}/${bucketId}.json`;
        packShardPaths.push(shardPath);
        shardFiles.set(shardPath, {
          schemaVersion: VAULT_SCHEMA_VERSION,
          collection,
          shardId: bucketId,
          entries: byBucket.get(bucketId) ?? {},
        });
      }

      const sourceBook =
        typeof packDef.flags?.dnd5e?.sourceBook === "string" && packDef.flags.dnd5e.sourceBook.trim()
          ? packDef.flags.dnd5e.sourceBook.trim()
          : undefined;
      packSummaries.push({
        moduleId: modRec.moduleId,
        moduleTitle: modTitle,
        packName: packDef.name,
        collection,
        documentType,
        label: String(packTrans?.label ?? packDef.label ?? packDef.name),
        ...(sourceBook ? { sourceBook } : {}),
        entryCount: entries.length,
        shardFiles: packShardPaths,
        sourceBytes,
      });
    }
  }

  catalog.sort((a, b) => a.uuid.localeCompare(b.uuid));
  packSummaries.sort((a, b) => a.collection.localeCompare(b.collection));
  publications.sort((a, b) => a.code.localeCompare(b.code) || a.moduleId.localeCompare(b.moduleId));

  const contentHashBuilder = createHash("sha256");
  contentHashBuilder.update(JSON.stringify({ catalog, depsMap, sourceDigests }));
  for (const shardPath of [...shardFiles.keys()].sort()) {
    contentHashBuilder.update(shardPath);
    contentHashBuilder.update(JSON.stringify(shardFiles.get(shardPath)));
  }
  const contentHash = contentHashBuilder.digest("hex");

  /** @type {VaultManifest} */
  const manifest = validateVaultManifest({
    schemaVersion: VAULT_SCHEMA_VERSION,
    snapshotId,
    contentHash,
    builtAt,
    createdAt: builtAt,
    tiers: [...tiers],
    includedModules: selectedRecords.map(r => r.moduleId),
    packs: packSummaries,
    ...(publications.length > 0 ? { publications } : {}),
    totalEntries: catalog.length,
    translatedEntries,
    shardCount: shardFiles.size,
    indexPath: "index/catalog.json",
    depsPath: "index/deps.json",
    auditPath: "audit/admission.json",
    sourceDigests,
  });

  const stageDir = join(storeDir, `.staging-${snapshotId}-${randomBytes(6).toString("hex")}`);
  try {
    await mkdir(join(stageDir, "index"), { recursive: true });
    await mkdir(join(stageDir, "audit"), { recursive: true });
    await writeFile(join(stageDir, manifest.indexPath), `${JSON.stringify(catalog)}\n`, "utf8");
    await writeFile(join(stageDir, manifest.depsPath), `${JSON.stringify(depsMap, null, 2)}\n`, "utf8");
    await writeFile(join(stageDir, manifest.auditPath), `${JSON.stringify(auditReport, null, 2)}\n`, "utf8");

    for (const [relPath, payload] of shardFiles.entries()) {
      const fullShard = join(stageDir, relPath);
      await mkdir(join(fullShard, ".."), { recursive: true });
      await writeFile(fullShard, `${JSON.stringify(payload)}\n`, "utf8");
    }

    await writeFile(join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await rename(stageDir, targetDir);
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true });
    throw err;
  }

  const currentRegistry = await readVaultRegistry(storeDir);
  await syncVaultRegistry(storeDir, currentRegistry.activeSnapshotId);

  return manifest;
}

/**
 * Scan valid snapshot directories under `storeDir` and return deterministic sorted summaries.
 * @param {string} storeDir
 * @returns {Promise<VaultRegistrySnapshotEntry[]>}
 */
async function scanSnapshotEntries(storeDir) {
  if (!(await exists(storeDir))) return [];
  /** @type {VaultRegistrySnapshotEntry[]} */
  const entries = [];
  for (const entry of await readdir(storeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const manifestPath = join(storeDir, entry.name, "manifest.json");
    if (!(await exists(manifestPath))) continue;
    let manifest;
    try {
      manifest = validateVaultManifest(JSON.parse(await readFile(manifestPath, "utf8")));
    } catch {
      continue;
    }
    if (manifest.snapshotId !== entry.name) continue;
    entries.push({
      snapshotId: manifest.snapshotId,
      builtAt: manifest.builtAt,
      contentHash: manifest.contentHash,
      moduleCount: manifest.includedModules.length,
      packCount: manifest.packs.length,
      totalEntries: manifest.totalEntries,
      translatedEntries: manifest.translatedEntries,
      shardCount: manifest.shardCount,
      tiers: manifest.tiers,
    });
  }
  entries.sort((a, b) => b.builtAt.localeCompare(a.builtAt) || a.snapshotId.localeCompare(b.snapshotId));
  return entries;
}

/**
 * Synchronize `registry.json` with all immutable snapshots present in `storeDir`.
 * @param {string} storeDir
 * @param {string | null} activeSnapshotId
 * @returns {Promise<VaultRegistry>}
 */
export async function syncVaultRegistry(storeDir, activeSnapshotId) {
  await mkdir(storeDir, { recursive: true });
  const snapshots = await scanSnapshotEntries(storeDir);
  const registry = validateVaultRegistry({
    schemaVersion: VAULT_SCHEMA_VERSION,
    activeSnapshotId: activeSnapshotId ?? null,
    updatedAt: new Date().toISOString(),
    snapshots,
  });
  await writeJsonAtomic(join(storeDir, REGISTRY_FILE), registry);
  return registry;
}

/**
 * List all cold snapshots stored in `storeDir` along with active flag.
 * @param {string} storeDir
 * @returns {Promise<VaultSnapshotListResult>}
 */
export async function listVaultSnapshots(storeDir) {
  if (!(await exists(storeDir))) {
    return { storeDir, activeSnapshotId: null, snapshots: [] };
  }
  const registry = await readVaultRegistry(storeDir);
  const scanned = await scanSnapshotEntries(storeDir);
  /** @type {VaultSnapshotListItem[]} */
  const snapshots = scanned.map(item => ({
    ...item,
    active: item.snapshotId === registry.activeSnapshotId,
  }));

  return {
    storeDir,
    activeSnapshotId: registry.activeSnapshotId,
    snapshots,
  };
}

/**
 * Inspect a single snapshot manifest and verify all declared index, deps, audit, and shard files exist.
 * @param {string} storeDir
 * @param {string} snapshotId
 * @returns {Promise<VaultSnapshotInspectResult>}
 */
export async function inspectVaultSnapshot(storeDir, snapshotId) {
  if (!isValidSnapshotId(snapshotId)) {
    throw new Error(`Invalid snapshot id "${String(snapshotId)}"`);
  }
  const snapDir = join(storeDir, snapshotId);
  const manifestPath = join(snapDir, "manifest.json");
  if (!(await exists(manifestPath))) {
    throw new Error(`Snapshot "${snapshotId}" not found in "${storeDir}"`);
  }
  const manifest = validateVaultManifest(JSON.parse(await readFile(manifestPath, "utf8")));
  const registry = await readVaultRegistry(storeDir);

  /** @type {string[]} */
  const requiredFiles = [manifest.indexPath, manifest.depsPath, manifest.auditPath];
  for (const pack of manifest.packs) {
    for (const shard of pack.shardFiles) {
      requiredFiles.push(shard);
    }
  }

  /** @type {string[]} */
  const missingFiles = [];
  for (const rel of requiredFiles) {
    if (!(await exists(join(snapDir, rel)))) {
      missingFiles.push(rel);
    }
  }

  return {
    snapshotId: manifest.snapshotId,
    active: manifest.snapshotId === registry.activeSnapshotId,
    manifest,
    missingFiles,
    healthy: missingFiles.length === 0,
  };
}

/**
 * Mark `snapshotId` as the active snapshot in `registry.json` after verifying completeness.
 * @param {string} storeDir
 * @param {string} snapshotId
 * @returns {Promise<VaultRegistry>}
 */
export async function activateVaultSnapshot(storeDir, snapshotId) {
  const inspected = await inspectVaultSnapshot(storeDir, snapshotId);
  if (!inspected.healthy) {
    throw new Error(
      `Cannot activate incomplete snapshot "${snapshotId}": missing ${inspected.missingFiles.join(", ")}`,
    );
  }
  return syncVaultRegistry(storeDir, inspected.snapshotId);
}

/**
 * Delete a non-active cold snapshot from `storeDir`, refusing to remove the active snapshot.
 * @param {string} storeDir
 * @param {string} snapshotId
 * @param {{ activeSnapshotId?: string | null }} [options]
 * @returns {Promise<{ deleted: string }>}
 */
export async function deleteVaultSnapshot(storeDir, snapshotId, { activeSnapshotId = null } = {}) {
  if (!isValidSnapshotId(snapshotId)) {
    throw new Error(`Invalid snapshot id "${String(snapshotId)}"`);
  }
  const registry = await readVaultRegistry(storeDir);
  if (snapshotId === registry.activeSnapshotId || (activeSnapshotId && snapshotId === activeSnapshotId)) {
    throw new Error(`Refusing to delete active snapshot "${snapshotId}"`);
  }
  const snapDir = join(storeDir, snapshotId);
  let info;
  try {
    info = await stat(snapDir);
  } catch {
    throw new Error(`Snapshot "${snapshotId}" does not exist in "${storeDir}"`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Refusing to delete "${snapshotId}": target in "${storeDir}" is not a snapshot directory`);
  }
  await rm(snapDir, { recursive: true, force: true });
  await syncVaultRegistry(storeDir, registry.activeSnapshotId);
  return { deleted: snapshotId };
}
