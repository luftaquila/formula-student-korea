import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, existsSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDocumentsApp } from "../../competition/modules/documents/index.mjs";
import { createDocumentDates } from "../../competition/modules/documents/server/services/dates.mjs";
import { createNotificationSchedule } from "../../competition/modules/documents/server/services/notification-schedule.mjs";
import { receiveSubmission } from "../../competition/modules/documents/server/services/submission-stream.mjs";
import { createDocumentArchives } from "../../competition/modules/documents/server/services/archives.mjs";
import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { makeAuthCookie, setupTestEnv, startServer, stopServer, TRUST_JWT } from "../helpers/test-utils.mjs";

setupTestEnv();
function temporary(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "fsk-transfer-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test("a disconnected or truncated multipart request settles all open file writers", async t => {
  for (const aborted of [true, false]) {
    const req = new PassThrough();
    req.headers = { "content-type": "multipart/form-data; boundary=transfer" };
    const result = receiveSubmission(req, temporary(t), { max_file_size: 1000 }, {
      safeExt: () => ".pdf", inlineDisposition: () => null,
    });
    req.write('--transfer\r\nContent-Disposition: form-data; name="files"; filename="partial.pdf"\r\n\r\npartial');
    if (aborted) req.emit("aborted");
    req.end();
    await assert.rejects(result, error => {
      assert.equal(error.status, 400);
      if (aborted) assert.equal(error.detail.error, "upload_aborted");
      return true;
    });
  }
});

test("a failure immediately after rename rolls back metadata, removes bytes and permits retry", async t => {
  const dir = temporary(t);
  const uploadsDir = path.join(dir, "uploads");
  const year = currentCompetitionYear();
  let moved;
  let fail = true;
  const app = createDocumentsApp({
    dbPath: path.join(dir, "test.db"), uploadsDir, validateUser: TRUST_JWT, enableNotificationScheduler: false,
    teamStore: { getByNumber: () => ({ id: 7, year, number: 1 }) },
    afterSubmissionFilesMoved({ finalDir }) {
      moved = finalDir;
      if (fail) throw new Error("transaction failed after rename");
    },
  });
  const { db } = app;
  const email = "user@example.invalid";
  db.prepare("INSERT INTO student_team(email,team_num,year) VALUES (?,1,?)").run(email, year);
  db.prepare(`INSERT INTO session(name,start_at,end_at,late_end_at,year,created_by)
    VALUES ('Upload','2000-01-01','2099-01-01','',?,'test')`).run(year);
  db.prepare("INSERT INTO session_team(session_id,team_num) VALUES (1,1)").run();
  const started = await startServer(app.app);
  try {
    const submit = () => {
      const body = new FormData();
      body.append("files", new Blob(["some text"], { type: "text/plain" }), "test.txt");
      return fetch(started.baseUrl + "/api/sessions/1/submit", {
        method: "POST", body, headers: { Cookie: makeAuthCookie({ email, name: "Test", role: "student" }) },
      });
    };
    assert.equal((await submit()).status, 500);
    assert.ok(moved && !existsSync(moved));
    assert.deepEqual(readdirSync(path.join(uploadsDir, "_tmp")), []);
    for (const table of ["submission", "submission_file"]) {
      assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0);
    }
    fail = false;
    assert.equal((await submit()).status, 200);
    assert.equal(readdirSync(moved).length, 1);
    assert.equal(db.prepare("SELECT attempt_no FROM submission").get().attempt_no, 1);
  } finally {
    await stopServer(started.server);
    await app.drain();
    db.close();
  }
});

