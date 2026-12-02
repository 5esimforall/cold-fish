// @ts-check

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const LEVELDB_MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]);
const LOG_BLOCK_SIZE = 32768;

/**
 * Decode an unsigned LEB128 varint without 32-bit shift truncation.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {[number, number]}
 */
export function readVarint(buf, offset) {
  if (offset < 0 || !Number.isInteger(offset)) {
    throw new Error(`Invalid varint offset ${offset}`);
  }
  let result = 0;
  let multiplier = 1;
  let pos = offset;
  while (pos < buf.length) {
    if (!Number.isSafeInteger(multiplier)) {
      throw new Error(`Varint overflow at offset ${offset}`);
    }
    const byte = buf[pos];
    pos += 1;
    result += (byte & 0x7f) * multiplier;
    if (!Number.isSafeInteger(result)) {
      throw new Error(`Varint overflow at offset ${offset}`);
    }
    if (byte < 0x80) {
      return [result, pos];
    }
    multiplier *= 128;
    if (!Number.isSafeInteger(multiplier)) {
      throw new Error(`Varint overflow at offset ${offset}`);
    }
  }
  throw new Error(`Truncated varint at offset ${offset}`);
}

/**
 * Decompress a raw Snappy block (without framing header), matching LevelDB SSTable compression=1.
 * @param {Buffer} buf
 * @returns {Buffer}
 */
export function decompressSnappyRaw(buf) {
  if (buf.length === 0) {
    throw new Error("Cannot decompress empty Snappy block");
  }
  const [uncompressedLen, startPos] = readVarint(buf, 0);
  const out = Buffer.allocUnsafe(uncompressedLen);
  let pos = startPos;
  let outPos = 0;

  while (pos < buf.length) {
    const tag = buf[pos];
    pos += 1;
    const tagType = tag & 0x03;

    if (tagType === 0) {
      const lenMinus1 = tag >>> 2;
      let literalLen;
      if (lenMinus1 < 60) {
        literalLen = lenMinus1 + 1;
      } else {
        const extraBytes = lenMinus1 - 59;
        if (pos + extraBytes > buf.length) {
          throw new Error("Truncated Snappy literal length");
        }
        let val = 0;
        for (let b = 0; b < extraBytes; b += 1) {
          val += buf[pos + b] * (2 ** (8 * b));
        }
        pos += extraBytes;
        literalLen = val + 1;
      }
      if (pos + literalLen > buf.length) {
        throw new Error("Truncated Snappy literal payload");
      }
      if (outPos + literalLen > uncompressedLen) {
        throw new Error("Snappy literal exceeds declared uncompressed length");
      }
      buf.copy(out, outPos, pos, pos + literalLen);
      pos += literalLen;
      outPos += literalLen;
      continue;
    }

    let copyLen;
    let copyOffset;
    if (tagType === 1) {
      if (pos + 1 > buf.length) {
        throw new Error("Truncated Snappy 1-byte copy offset");
      }
      copyLen = ((tag >>> 2) & 0x07) + 4;
      copyOffset = ((tag & 0xe0) << 3) | buf[pos];
      pos += 1;
    } else if (tagType === 2) {
      if (pos + 2 > buf.length) {
        throw new Error("Truncated Snappy 2-byte copy offset");
      }
      copyLen = (tag >>> 2) + 1;
      copyOffset = buf.readUInt16LE(pos);
      pos += 2;
    } else {
      if (pos + 4 > buf.length) {
        throw new Error("Truncated Snappy 4-byte copy offset");
      }
      copyLen = (tag >>> 2) + 1;
      copyOffset = buf.readUInt32LE(pos);
      pos += 4;
    }

    if (copyOffset === 0 || copyOffset > outPos) {
      throw new Error(`Invalid Snappy copy offset ${copyOffset} at output position ${outPos}`);
    }
    if (outPos + copyLen > uncompressedLen) {
      throw new Error("Snappy copy exceeds declared uncompressed length");
    }
    for (let k = 0; k < copyLen; k += 1) {
      out[outPos] = out[outPos - copyOffset];
      outPos += 1;
    }
  }

  if (outPos !== uncompressedLen) {
    throw new Error(`Snappy output length mismatch: got ${outPos}, expected ${uncompressedLen}`);
  }
  return out;
}

