// @ts-check

import { parseCompendiumUuid, resolveIntraModuleClosure } from "../domain/closure.mjs";
import {
  buildCanonicalUuidMap,
  buildCycleBackpatch,
  isSupportedThawDocumentType,
  prepareThawDocumentData,
  SUPPORTED_THAW_DOCUMENT_TYPES,
} from "../domain/thaw-prepare.mjs";

/**
 * @typedef {import('../../../types/vault.d.ts').ColdIndexEntry} ColdIndexEntry
 * @typedef {import('../../../types/vault.d.ts').ColdThawer} ColdThawer
 * @typedef {import('../../../types/vault.d.ts').ColdVaultClient} ColdVaultClient
 * @typedef {import('../../../types/vault.d.ts').ThawDocumentSummary} ThawDocumentSummary
 * @typedef {import('../../../types/vault.d.ts').ThawOptions} ThawOptions
 * @typedef {import('../../../types/vault.d.ts').ThawPlan} ThawPlan
 * @typedef {import('../../../types/vault.d.ts').ThawPlanNode} ThawPlanNode
 * @typedef {import('../../../types/vault.d.ts').ThawResult} ThawResult
 */

const WORLD_COLLECTION_KEYS = {
  Item: "items",
  Actor: "actors",
  JournalEntry: "journal",
  RollTable: "tables",
  Scene: "scenes",
  Macro: "macros",
  Playlist: "playlists",
  Cards: "cards",
};

/**
 * Iterate values of a Foundry collection cleanly.
 * @template T
 * @param {unknown} collection
 * @returns {T[]}
 */
function collectionValues(collection) {
  if (!collection || typeof collection !== "object") return [];
  const obj = /** @type {{ values?: () => Iterable<T>, contents?: T[], [Symbol.iterator]?: () => Iterator<T> }} */ (collection);
  if (typeof obj.values === "function") return [...obj.values()];
  if (Array.isArray(obj.contents)) return obj.contents;
  if (typeof obj[Symbol.iterator] === "function") return [.../** @type {Iterable<T>} */ (collection)];
  return [];
}

/**
 * Resolve default Foundry V13 world collection by document type.
 * @param {string} documentType
 * @returns {FoundryWorldCollectionLike | null | undefined}
 */
function defaultGetWorldCollection(documentType) {
  const key = /** @type {Record<string, string>} */ (WORLD_COLLECTION_KEYS)[documentType];
  if (!key || !globalThis.game) return null;
  return /** @type {Record<string, FoundryWorldCollectionLike | undefined>} */ (globalThis.game)[key] ?? null;
}

/**
 * Resolve default Foundry V13 document class constructor by document type.
 * @param {string} documentType
 * @returns {FoundryDocumentClassLike | null | undefined}
 */
function defaultGetDocumentClass(documentType) {
  switch (documentType) {
    case "Item":
      return globalThis.Item ?? null;
    case "Actor":
      return globalThis.Actor ?? null;
    case "JournalEntry":
      return globalThis.JournalEntry ?? null;
    case "RollTable":
      return globalThis.RollTable ?? null;
    case "Scene":
      return globalThis.Scene ?? null;
    case "Macro":
      return globalThis.Macro ?? null;
    case "Playlist":
      return globalThis.Playlist ?? null;
    case "Cards":
      return globalThis.Cards ?? null;
    default:
      return null;
  }
}

/**
 * Check whether `uuidA` and `uuidB` refer to the same Compendium primary document (supporting 4- and 5-segment UUIDs).
 * @param {string | undefined} candidate
 * @param {string} targetCanonical
 * @param {string} targetShort
 * @returns {boolean}
 */
function matchesSourceUuid(candidate, targetCanonical, targetShort) {
  if (typeof candidate !== "string" || !candidate) return false;
  if (candidate === targetCanonical || candidate === targetShort) return true;
  const parsed = parseCompendiumUuid(candidate);
  if (!parsed) return false;
  const shortForm = `Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docId}`;
  return shortForm === targetShort;
}

