import test from "node:test";
import assert from "node:assert/strict";
import { createQueueRateLimits } from "../../competition/modules/queue/server/services/rate-limit.mjs";
import { createRegistrationRateLimits } from "../../competition/modules/registration/server/services/rate-limit.mjs";
import { createOAuthService } from "../../auth/server/services/oauth.mjs";
import { createAuthApp } from "../../auth/index.mjs";
import { setupTestEnv, createClient, startServer, stopServer } from "../helpers/test-utils.mjs";

setupTestEnv();
process.env.ADMIN_EMAIL = "admin@test.com";

const request = { ip: "proxy", headers: { "x-forwarded-for": " forwarded, proxy", "x-real-ip": " mobile " } };
function call(fn, req = request) {
  let status, body;
  const res = {
    status(n) { status = n; return this; },
    json(data) { body = data; },
    send(data) { body = data; },
    redirect(url) { status = 302; body = url; },
  };
  fn(req, res, () => {});
  return [status, body?.code ?? body];
}

test("queue, registration, OAuth and kiosks keep separate minute windows including the exact reset instant", t => {
  let time = 1000;
  const warnings = [];
  const options = { now: () => time, logger: { warn: (_, action, detail) => warnings.push([action, detail.ip]) } };
  const q = createQueueRateLimits(options);
  const r = createRegistrationRateLimits(options);
  const o = createOAuthService(options);
  t.after(() => { for (const service of [q, r, o]) service.close(); });
  const device = { ...request, user: { kind: "device", id: 1 } };
  for (const [fn, max, error, req = request] of [
    [q.rateLimit, 30, [429, "요청이 너무 많습니다."]],
    [r.lookupRateLimit, 60, [429, "RATE_LIMITED"]],
    [o.checkLoginRate, 20, [302, "/?login_error=rate_limit"]],
    [q.kioskRegisterRateLimit, 30, [429, "DEVICE_RATE_LIMITED"], device],
    [r.kioskRegisterRateLimit, 30, [429, "DEVICE_RATE_LIMITED"], device],
  ]) {
    for (let i = 0; i < max; ++i) assert.equal(call(fn, req)[0], undefined);
    assert.deepEqual(call(fn, req), error);
    assert.deepEqual(call(fn, { ...req, ip: "mobile", headers: {} }), error);
    assert.equal(call(fn, { ...req, headers: { "x-forwarded-for": " another, mobile" } })[0], undefined);
    if (req === device) {
      assert.equal(call(fn, { ...device, user: { kind: "device", id: 2 } })[0], undefined);
      assert.equal(call(fn)[0], undefined);
    }
    time += 59_999;
    assert.deepEqual(call(fn, req), error);
    time++;
    assert.equal(call(fn, req)[0], undefined);
  }
  assert.deepEqual(warnings, [["registration.lookup", "mobile"], ["auth.rate_limit", "mobile"]]);
});

test("Auth pairing stops at ten, logs once per minute, and closes its own resources idempotently", async t => {
  const intervals = new Set();
  const originalSet = global.setInterval;
  const originalClear = global.clearInterval;
  t.mock.method(global, "setInterval", (...args) => {
    const handle = originalSet(...args);
    intervals.add(handle);
    return handle;
  });
  t.mock.method(global, "clearInterval", handle => {
    intervals.delete(handle);
    originalClear(handle);
  });
  let time = 10;
  for (let app = 0; app < 2; app++) {
    const auth = createAuthApp({ dbPath: ":memory:", now: () => time });
    const { server, baseUrl } = await startServer(auth.app);
    const client = createClient(baseUrl);
    const pair = () => client.post("/api/device/pair", { body: { code: "?" } });
    try {
      for (let i = 0; i < 10; i++) assert.equal((await pair()).status, 401);
      assert.equal((await pair()).status, 429);
      assert.equal((await pair()).status, 429);
      assert.equal(auth.db.prepare("SELECT count(*) AS n FROM logs WHERE action='device.pair_rate_limit'").get().n, 1);
      time += 60_000;
      assert.equal((await pair()).status, 401);
    } finally {
      await stopServer(server);
      auth.close();
      auth.close();
    }
    assert.equal(auth.db.open, false);
    assert.equal(intervals.size, 0);
  }
});
