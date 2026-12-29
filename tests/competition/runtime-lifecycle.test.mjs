import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCompetitionApp } from "../../competition/index.mjs";
import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { createClient, makeAuthCookie, setupTestEnv, startServer, stopServer, testSite, TRUST_JWT } from "../helpers/test-utils.mjs";

setupTestEnv();
const year = currentCompetitionYear();
const cookie = makeAuthCookie({ email: "admin@example.com", name: "Admin", role: "admin" });
const smsConfig = {
  naver_cloud_access_key: "access", naver_cloud_secret_key: "secret",
  naver_cloud_sms_service_id: "service", phone_number_sms_sender: "01000000000",
};

function runtime(t, options) {
  const root = mkdtempSync(join(tmpdir(), "fsk-runtime-"));
  const created = createCompetitionApp({
    dbPath: join(root, "competition.db"), uploadRoot: join(root, "uploads"),
    validateUser: TRUST_JWT, enableNotificationScheduler: false, skipStaticValidation: true,
    ...options,
  });
  t.after(async () => {
    await created.close();
    rmSync(root, { force: true, recursive: true });
  });
  return created;
}

test("Competition installs one schema, starts enabled jobs once, and leaves no idle stream timers", async t => {
  const intervals = new Set();
  const scheduled = [];
  const set = global.setInterval;
  const clear = global.clearInterval;
  t.mock.method(global, "setInterval", (fn, ms, ...args) => {
    const timer = set(fn, ms, ...args);
    scheduled.push(ms);
    intervals.add(timer);
    return timer;
  });
  for (const name of ["clearInterval", "clearTimeout"]) t.mock.method(global, name, timer => {
    intervals.delete(timer);
    clear(timer);
  });
  let schema;
  for (const [features, expected] of [["entry", []], ["entry,email,registration", [300000]], [null, [1000, 5000, 5000, 60000, 60000, 60000, 300000]]]) {
    scheduled.length = 0;
    let requests = 0;
    const app = runtime(t, {
      enableNotificationScheduler: true,
      site: testSite(features ? { FEATURES: features } : {}),
      fetchImpl: async () => { requests++; return { status: 200, json: async () => smsConfig }; },
    });
    const sql = app.db.prepare("SELECT name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").all();
    schema ??= sql;
    assert.deepEqual(sql, schema);
    assert.equal(requests, 0);
    assert.deepEqual(scheduled, []);
    await Promise.all([app.start(), app.start()]);
    assert.deepEqual(scheduled.sort((a,b) => a-b), expected);
    assert.equal(requests, expected.length ? 1 : 0);
    await app.close();
    await app.close();
    assert.equal(intervals.size, 0);
  }
});

test("a failing subscriber never suppresses a later team notification or the committed response", async t => {
  const app = runtime(t);
  const { server, baseUrl } = await startServer(app.app);
  const client = createClient(baseUrl);
  const order = ["score", "queue", "registration", "inspection", "traffic"];
  const calls = [];
  let failing;
  for (const name of order) {
    app.modules[name].sourceEvent = (...args) => {
      calls.push([name, ...args.slice(-2)]);
      if (name === failing) throw new Error("consumer failed");
    };
  }
  try {
    for (const name of order) {
      failing = name;
      calls.length = 0;
      const res = await client.post("/competition/api/v1/vehicle-types?year=" + year, { cookie, body: { name, color: "red" } });
      assert.equal(res.status, 201);
      assert.deepEqual(calls.map(([n,e,d]) => [n,e,d.year]), order.map(n => [n,"entries",year]));
      const row = app.db.prepare("SELECT detail FROM logs WHERE action='team.change_notification' ORDER BY id DESC LIMIT 1").get();
      const detail = JSON.parse(row.detail);
      assert.deepEqual([detail.subscriber, detail.year], [name, year]);
    }
    assert.equal(app.db.prepare("SELECT count(*) AS n FROM logs WHERE action='team.change_notification'").get().n, order.length);
  } finally {
    await stopServer(server);
  }
});
