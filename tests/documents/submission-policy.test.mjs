import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startDocuments,
  createSession,
  submitPdf,
  mapStudent,
  chiefCookie,
  studentCookie,
  student2Cookie,
} from './fixture.mjs';

let fixture, client, db, uploadsDir, uploadFile;

before(async () => {
  fixture = await startDocuments();
  ({ client, db, uploadsDir, uploadFile } = fixture);
  await mapStudent(client);
});

after(() => fixture?.close());

describe('File size limit', () => {
  let smallSizeSessionId;

  it('rejects file exceeding max_file_size (413)', async () => {
    // Create session with very small max_file_size (100 bytes)
    const sessionRes = await client.post('/api/admin/sessions', {
      cookie: chiefCookie,
      body: {
        name: 'Size Limit Test',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 100, // 100 bytes
        year: 2026,
        teams: [1],
        allowed_extensions: '',
      },
    });
    assert.equal(sessionRes.status, 201);
    const { id } = await sessionRes.json();
    smallSizeSessionId = id;

    // Upload a file larger than 100 bytes
    const largeContent = Buffer.alloc(200, 'x'); // 200 bytes > 100 limit
    const res = await uploadFile(smallSizeSessionId, studentCookie, [
      { name: 'big.pdf', type: 'application/pdf', content: largeContent },
    ]);
    assert.equal(res.status, 413);

    // rejection must be logged (CONTRIBUTING.md logging policy)
    const log = db.prepare(
      "SELECT * FROM logs WHERE action = 'submission.create' AND level = 'warn' AND detail LIKE '%file_size_exceeded%' ORDER BY id DESC LIMIT 1",
    ).get();
    assert.ok(log, 'size rejection should be logged');
    assert.match(log.detail, /"max_file_size":100/);
  });
});

describe("Session policy consistency", () => {
  const base = {
    name: "Limits", year: 2026, start_at: "2020-01-01T00:00", end_at: "2040-01-01T00:00",
    late_end_at: "2040-01-01T00:00", teams: [1], allowed_extensions: ".PDF, pdf", max_file_size: 100,
  };
  const create = body => client.post("/api/admin/sessions", { cookie: chiefCookie, body });
  it("validates POST and PUT identically and accepts exactly the configured byte limit", async () => {
    const initial = await create(base);
    assert.equal(initial.status, 201);
    const { id } = await initial.json();
    try {
      const exact = await uploadFile(id, studentCookie, [
        { name: "equal.pdf", type: "application/pdf", content: Buffer.alloc(100, "x") },
      ]);
      assert.equal(exact.status, 200);
      for (const change of [
        { teams: [1, 1] }, { teams: ["1"] }, { name: 100 }, { notice: {} }, { max_file_size: 0 },
        { max_file_size: 500 * 1024 * 1024 + 1 }, { max_file_size: 0.1 },
        { start_at: base.end_at }, { late_end_at: base.start_at }, { allowed_extensions: [] },
      ]) {
        const body = { ...base, ...change };
        const post = await create(body);
        const put = await client.put(`/api/admin/sessions/${id}`, { cookie: chiefCookie, body });
        assert.deepEqual([post.status, put.status], [400, 400], JSON.stringify(change));
      }
      const max = await client.put(`/api/admin/sessions/${id}`, {
        cookie: chiefCookie, body: { ...base, max_file_size: 500 * 1024 * 1024 },
      });
      assert.equal(max.status, 200);
      assert.equal(db.prepare("SELECT allowed_extensions FROM session WHERE id=?").get(id).allowed_extensions, "pdf");
    } finally {
      await client.delete(`/api/admin/sessions/${id}`, { cookie: chiefCookie });
    }
  });
});