/**
 * Decode LevelDB 32 KiB block log records (used by WAL `.log` and `MANIFEST-*`).
 * @param {Buffer} data
 * @returns {Buffer[]}
 */
export function readLogRecords(data) {
  /** @type {Buffer[]} */
  const records = [];
  /** @type {Buffer[]} */
  let chunks = [];
  let i = 0;

  while (i + 7 <= data.length) {
    const blockLeft = LOG_BLOCK_SIZE - (i % LOG_BLOCK_SIZE);
    if (blockLeft < 7) {
      i += blockLeft;
      continue;
    }
    const len = data.readUInt16LE(i + 4);
    const type = data[i + 6];
    i += 7;

    if (type === 0 && len === 0) {
      i += (LOG_BLOCK_SIZE - (i % LOG_BLOCK_SIZE)) % LOG_BLOCK_SIZE;
      continue;
    }
    if (i + len > data.length) {
      throw new Error(`Truncated LevelDB log fragment at offset ${i}`);
    }
    const frag = data.subarray(i, i + len);
    i += len;

    if (type === 1) {
      chunks = [];
      records.push(frag);
    } else if (type === 2) {
      chunks = [frag];
    } else if (type === 3) {
      if (chunks.length > 0) {
        chunks.push(frag);
      }
    } else if (type === 4) {
      if (chunks.length > 0) {
        chunks.push(frag);
        records.push(Buffer.concat(chunks));
        chunks = [];
      }
    } else {
      throw new Error(`Unknown LevelDB log record type: ${type}`);
    }
  }

  return records;
}

/**
 * Parse a LevelDB `MANIFEST-*` file to discover live SSTable numbers and active log number.
 * @param {Buffer} data
 * @returns {{ liveFiles: Set<number>, logNumber: number | null, prevLogNumber: number | null }}
 */
export function parseManifestFile(data) {
  /** @type {Map<number, Set<number>>} */
  const filesByLevel = new Map();
  /** @type {number | null} */
  let logNumber = null;
  /** @type {number | null} */
  let prevLogNumber = null;

  for (const rec of readLogRecords(data)) {
    let i = 0;
    while (i < rec.length) {
      const [tag, afterTag] = readVarint(rec, i);
      i = afterTag;
      if (tag === 1) {
        const [len, afterLen] = readVarint(rec, i);
        if (afterLen + len > rec.length) {
          throw new Error("Truncated LevelDB MANIFEST comparator entry");
        }
        i = afterLen + len;
      } else if (tag === 2 || tag === 3 || tag === 4 || tag === 9) {
        const [val, afterVal] = readVarint(rec, i);
        i = afterVal;
        if (tag === 2) logNumber = val;
        if (tag === 9) prevLogNumber = val;
      } else if (tag === 5) {
        const [, afterLevel] = readVarint(rec, i);
        const [len, afterLen] = readVarint(rec, afterLevel);
        if (afterLen + len > rec.length) {
          throw new Error("Truncated LevelDB MANIFEST compact pointer entry");
        }
        i = afterLen + len;
      } else if (tag === 6) {
        const [level, afterLevel] = readVarint(rec, i);
        const [fileNo, afterFile] = readVarint(rec, afterLevel);
        i = afterFile;
        filesByLevel.get(level)?.delete(fileNo);
      } else if (tag === 7) {
        const [level, afterLevel] = readVarint(rec, i);
        const [fileNo, afterFile] = readVarint(rec, afterLevel);
        const [, afterSize] = readVarint(rec, afterFile);
        const [smallLen, afterSmall] = readVarint(rec, afterSize);
        if (afterSmall + smallLen > rec.length) {
          throw new Error("Truncated LevelDB MANIFEST new-file smallest key");
        }
        const [largeLen, afterLarge] = readVarint(rec, afterSmall + smallLen);
        if (afterLarge + largeLen > rec.length) {
          throw new Error("Truncated LevelDB MANIFEST new-file largest key");
        }
        i = afterLarge + largeLen;
        let levelSet = filesByLevel.get(level);
        if (!levelSet) {
          levelSet = new Set();
          filesByLevel.set(level, levelSet);
        }
        levelSet.add(fileNo);
      } else {
        throw new Error(`Unknown LevelDB MANIFEST tag ${tag}`);
      }
    }
  }

  /** @type {Set<number>} */
  const liveFiles = new Set();
  for (const levelSet of filesByLevel.values()) {
    for (const fileNo of levelSet) {
      liveFiles.add(fileNo);
    }
  }

  return { liveFiles, logNumber, prevLogNumber };
}

