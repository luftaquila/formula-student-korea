import test from "node:test";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { createSSEManager } from "../../shared/server/sse.mjs";
import assert from "node:assert/strict";
import { registerEventsRoutes as scoreEvents } from "../../competition/modules/score/server/routes/events.mjs";
import { registerEventsRoutes as trafficEvents } from "../../competition/modules/traffic/server/routes/events.mjs";

for (const [permission, register] of [["score.operate", scoreEvents], ["traffic.operate", trafficEvents]]) {
  test(`${permission} is required throughout an operational event stream`, async () => {
    const warnings = [];
    const logger = { warn: (...args) => warnings.push(args) };
    let result = { valid: true, role: "official", permissions: [permission] };
    const app = { get() {}, validateUser: async () => result };
    let options;
    register({ app, logger, sseHandler: (_, opts) => { options = opts; } });
    const meta = options.meta({ user: { email: "test@example.org", ...result } });
    assert.equal((await options.revalidate(meta)).email, meta.email);
    for (result of [{ ...result, permissions: [] }, { valid: false }, { valid: false, transient: true }]) {
      assert.equal(await options.revalidate(meta), null);
    }
    assert.equal(warnings.length, 3);
  });
}

test("one slow grant check cannot hold a revoked stream open or start a second sweep", async t => {
  const manager = createSSEManager();
  t.after(manager.close);
  const pending = Promise.withResolvers();
  const checked = [];
  const closed = [];
  const connect = manager.handler(null, {
    meta: req => ({ id: req.id }),
    revalidate({ id }) {
      checked.push(id);
      return id === 1 ? pending.promise : null;
    },
  });
  for (const id of [1, 2]) {
    connect(Object.assign(new EventEmitter(), { id }), {
      setHeader() {}, write() {}, end() { closed.push(id); },
    });
  }
  const first = manager.revalidate();
  const second = manager.revalidate();
  try {
    await setImmediate();
    assert.deepEqual(closed, [2]);
  } finally {
    pending.resolve({ id: 1 });
    await Promise.all([first, second]);
  }
  assert.deepEqual(checked, [1, 2]);
  manager.close();
  assert.deepEqual(closed, [2, 1]);
});

test("a full operator sweep checks each original connection once with bounded concurrency", async t => {
  const manager = createSSEManager(200);
  t.after(manager.close);
  const waiting = Promise.withResolvers();
  const checked = [];
  const connect = manager.handler(null, {
    meta: req => ({ id: req.id }),
    async revalidate(meta) {
      checked.push(meta.id);
      await waiting.promise;
      return meta;
    },
  });
  const requests = Array.from({ length: 200 }, (_, id) => Object.assign(new EventEmitter(), { id }));
  const response = { setHeader() {}, write() {}, end() {} };
  for (const req of requests) connect(req, response);
  const sweep = manager.revalidate();
  const concurrent = checked.length;
  requests.at(-1).emit("close");
  connect(Object.assign(new EventEmitter(), { id: 200 }), response);
  waiting.resolve();
  await sweep;
  assert.ok(concurrent < requests.length);
  assert.ok(Math.ceil(requests.length / concurrent) * 3000 < 30_000);
  assert.deepEqual(checked.toSorted((a, b) => a - b), requests.slice(0, -1).map(req => req.id));
});
