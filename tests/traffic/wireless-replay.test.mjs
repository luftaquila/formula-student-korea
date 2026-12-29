import test from "node:test";
import assert from "node:assert/strict";
import { createWirelessReplay } from "../../competition/modules/traffic/lib/wireless-replay.mjs";

const row = id => ({ id });
const page = (...ids) => ({ rows: ids.map(row) });

for (const fail of [false, true]) {
  test("live events wait for confirmed replay" + (fail ? " across a failed request" : ""), async t => {
    const gate = Promise.withResolvers();
    const got = [], cursors = [];
    const replay = createWirelessReplay({
      fetchPage(since) {
        cursors.push(since);
        return cursors.length === 1 ? gate.promise : page(11, 12, 13);
      },
      deliver: e => got.push(e.id),
    });
    t.after(replay.disconnect);
    replay.init(10);
    const first = replay.init(12);
    replay.live(row(13));
    replay.live(row(13));
    assert.deepEqual(got, []);
    if (fail) gate.reject(new Error("offline"));
    else gate.resolve(page(11, 12));
    await first;
    if (fail) await replay.init(13);
    assert.deepEqual(got, [11, 12, 13]);
    assert.deepEqual(cursors, fail ? [10, 10] : [10]);
  });
}

test("another disconnect supersedes a delayed page and an invalid page cannot advance coverage", async t => {
  const gate = Promise.withResolvers();
  const got = [];
  const pages = [gate.promise, page(12, 11), page(11, 12, 13)];
  const replay = createWirelessReplay({
    fetchPage(since) { assert.equal(since, 10); return pages.shift(); },
    deliver: e => got.push(e.id),
  });
  t.after(replay.disconnect);
  replay.init(10);
  const first = replay.init(12);
  replay.disconnect();
  await replay.init(13);
  assert.deepEqual(got, []);
  await replay.init(13);
  gate.resolve(page(11, 12, 14));
  await first;
  assert.deepEqual(got, [11, 12, 13]);
});

test("live buffer overflow, full pages and old duplicate ids still produce one ordered stream", async t => {
  const got = [], reads = [];
  const replay = createWirelessReplay({
    fetchPage(since, limit) {
      reads.push(since);
      return { rows: Array.from({ length: Math.min(5000 - since, limit) }, (_, i) => row(since + i + 1)) };
    },
    deliver: e => got.push(e.id),
  });
  t.after(replay.disconnect);
  replay.init(0);
  const recovery = replay.init(1000);
  for (let id = 1; id <= 5000; id++) replay.live(row(id));
  await recovery;
  replay.live(row(10));
  assert.deepEqual(reads, [0, 1000, 2000, 3000, 4000]);
  assert.deepEqual(got, Array.from({ length: 5000 }, (_, i) => i + 1));
});

test("only gaps outside the guaranteed retention window raise a warning", async () => {
  const gaps = [], got = [];
  const replay = createWirelessReplay({
    fetchPage: since => since === 10 ? { ...page(19), retentionFloor: 8 } : { ...page(30), retentionFloor: 27 },
    deliver: e => got.push(e.id),
    onRetentionLimit: (...args) => gaps.push(args),
  });
  replay.init(10);
  await replay.init(19);
  await replay.init(30);
  assert.deepEqual(gaps, [[19, 30]]);
  assert.deepEqual(got, [19, 30]);
});
