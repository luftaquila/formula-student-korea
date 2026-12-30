import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { TRUST_JWT } from '../helpers/test-utils.mjs';
import {
  startDocuments,
  adminCookie,
  studentCookie,
  documentsOperatorCookie,
  teamStore,
} from './fixture.mjs';

describe("Year-scoped dashboard", () => {
  const year = 2026;
  const original = "old@test.invalid";
  const next = "student2@test.com";
  let isolated, service, fixture, sid;
  const deliveries = [];
  const putMapping = body => isolated.put("/api/admin/student-teams", {
    cookie: adminCookie, body: { team_num: 1, team_id: 1, year, expected_email: original, email: next, ...body },
  });
  const currentOwner = () => service.db.prepare("SELECT email FROM student_team WHERE year=? AND team_num=1").get(year)?.email;
  const session = {
    name: "Dashboard", start_at: "2020-01-01T00:00", end_at: "2099-01-01T00:00",
    year, teams: [1, 3],
  };

  beforeEach(async () => {
    deliveries.length = 0;
    fixture = await startDocuments({
      enableNotificationScheduler: false, validateUser: TRUST_JWT, teamStore,
      sendNotificationEmail: async (_, html, recipient) => {
        deliveries.push(recipient);
        return { ok: true };
      },
    });
    ({ client: isolated, service } = fixture);
    service.db.prepare("INSERT INTO student_team(email,team_num,year,team_id) VALUES (?,1,?,1)").run(original, year);
    const result = await isolated.post("/api/admin/sessions", { cookie: adminCookie, body: session });
    sid = (await result.json()).id;
  });

  afterEach(() => fixture?.close());

  it("rejects stale, inactive-account, duplicate and failed replacements without removing the old owner", async () => {
    assert.equal((await putMapping({ expected_email: null })).status, 409);
    assert.equal((await putMapping({ team_id: 8 })).status, 409);
    assert.equal((await putMapping({ email: "official@test.com" })).status, 400);
    assert.equal((await putMapping({ email: "absent@test.com" })).status, 400);
    service.db.prepare("INSERT INTO student_team(email,team_num,year) VALUES (?,3,?)").run(next, year);
    assert.equal((await putMapping()).status, 409);
    service.db.prepare("DELETE FROM student_team WHERE team_num=3").run();
    service.db.exec("CREATE TEMP TRIGGER failed_assignment BEFORE UPDATE OF email ON student_team BEGIN SELECT RAISE(ABORT, 'injected'); END");
    try {
      assert.equal((await putMapping()).status, 500);
    } finally {
      service.db.exec("DROP TRIGGER failed_assignment");
    }
    assert.equal(currentOwner(), original);
    assert.deepEqual(deliveries, []);
  });

  it("only commits and notifies the winner of two concurrent replacements", async () => {
    const first = "student1@test.com";
    const responses = await Promise.all([putMapping({ email: first }), putMapping()]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const winner = currentOwner();
    assert.ok([first, next].includes(winner));
    assert.deepEqual(deliveries, [winner]);
    assert.equal((await putMapping({ email: winner, expected_email: winner })).status, 200);
    assert.deepEqual(deliveries, [winner]);
    assert.equal((await putMapping({ email: null, expected_email: winner })).status, 200);
    assert.equal(currentOwner(), undefined);
    assert.deepEqual(deliveries, [winner]);
  });

  it("returns latest submission times and target membership without file history in a single summary", async () => {
    const requestSummary = query => isolated.get("/api/admin/sessions/summary" + query, { cookie: documentsOperatorCookie });
    assert.equal((await requestSummary("")).status, 400);
    assert.equal((await requestSummary("?year=bad")).status, 400);
    assert.deepEqual(await (await requestSummary("?year=2025")).json(), []);
    for (const attempt of [1, 2]) service.db.prepare(`
      INSERT INTO submission(session_id,team_num,submitted_by,submitted_at,is_late,attempt_no)
      VALUES (?, 1, 'test', ?, ?, ?)
    `).run(sid, "2026-04-0" + attempt, attempt - 1, attempt);
    const data = await (await requestSummary("?year=" + year)).json();
    assert.equal(data.length, 1);
    assert.equal(data[0].id, sid);
    assert.deepEqual(data[0].teams, { 1: { submitted_at: "2026-04-02", is_late: 1 }, 3: null });
    assert.equal(data[0].teams[2], undefined);
    assert.equal((await isolated.get("/api/admin/sessions/summary?year=2026", { cookie: studentCookie })).status, 403);
  });

  it("audits a failed summary query for the requested year without exposing the database error", async () => {
    service.db.exec("DROP TABLE session_team");
    const response = await isolated.get("/api/admin/sessions/summary?year=" + year, { cookie: documentsOperatorCookie });
    assert.equal(response.status, 500);
    const warnings = service.db.prepare(`
      SELECT target, detail FROM logs WHERE action = 'session.summary' AND level = 'warn'
    `).all();
    assert.deepEqual(warnings.map(row => row.target), [String(year)]);
    assert.match(JSON.parse(warnings[0].detail).error, /session_team/);
    assert.doesNotMatch(await response.text(), /session_team|<html/i);
  });

  it("keeps partial delivery state after a notice edit and does not re-queue completed reminders", async () => {
    const scheduled = () => service.db.prepare("SELECT * FROM scheduled_notification WHERE session_id=? ORDER BY id").all(sid);
    service.db.prepare(`UPDATE scheduled_notification SET sent_recipients='["done@test.com"]',
      attempts=1, sent=CASE WHEN type='deadline_3h' THEN 1 ELSE 0 END WHERE session_id=?`).run(sid);
    const before = scheduled();
    const saved = await isolated.put("/api/admin/sessions/" + sid, {
      cookie: adminCookie, body: { ...session, notice: "updated" },
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(scheduled(), before);
  });
});