/**
 * Decode prefix-compressed entries inside a single LevelDB SSTable block.
 * @param {Buffer} blk
 * @returns {Array<{ key: Buffer, value: Buffer }>}
 */
function decodeBlockEntries(blk) {
  if (blk.length < 4) {
    throw new Error("Truncated SSTable block");
  }
  const numRestarts = blk.readUInt32LE(blk.length - 4);
  const end = blk.length - 4 - 4 * numRestarts;
  if (end < 0) {
    throw new Error("Invalid SSTable restart count");
  }
  const payload = blk.subarray(0, end);
  /** @type {Array<{ key: Buffer, value: Buffer }>} */
  const entries = [];
  let lastKey = Buffer.alloc(0);
  let i = 0;

  while (i < end) {
    const [shared, p1] = readVarint(payload, i);
    const [nonShared, p2] = readVarint(payload, p1);
    const [valLen, p3] = readVarint(payload, p2);
    if (shared > lastKey.length) {
      throw new Error(
        `Invalid SSTable entry at offset ${i}: shared prefix ${shared} exceeds previous key length ${lastKey.length}`,
      );
    }
    if (p3 + nonShared + valLen > end) {
      throw new Error(
        `Truncated SSTable entry at offset ${i}: requires ${nonShared + valLen} bytes, only ${end - p3} available`,
      );
    }
    const keyPart = payload.subarray(p3, p3 + nonShared);
    const valPos = p3 + nonShared;
    const value = payload.subarray(valPos, valPos + valLen);
    i = valPos + valLen;
    const key = Buffer.concat([lastKey.subarray(0, shared), keyPart]);
    entries.push({ key, value });
    lastKey = key;
  }

  return entries;
}

/**
 * Read and decompress one SSTable data/index block at `(offset, size)`.
 * @param {Buffer} fileBuf
 * @param {number} offset
 * @param {number} size
 * @returns {Buffer}
 */
function readSstableBlock(fileBuf, offset, size) {
  if (offset < 0 || size < 0 || offset + size + 1 > fileBuf.length) {
    throw new Error(`SSTable block out of bounds at offset=${offset}, size=${size}`);
  }
  const raw = fileBuf.subarray(offset, offset + size);
  const compression = fileBuf[offset + size];
  if (compression === 0) return raw;
  if (compression === 1) return decompressSnappyRaw(raw);
  throw new Error(`Unsupported LevelDB SSTable compression type: ${compression}`);
}

/**
 * Parse an `.ldb` / `.sst` SSTable buffer into internal key/value records.
 * @param {Buffer} data
 * @returns {Array<{ userKey: Buffer, seq: bigint, type: number, value: Buffer }>}
 */
export function readSstableBuffer(data) {
  if (data.length < 48) {
    throw new Error("Invalid SSTable smaller than 48-byte footer");
  }
  const footer = data.subarray(data.length - 48);
  if (!footer.subarray(40).equals(LEVELDB_MAGIC)) {
    throw new Error("Invalid LevelDB SSTable magic footer");
  }
  const [, p1] = readVarint(footer, 0);
  const [, p2] = readVarint(footer, p1);
  const [indexOffset, p3] = readVarint(footer, p2);
  const [indexSize] = readVarint(footer, p3);

  const indexBlk = readSstableBlock(data, indexOffset, indexSize);
  /** @type {Array<{ userKey: Buffer, seq: bigint, type: number, value: Buffer }>} */
  const records = [];

  for (const { value: handle } of decodeBlockEntries(indexBlk)) {
    const [blkOffset, hp1] = readVarint(handle, 0);
    const [blkSize] = readVarint(handle, hp1);
    const dataBlk = readSstableBlock(data, blkOffset, blkSize);
    for (const { key: internalKey, value } of decodeBlockEntries(dataBlk)) {
      if (internalKey.length < 8) {
        throw new Error("Invalid internal key shorter than 8 bytes");
      }
      const userKey = internalKey.subarray(0, internalKey.length - 8);
      const tag = internalKey.readBigUInt64LE(internalKey.length - 8);
      records.push({
        userKey,
        seq: tag >> 8n,
        type: Number(tag & 0xffn),
        value,
      });
    }
  }

  return records;
}

