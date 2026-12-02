import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  decompressSnappyRaw,
  parseManifestFile,
  readCompendiumDocuments,
  readLevelDb,
  readLogBuffer,
  readLogRecords,
  readSstableBuffer,
  readVarint,
} from "../module/tools/lib/leveldb-reader.mjs";

const LEVELDB_MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]);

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

function encodeLogRecord(payload) {
  const header = Buffer.alloc(7);
  header.writeUInt32LE(0, 0);
  header.writeUInt16LE(payload.length, 4);
  header.writeUInt8(1, 6); // FULL record
  return Buffer.concat([header, payload]);
}

function encodeWriteBatch(seq, ops) {
  const header = Buffer.alloc(12);
  header.writeBigUInt64LE(BigInt(seq), 0);
  header.writeUInt32LE(ops.length, 8);
  const parts = [header];
  for (const op of ops) {
    parts.push(Buffer.from([op.type]));
    const kBuf = Buffer.from(op.key, "utf8");
    parts.push(encodeVarint(kBuf.length), kBuf);
    if (op.type === 1) {
      const vBuf = Buffer.from(op.value, "utf8");
      parts.push(encodeVarint(vBuf.length), vBuf);
    }
  }
  return encodeLogRecord(Buffer.concat(parts));
}

function encodeSstable(entries) {
  // entries sorted by key, each { key, seq, type, value }
  const dataParts = [];
  let prevKey = Buffer.alloc(0);
  for (const e of entries) {
    const tagBuf = Buffer.alloc(8);
    tagBuf.writeBigUInt64LE((BigInt(e.seq) << 8n) | BigInt(e.type), 0);
    const ik = Buffer.concat([Buffer.from(e.key, "utf8"), tagBuf]);
    let shared = 0;
    while (shared < prevKey.length && shared < ik.length && prevKey[shared] === ik[shared]) {
      shared += 1;
    }
    const nonShared = ik.length - shared;
    const valBuf = Buffer.from(e.value ?? "", "utf8");
    dataParts.push(
      encodeVarint(shared),
      encodeVarint(nonShared),
      encodeVarint(valBuf.length),
      ik.subarray(shared),
      valBuf,
    );
    prevKey = ik;
  }
  const restarts = Buffer.alloc(8);
  restarts.writeUInt32LE(0, 0);
  restarts.writeUInt32LE(1, 4);
  const dataBlock = Buffer.concat([...dataParts, restarts]);
  const dataBlockWithTrailer = Buffer.concat([dataBlock, Buffer.from([0, 0, 0, 0, 0])]); // compression=0 + 4B crc

  const lastKeyTag = Buffer.alloc(8);
  const lastEntry = entries[entries.length - 1];
  lastKeyTag.writeBigUInt64LE((BigInt(lastEntry.seq) << 8n) | BigInt(lastEntry.type), 0);
  const lastIk = Buffer.concat([Buffer.from(lastEntry.key, "utf8"), lastKeyTag]);
  const handle = Buffer.concat([encodeVarint(0), encodeVarint(dataBlock.length)]);
  const indexEntry = Buffer.concat([
    encodeVarint(0),
    encodeVarint(lastIk.length),
    encodeVarint(handle.length),
    lastIk,
    handle,
  ]);
  const indexBlock = Buffer.concat([indexEntry, restarts]);
  const indexOffset = dataBlockWithTrailer.length;
  const indexWithTrailer = Buffer.concat([indexBlock, Buffer.from([0, 0, 0, 0, 0])]);

  const footerHandles = Buffer.concat([
    encodeVarint(0),
    encodeVarint(0),
    encodeVarint(indexOffset),
    encodeVarint(indexBlock.length),
  ]);
  const footerPad = Buffer.alloc(40 - footerHandles.length);
  return Buffer.concat([dataBlockWithTrailer, indexWithTrailer, footerHandles, footerPad, LEVELDB_MAGIC]);
}

function encodeManifest(liveFileNumbers, deletedFileNumbers, logNumber) {
  const parts = [encodeVarint(2), encodeVarint(logNumber)];
  for (const fn of liveFileNumbers) {
    parts.push(
      encodeVarint(7),
      encodeVarint(0),
      encodeVarint(fn),
      encodeVarint(128),
      encodeVarint(1),
      Buffer.from("a"),
      encodeVarint(1),
      Buffer.from("z"),
    );
  }
  for (const fn of deletedFileNumbers) {
    parts.push(encodeVarint(6), encodeVarint(0), encodeVarint(fn));
  }
  return encodeLogRecord(Buffer.concat(parts));
}

