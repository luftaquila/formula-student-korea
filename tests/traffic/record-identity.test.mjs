import assert from "node:assert/strict";
import { it } from "node:test";
import { createTrafficApp } from "../../competition/modules/traffic/index.mjs";
import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { cleanup, createClient, makeAuthCookie, setupTestEnv, startServer, stopServer, tmpDbPath, TRUST_JWT } from "../helpers/test-utils.mjs";

setupTestEnv();
const year = currentCompetitionYear();
const name = "identity";
const fullName = `FSK ${year} ${name}`;
const file = "/api/records/" + encodeURIComponent(fullName);
const event = "가속";
const team = num => ({ id: num, num, univ: "A", team: "Team " + num });
const cookie = makeAuthCookie({ email: "admin@test.invalid", name: "Admin", role: "admin" });

async function fixture(t) {
  const dbPath = tmpDbPath();
  t.after(() => cleanup(dbPath));
  async function open() {
    const runtime = createTrafficApp({ dbPath, validateUser: TRUST_JWT });
    const { server, baseUrl } = await startServer(runtime.app);
    const client = createClient(baseUrl);
    const wireless = (command, data) => client.post("/api/wireless/" + command, {
      cookie, body: { event_type: event, ...data },
    });
    const close = async () => {
      if (server.listening) {
        await stopServer(server);
        for (const timer of runtime.timers ?? []) clearInterval(timer);
        runtime.closeSse();
        if (runtime.db.open) runtime.db.close();
      }
    };
    t.after(close);
    return {
      client, db: runtime.db,
      restart: async () => { await close(); return open(); },
      classify: (status, expectedRunId = null) => wireless("status", {
        status, expectedRunId, expectedTeamId: 1, expectedEventName: name,
      }),
      select: () => wireless("select", { team: team(1), event_name: name }),
      add: (num, target) => client.post("/api/records", {
        cookie, body: { name, ...target, data: { type: event, result: 2000, time: "2026-01-01T00:00:00Z", entry: team(num) } },
      }),
    };
  }
  return open();
}

for (const path of [file + "/1", file]) {
  for (const num of [1, 2]) {
    it(`detaches a run on ${path === file ? "file" : "row"} removal before row reuse by team ${num}`, async t => {
      const { db, client, add, classify, select } = await fixture(t);
      assert.equal((await select()).status, 200);
      const first = await (await classify("DNF")).json();
      assert.equal((await client.delete(path, { cookie })).status, 200);
      assert.equal((await add(num)).status, 201);
      const state = db.prepare("SELECT run_id, engine_state, saved_record_name, saved_record_rowid, team_json FROM wireless_session WHERE event_type=?").get(event);
      const { team_json, ...binding } = state;
      assert.ok(Object.values(binding).every(value => value === null));
      const status = await classify("DSQ");
      if (path === file) {
        assert.equal(team_json, null);
        assert.equal(status.status, 400);
      } else {
        assert.equal(JSON.parse(team_json).num, 1);
        assert.equal(status.status, 200);
        const next = await status.json();
        assert.notEqual(next.session.run_id, first.session.run_id);
        assert.equal(next.record.num, 1);
        assert.equal(next.record.status, "DSQ");
      }
      assert.deepEqual(db.prepare("SELECT num, status, result FROM record WHERE legacy_rowid=1").get(),
        { num, status: null, result: 2000 });
      const stale = { expectedRecordId: first.record.recordId };
      assert.equal((await client.patch(file + "/1", { cookie, body: { ...stale, field: "oc", value: 8 } })).status, 409);
      assert.equal(db.prepare("SELECT oc FROM record").get().oc, 0);
      const audit = db.prepare("SELECT detail FROM logs WHERE target=? AND action IN ('record.delete', 'record.row_delete')").get(fullName);
      assert.equal(JSON.parse(audit.detail).affectedSessions[0].run_id, first.session.run_id);
    });
  }
}

it("persists the run binding, refuses ambiguous state and rolls back a failed unlink", async t => {
  const first = await fixture(t);
  await first.select();
  const initial = await (await first.classify("DNS")).json();
  const { db, classify, client } = await first.restart();
  const updated = await (await classify("DNF", initial.session.run_id)).json();
  assert.equal(updated.record.recordId, initial.record.recordId);
  db.exec("CREATE TRIGGER block_detach BEFORE UPDATE ON wireless_session WHEN NEW.run_id IS NULL BEGIN SELECT RAISE(ABORT, 'test'); END");
  assert.equal((await client.delete(file + "/1", { cookie })).status, 500);
  assert.equal(db.prepare("SELECT status FROM record").get().status, "DNF");
  db.exec("DROP TRIGGER block_detach");
  const run = JSON.parse(db.prepare("SELECT engine_state FROM wireless_session WHERE event_type=?").get(event).engine_state);
  for (const patch of [{ recordId: undefined }, { recordId: 123 }, { runId: "other" }, { bound: { ...run.bound, team: team(2) } }]) {
    db.prepare("UPDATE wireless_session SET engine_state=? WHERE event_type=?").run(JSON.stringify({ ...run, ...patch }), event);
    assert.equal((await classify("DSQ", initial.session.run_id)).status, 409);
    assert.deepEqual(db.prepare("SELECT status FROM record").all(), [{ status: "DNF" }]);
  }
});

it("binds manual additions to the exact existing current year file", async t => {
  const { db, add } = await fixture(t);
  assert.equal((await add(1, { expectedName: fullName })).status, 409);
  assert.equal((await add(1)).status, 201);
  for (const expectedName of [`FSK ${year - 1} ${name}`, "FSK " + name, "other", null]) {
    assert.equal((await add(1, { expectedName })).status, 409);
  }
  assert.equal((await add(1, { expectedName: fullName })).status, 201);
  assert.deepEqual(db.prepare("SELECT name FROM record").all(), [{ name: fullName }, { name: fullName }]);
});
