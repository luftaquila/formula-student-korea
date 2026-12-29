import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDocumentsApp } from "../../competition/modules/documents/index.mjs";
import { createDocumentDates } from "../../competition/modules/documents/server/services/dates.mjs";
import { createNotificationSchedule } from "../../competition/modules/documents/server/services/notification-schedule.mjs";
import { currentCompetitionYear } from "../../shared/common/competition-year.mjs";
import { setupTestEnv } from "../helpers/test-utils.mjs";

setupTestEnv();
function temporary(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "fsk-transfer-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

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