test("decompressSnappyRaw handles literals, overlapping RLE copies, 2-byte copies, and rejects corrupt blocks", () => {
  // Uncompressed len=19 ("abcd" + copy(offset=4,len=11) + "XYZ")
  // Literal "abcd" (len=4 -> tag=(3<<2)|0 = 12), 1-byte copy len=11 (len-4=7 -> tag=(7<<2)|1=29, off=4), literal "XYZ" (len=3 -> tag=(2<<2)|0=8)
  const rlePayload = Buffer.concat([
    encodeVarint(18),
    Buffer.from([12]),
    Buffer.from("abcd"),
    Buffer.from([29, 4]),
    Buffer.from([8]),
    Buffer.from("XYZ"),
  ]);
  assert.equal(decompressSnappyRaw(rlePayload).toString("utf8"), "abcdabcdabcdabcXYZ");

  // 2-byte copy test: "HELLO" (5) + copy(offset=5, len=5 -> tag=((5-1)<<2)|2=18, off=5u16le)
  const twoByte = Buffer.concat([
    encodeVarint(10),
    Buffer.from([16]),
    Buffer.from("HELLO"),
    Buffer.from([18, 5, 0]),
  ]);
  assert.equal(decompressSnappyRaw(twoByte).toString("utf8"), "HELLOHELLO");

  assert.throws(() => decompressSnappyRaw(Buffer.alloc(0)), /empty Snappy/);
  assert.throws(
    () => decompressSnappyRaw(Buffer.concat([encodeVarint(10), Buffer.from([12]), Buffer.from("ab")])),
    /Truncated/,
  );
});

test("readVarint handles multi-byte integers safely", () => {
  const encoded = encodeVarint(300_000);
  const [decoded, next] = readVarint(encoded, 0);
  assert.equal(decoded, 300_000);
  assert.equal(next, encoded.length);
});

