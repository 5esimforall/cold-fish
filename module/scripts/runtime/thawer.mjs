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
 * @typedef {import('../../../types/foundry.d.ts').ColdDocumentClassLike} ColdDocumentClassLike
 * @typedef {import('../../../types/foundry.d.ts').ColdWorldCollectionLike} ColdWorldCollectionLike
 * @typedef {import('../../../types/foundry.d.ts').ColdWorldDocumentLike} ColdWorldDocumentLike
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
  if (Array.isArray(collection)) return /** @type {T[]} */ ([...collection]);
  const obj = /** @type {{ values?: () => Iterable<T>, contents?: T[], [Symbol.iterator]?: () => Iterator<T> }} */ (collection);
  if (typeof obj.values === "function") return [...obj.values()];
  if (Array.isArray(obj.contents)) return obj.contents;
  if (typeof obj[Symbol.iterator] === "function") return [.../** @type {Iterable<T>} */ (collection)];
  return [];
}

/**
 * Extract the created `_id` / `id` from an embedded document or plain mock entry.
 * @param {unknown} doc
 * @returns {string | null}
 */
function getEmbeddedDocId(doc) {
  if (!doc || typeof doc !== "object") return null;
  const record = /** @type {{ _id?: unknown, id?: unknown }} */ (doc);
  if (typeof record._id === "string" && record._id) return record._id;
  if (typeof record.id === "string" && record.id) return record.id;
  return null;
}

/**
 * Resolve an embedded subdocument's actual created `_id` on `worldDoc`.
 * Checks `rawId` first, then falls back to positional `index` when Phase 1 generated a fresh `_id`.
 * @param {unknown} collection
 * @param {readonly unknown[]} existingDocs
 * @param {string | null} rawId
 * @param {number} index
 * @returns {string | null}
 */
function resolveEmbeddedTargetId(collection, existingDocs, rawId, index) {
  if (rawId) {
    if (collection && typeof collection === "object") {
      const getter = /** @type {{ get?: (id: string) => unknown }} */ (collection).get;
      if (typeof getter === "function") {
        const directId = getEmbeddedDocId(getter.call(collection, rawId));
        if (directId) return directId;
      }
    }
    for (const candidate of existingDocs) {
      const candidateId = getEmbeddedDocId(candidate);
      if (candidateId === rawId) return candidateId;
    }
  }
  const positional = index >= 0 && index < existingDocs.length ? existingDocs[index] : null;
  return getEmbeddedDocId(positional);
}

/**
 * Resolve default Foundry V13 world folder by ID.
 * @param {string} folderId
 * @returns {ColdWorldDocumentLike | null | undefined}
 */
function defaultGetFolder(folderId) {
  const folder = typeof game !== "undefined" ? game?.folders?.get?.(folderId) : null;
  return /** @type {ColdWorldDocumentLike | null | undefined} */ (folder ?? null);
}

/**
 * Resolve default Foundry V13 world collection by document type.
 * @param {string} documentType
 * @returns {ColdWorldCollectionLike | null | undefined}
 */
function defaultGetWorldCollection(documentType) {
  const key = /** @type {Record<string, string>} */ (WORLD_COLLECTION_KEYS)[documentType];
  if (!key || typeof game === "undefined" || !game) return null;
  return (
    /** @type {Record<string, ColdWorldCollectionLike | undefined>} */ (/** @type {unknown} */ (game))[key] ?? null
  );
}

/**
 * Resolve default Foundry V13 document class constructor by document type.
 * @param {string} documentType
 * @returns {ColdDocumentClassLike | null | undefined}
 */