test("an archive read error or client close stops the stream without a success audit", async t => {
  for (const disconnect of [false, true]) {
    const dir = temporary(t);
    const name = path.join(dir, "payload");
    writeFileSync(name, "data");
    const res = Object.assign(new EventEmitter(), {
      setHeader() {}, headersSent: true, destroy() { this.destroyed = true; },
    });
    const archive = Object.assign(new EventEmitter(), {
      pipe() {},
      append(input) {
        if (disconnect) {
          res.destroyed = true;
          res.emit("close");
        } else input.resume();
      },
      abort() { this.aborted = true; },
    });
    const audit = new EventEmitter();
    const warnings = [];
    const archives = createDocumentArchives({
      db: { prepare: () => ({ all: () => [{ id: 1, original_name: "a", stored_name: "a", size: 4 }] }) },
      logger: { log: assert.fail, warn: (_req, action) => { warnings.push(action); audit.emit("failure"); } },
      checkedSubmissionFile: () => name,
      createArchive() {
        if (!disconnect) renameSync(name, name + ".moved");
        return archive;
      },
    });
    const failure = once(audit, "failure");
    await archives.submissionZip({}, res, { id: 1, session_year: 2026, team_num: 1, session_name: "Session" });
    await failure;
    res.emit("finish");
    assert.equal(res.destroyed, true);
    assert.equal(archive.aborted, true);
    assert.deepEqual(warnings, ["file.zip"]);
  }
});

test("opening notices recheck the schedule and deadline between sessions and recipients", async t => {
  const dir = temporary(t);
  const year = currentCompetitionYear();
  const calls = [];
  const start = "2000-01-01T00:00:00.000Z";
  const end = "2099-01-02T00:00:00.000Z";
  const later = "2099-01-02T03:00:00.000Z";
  const app = createDocumentsApp({
    dbPath: path.join(dir, "test.db"), uploadsDir: path.join(dir, "uploads"), enableNotificationScheduler: false,
    teamStore: { moduleEntries: () => ({}) },
    sendNotificationEmail: async (_, html, email) => {
      calls.push({ email, html });
      if (calls.length === 1) {
        change(1, start, later);
        change(2, "2099-01-01T00:00:00.000Z", end);
        change(3, start, later);
      }
      return { ok: true };
    },
  });
  const { db } = app;
  t.after(async () => { await app.drain(); db.close(); });
  const schedule = createNotificationSchedule({ db, ...createDocumentDates() });
  function change(id, opening, deadline) {
    db.prepare("UPDATE session SET start_at=?, end_at=? WHERE id=?").run(opening, deadline, id);
    schedule(id, opening, deadline);
  }
  for (const id of [1, 2, 3]) {
    db.prepare("INSERT INTO session(name,start_at,end_at,late_end_at,year,created_by) VALUES(?,?,?,'',?,?)")
      .run("Session " + id, start, end, year, "test");
    schedule(id, start, end);
  }
  const addStudent = db.prepare("INSERT INTO student_team(email,team_num,year) VALUES (?,?,?)");
  for (const num of [1, 2]) addStudent.run(num + "@example.invalid", num, year);
  db.exec("INSERT INTO session_team(session_id,team_num) VALUES(1,1),(1,2),(2,3),(3,1)");
  await app.processScheduledNotifications();
  const opened = db.prepare("SELECT sent FROM scheduled_notification WHERE type='session_open' ORDER BY session_id");
  assert.deepEqual({
    sent: opened.all().map(row => row.sent),
    newDeadline: calls.map(({ html }) => html.includes("2099-01-02 12:00")),
  }, { sent: [1, 0, 1], newDeadline: [false, true, true] });
  change(2, start, end);
  addStudent.run("3@example.invalid", 3, year);
  await app.processScheduledNotifications();
  assert.deepEqual(calls.slice(3).map(({ email }) => email), ["3@example.invalid"]);
});