test("readLevelDb reads SSTables, MANIFEST filtering, WAL overrides, and tombstones", async () => {
  const dir = await mkdtemp(join(tmpdir(), "coldfish-ldb-"));
  try {
    // Obsolete SSTable 000001 (deleted in MANIFEST) contains stale key
    await writeFile(
      join(dir, "000001.ldb"),
      encodeSstable([{ key: "!items!stale", seq: 1, type: 1, value: JSON.stringify({ name: "Stale" }) }]),
    );
    // Live SSTable 000002
    await writeFile(
      join(dir, "000002.ldb"),
      encodeSstable([
        { key: "!items!a", seq: 2, type: 1, value: JSON.stringify({ _id: "a", name: "Old A" }) },
        { key: "!items!b", seq: 3, type: 1, value: JSON.stringify({ _id: "b", name: "Keep B" }) },
      ]),
    );
    // Active WAL 000004 updates "a" and deletes "b", adds "c"
    await writeFile(
      join(dir, "000004.log"),
      encodeWriteBatch(4, [
        { type: 1, key: "!items!a", value: JSON.stringify({ _id: "a", name: "New A" }) },
        { type: 0, key: "!items!b" },
        { type: 1, key: "!items!c", value: JSON.stringify({ _id: "c", name: "Added C" }) },
      ]),
    );
    await writeFile(join(dir, "CURRENT"), "MANIFEST-000003\n");
    await writeFile(join(dir, "MANIFEST-000003"), encodeManifest([1, 2], [1], 4));

    const entries = await readLevelDb(dir);
    assert.equal(entries.has("!items!stale"), false);
    assert.equal(entries.has("!items!b"), false);
    assert.equal(JSON.parse(entries.get("!items!a").toString("utf8")).name, "New A");
    assert.equal(JSON.parse(entries.get("!items!c").toString("utf8")).name, "Added C");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readCompendiumDocuments reassembles nested Actor items -> effects and JournalEntry pages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "coldfish-comp-"));
  try {
    await writeFile(
      join(dir, "000001.log"),
      encodeWriteBatch(1, [
        { type: 1, key: "!folders!fld1", value: JSON.stringify({ _id: "fld1", name: "Monsters" }) },
        {
          type: 1,
          key: "!actors!act1",
          value: JSON.stringify({ _id: "act1", name: "Bog Hound", items: ["it2", "it1"] }),
        },
        {
          type: 1,
          key: "!actors.items!act1.it1",
          value: JSON.stringify({ _id: "it1", name: "Bite", effects: ["ef1"] }),
        },
        {
          type: 1,
          key: "!actors.items!act1.it2",
          value: JSON.stringify({ _id: "it2", name: "Howl", effects: [] }),
        },
        {
          type: 1,
          key: "!actors.items.effects!act1.it1.ef1",
          value: JSON.stringify({ _id: "ef1", name: "Prone" }),
        },
      ]),
    );

    const res = await readCompendiumDocuments(dir);
    assert.equal(Object.keys(res.folders).length, 1);
    assert.equal(res.documents.length, 1);
    const actor = res.documents[0].data;
    assert.equal(actor.name, "Bog Hound");
    assert.deepEqual(
      actor.items.map(i => i._id),
      ["it2", "it1"],
    );
    assert.equal(actor.items[1].effects[0].name, "Prone");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readCompendiumDocuments merges Scene.tokens[].delta as singleton and normalizes dangling embedded refs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "coldfish-delta-"));
  try {
    await writeFile(
      join(dir, "000001.log"),
      encodeWriteBatch(1, [
        {
          type: 1,
          key: "!scenes!sc1",
          value: JSON.stringify({
            _id: "sc1",
            name: "Crypt",
            tokens: ["tok1", "tok2", "tokDeleted"],
            notes: ["nDeleted"],
            walls: ["wDeleted"],
            lights: ["lDeleted"],
            sounds: ["sDeleted"],
            tiles: ["tDeleted"],
            drawings: ["dDeleted"],
            templates: ["tpDeleted"],
            regions: ["rDeleted"],
          }),
        },
        {
          type: 1,
          key: "!scenes.tokens!sc1.tok1",
          value: JSON.stringify({ _id: "tok1", name: "Guard", delta: "del1" }),
        },
        {
          type: 1,
          key: "!scenes.tokens!sc1.tok2",
          value: JSON.stringify({ _id: "tok2", name: "Ghost", delta: "delMissing" }),
        },
        {
          type: 1,
          key: "!scenes.tokens.delta!sc1.tok1.del1",
          value: JSON.stringify({
            _id: "del1",
            name: "Wounded Guard",
            items: ["di1", "diDeleted"],
            effects: ["defDeleted"],
          }),
        },
        {
          type: 1,
          key: "!scenes.tokens.delta.items!sc1.tok1.del1.di1",
          value: JSON.stringify({ _id: "di1", name: "Shortsword", effects: ["diefDeleted"] }),
        },
        // Actor whose entire items collection was deleted, plus Table/Journal deleted refs
        {
          type: 1,
          key: "!actors!actDeleted",
          value: JSON.stringify({ _id: "actDeleted", name: "Empty Actor", items: ["ghostItem"], effects: ["ghostEff"] }),
        },
        {
          type: 1,
          key: "!journals!jDeleted",
          value: JSON.stringify({ _id: "jDeleted", name: "Empty Journal", pages: ["ghostPage"] }),
        },
        {
          type: 1,
          key: "!tables!tbDeleted",
          value: JSON.stringify({ _id: "tbDeleted", name: "Empty Table", results: ["ghostRes"] }),
        },
      ]),
    );

    const res = await readCompendiumDocuments(dir);
    const byId = new Map(res.documents.map(d => [d.id, d.data]));
    const scene = byId.get("sc1");
    assert.ok(scene);
    assert.equal(scene.tokens.length, 2);

    const tok1 = scene.tokens[0];
    assert.equal(tok1._id, "tok1");
    assert.equal(Array.isArray(tok1.delta), false);
    assert.equal(tok1.delta?._id, "del1");
    assert.equal(tok1.delta?.items.length, 1);
    assert.equal(tok1.delta?.items[0].name, "Shortsword");
    assert.deepEqual(tok1.delta?.items[0].effects, []);
    assert.deepEqual(tok1.delta?.effects, []);

    const tok2 = scene.tokens[1];
    assert.equal(tok2._id, "tok2");
    assert.equal(tok2.delta, null);

    for (const field of ["notes", "walls", "lights", "sounds", "tiles", "drawings", "templates", "regions"]) {
      assert.deepEqual(scene[field], []);
    }
    assert.deepEqual(byId.get("actDeleted")?.items, []);
    assert.deepEqual(byId.get("actDeleted")?.effects, []);
    assert.deepEqual(byId.get("jDeleted")?.pages, []);
    assert.deepEqual(byId.get("tbDeleted")?.results, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readLogRecords & readLogBuffer handle 32 KiB fragments, zero padding, and orphan fragments safely", () => {
  const BLOCK = 32768;
  // Build a valid WriteBatch larger than one 32 KiB block so it splits across FIRST -> MIDDLE -> LAST
  const bigVal = "X".repeat(40_000);
  const batchHeader = Buffer.alloc(12);
  batchHeader.writeBigUInt64LE(10n, 0);
  batchHeader.writeUInt32LE(1, 8);
  const kBuf = Buffer.from("!items!big", "utf8");
  const vBuf = Buffer.from(bigVal, "utf8");
  const bigBatch = Buffer.concat([
    batchHeader,
    Buffer.from([1]),
    encodeVarint(kBuf.length),
    kBuf,
    encodeVarint(vBuf.length),
    vBuf,
  ]);

  function makeFrag(type, payload) {
    const h = Buffer.alloc(7);
    h.writeUInt32LE(0, 0);
    h.writeUInt16LE(payload.length, 4);
    h.writeUInt8(type, 6);
    return Buffer.concat([h, payload]);
  }

  // Block 0: orphan MIDDLE + orphan LAST (ignored), incomplete FIRST, FULL reset, then FIRST of bigBatch
  const smallBatchHeader = Buffer.alloc(12);
  smallBatchHeader.writeBigUInt64LE(1n, 0);
  smallBatchHeader.writeUInt32LE(1, 8);
  const smallK = Buffer.from("!items!ok", "utf8");
  const smallV = Buffer.from("{}", "utf8");
  const fullPayload = Buffer.concat([
    smallBatchHeader,
    Buffer.from([1]),
    encodeVarint(smallK.length),
    smallK,
    encodeVarint(smallV.length),
    smallV,
  ]);

  const orphanMid = makeFrag(3, Buffer.from("bad-mid"));
  const orphanLast = makeFrag(4, Buffer.from("bad-last"));
  const abortedFirst = makeFrag(2, Buffer.from("stale-first"));
  const fullRec = makeFrag(1, fullPayload);
  const postResetOrphanLast = makeFrag(4, Buffer.from("orphan-after-full"));

  const prefixBytes =
    orphanMid.length + orphanLast.length + abortedFirst.length + fullRec.length + postResetOrphanLast.length;
  // Leave room in block 0 for FIRST fragment of bigBatch, then 5 zero bytes (< 7) at end of block 0
  const frag1Len = BLOCK - prefixBytes - 7 - 5;
  const frag1 = makeFrag(2, bigBatch.subarray(0, frag1Len));
  const trailerPad5 = Buffer.alloc(5); // < 7 bytes left in block 0

  // Block 1: MIDDLE fragment of bigBatch + type=0 len=0 zero-padding to end of block 1
  const frag2Len = 15_000;
  const frag2 = makeFrag(3, bigBatch.subarray(frag1Len, frag1Len + frag2Len));
  const zeroPadBlock1 = Buffer.alloc(BLOCK - frag2.length);

  // Block 2: LAST fragment of bigBatch
  const frag3 = makeFrag(4, bigBatch.subarray(frag1Len + frag2Len));

  const walBuf = Buffer.concat([
    orphanMid,
    orphanLast,
    abortedFirst,
    fullRec,
    postResetOrphanLast,
    frag1,
    trailerPad5,
    frag2,
    zeroPadBlock1,
    frag3,
  ]);

  const rawRecords = readLogRecords(walBuf);
  assert.equal(rawRecords.length, 2);

  const ops = readLogBuffer(walBuf);
  assert.equal(ops.length, 2);
  assert.equal(ops[0].userKey.toString("utf8"), "!items!ok");
  assert.equal(ops[1].userKey.toString("utf8"), "!items!big");
  assert.equal(ops[1].value?.toString("utf8"), bigVal);
});