/**
 * Parse a LevelDB `.log` WriteBatch WAL buffer into internal operations.
 * @param {Buffer} data
 * @returns {Array<{ userKey: Buffer, seq: bigint, type: number, value: Buffer | null }>}
 */
export function readLogBuffer(data) {
  /** @type {Array<{ userKey: Buffer, seq: bigint, type: number, value: Buffer | null }>} */
  const records = [];
  for (const rec of readLogRecords(data)) {
    if (rec.length < 12) continue;
    const baseSeq = rec.readBigUInt64LE(0);
    const count = rec.readUInt32LE(8);
    let i = 12;
    for (let n = 0; n < count; n += 1) {
      if (i >= rec.length) {
        throw new Error(`Truncated LevelDB WriteBatch record at entry ${n}/${count}`);
      }
      const type = rec[i];
      i += 1;
      const [keyLen, afterKeyLen] = readVarint(rec, i);
      if (afterKeyLen + keyLen > rec.length) {
        throw new Error(
          `Truncated LevelDB WriteBatch key at entry ${n}/${count}: needs ${keyLen} bytes, only ${rec.length - afterKeyLen} available`,
        );
      }
      const userKey = rec.subarray(afterKeyLen, afterKeyLen + keyLen);
      i = afterKeyLen + keyLen;
      /** @type {Buffer | null} */
      let value = null;
      if (type === 1) {
        const [valLen, afterValLen] = readVarint(rec, i);
        if (afterValLen + valLen > rec.length) {
          throw new Error(
            `Truncated LevelDB WriteBatch value at entry ${n}/${count}: needs ${valLen} bytes, only ${rec.length - afterValLen} available`,
          );
        }
        value = rec.subarray(afterValLen, afterValLen + valLen);
        i = afterValLen + valLen;
      }
      records.push({
        userKey,
        seq: baseSeq + BigInt(n),
        type,
        value,
      });
    }
  }
  return records;
}

/**
 * Read a LevelDB directory read-only and return live `key -> value Buffer` entries.
 * Never opens `LOCK` files or modifies the database directory.
 * @param {string} dirPath
 * @returns {Promise<Map<string, Buffer>>}
 */
export async function readLevelDb(dirPath) {
  const entries = await readdir(dirPath);
  const fileSet = new Set(entries);

  /** @type {Set<number> | null} */
  let liveSstables = null;
  /** @type {number | null} */
  let minLogNumber = null;
  /** @type {number | null} */
  let prevLogNumber = null;

  if (fileSet.has("CURRENT")) {
    const manifestName = (await readFile(join(dirPath, "CURRENT"), "utf8")).trim();
    if (manifestName && fileSet.has(manifestName)) {
      const parsed = parseManifestFile(await readFile(join(dirPath, manifestName)));
      liveSstables = parsed.liveFiles;
      minLogNumber = parsed.logNumber;
      prevLogNumber = parsed.prevLogNumber;
    }
  }

  /** @type {Map<string, { seq: bigint, type: number, value: Buffer | null }>} */
  const best = new Map();

  for (const filename of entries.sort()) {
    const sstMatch = filename.match(/^(\d+)\.(?:ldb|sst)$/);
    const logMatch = filename.match(/^(\d+)\.log$/);

    /** @type {Array<{ userKey: Buffer, seq: bigint, type: number, value: Buffer | null }>} */
    let ops = [];
    if (sstMatch) {
      const fileNo = Number(sstMatch[1]);
      if (liveSstables && !liveSstables.has(fileNo)) {
        continue;
      }
      ops = readSstableBuffer(await readFile(join(dirPath, filename)));
    } else if (logMatch) {
      const fileNo = Number(logMatch[1]);
      if (
        minLogNumber !== null &&
        fileNo < minLogNumber &&
        (prevLogNumber === null || prevLogNumber === 0 || fileNo !== prevLogNumber)
      ) {
        continue;
      }
      const raw = await readFile(join(dirPath, filename));
      if (raw.length === 0) continue;
      ops = readLogBuffer(raw);
    } else {
      continue;
    }

    for (const op of ops) {
      const keyStr = op.userKey.toString("utf8");
      const prev = best.get(keyStr);
      if (!prev || prev.seq < op.seq) {
        best.set(keyStr, { seq: op.seq, type: op.type, value: op.value });
      }
    }
  }

  /** @type {Map<string, Buffer>} */
  const live = new Map();
  for (const [key, entry] of best.entries()) {
    if (entry.type === 1 && entry.value !== null) {
      live.set(key, entry.value);
    }
  }
  return live;
}