test("postponing an opening during a failed send preserves the warning and the new schedule", async t => {
  const dir = temporary(t);
  const year = currentCompetitionYear();
  const later = "2099-01-01T00:00:00.000Z";
  const end = "2099-01-02T00:00:00.000Z";
  const app = createDocumentsApp({
    dbPath: path.join(dir, "test.db"), uploadsDir: path.join(dir, "uploads"), enableNotificationScheduler: false,
    teamStore: { moduleEntries: () => ({}) },
    sendNotificationEmail: async () => {
      db.prepare("UPDATE session SET start_at = ? WHERE id = 1").run(later);
      schedule(1, later, end);
      return { ok: false, error: "provider timeout", uncertain: true };
    },
  });
  const { db } = app;
  t.after(async () => { await app.drain(); db.close(); });
  const schedule = createNotificationSchedule({ db, ...createDocumentDates() });
  db.prepare(`INSERT INTO session(name,start_at,end_at,late_end_at,year,created_by)
    VALUES ('Test','2000-01-01',?,'',?,'test')`).run(end, year);
  db.exec("INSERT INTO session_team(session_id,team_num) VALUES (1,1)");
  db.prepare("INSERT INTO student_team(email,team_num,year) VALUES ('1@example.invalid',1,?)").run(year);
  schedule(1, "2000-01-01", end);

  await app.processScheduledNotifications();
  assert.deepEqual(db.prepare(`
    SELECT scheduled_at, sent, attempts FROM scheduled_notification WHERE type = 'session_open'
  `).get(), { scheduled_at: later, sent: 0, attempts: 0 });
  const warnings = db.prepare("SELECT detail FROM logs WHERE action = 'schedule.session_open' AND level = 'warn'").all();
  assert.equal(warnings.length, 1);
  assert.deepEqual(JSON.parse(warnings[0].detail).failed, [
    { email: "1@example.invalid", error: "provider timeout", uncertain: true },
  ]);
});

test("deadline reminders include all targets at three hours and recheck outstanding submissions at one hour", async t => {
  const dir = temporary(t);
  const year = currentCompetitionYear();
  const calls = [];
  let insertDuringSend = false;
  const app = createDocumentsApp({
    dbPath: path.join(dir, "test.db"), uploadsDir: path.join(dir, "uploads"), enableNotificationScheduler: false,
    teamStore: { moduleEntries: () => ({}) },
    sendNotificationEmail: async (subject, html, email) => {
      calls.push(email);
      if (insertDuringSend && email === "1@example.invalid") {
        submit(1);
        submit(2);
        return { ok: false, error: "provider rejected reminder" };
      }
      return { ok: true };
    },
  });
  const { db } = app;
  const submit = num => db.prepare(`INSERT INTO submission(session_id,team_num,submitted_at,submitted_by)
    VALUES (1,?,'2026-01-01','test')`).run(num);
  try {
    db.prepare(`INSERT INTO session(name,start_at,end_at,late_end_at,year,created_by)
      VALUES ('Test','2000-01-01','2099-01-01','',?,'test')`).run(year);
    for (const num of [1, 2, 3]) {
      db.prepare("INSERT INTO session_team(session_id,team_num) VALUES (1,?)").run(num);
      db.prepare("INSERT INTO student_team(email,team_num,year) VALUES (?,?,?)").run(num + "@example.invalid", num, year);
    }
    submit(3);
    const due = db.prepare("INSERT INTO scheduled_notification(session_id,type,scheduled_at) VALUES(1,?,'2000-01-01')");
    due.run("deadline_3h");
    await app.processScheduledNotifications();
    assert.deepEqual(calls.splice(0), ["1@example.invalid", "2@example.invalid", "3@example.invalid"]);
    insertDuringSend = true;
    due.run("deadline_1h");
    await app.processScheduledNotifications();
    assert.deepEqual(calls, ["1@example.invalid"]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scheduled_notification WHERE sent = 1").get().n, 2);
    const warnings = db.prepare("SELECT detail FROM logs WHERE action = 'schedule.deadline_1h' AND level = 'warn'").all();
    assert.deepEqual(warnings.map(row => JSON.parse(row.detail).failed), [
      [{ email: "1@example.invalid", error: "provider rejected reminder" }],
    ]);
  } finally {
    await app.drain();
    db.close();
  }
});