describe('Session update - team removal cleanup', () => {
  let cleanupSessionId;

  async function review(id) {
    const response = await client.get(`/api/admin/sessions/${id}/status`, { cookie: chiefCookie });
    const { session, status } = await response.json();
    const expectedTeams = Object.fromEntries(status.map(t => [
      t.team_num, { team_id: t.team_id, submission_id: t.submission?.id ?? null },
    ]));
    return { ...session, teams: status.map(t => t.team_num), expectedTeams };
  }

  it('requires confirmation of the latest submission before removing a team', async () => {
    const id = await createSession(client, { teams: [1, 3] });
    const save = body => client.put(`/api/admin/sessions/${id}`, { cookie: chiefCookie, body });
    const empty = await review(id);
    const first = await submitPdf(fixture, id);
    const remove = { ...empty, teams: [3], notice: 'stale' };
    assert.equal((await save(remove)).status, 409);
    assert.equal((await save({ ...remove, expectedTeams: undefined })).status, 409);
    const seen = await review(id);
    assert.equal(seen.notice, '');
    assert.equal(seen.expectedTeams[1].submission_id, first);
    const second = await submitPdf(fixture, id);
    assert.equal((await save({ ...seen, teams: [3] })).status, 409);
    const files = db.prepare(`
      SELECT storage_dir, stored_name FROM submission s JOIN submission_file f ON s.id = f.submission_id
      WHERE session_id = ? ORDER BY s.id
    `).all(id).map(row => path.join(uploadsDir, row.storage_dir, row.stored_name));
    assert.equal(files.length, 2);
    assert.ok(files.every(file => fs.existsSync(file)));
    assert.equal((await save({ ...seen, notice: 'keep both teams' })).status, 200);
    const current = await review(id);
    assert.equal(current.expectedTeams[1].submission_id, second);
    assert.equal((await save({ ...current, teams: [3] })).status, 200);
    assert.ok(files.every(file => !fs.existsSync(file)));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM submission WHERE session_id=?').get(id).n, 0);
  });

  it('rejects a stale roster even on a notice-only edit and detects a reused number', async () => {
    const id = await createSession(client, { teams: [3] });
    const save = body => client.put(`/api/admin/sessions/${id}`, { cookie: chiefCookie, body });
    const before = await review(id);
    assert.equal((await save({ ...before, teams: [1, 3] })).status, 200);
    const submitted = await submitPdf(fixture, id);
    assert.equal((await save({ ...before, notice: 'stale' })).status, 409);
    const current = await review(id);
    current.expectedTeams[1].team_id = 99;
    assert.equal((await save({ ...current, teams: [3] })).status, 409);
    assert.equal((await review(id)).expectedTeams[1].submission_id, submitted);
  });

  it('removes submissions when team is removed from session', async () => {
    // Create a new student mapping for team 3
    await client.post('/api/admin/student-teams', {
      cookie: chiefCookie,
      body: { email: 'student2@test.com', team_num: 3, year: 2026 },
    });

    // Create a session with teams [1, 3]
    const sessionRes = await client.post('/api/admin/sessions', {
      cookie: chiefCookie,
      body: {
        name: 'Cleanup Test',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 52428800,
        year: 2026,
        teams: [1, 3],
        allowed_extensions: '',
      },
    });
    const { id } = await sessionRes.json();
    cleanupSessionId = id;

    // Submit a file as student2 (team 3)
    const res = await uploadFile(cleanupSessionId, student2Cookie, [
      { name: 'test.pdf', type: 'application/pdf', content: Buffer.from('test file for team 3') },
    ]);
    assert.equal(res.status, 200);

    // Verify team 3 has a submission
    const statusBefore = await client.get(`/api/admin/sessions/${cleanupSessionId}/status`, { cookie: chiefCookie });
    const beforeData = await statusBefore.json();
    const team3Before = beforeData.status.find(s => s.team_num === 3);
    assert.ok(team3Before?.submission, 'team 3 should have submission before removal');

    // Update session to remove team 3
    const updateRes = await client.put(`/api/admin/sessions/${cleanupSessionId}`, {
      cookie: chiefCookie,
      body: {
        name: 'Cleanup Test',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 52428800,
        teams: [1], // removed team 3
        expectedTeams: (await review(cleanupSessionId)).expectedTeams,
        allowed_extensions: '',
      },
    });
    assert.equal(updateRes.status, 200);

    // Verify team 3's submission is cleaned up
    const statusAfter = await client.get(`/api/admin/sessions/${cleanupSessionId}/status`, { cookie: chiefCookie });
    const afterData = await statusAfter.json();
    const team3After = afterData.status.find(s => s.team_num === 3);
    assert.equal(team3After, undefined, 'team 3 should not exist after removal');
    const audit = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'session.update' AND level = 'info' AND target = 'Cleanup Test'
      ORDER BY id DESC LIMIT 1
    `).get();
    const detail = JSON.parse(audit.detail);
    assert.deepEqual(detail.before_teams, [1, 3]);
    assert.deepEqual(detail.after_teams, [1]);
    assert.equal(detail.deleted_submissions.length, 1);
    assert.equal(detail.deleted_submissions[0].id, team3Before.submission.id);
    assert.equal(detail.deleted_submissions[0].team_num, 3);
    assert.equal(detail.file_cleanup.length, 1);
    assert.equal(detail.file_cleanup[0].submission_id, team3Before.submission.id);
    assert.equal(detail.file_cleanup[0].team_num, 3);
    assert.equal(detail.file_cleanup[0].removed, true);
    assert.equal(detail.file_cleanup[0].error, null);
  });
});

describe('Late submission', () => {
  it('marks submission as late when submitted between end_at and late_end_at', async () => {
    // Create session: start in past, end in past (but before late_end), late_end in future
    // Use a clearly-past end_at to avoid string comparison edge cases between
    // the now() format ("YYYY-MM-DD HH:MM:SS") and stored format ("YYYY-MM-DDTHH:MM")
    const pastStart = '2020-01-01T00:00';
    const pastEnd = '2020-06-01T00:00';
    const futureLateEnd = '2030-12-31T23:59';

    const sessionRes = await client.post('/api/admin/sessions', {
      cookie: chiefCookie,
      body: {
        name: 'Late Submit Test',
        start_at: pastStart,
        end_at: pastEnd,
        late_end_at: futureLateEnd,
        max_file_size: 52428800,
        year: 2026,
        teams: [1],
        allowed_extensions: '',
      },
    });
    assert.equal(sessionRes.status, 201);
    const { id: lateSessionId } = await sessionRes.json();

    // Submit file (should succeed but be marked late)
    const res = await uploadFile(lateSessionId, studentCookie, [
      { name: 'late.pdf', type: 'application/pdf', content: Buffer.from('late submission content') },
    ]);
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.is_late, 1, 'submission should be marked as late');
  });
});

describe('Multiple file upload', () => {
  it('uploads multiple files in single submission', async () => {
    // Create a new session for this test
    const sessionRes = await client.post('/api/admin/sessions', {
      cookie: chiefCookie,
      body: {
        name: 'Multi File Test',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 52428800,
        year: 2026,
        teams: [1],
        allowed_extensions: '',
      },
    });
    const { id: multiSessionId } = await sessionRes.json();

    const res = await uploadFile(multiSessionId, studentCookie, [
      { name: 'file1.pdf', type: 'application/pdf', content: Buffer.from('file 1 content') },
      { name: 'file2.pdf', type: 'application/pdf', content: Buffer.from('file 2 content') },
    ]);
    assert.equal(res.status, 200);

    // Verify session detail shows 2 files
    const detail = await client.get(`/api/sessions/${multiSessionId}`, { cookie: studentCookie });
    const data = await detail.json();
    assert.equal(data.files.length, 2, 'should have 2 files');
  });
});

describe('2-set retention', () => {
  let retentionSessionId;

  before(async () => {
    const sessionRes = await client.post('/api/admin/sessions', {
      cookie: chiefCookie,
      body: {
        name: '2-Set Retention Test',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 52428800,
        year: 2026,
        teams: [1],
        allowed_extensions: '',
      },
    });
    const { id } = await sessionRes.json();
    retentionSessionId = id;
  });

  it('keeps the latest two sets while preserving the total attempt count', async () => {
    const first = await uploadFile(retentionSessionId, studentCookie, [
      { name: 'v1.pdf', type: 'application/pdf', content: Buffer.from('version 1') },
    ]);
    assert.equal(first.status, 200);
    const sub1Id = (await first.json()).id;

    const second = await uploadFile(retentionSessionId, studentCookie, [
      { name: 'v2.pdf', type: 'application/pdf', content: Buffer.from('version 2') },
    ]);
    assert.equal(second.status, 200);
    const sub2Id = (await second.json()).id;

    let retained = db.prepare('SELECT id FROM submission WHERE session_id = ? AND team_num = 1 ORDER BY id DESC').all(retentionSessionId);
    assert.deepEqual(retained.map(({ id }) => id), [sub2Id, sub1Id]);

    const third = await uploadFile(retentionSessionId, studentCookie, [
      { name: 'v3.pdf', type: 'application/pdf', content: Buffer.from('version 3') },
    ]);
    assert.equal(third.status, 200);
    const sub3Id = (await third.json()).id;

    retained = db.prepare('SELECT id FROM submission WHERE session_id = ? AND team_num = 1 ORDER BY id DESC').all(retentionSessionId);
    assert.deepEqual(retained.map(({ id }) => id), [sub3Id, sub2Id]);

    const deleted = db.prepare('SELECT * FROM submission WHERE id = ?').get(sub1Id);
    assert.equal(deleted, undefined, 'oldest submission should be deleted');

    const deletedFiles = db.prepare('SELECT * FROM submission_file WHERE submission_id = ?').all(sub1Id);
    assert.equal(deletedFiles.length, 0, 'oldest submission files should be deleted');

    const sub1Dir = path.join(uploadsDir, String(retentionSessionId), 'team-1', String(sub1Id));
    assert.ok(!fs.existsSync(sub1Dir), 'oldest submission disk files should be deleted');

    const sub2Dir = path.join(uploadsDir, String(retentionSessionId), 'team-1', String(sub2Id));
    assert.ok(fs.existsSync(sub2Dir), 'previous submission disk files should exist');

    const adminStatus = await client.get(`/api/admin/sessions/${retentionSessionId}/status`, { cookie: chiefCookie });
    assert.equal(adminStatus.status, 200);
    const adminData = await adminStatus.json();
    let team1 = adminData.status.find(s => s.team_num === 1);
    assert.ok(team1.submission, 'should have current submission');
    assert.equal(team1.submission.id, sub3Id, 'current submission should be the newest');
    assert.ok(team1.prevSubmission, 'should have previous submission');
    assert.equal(team1.prevSubmission.id, sub2Id, 'prevSubmission should be second newest');
    assert.ok(team1.files.length > 0, 'should have current files');
    assert.ok(team1.prevFiles.length > 0, 'should have previous files');
    // 3 submissions were inserted; oldest row was pruned, but submissionCount tracks total attempts via attempt_no.
    assert.equal(team1.submissionCount, 3, 'submissionCount should reflect total submission attempts');
    assert.equal(team1.submission.attempt_no, 3);
    assert.equal(team1.prevSubmission.attempt_no, 2);

    const studentStatus = await client.get(`/api/sessions/${retentionSessionId}`, { cookie: studentCookie });
    assert.equal(studentStatus.status, 200);
    const studentData = await studentStatus.json();
    assert.equal(studentData.submission.id, sub3Id, 'student should see only the latest');
    assert.ok(!studentData.prevSubmission, 'student API should not have prevSubmission');

    const fourth = await uploadFile(retentionSessionId, studentCookie, [
      { name: 'v4.pdf', type: 'application/pdf', content: Buffer.from('version 4') },
    ]);
    assert.equal(fourth.status, 200);

    const statusRes = await client.get(`/api/admin/sessions/${retentionSessionId}/status`, { cookie: chiefCookie });
    assert.equal(statusRes.status, 200);
    const finalData = await statusRes.json();
    team1 = finalData.status.find(s => s.team_num === 1);
    assert.equal(team1.submissionCount, 4, 'submissionCount must keep growing even though only 2 rows remain');
    assert.equal(team1.submission.attempt_no, 4);
    assert.equal(team1.prevSubmission.attempt_no, 3);
    const rows = db.prepare('SELECT COUNT(*) AS c FROM submission WHERE session_id = ? AND team_num = 1').get(retentionSessionId);
    assert.equal(rows.c, 2, 'DB row count is still capped at 2 by retention');
  });
});