/**
 * Create the runtime closure thawer that instantiates cold vault entries and their
 * intra-module dependencies into standard Foundry V13 world documents.
 * @param {{
 *   vaultClient: ColdVaultClient,
 *   resolveSnapshotContext: (snapshotId?: string | null) => Promise<{ storePath: string, snapshotId: string }>,
 *   getWorldCollection?: (documentType: string) => FoundryWorldCollectionLike | null | undefined,
 *   getDocumentClass?: (documentType: string) => FoundryDocumentClassLike | null | undefined,
 *   getUser?: () => { id?: string, isGM?: boolean } | null | undefined,
 *   now?: () => string,
 *   localize?: (key: string, data?: Record<string, unknown>) => string,
 * }} deps
 * @returns {ColdThawer}
 */
export function createColdThawer(deps) {
  const {
    vaultClient,
    resolveSnapshotContext,
    getWorldCollection = defaultGetWorldCollection,
    getDocumentClass = defaultGetDocumentClass,
    getUser = () => globalThis.game?.user,
    now = () => new Date().toISOString(),
    localize = key => globalThis.game?.i18n?.localize?.(key) ?? key,
  } = deps;

  /**
   * Find an existing world document previously thawed or imported from `sourceUuid`.
   * Checks `flags["cold-fish"].sourceUuid` first, then falls back to `_stats.compendiumSource`.
   * @param {string} sourceUuid
   * @param {string} documentType
   * @returns {{ uuid: string, id: string, document: unknown } | null}
   */
  function findExistingWorldDocument(sourceUuid, documentType) {
    if (typeof sourceUuid !== "string" || !sourceUuid.trim() || !documentType) {
      return null;
    }
    const collection = getWorldCollection(documentType);
    const docs = collectionValues(/** @type {unknown} */ (collection));
    if (docs.length === 0) return null;

    const parsed = parseCompendiumUuid(sourceUuid);
    const targetCanonical =
      parsed && parsed.docType
        ? `Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docType}.${parsed.docId}`
        : sourceUuid.trim();
    const targetShort = parsed
      ? `Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docId}`
      : sourceUuid.trim();

    for (const doc of docs) {
      const flagUuid = /** @type {{ sourceUuid?: string } | undefined} */ (doc?.flags?.["cold-fish"])?.sourceUuid;
      if (matchesSourceUuid(flagUuid, targetCanonical, targetShort)) {
        const id = String(doc.id ?? "");
        const worldUuid = typeof doc.uuid === "string" && doc.uuid ? doc.uuid : `${documentType}.${id}`;
        return { uuid: worldUuid, id, document: doc };
      }
    }

    for (const doc of docs) {
      const compSource = doc?._stats?.compendiumSource;
      if (matchesSourceUuid(compSource, targetCanonical, targetShort)) {
        const id = String(doc.id ?? "");
        const worldUuid = typeof doc.uuid === "string" && doc.uuid ? doc.uuid : `${documentType}.${id}`;
        return { uuid: worldUuid, id, document: doc };
      }
    }

    return null;
  }

  /**
   * Scan supported world collections and collect all Compendium source UUIDs already present in the world.
   * @returns {Set<string>}
   */
  function collectThawedSourceUuids() {
    /** @type {Set<string>} */
    const result = new Set();
    for (const docType of SUPPORTED_THAW_DOCUMENT_TYPES) {
      const collection = getWorldCollection(docType);
      const docs = collectionValues(/** @type {unknown} */ (collection));
      for (const doc of docs) {
        const candidates = [
          /** @type {{ sourceUuid?: string } | undefined} */ (doc?.flags?.["cold-fish"])?.sourceUuid,
          doc?._stats?.compendiumSource,
        ];
        for (const raw of candidates) {
          if (typeof raw !== "string" || !raw.trim()) continue;
          const trimmed = raw.trim();
          result.add(trimmed);
          const parsed = parseCompendiumUuid(trimmed);
          if (!parsed) continue;
          if (parsed.docType) {
            result.add(`Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docType}.${parsed.docId}`);
          }
          result.add(`Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docId}`);
        }
      }
    }
    return result;
  }

  /**
   * Build an execution plan for thawing `uuid` and its transitive intra-module dependencies.
   * @param {string} uuid
   * @param {ThawOptions} [options]
   * @returns {Promise<ThawPlan>}
   */
  async function planThaw(uuid, options = {}) {
    if (typeof uuid !== "string" || !uuid.trim()) {
      throw new Error("Target UUID must be a non-empty string");
    }
    const reuseMode = options.reuseExisting ?? "all";
    const { storePath, snapshotId } = await resolveSnapshotContext(options.snapshotId ?? null);

    const rootEntry = await vaultClient.getCatalogEntry(storePath, snapshotId, uuid.trim());
    if (!rootEntry) {
      throw new Error(`Cold vault entry not found for UUID "${uuid}" in snapshot "${snapshotId}"`);
    }

    const [catalog, depsMap] = await Promise.all([
      vaultClient.fetchCatalog(storePath, snapshotId),
      vaultClient.fetchDeps(storePath, snapshotId),
    ]);

    /** @type {Map<string, ColdIndexEntry>} */
    const byUuid = new Map();
    /** @type {Map<string, ColdIndexEntry>} */
    const byShortUuid = new Map();
    for (const entry of catalog) {
      byUuid.set(entry.uuid, entry);
      byShortUuid.set(`Compendium.${entry.moduleId}.${entry.packName}.${entry.id}`, entry);
    }

    const resolution = resolveIntraModuleClosure(
      rootEntry.uuid,
      rootEntry.moduleId,
      candidateUuid => {
        const entry = byUuid.get(candidateUuid) ?? byShortUuid.get(candidateUuid);
        if (!entry) return null;
        return depsMap[entry.uuid] ?? entry.deps ?? [];
      },
    );

    /** @type {Set<string>} */
    const seenCanonical = new Set();
    /** @type {ThawPlanNode[]} */
    const nodes = [];
    /** @type {Set<string>} */
    const unsupportedSet = new Set();
    let createCount = 0;
    let reuseCount = 0;

    for (const rawNodeUuid of resolution.orderedUuids) {
      const entry = byUuid.get(rawNodeUuid) ?? byShortUuid.get(rawNodeUuid);
      if (!entry || seenCanonical.has(entry.uuid)) continue;
      seenCanonical.add(entry.uuid);

      if (!isSupportedThawDocumentType(entry.documentType)) {
        unsupportedSet.add(entry.documentType);
      }

      const isRoot = entry.uuid === rootEntry.uuid;
      const shouldReuse = reuseMode === "all" || (reuseMode === "deps" && !isRoot);
      const existing = shouldReuse ? findExistingWorldDocument(entry.uuid, entry.documentType) : null;
      const action = existing ? "reuse" : "create";
      if (action === "reuse") {
        reuseCount += 1;
      } else {
        createCount += 1;
      }

      nodes.push({
        uuid: entry.uuid,
        collection: entry.collection,
        documentType: entry.documentType,
        name: entry.name,
        action,
        existingWorldUuid: existing?.uuid ?? null,
        isRoot,
      });
    }

    return {
      snapshotId,
      rootUuid: rootEntry.uuid,
      targetModuleId: rootEntry.moduleId,
      nodes,
      createCount,
      reuseCount,
      missing: resolution.missing,
      cycles: resolution.cycles,
      externalUuids: resolution.externalUuids,
      unsupportedTypes: [...unsupportedSet].sort(),
    };
  }

  /**
   * Thaw `uuid` and its intra-module dependency closure into standard Foundry world documents.
   * Performs atomic pre-flight checks, topological Phase-1 creation (`keepEmbeddedIds: true`),
   * Phase-2 cycle/self-reference back-patching, and best-effort rollback on failure.
   * @param {string} uuid
   * @param {ThawOptions} [options]
   * @returns {Promise<ThawResult>}
   */
  async function thawEntry(uuid, options = {}) {
    const plan = await planThaw(uuid, options);

    if (plan.unsupportedTypes.length > 0) {
      throw new Error(
        `Cannot thaw unsupported document type(s): ${plan.unsupportedTypes.join(", ")}`,
      );
    }

    if (plan.missing.length > 0 && options.allowMissingDeps !== true) {
      throw new Error(
        `Aborted thaw for "${plan.rootUuid}" due to ${plan.missing.length} missing intra-module dependencies: ${plan.missing.join(", ")}`,
      );
    }

    const createNodes = plan.nodes.filter(n => n.action === "create");
    const createTypes = [...new Set(createNodes.map(n => n.documentType))];
    const user = getUser();

    for (const docType of createTypes) {
      const DocClass = getDocumentClass(docType);
      if (!DocClass || typeof DocClass.createDocuments !== "function") {
        throw new Error(`Foundry document class "${docType}" is unavailable for world creation`);
      }
      const canCreate = user?.isGM
        ? true
        : typeof DocClass.canUserCreate === "function"
          ? Boolean(DocClass.canUserCreate(user))
          : !user;
      if (!canCreate) {
        throw new Error(`${localize("COLDFISH.Thaw.Error.PermissionDenied")} (${docType})`);
      }
    }

    const { storePath, snapshotId } = await resolveSnapshotContext(plan.snapshotId);

    /** @type {ThawDocumentSummary[]} */
    const summaries = [];
    /** @type {string[]} */
    const warnings = [];
    let reusedCount = 0;

    if (plan.missing.length > 0 && options.allowMissingDeps === true) {
      warnings.push(
        `Proceeded with missing intra-module dependencies (${plan.missing.length}): ${plan.missing.join(", ")}`,
      );
    }

    if (createNodes.length === 0) {
      let rootDoc = null;
      let rootWorldUuid = "";
      for (const node of plan.nodes) {
        const existingWorldUuid = node.existingWorldUuid ?? "";
        const worldId = existingWorldUuid.split(".").pop() ?? "";
        summaries.push({
          sourceUuid: node.uuid,
          worldUuid: existingWorldUuid,
          worldId,
          documentType: node.documentType,
          name: node.name,
          action: "reused",
        });
        reusedCount += 1;
        if (node.isRoot) {
          rootWorldUuid = existingWorldUuid;
          rootDoc = findExistingWorldDocument(node.uuid, node.documentType)?.document ?? null;
        }
      }
      if (options.openSheet === true) {
        const sheet = /** @type {{ sheet?: { render?: (force?: boolean) => unknown } } | null} */ (rootDoc)?.sheet;
        sheet?.render?.(true);
      }
      return {
        snapshotId,
        rootSourceUuid: plan.rootUuid,
        rootWorldUuid,
        rootDocument: rootDoc,
        documents: summaries,
        createdCount: 0,
        reusedCount,
        cyclePatchedCount: 0,
        externalUuids: plan.externalUuids,
        missing: plan.missing,
        warnings,
      };
    }

    const manifest = await vaultClient.fetchManifest(storePath, snapshotId);
    const thawedAt = now();

    /** @type {Array<{ sourceUuid: string, worldUuid: string }>} */
    const pairList = [];
    /** @type {Map<string, string>} */
    const shortIdMap = new Map();

    for (const node of plan.nodes) {
      if (node.action === "reuse" && node.existingWorldUuid) {
        pairList.push({ sourceUuid: node.uuid, worldUuid: node.existingWorldUuid });
        const srcId = node.uuid.split(".").pop();
        const dstId = node.existingWorldUuid.split(".").pop();
        if (srcId && dstId) {
          shortIdMap.set(srcId, dstId);
        }
      }
    }

    /** @type {FoundryWorldDocumentLike[]} */
    const createdDocsForRollback = [];
    /** @type {Array<{
     *   node: ThawPlanNode,
     *   rawDoc: Record<string, unknown>,
     *   indexEntry: ColdIndexEntry,
     *   beforeUuidMap: Map<string, string>,
     *   worldDoc: FoundryWorldDocumentLike,
     *   summary: ThawDocumentSummary,
     * }>} */
    const createdEntries = [];

    let rootDoc = null;
    let rootWorldUuid = "";
    let cyclePatchedCount = 0;

    try {
      // Phase 1: create all missing documents in strict topological order
      for (const node of plan.nodes) {
        if (node.action === "reuse") {
          const existingWorldUuid = node.existingWorldUuid ?? "";
          const worldId = existingWorldUuid.split(".").pop() ?? "";
          summaries.push({
            sourceUuid: node.uuid,
            worldUuid: existingWorldUuid,
            worldId,
            documentType: node.documentType,
            name: node.name,
            action: "reused",
          });
          reusedCount += 1;
          if (node.isRoot) {
            rootWorldUuid = existingWorldUuid;
            rootDoc = findExistingWorldDocument(node.uuid, node.documentType)?.document ?? null;
          }
          continue;
        }

        const readRes = await vaultClient.readDocument(storePath, snapshotId, node.uuid);
        const beforeUuidMap = buildCanonicalUuidMap(pairList);
        const prepared = prepareThawDocumentData(readRes.document, readRes.entry, {
          snapshotId,
          contentHash: manifest.contentHash,
          rootSourceUuid: plan.rootUuid,
          role: node.isRoot ? "root" : "dependency",
          folderId: options.folderId ?? null,
          thawedAt,
          uuidMap: beforeUuidMap,
          shortIdMap,
        });
        warnings.push(...prepared.warnings);

        const DocClass = getDocumentClass(node.documentType);
        if (!DocClass) {
          throw new Error(`Missing document class for "${node.documentType}"`);
        }

        const createdArr = await DocClass.createDocuments([prepared.data], { keepEmbeddedIds: true });
        const worldDoc = createdArr?.[0];
        if (!worldDoc || !worldDoc.id) {
          throw new Error(`Foundry failed to create world document for "${node.uuid}"`);
        }

        createdDocsForRollback.push(worldDoc);
        const worldId = String(worldDoc.id);
        const worldUuid =
          typeof worldDoc.uuid === "string" && worldDoc.uuid
            ? worldDoc.uuid
            : `${node.documentType}.${worldId}`;

        pairList.push({ sourceUuid: node.uuid, worldUuid });
        if (readRes.entry.id && worldId) {
          shortIdMap.set(readRes.entry.id, worldId);
        }

        /** @type {ThawDocumentSummary} */
        const summary = {
          sourceUuid: node.uuid,
          worldUuid,
          worldId,
          documentType: node.documentType,
          name: String(worldDoc.name ?? node.name),
          action: "created",
        };
        summaries.push(summary);
        createdEntries.push({
          node,
          rawDoc: readRes.document,
          indexEntry: readRes.entry,
          beforeUuidMap,
          worldDoc,
          summary,
        });

        if (node.isRoot) {
          rootWorldUuid = worldUuid;
          rootDoc = worldDoc;
        }
      }

      // Phase 2: patch cyclic or self-referential internal links after all target world IDs exist
      const fullUuidMap = buildCanonicalUuidMap(pairList);
      for (const item of createdEntries) {
        const patch = buildCycleBackpatch(
          item.rawDoc,
          item.indexEntry,
          item.node.documentType,
          item.beforeUuidMap,
          fullUuidMap,
          shortIdMap,
        );
        if (patch && typeof item.worldDoc.update === "function") {
          await item.worldDoc.update(patch);
          item.summary.updatedForCycle = true;
          cyclePatchedCount += 1;
        }
      }
    } catch (error) {
      for (let i = createdDocsForRollback.length - 1; i >= 0; i -= 1) {
        try {
          await createdDocsForRollback[i]?.delete?.();
        } catch {
          // Best-effort rollback of earlier documents in failed batch
        }
      }
      throw error;
    }

    if (options.openSheet === true) {
      const sheet = /** @type {{ sheet?: { render?: (force?: boolean) => unknown } } | null} */ (rootDoc)?.sheet;
      sheet?.render?.(true);
    }

    return {
      snapshotId,
      rootSourceUuid: plan.rootUuid,
      rootWorldUuid,
      rootDocument: rootDoc,
      documents: summaries,
      createdCount: createdEntries.length,
      reusedCount,
      cyclePatchedCount,
      externalUuids: plan.externalUuids,
      missing: plan.missing,
      warnings,
    };
  }

  return {
    planThaw,
    thawEntry,
    findExistingWorldDocument,
    collectThawedSourceUuids,
  };
}
