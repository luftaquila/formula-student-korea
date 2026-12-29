import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startDocuments,
  mapStudent,
  createSession,
  chiefCookie,
  studentCookie,
  student2Cookie,
} from './fixture.mjs';

let fixture, sessionId, baseUrl, client, db, uploadsDir, uploadFile, faults;

before(async () => {
  fixture = await startDocuments();
  ({ baseUrl, client, db, uploadsDir, uploadFile, faults } = fixture);
  await mapStudent(client);
  sessionId = await createSession(client);
});

after(() => fixture?.close());

describe('GET /api/admin/sessions/:id/status', () => {
  it('returns team submission status', async () => {
    const res = await client.get(`/api/admin/sessions/${sessionId}/status`, { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.session);
    assert.equal(data.session.id, sessionId);
    assert.ok(Array.isArray(data.status));
    assert.equal(data.status.length, 1);
    assert.equal(data.status[0].team_num, 1);
    assert.equal(data.status[0].submission, null);
  });

  it('returns 404 for non-existent session', async () => {
    const res = await client.get('/api/admin/sessions/99999/status', { cookie: chiefCookie });
    assert.equal(res.status, 404);
  });
});

describe('Student API - sessions list', () => {
  it('GET /api/sessions returns sessions for student team', async () => {
    // student1 is already mapped to team 1, year 2026
    const res = await client.get('/api/sessions', { cookie: studentCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.team);
    assert.equal(data.team.team_num, 1);
    assert.equal(data.team.year, 2026);
    assert.deepEqual(data.years, [2026]);
    assert.ok(Array.isArray(data.sessions));
    assert.ok(data.sessions.length >= 1);
    assert.ok(data.sessions.find(s => s.id === sessionId));
  });

  it('GET /api/sessions returns { team: null, sessions: [] } if no mapping', async () => {
    const res = await client.get('/api/sessions', { cookie: student2Cookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.team, null);
    assert.deepEqual(data.years, []);
    assert.deepEqual(data.sessions, []);
  });
});

describe('Student API - session detail', () => {
  it('GET /api/sessions/:id returns session details for target team', async () => {
    const res = await client.get(`/api/sessions/${sessionId}`, { cookie: studentCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.session);
    assert.equal(data.session.id, sessionId);
    assert.equal(data.team_num, 1);
    assert.equal(data.submission, null);
    assert.deepEqual(data.files, []);
  });

  it('GET /api/sessions/:id returns 403 if not target team', async () => {
    // student2 has no team mapping, so gets 403
    const res = await client.get(`/api/sessions/${sessionId}`, { cookie: student2Cookie });
    assert.equal(res.status, 403);
  });

  it('GET /api/sessions/:id returns 404 for non-existent session', async () => {
    const res = await client.get('/api/sessions/99999', { cookie: studentCookie });
    assert.equal(res.status, 404);
  });

  it('GET/POST /api/sessions/:id reject a same-number team from a different year (cross-year IDOR)', async () => {
    // student1 is team 1 / 2026. Team numbers are reused across years for
    // different universities, so a 2025 session that also lists team 1 must NOT
    // be readable or submittable by the 2026 team-1 student.
    const createRes = await client.post('/api/admin/sessions', {
      body: {
        name: 'Prev-year Session',
        start_at: '2020-01-01T00:00', end_at: '2030-12-31T23:59', late_end_at: '',
        max_file_size: 10485760, year: 2025, teams: [1], allowed_extensions: 'pdf',
      },
      cookie: chiefCookie,
    });
    assert.equal(createRes.status, 201);
    const otherYearId = (await createRes.json()).id;

    const view = await client.get(`/api/sessions/${otherYearId}`, { cookie: studentCookie });
    assert.equal(view.status, 403, 'must not read a different-year session with a matching team number');

    const submit = await uploadFile(otherYearId, studentCookie, [
      { name: 'x.pdf', type: 'application/pdf', content: Buffer.from('x') },
    ]);
    assert.equal(submit.status, 403, 'must not submit to a different-year session');

    db.prepare('DELETE FROM session WHERE id = ?').run(otherYearId);
  });
});

describe('Historical submission reads', () => {
  it('lists and authorizes files and zip using the requested session year mapping', async () => {
    db.prepare("INSERT INTO student_team (email, team_num, year) VALUES ('student1@test.com', 10, 2025)").run();
    const historicalSessionId = Number(db.prepare(`
      INSERT INTO session
        (name, notice, start_at, end_at, late_end_at, max_file_size, allowed_extensions, created_by, year)
      VALUES ('Historical', '', '2020-01-01', '2030-01-01', '', 1000, '', 'test', 2025)
    `).run().lastInsertRowid);
    db.prepare("INSERT INTO session_team (session_id, team_num) VALUES (?, 10)").run(historicalSessionId);
    const historicalSubmissionId = Number(db.prepare(`
      INSERT INTO submission
        (session_id, team_num, submitted_by, submitted_at, storage_dir, attempt_no)
      VALUES (?, 10, 'student1@test.com', '2025-01-01', ?, 1)
    `).run(historicalSessionId, `${historicalSessionId}/team-10/historical`).lastInsertRowid);
    const historicalFileId = Number(db.prepare(`
      INSERT INTO submission_file
        (submission_id, original_name, stored_name, size, mime_type)
      VALUES (?, 'historical.pdf', 'historical.pdf', 10, 'application/pdf')
    `).run(historicalSubmissionId).lastInsertRowid);
    const historicalDir = path.join(uploadsDir, String(historicalSessionId), 'team-10', 'historical');
    fs.mkdirSync(historicalDir, { recursive: true });
    fs.writeFileSync(path.join(historicalDir, 'historical.pdf'), 'historical');

    try {
      const listResponse = await client.get('/api/sessions?year=2025', { cookie: studentCookie });
      assert.equal(listResponse.status, 200);
      const list = await listResponse.json();
      assert.deepEqual(list.team, { team_num: 10, year: 2025 });
      assert.deepEqual(list.years, [2026, 2025]);
      assert.ok(list.sessions.some((session) => session.id === historicalSessionId));

      const defaultList = await (await client.get('/api/sessions', { cookie: studentCookie })).json();
      assert.deepEqual(defaultList.team, { team_num: 1, year: 2026 });
      assert.deepEqual(defaultList.years, [2026, 2025]);
      assert.ok(!defaultList.sessions.some((session) => session.id === historicalSessionId));

      const fileResponse = await fetch(
        `${baseUrl}/api/submissions/${historicalSubmissionId}/files/${historicalFileId}`,
        { headers: { Cookie: studentCookie } },
      );
      assert.equal(fileResponse.status, 200);
      assert.equal(await fileResponse.text(), 'historical');

      const zipResponse = await fetch(`${baseUrl}/api/submissions/${historicalSubmissionId}/zip`, {
        headers: { Cookie: studentCookie },
      });
      assert.equal(zipResponse.status, 200);
      const zip = Buffer.from(await zipResponse.arrayBuffer());
      assert.equal(zip.subarray(0, 2).toString('latin1'), 'PK');

      const audit = db.prepare(`
        SELECT detail FROM logs
        WHERE action = 'file.zip' AND level = 'info' AND target = '#10'
        ORDER BY id DESC LIMIT 1
      `).get();
      const auditDetail = JSON.parse(audit.detail);
      assert.equal(auditDetail.year, 2025);
      assert.deepEqual(auditDetail.team, {
        id: 10,
        year: 2025,
        number: 10,
        university: '고려대',
        name: '팀J',
        active: true,
      });

      faults.archive = new Error('simulated admin ZIP archive failure');
      const failedAdminZip = await client.get(
        `/api/admin/submissions/${historicalSubmissionId}/zip`,
        { cookie: chiefCookie },
      );
      assert.equal(failedAdminZip.status, 500);
      const failureAudit = db.prepare(`
        SELECT target, detail FROM logs
        WHERE action = 'file.admin_zip' AND level = 'warn'
        ORDER BY id DESC LIMIT 1
      `).get();
      assert.equal(failureAudit.target, '#10');
      assert.deepEqual(JSON.parse(failureAudit.detail), {
        team: {
          id: 10,
          year: 2025,
          number: 10,
          university: '고려대',
          name: '팀J',
          active: true,
        },
        error: 'simulated admin ZIP archive failure',
        year: 2025,
        submission_id: historicalSubmissionId,
        team_num: 10,
      });
    } finally {
      faults.archive = null;
      db.prepare("DELETE FROM session WHERE id = ?").run(historicalSessionId);
      db.prepare("DELETE FROM student_team WHERE email = 'student1@test.com' AND year = 2025").run();
      fs.rmSync(path.join(uploadsDir, String(historicalSessionId)), { recursive: true, force: true });
    }
  });
});