const EMBEDDED_ARRAY_FIELDS = new Set([
  "items",
  "effects",
  "pages",
  "results",
  "tokens",
  "notes",
  "lights",
  "walls",
  "sounds",
  "tiles",
  "drawings",
  "templates",
  "regions",
]);

/**
 * Attach child subdocuments onto `parentObj[fieldName]`, handling singleton `EmbeddedDocumentField`
 * string references (such as `Scene.tokens[].delta`) as well as `EmbeddedCollectionField` arrays.
 * @param {Record<string, unknown>} parentObj
 * @param {string} fieldName
 * @param {Map<string, Record<string, unknown>>} childrenById
 */
function mergeEmbeddedField(parentObj, fieldName, childrenById) {
  const existing = parentObj[fieldName];
  if (typeof existing === "string") {
    parentObj[fieldName] = childrenById.get(existing) ?? null;
    return;
  }
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    const obj = /** @type {Record<string, unknown>} */ (existing);
    if (typeof obj._id === "string" && childrenById.has(obj._id)) {
      parentObj[fieldName] = childrenById.get(obj._id) ?? obj;
    }
    return;
  }
  if (existing === null && fieldName === "delta") {
    return;
  }

  const usedIds = new Set();
  /** @type {Record<string, unknown>[]} */
  const merged = [];

  if (Array.isArray(existing)) {
    for (const item of existing) {
      if (typeof item === "string") {
        const child = childrenById.get(item);
        if (child) {
          merged.push(child);
          usedIds.add(item);
        }
      } else if (item && typeof item === "object") {
        const obj = /** @type {Record<string, unknown>} */ (item);
        const childId = typeof obj._id === "string" ? obj._id : null;
        const child = childId ? childrenById.get(childId) : null;
        merged.push(child ?? obj);
        if (childId) usedIds.add(childId);
      }
    }
  }

  const remaining = [...childrenById.entries()]
    .filter(([id]) => !usedIds.has(id))
    .sort(([a], [b]) => a.localeCompare(b));
  for (const [, child] of remaining) {
    merged.push(child);
  }

  parentObj[fieldName] = merged;
}

/**
 * Normalize dangling unexpanded string references on embedded fields whose subdocuments were
 * deleted from LevelDB (leaving raw IDs or singleton string IDs behind).
 * @param {Record<string, unknown>} docObj
 */
function normalizeDanglingEmbeddedRefs(docObj) {
  for (const field of EMBEDDED_ARRAY_FIELDS) {
    const val = docObj[field];
    if (!Array.isArray(val)) continue;
    const hasRawString = val.some(el => typeof el === "string");
    const list = hasRawString ? val.filter(el => typeof el !== "string") : val;
    if (hasRawString) {
      docObj[field] = list;
    }
    for (const el of list) {
      if (!el || typeof el !== "object" || Array.isArray(el)) continue;
      const childObj = /** @type {Record<string, unknown>} */ (el);
      if (field === "tokens") {
        if (typeof childObj.delta === "string") {
          childObj.delta = null;
        } else if (childObj.delta && typeof childObj.delta === "object" && !Array.isArray(childObj.delta)) {
          normalizeDanglingEmbeddedRefs(/** @type {Record<string, unknown>} */ (childObj.delta));
        }
      }
      normalizeDanglingEmbeddedRefs(childObj);
    }
  }
}

