import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startDocuments,
  mapStudent,
  submitPdf,
  createSession,
  chiefCookie,
  adminCookie,
  studentCookie,
} from './fixture.mjs';

let fixture, client, db, uploadsDir, faults;

beforeEach(async () => {
  fixture = await startDocuments();
  ({ client, db, uploadsDir, faults } = fixture);
});

afterEach(() => fixture?.close());

describe('DELETE /api/admin/years/:year/files', () => {
  async function createPurgeTarget() {
    await mapStudent(client, 2025);
    const id = await createSession(client, { name: 'Purge Test', year: 2025 });
    await submitPdf(fixture, id);
    return id;
  }

  it('returns 400 for invalid year', async () => {
    const res = await client.delete('/api/admin/years/abc/files', { cookie: chiefCookie });
    assert.equal(res.status, 400);
  });

  it('returns 404 for year with no sessions', async () => {
    const res = await client.delete('/api/admin/years/2001/files', { cookie: chiefCookie });
    assert.equal(res.status, 404);
    const warning = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'year.purge_files' AND level = 'warn' AND target = '2001'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.deepEqual(JSON.parse(warning.detail), {
      error: 'year_has_no_sessions', reason: 'year_has_no_sessions', year: 2001,
    });
  });

  it('requires chief+ auth', async () => {
    const res = await client.delete('/api/admin/years/2025/files', { cookie: studentCookie });
    assert.equal(res.status, 403);
  });

  it('deletes files but keeps submission records', async () => {
    const purgeSessionId = await createPurgeTarget();
    // Verify files exist before purge
    const filesBefore = db.prepare(
      'SELECT sf.* FROM submission_file sf JOIN submission s ON s.id = sf.submission_id WHERE s.session_id = ?',
    ).all(purgeSessionId);
    assert.ok(filesBefore.length > 0, 'should have files before purge');

    const res = await client.delete('/api/admin/years/2025/files', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.sessions > 0);
    assert.ok(data.files > 0);

    // submission_file records should be gone
    const filesAfter = db.prepare(
      'SELECT sf.* FROM submission_file sf JOIN submission s ON s.id = sf.submission_id WHERE s.session_id = ?',
    ).all(purgeSessionId);
    assert.equal(filesAfter.length, 0, 'submission_file records should be deleted');

    // submission records should still exist
    const subs = db.prepare('SELECT * FROM submission WHERE session_id = ?').all(purgeSessionId);
    assert.ok(subs.length > 0, 'submission records should be preserved');

    // disk files should be gone
    const sessionDir = path.join(uploadsDir, String(purgeSessionId));
    assert.ok(!fs.existsSync(sessionDir), 'upload directory should be deleted');
  });

  it('is idempotent (re-purge succeeds)', async () => {
    const purgeSessionId = await createPurgeTarget();
    const first = await client.delete('/api/admin/years/2025/files', { cookie: chiefCookie });
    assert.equal(first.status, 200);
    assert.equal((await first.json()).files, 1);
    const cleanupPath = path.join(uploadsDir, String(purgeSessionId));
    faults.removal = cleanupPath;
    try {
      const res = await client.delete('/api/admin/years/2025/files', { cookie: chiefCookie });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.files, 0, 'no files to delete on re-purge');
    } finally {
      faults.removal = null;
    }
    const info = db.prepare(`
      SELECT detail FROM logs WHERE action = 'year.purge_files' AND level = 'info'
      ORDER BY id DESC LIMIT 1
    `).get();
    const infoDetail = JSON.parse(info.detail);
    assert.ok(infoDetail.file_cleanup.some((item) =>
      item.session_id === purgeSessionId
      && item.directory === cleanupPath
      && item.removed === false
      && item.error === 'injected retained-file removal failure'));
    const warning = db.prepare(`
      SELECT detail FROM logs WHERE action = 'year.purge_files' AND level = 'warn' AND target = '2025'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.equal(JSON.parse(warning.detail).error, 'partial_file_cleanup');
  });
});

describe("Submission download completeness", () => {
  const year = 2077;
  let id, subId, directory;
  const routes = () => [
    [`/api/submissions/${subId}/zip`, studentCookie, "file.zip"],
    [`/api/admin/submissions/${subId}/zip`, adminCookie, "file.admin_zip"],
    [`/api/admin/sessions/${id}/archive`, adminCookie, "session.archive"],
    [`/api/admin/years/${year}/archive`, adminCookie, "year.archive"],
  ];
  beforeEach(() => {
    db.prepare("INSERT INTO student_team (email, team_num, year) VALUES (?,1,?)").run("student1@test.com", year);
    id = db.prepare(`INSERT INTO session(name,start_at,end_at,late_end_at,created_by,year)
      VALUES ('Archive', '2020-01-01','2099-01-01','','test',?)`).run(year).lastInsertRowid;
    db.prepare("INSERT INTO session_team (session_id,team_num) VALUES (?,1)").run(id);
    const storage = id + "/team-1/1";
    subId = db.prepare(`INSERT INTO submission(session_id,team_num,submitted_by,submitted_at,storage_dir)
      VALUES (?,1,'student1@test.com','2026-01-01',?)`).run(id, storage).lastInsertRowid;
    directory = path.join(uploadsDir, storage);
    fs.mkdirSync(directory, { recursive: true });
  });
  function referenceFiles() {
    const insert = db.prepare(`INSERT INTO submission_file
      (submission_id,original_name,stored_name,size,mime_type) VALUES (?,'duplicate.pdf',?,1,'application/pdf')`);
    const first = insert.run(subId, "a.pdf");
    insert.run(subId, "b.pdf");
    return first.lastInsertRowid;
  }

  it("rejects incomplete and linked files before single-file downloads and only logs failures", async () => {
    const fileId = referenceFiles();
    const target = path.join(directory, "a.pdf");
    const other = path.join(directory, "b.pdf");
    fs.writeFileSync(other, "b");
    const downloads = [
      [`/api/submissions/${subId}/files/${fileId}`, studentCookie, "file.download"],
      [`/api/admin/submissions/${subId}/files/${fileId}`, adminCookie, "file.admin_download"],
    ];
    const start = db.prepare("SELECT MAX(id) id FROM logs").get().id;
    const statuses = [];
    async function check() {
      for (const [url, cookie] of downloads) {
        const res = await client.get(url, { cookie });
        statuses.push(res.status);
        await res.arrayBuffer();
      }
    }
    await check();
    fs.writeFileSync(target, "");
    await check();
    fs.unlinkSync(target);
    fs.symlinkSync(other, target);
    await check();
    assert.deepEqual(statuses, [404, 404, 500, 500, 500, 500]);
    for (const [, , action] of downloads) {
      const rows = db.prepare("SELECT level,detail FROM logs WHERE id > ? AND action = ?").all(start, action);
      assert.deepEqual(rows.map(row => row.level), ["warn", "warn", "warn"]);
      assert.ok(rows.every(row => JSON.parse(row.detail).file_id === fileId));
    }
  });

  it("returns 404 after intentional cleanup and 500 on any missing referenced file with no success audit", async () => {
    for (const [url, cookie] of routes()) assert.equal((await client.get(url, { cookie })).status, 404, url);
    referenceFiles();
    const latest = db.prepare("SELECT MAX(id) id FROM logs").get().id;
    const failures = [];
    for (const count of [0, 1]) {
      if (count) fs.writeFileSync(path.join(directory, "a.pdf"), "x");
      for (const [url, cookie] of routes()) {
        const res = await client.get(url, { cookie });
        if (res.status !== 500) failures.push([url, count, res.status]);
        await res.arrayBuffer();
      }
    }
    assert.deepEqual(failures, []);
    const logs = db.prepare("SELECT action,level,detail FROM logs WHERE id > ?").all(latest);
    for (const [, , action] of routes()) {
      const audits = logs.filter(row => row.action === action);
      assert.deepEqual(audits.map(row => row.level), ["warn", "warn"], action);
      assert.ok(audits.every(row => JSON.parse(row.detail).submission_id === subId));
    }
  });

  it("keeps both same-name members, counts actual entries and never logs success after a stream error", async () => {
    referenceFiles();
    fs.writeFileSync(path.join(directory, "a.pdf"), "x");
    fs.writeFileSync(path.join(directory, "b.pdf"), "y");
    for (const [url, cookie, action] of routes()) {
      const before = db.prepare("SELECT MAX(id) id FROM logs").get().id;
      const res = await client.get(url, { cookie });
      assert.equal(res.status, 200);
      const bytes = Buffer.from(await res.arrayBuffer()).toString("latin1");
      assert.ok(bytes.includes("duplicate.pdf") && bytes.includes("duplicate (2).pdf"));
      const success = db.prepare("SELECT detail FROM logs WHERE id > ? AND action=? AND level='info'").get(before, action);
      assert.equal(JSON.parse(success.detail).files, 2, action);
      faults.archive = new Error("archive aborted");
      const failed = await client.get(url, { cookie });
      assert.equal(failed.status, 500, action);
      assert.deepEqual(db.prepare("SELECT level FROM logs WHERE id > ? AND action=? ORDER BY id").all(before, action)
        .map(row => row.level), ["info", "warn"]);
    }
  });
});