test("decompressSnappyRaw & SSTable compression=1 handle >60B literals and 4-byte copy offsets", () => {
  // 70-byte literal: lenMinus1=69 => tag=(60<<2)|0 = 240, 1 extra byte [69]
  const lit = Buffer.from("0123456789".repeat(7), "utf8"); // 70 bytes
  // 4-byte copy of 8 bytes at offset=70: tag=((8-1)<<2)|3 = 31, u32le(70)
  const copy4Header = Buffer.alloc(5);
  copy4Header.writeUInt8((7 << 2) | 3, 0);
  copy4Header.writeUInt32LE(70, 1);

  const expected = Buffer.concat([lit, lit.subarray(0, 8)]);
  const compressed = Buffer.concat([encodeVarint(expected.length), Buffer.from([240, 69]), lit, copy4Header]);
  assert.equal(decompressSnappyRaw(compressed).toString("utf8"), expected.toString("utf8"));

  // Build an SSTable with compression=1 using a >60B literal + 4B copy inside the data block
  const tagBuf = Buffer.alloc(8);
  tagBuf.writeBigUInt64LE((5n << 8n) | 1n, 0);
  const ik = Buffer.concat([Buffer.from("!items!snappy", "utf8"), tagBuf]);
  const entryVal = Buffer.from(JSON.stringify({ _id: "snappy", pad: "ABCDEFGH".repeat(12) }), "utf8");
  const entryBuf = Buffer.concat([
    encodeVarint(0),
    encodeVarint(ik.length),
    encodeVarint(entryVal.length),
    ik,
    entryVal,
    Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]),
  ]);

  // Compress entryBuf using Snappy literal (extraBytes=1 since length > 60)
  const litLenMinus1 = entryBuf.length - 1;
  const snappyDataBlock = Buffer.concat([
    encodeVarint(entryBuf.length),
    Buffer.from([(60 << 2) | 0, litLenMinus1]),
    entryBuf,
  ]);
  const dataTrailer = Buffer.concat([snappyDataBlock, Buffer.from([1, 0, 0, 0, 0])]);

  const handle = Buffer.concat([encodeVarint(0), encodeVarint(snappyDataBlock.length)]);
  const indexEntry = Buffer.concat([
    encodeVarint(0),
    encodeVarint(ik.length),
    encodeVarint(handle.length),
    ik,
    handle,
    Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]),
  ]);
  const indexOffset = dataTrailer.length;
  const indexTrailer = Buffer.concat([indexEntry, Buffer.from([0, 0, 0, 0, 0])]);
  const footerHandles = Buffer.concat([
    encodeVarint(0),
    encodeVarint(0),
    encodeVarint(indexOffset),
    encodeVarint(indexEntry.length),
  ]);
  const sstable = Buffer.concat([
    dataTrailer,
    indexTrailer,
    footerHandles,
    Buffer.alloc(40 - footerHandles.length),
    LEVELDB_MAGIC,
  ]);

  const parsed = readSstableBuffer(sstable);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].userKey.toString("utf8"), "!items!snappy");
  assert.equal(JSON.parse(parsed[0].value.toString("utf8"))._id, "snappy");
});

