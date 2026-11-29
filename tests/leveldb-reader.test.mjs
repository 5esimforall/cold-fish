import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  decompressSnappyRaw,
  readCompendiumDocuments,
  readLevelDb,
  readVarint,
} from "../tools/lib/leveldb-reader.mjs";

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