function defaultGetDocumentClass(documentType) {
  /** @type {unknown} */
  let docCls = null;
  switch (documentType) {
    case "Item":
      docCls = typeof Item !== "undefined" ? Item : null;
      break;
    case "Actor":
      docCls = typeof Actor !== "undefined" ? Actor : null;
      break;
    case "JournalEntry":
      docCls = typeof JournalEntry !== "undefined" ? JournalEntry : null;
      break;
    case "RollTable":
      docCls = typeof RollTable !== "undefined" ? RollTable : null;
      break;
    case "Scene":
      docCls = typeof Scene !== "undefined" ? Scene : null;
      break;
    case "Macro":
      docCls = typeof Macro !== "undefined" ? Macro : null;
      break;
    case "Playlist":
      docCls = typeof Playlist !== "undefined" ? Playlist : null;
      break;
    case "Cards":
      docCls = typeof Cards !== "undefined" ? Cards : null;
      break;
    default:
      docCls = null;
  }
  return /** @type {ColdDocumentClassLike | null} */ (docCls);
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
 *   getWorldCollection?: (documentType: string) => ColdWorldCollectionLike | null | undefined,
 *   getDocumentClass?: (documentType: string) => ColdDocumentClassLike | null | undefined,
 *   getFolder?: (folderId: string) => ColdWorldDocumentLike | null | undefined,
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
    getFolder = defaultGetFolder,
    getUser = () => (typeof game !== "undefined" ? game?.user : undefined),
    now = () => new Date().toISOString(),
    localize = (key, data) => {
      const i18n = typeof game !== "undefined" ? game?.i18n : undefined;
      if (data && typeof i18n?.format === "function") {
        /** @type {Record<string, string>} */
        const formatted = {};
        for (const [k, v] of Object.entries(data)) {
          if (v !== undefined) formatted[k] = String(v);
        }
        return i18n.format(key, formatted);
      }
      return i18n?.localize?.(key) ?? key;
    },
  } = deps;

  /**
   * Determine whether `doc` is visible to the current user (hides GM-only docs from non-GM players).
   * @param {ColdWorldDocumentLike | null | undefined} doc
   * @returns {boolean}
   */
  function isDocumentVisibleToUser(doc) {
    if (!doc) return false;
    const user = getUser();
    if (!user || user.isGM) return true;
    if (typeof doc.visible === "boolean") {
      return doc.visible;
    }
    if (typeof doc.testUserPermission === "function") {
      return Boolean(doc.testUserPermission(user, "LIMITED"));
    }
    return true;
  }

  /**
   * Resolve `options.folderId` only for matching-type root/sibling nodes and matching world Folder types.
   * @param {ThawPlanNode} node
   * @param {string | null} planRootType
   * @param {string | null} requestedFolderId
   * @returns {string | null}
   */
  function resolveNodeFolderId(node, planRootType, requestedFolderId) {
    if (!requestedFolderId) return null;
    if (!node.isRoot && node.documentType !== planRootType) return null;
    const folder = getFolder(requestedFolderId);
    if (folder && folder.type !== node.documentType) {
      return null;
    }
    return requestedFolderId;
  }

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
      const typedDoc = /** @type {ColdWorldDocumentLike} */ (doc);
      if (!isDocumentVisibleToUser(typedDoc)) continue;
      const flagUuid = /** @type {{ sourceUuid?: string } | undefined} */ (typedDoc?.flags?.["cold-fish"])?.sourceUuid;
      if (matchesSourceUuid(flagUuid, targetCanonical, targetShort)) {
        const id = String(typedDoc.id ?? "");
        const worldUuid =
          typeof typedDoc.uuid === "string" && typedDoc.uuid ? typedDoc.uuid : `${documentType}.${id}`;
        return { uuid: worldUuid, id, document: typedDoc };
      }
    }

    for (const doc of docs) {
      const typedDoc = /** @type {ColdWorldDocumentLike} */ (doc);
      if (!isDocumentVisibleToUser(typedDoc)) continue;
      const compSource = typedDoc?._stats?.compendiumSource;
      if (matchesSourceUuid(compSource, targetCanonical, targetShort)) {
        const id = String(typedDoc.id ?? "");
        const worldUuid =
          typeof typedDoc.uuid === "string" && typedDoc.uuid ? typedDoc.uuid : `${documentType}.${id}`;
        return { uuid: worldUuid, id, document: typedDoc };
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
        const typedDoc = /** @type {ColdWorldDocumentLike} */ (doc);
        if (!isDocumentVisibleToUser(typedDoc)) continue;
        const candidates = [
          /** @type {{ sourceUuid?: string } | undefined} */ (typedDoc?.flags?.["cold-fish"])?.sourceUuid,
          typedDoc?._stats?.compendiumSource,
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

    /**
     * Canonicalize 4-segment intra-module UUIDs against the catalog index while keeping embedded sub-paths.
     * @param {string} rawUuid
     * @returns {string}
     */
    const normalizeUuid = rawUuid => {
      if (typeof rawUuid !== "string") return rawUuid;
      const trimmed = rawUuid.trim();
      const parsed = parseCompendiumUuid(trimmed);
      if (!parsed) return trimmed;
      if (parsed.docType) {
        const primary = `Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docType}.${parsed.docId}`;
        if (trimmed === primary) {
          return byUuid.get(primary)?.uuid ?? trimmed;
        }
        return trimmed;
      }
      const shortUuid = `Compendium.${parsed.moduleId}.${parsed.packName}.${parsed.docId}`;
      return byShortUuid.get(shortUuid)?.uuid ?? byUuid.get(trimmed)?.uuid ?? trimmed;
    };

    const resolution = resolveIntraModuleClosure(
      rootEntry.uuid,
      rootEntry.moduleId,
      candidateUuid => {
        const entry = byUuid.get(candidateUuid) ?? byShortUuid.get(candidateUuid);
        if (!entry) return null;
        const shortUuid = `Compendium.${entry.moduleId}.${entry.packName}.${entry.id}`;
        return depsMap[entry.uuid] ?? depsMap[shortUuid] ?? entry.deps ?? [];
      },
      { normalizeUuid },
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
        if (node.documentType === "JournalEntry") {
          const srcId = node.uuid.split(".").pop();
          const dstId = node.existingWorldUuid.split(".").pop();
          if (srcId && dstId) {
            shortIdMap.set(srcId, dstId);
          }
        }
      }
    }

    const planRootType = plan.nodes.find(n => n.isRoot)?.documentType ?? null;
    const requestedFolderId =
      typeof options.folderId === "string" && options.folderId.trim()
        ? options.folderId.trim()
        : null;

    /** @type {ColdWorldDocumentLike[]} */
    const createdDocsForRollback = [];
    /** @type {Array<{
     *   node: ThawPlanNode,
     *   rawDoc: Record<string, unknown>,
     *   indexEntry: ColdIndexEntry,
     *   beforeUuidMap: Map<string, string>,
     *   worldDoc: ColdWorldDocumentLike,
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
          folderId: resolveNodeFolderId(node, planRootType, requestedFolderId),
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
        if (node.documentType === "JournalEntry" && readRes.entry.id && worldId) {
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
        if (!patch) continue;

        let didUpdate = false;
        if (Object.keys(patch.topLevelUpdate).length > 0 && typeof item.worldDoc.update === "function") {
          await item.worldDoc.update(patch.topLevelUpdate);
          didUpdate = true;
        }

        for (const colPatch of patch.embeddedUpdates) {
          const collection = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (item.worldDoc))[colPatch.fieldName];
          const existingDocs = collectionValues(collection);
          /** @type {Record<string, unknown>[]} */
          const resolvedUpdates = [];

          for (const elemPatch of colPatch.updates) {
            const targetId = resolveEmbeddedTargetId(
              collection,
              existingDocs,
              elemPatch.rawId,
              elemPatch.index,
            );
            if (!targetId) continue;
            resolvedUpdates.push({
              _id: targetId,
              ...elemPatch.fields,
            });
          }

          if (resolvedUpdates.length === 0) continue;
          if (typeof item.worldDoc.updateEmbeddedDocuments === "function") {
            await item.worldDoc.updateEmbeddedDocuments(colPatch.embeddedName, resolvedUpdates);
            didUpdate = true;
          } else if (typeof item.worldDoc.update === "function") {
            await item.worldDoc.update({ [colPatch.fieldName]: resolvedUpdates });
            didUpdate = true;
          }
        }

        if (didUpdate) {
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