test("readVarint rejects final-byte safe-integer overflow and multiplier overflow", () => {
  // Max safe integer (2^53 - 1) succeeds
  const maxSafe = encodeVarint(Number.MAX_SAFE_INTEGER);
  assert.equal(readVarint(maxSafe, 0)[0], Number.MAX_SAFE_INTEGER);

  // 2^53 overflows on final byte (< 0x80)
  const unsafeFinal = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10]);
  assert.throws(() => readVarint(unsafeFinal, 0), /Varint overflow/);

  // 9-byte varint with multiplier overflow (128^8 > MAX_SAFE_INTEGER)
  const multOverflow = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
  assert.throws(() => readVarint(multOverflow, 0), /Varint overflow/);
});

test("parseManifestFile tracks live SSTables per level across trivial level moves", () => {
  const parts = [
    encodeVarint(2),
    encodeVarint(5),
    // Add file 42 to level 1 first, then delete file 42 from level 0 (trivial move)
    encodeVarint(7),
    encodeVarint(1),
    encodeVarint(42),
    encodeVarint(100),
    encodeVarint(1),
    Buffer.from("a"),
    encodeVarint(1),
    Buffer.from("z"),
    encodeVarint(6),
    encodeVarint(0),
    encodeVarint(42),
    // Add file 10 to level 0, then delete file 10 from level 0
    encodeVarint(7),
    encodeVarint(0),
    encodeVarint(10),
    encodeVarint(100),
    encodeVarint(1),
    Buffer.from("a"),
    encodeVarint(1),
    Buffer.from("z"),
    encodeVarint(6),
    encodeVarint(0),
    encodeVarint(10),
  ];

  const manifest = parseManifestFile(encodeLogRecord(Buffer.concat(parts)));
  assert.equal(manifest.liveFiles.has(42), true);
  assert.equal(manifest.liveFiles.has(10), false);
  assert.equal(manifest.logNumber, 5);
});

