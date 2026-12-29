import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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

for (const status of [202, 500]) {
  test("Queue returns after commit but shutdown drains the automatic SMS and audit before DB close (" + status + ")", async t => {
    let complete;
    const app = runtime(t, {
      smsConfig,
      smsRequest(_, callback) {
        const req = new EventEmitter();
        req.write = () => {};
        req.end = () => {
          complete = () => {
            const response = Object.assign(new EventEmitter(), { statusCode: status });
            callback(response);
            response.emit("data", "sms response");
            response.emit("end");
          };
        };
        return req;
      },
    });
    const { db } = app;
    const type = app.teams.createVehicleType(year, { name: "Battery", color: "red" });
    db.prepare("UPDATE settings SET value='TRUE' WHERE key='inspection:battery:sms'").run();
    db.prepare("UPDATE settings SET value='1' WHERE key='inspection:battery:sms_rank'").run();
    const { server, baseUrl } = await startServer(app.app);
    const client = createClient(baseUrl);
    try {
      for (const number of [1, 2]) {
        app.teams.createTeam(year, { number, name: "Team " + number, university: "U", vehicleTypeId: type.id });
        const res = await client.post("/competition/api/v1/queue/admin/register/battery", {
          cookie, body: { num: number, phone: "0101111222" + number },
        });
        assert.equal(res.status, 201, await res.text());
      }
      const res = await client.post("/competition/api/v1/queue/admin/cancel/battery", { cookie, body: { num: 1 } });
      assert.equal(res.status, 200, await res.text());
      assert.equal(typeof complete, "function");
      let logged;
      const close = db.close.bind(db);
      t.mock.method(db, "close", () => {
        logged = db.prepare("SELECT level,detail FROM logs WHERE action='sms.send'").all();
        close();
      });
      const drain = app.drain();
      const closing = app.close();
      assert.equal(app.close(), closing);
      const open = db.open;
      complete();
      await Promise.all([drain, closing]);
      assert.equal(open, true);
      assert.equal(db.open, false);
      assert.equal(logged.length, 1);
      assert.equal(logged[0].level, status === 202 ? "info" : "warn");
      assert.equal(JSON.parse(logged[0].detail).team.number, 2);
    } finally {
      await stopServer(server);
    }
  });
}

test("public read failures are audited once per operation without SQL in responses or repeated console logs", async t => {
  const app = runtime(t);
  const { server, baseUrl } = await startServer(app.app);
  const client = createClient(baseUrl);
  const errors = t.mock.method(console, "error", () => {});
  app.db.exec("DROP TABLE booth");
  try {
    for (const suffix of ["all", "battery"]) {
      for (let i = 0; i < 2; i++) {
        const result = await client.get("/competition/api/v1/queue/booths/" + suffix);
        assert.equal(result.status, 500);
        assert.doesNotMatch(await result.text(), /SQLITE|no such table|booth/);
      }
    }
    const rows = app.db.prepare("SELECT action,detail FROM logs WHERE module='queue' AND level='warn'").all();
    assert.equal(rows.length, 2);
    assert.equal(new Set(rows.map(row => row.action)).size, 2);
    assert.ok(rows.every(row => /booth/.test(JSON.parse(row.detail).error)));
    assert.equal(errors.mock.calls.length, 0);
  } finally {
    await stopServer(server);
  }
});

test("Score uses one year-specific active roster, even with a matching number in another year", async t => {
  const { app, teams } = runtime(t);
  const started = await startServer(app);
  t.after(() => stopServer(started.server));
  const client = createClient(started.baseUrl);
  const read = async target => {
    const res = await client.get("/competition/api/v1/score/score?year=" + target, { cookie });
    assert.equal(res.status, 200);
    return (await res.json()).entries;
  };
  assert.deepEqual(await read(year), {});
  for (const target of [year, year + 1]) {
    const type = teams.createVehicleType(target, { name: "EV", color: "red" });
    const team = teams.createTeam(target, { number: 1, name: "Team " + target, university: "U", vehicleTypeId: type.id });
    if (target === year) teams.updateTeam(team.id, { active: false });
  }
  assert.deepEqual(await read(year), {});
  assert.equal((await read(year + 1))[1].team, "Team " + (year + 1));
});