/**
 * Read a Foundry V13 Compendium LevelDB pack and reassemble primary documents with all
 * embedded subdocuments (`items`, `effects`, `pages`, `results`, `tokens`, etc.).
 * @param {string} packDir
 * @returns {Promise<{
 *   documents: Array<{ key: string, collection: string, id: string, data: Record<string, unknown> }>,
 *   folders: Record<string, Record<string, unknown>>,
 *   rawKeyCount: number,
 * }>}
 */
export async function readCompendiumDocuments(packDir) {
  const raw = await readLevelDb(packDir);
  /** @type {Record<string, Record<string, unknown>>} */
  const folders = {};
  /** @type {Map<string, { key: string, collection: string, id: string, data: Record<string, unknown> }>} */
  const primaries = new Map();
  /** @type {Array<{ colParts: string[], idParts: string[], data: Record<string, unknown> }>} */
  const subdocs = [];

  for (const [key, valBuf] of raw.entries()) {
    if (!key.startsWith("!")) continue;
    const secondBang = key.indexOf("!", 1);
    if (secondBang === -1) continue;
    const scopePart = key.slice(1, secondBang);
    const idPart = key.slice(secondBang + 1);
    const doc = /** @type {Record<string, unknown>} */ (JSON.parse(valBuf.toString("utf8")));

    if (scopePart === "folders") {
      folders[idPart] = doc;
      continue;
    }

    if (!scopePart.includes(".")) {
      primaries.set(idPart, { key, collection: scopePart, id: idPart, data: doc });
    } else {
      subdocs.push({
        colParts: scopePart.split("."),
        idParts: idPart.split("."),
        data: doc,
      });
    }
  }

  // Sort shallow subdocuments before deeper ones (`items` before `items.effects`).
  subdocs.sort((a, b) => a.colParts.length - b.colParts.length);

  /** @type {Map<string, Map<string, Map<string, Record<string, unknown>>>>} */
  const childrenMap = new Map();
  // Map parentPath (e.g. "rootId/items/itemId") -> Map<fieldName, Map<childId, childObj>>
  for (const sub of subdocs) {
    const rootId = sub.idParts[0];
    const primary = primaries.get(rootId);
    if (!primary) continue;

    // Walk up the subdocument path; parent colParts length = colParts.length - 1
    let parentAddress = rootId;
    for (let depth = 1; depth < sub.colParts.length - 1; depth += 1) {
      parentAddress += `/${sub.colParts[depth]}/${sub.idParts[depth]}`;
    }
    const fieldName = sub.colParts[sub.colParts.length - 1];
    const childId = sub.idParts[sub.idParts.length - 1];

    let byField = childrenMap.get(parentAddress);
    if (!byField) {
      byField = new Map();
      childrenMap.set(parentAddress, byField);
    }
    let byId = byField.get(fieldName);
    if (!byId) {
      byId = new Map();
      byField.set(fieldName, byId);
    }
    byId.set(childId, sub.data);
  }

  // Attach deepest level first so child objects already have grandchildren merged when attached to parents
  const addressesByDepth = [...childrenMap.entries()].sort(
    ([addrA], [addrB]) => addrB.split("/").length - addrA.split("/").length,
  );

  // Build quick lookup of subdocument objects by their full address
  /** @type {Map<string, Record<string, unknown>>} */
  const subObjByAddress = new Map();
  for (const sub of subdocs) {
    let addr = sub.idParts[0];
    for (let depth = 1; depth < sub.colParts.length; depth += 1) {
      addr += `/${sub.colParts[depth]}/${sub.idParts[depth]}`;
    }
    subObjByAddress.set(addr, sub.data);
  }

  for (const [parentAddress, byField] of addressesByDepth) {
    const parentObj = parentAddress.includes("/")
      ? subObjByAddress.get(parentAddress)
      : primaries.get(parentAddress)?.data;
    if (!parentObj) continue;
    for (const [fieldName, byId] of byField.entries()) {
      mergeEmbeddedField(parentObj, fieldName, byId);
    }
  }

  for (const primary of primaries.values()) {
    normalizeDanglingEmbeddedRefs(primary.data);
  }

  const documents = [...primaries.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    documents,
    folders,
    rawKeyCount: raw.size,
  };
}