test("readSstableBuffer and readLogBuffer reject corrupt/truncated bounds cleanly", () => {
  // Corrupt SSTable block: shared > lastKey.length
  const badSharedData = Buffer.concat([
    encodeVarint(5), // shared=5 when lastKey is empty
    encodeVarint(1),
    encodeVarint(0),
    Buffer.from("a"),
    Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]),
  ]);
  const badTrailer = Buffer.concat([badSharedData, Buffer.from([0, 0, 0, 0, 0])]);
  const ik = Buffer.concat([Buffer.from("k"), Buffer.alloc(8)]);
  const handle = Buffer.concat([encodeVarint(0), encodeVarint(badSharedData.length)]);
  const idxBlk = Buffer.concat([
    encodeVarint(0),
    encodeVarint(ik.length),
    encodeVarint(handle.length),
    ik,
    handle,
    Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]),
  ]);
  const idxTrailer = Buffer.concat([idxBlk, Buffer.from([0, 0, 0, 0, 0])]);
  const fHandles = Buffer.concat([
    encodeVarint(0),
    encodeVarint(0),
    encodeVarint(badTrailer.length),
    encodeVarint(idxBlk.length),
  ]);
  const badSst1 = Buffer.concat([
    badTrailer,
    idxTrailer,
    fHandles,
    Buffer.alloc(40 - fHandles.length),
    LEVELDB_MAGIC,
  ]);
  assert.throws(() => readSstableBuffer(badSst1), /shared prefix/);

  // Corrupt SSTable block: nonShared + valLen exceeds block end
  const truncData = Buffer.concat([
    encodeVarint(0),
    encodeVarint(50),
    encodeVarint(10),
    Buffer.from("abc"),
    Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]),
  ]);
  const truncTrailer = Buffer.concat([truncData, Buffer.from([0, 0, 0, 0, 0])]);
  const handle2 = Buffer.concat([encodeVarint(0), encodeVarint(truncData.length)]);
  const idxBlk2 = Buffer.concat([
    encodeVarint(0),
    encodeVarint(ik.length),
    encodeVarint(handle2.length),
    ik,
    handle2,
    Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]),
  ]);
  const idxTrailer2 = Buffer.concat([idxBlk2, Buffer.from([0, 0, 0, 0, 0])]);
  const fHandles2 = Buffer.concat([
    encodeVarint(0),
    encodeVarint(0),
    encodeVarint(truncTrailer.length),
    encodeVarint(idxBlk2.length),
  ]);
  const badSst2 = Buffer.concat([
    truncTrailer,
    idxTrailer2,
    fHandles2,
    Buffer.alloc(40 - fHandles2.length),
    LEVELDB_MAGIC,
  ]);
  assert.throws(() => readSstableBuffer(badSst2), /Truncated SSTable entry/);

  // Truncated WriteBatch: count=2 with only 1 entry
  const h1 = Buffer.alloc(12);
  h1.writeBigUInt64LE(1n, 0);
  h1.writeUInt32LE(2, 8);
  assert.throws(
    () => readLogBuffer(encodeLogRecord(Buffer.concat([h1, Buffer.from([0]), encodeVarint(1), Buffer.from("a")]))),
    /Truncated LevelDB WriteBatch record/,
  );

  // Truncated WriteBatch key length
  const h2 = Buffer.alloc(12);
  h2.writeBigUInt64LE(1n, 0);
  h2.writeUInt32LE(1, 8);
  assert.throws(
    () => readLogBuffer(encodeLogRecord(Buffer.concat([h2, Buffer.from([1]), encodeVarint(50), Buffer.from("ab")]))),
    /Truncated LevelDB WriteBatch key/,
  );

  // Truncated WriteBatch value length
  assert.throws(
    () =>
      readLogBuffer(
        encodeLogRecord(Buffer.concat([h2, Buffer.from([1]), encodeVarint(1), Buffer.from("a"), encodeVarint(99), Buffer.from("v")])),
      ),
    /Truncated LevelDB WriteBatch value/,
  );
});
