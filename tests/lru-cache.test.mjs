import test from "node:test";
import assert from "node:assert/strict";

import { createLruShardCache } from "../module/scripts/domain/lru-cache.mjs";

test("createLruShardCache tracks hits/misses and promotes recency on get", () => {
  let clock = 1_000;
  const cache = createLruShardCache({
    maxEntries: 2,
    maxBytes: 1_000,
    idleTtlMs: 60_000,
    now: () => clock,
  });

  assert.equal(cache.set("a", { id: "a" }, 200), true);
  assert.equal(cache.set("b", { id: "b" }, 200), true);
  // Promote "a" so "b" becomes least recently used
  assert.deepEqual(cache.get("a"), { id: "a" });
  assert.equal(cache.get("missing"), undefined);

  assert.equal(cache.set("c", { id: "c" }, 200), true);
  assert.equal(cache.has("b"), false);
  assert.equal(cache.has("a"), true);
  assert.equal(cache.has("c"), true);

  const stats = cache.getStats();
  assert.equal(stats.entries, 2);
  assert.equal(stats.bytes, 400);
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 1);
  assert.equal(stats.evictions, 1);
});

test("createLruShardCache enforces byte budget and refuses oversized entries safely", () => {
  const cache = createLruShardCache({
    maxEntries: 10,
    maxBytes: 500,
    idleTtlMs: 60_000,
    now: () => 1_000,
  });

  assert.equal(cache.set("s1", "one", 300), true);
  assert.equal(cache.set("s2", "two", 300), true);
  assert.equal(cache.has("s1"), false);
  assert.equal(cache.has("s2"), true);
  assert.equal(cache.getStats().bytes, 300);
  assert.equal(cache.getStats().evictions, 1);

  assert.equal(cache.set("huge", "too-big", 501), false);
  assert.equal(cache.has("huge"), false);
  assert.equal(cache.has("s2"), true);
  assert.equal(cache.getStats().bytes, 300);
  assert.equal(cache.getStats().rejectedOversize, 1);
});

test("createLruShardCache expires entries past idleTtlMs on get, has, and prune", () => {
  let clock = 10_000;
  const cache = createLruShardCache({
    maxEntries: 4,
    maxBytes: 1_000,
    idleTtlMs: 5_000,
    now: () => clock,
  });

  cache.set("cold1", { ok: 1 }, 120);
  clock += 3_000;
  cache.set("cold2", { ok: 2 }, 180);

  // At t=15_000, cold1 has been idle for 5_000ms (expired), cold2 for 2_000ms (still warm)
  clock += 2_000;
  assert.equal(cache.get("cold1"), undefined);
  assert.equal(cache.has("cold2"), true);
  assert.equal(cache.getStats().expired, 1);
  assert.equal(cache.getStats().bytes, 180);

  clock += 5_000;
  assert.equal(cache.prune(), 1);
  assert.equal(cache.getStats().entries, 0);
  assert.equal(cache.getStats().bytes, 0);

  cache.set("x", 1, 50);
  assert.equal(cache.delete("x"), true);
  assert.equal(cache.delete("x"), false);
  cache.set("y", 2, 50);
  cache.clear();
  assert.equal(cache.getStats().entries, 0);
  assert.equal(cache.getStats().bytes, 0);
});

test("createLruShardCache validates constructor and set arguments", () => {
  assert.throws(
    () => createLruShardCache({ maxEntries: 0, maxBytes: 100, idleTtlMs: 100 }),
    /maxEntries/,
  );
  assert.throws(
    () => createLruShardCache({ maxEntries: 0.5, maxBytes: 100, idleTtlMs: 100 }),
    /maxEntries/,
  );
  assert.throws(
    () => createLruShardCache({ maxEntries: 0.99, maxBytes: 100, idleTtlMs: 100 }),
    /maxEntries/,
  );
  assert.throws(
    () => createLruShardCache({ maxEntries: 2, maxBytes: -1, idleTtlMs: 100 }),
    /maxBytes/,
  );

  const cache = createLruShardCache({ maxEntries: 2, maxBytes: 100, idleTtlMs: 100 });
  assert.throws(() => cache.set("", {}, 10), /non-empty string/);
  assert.throws(() => cache.set("k", {}, -5), /non-negative/);
});
