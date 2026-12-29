import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  startDocuments, mapStudent, createSession,
  chiefCookie,
  studentCookie,
  officialCookie,
  documentsOperatorCookie,
} from './fixture.mjs';

let fixture, client, db, uploadsDir, faults;

beforeEach(async () => {
  fixture = await startDocuments();
  ({ client, db, uploadsDir, faults } = fixture);
});

afterEach(() => fixture?.close());

describe('GET /api/health', () => {
  it('returns 200 "ok" (public)', async () => {
    const res = await client.get('/api/health');
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(text, 'ok');
  });
});

describe('Student-team mapping (admin API)', () => {
  it('GET /api/admin/student-teams returns empty initially', async () => {
    const res = await client.get('/api/admin/student-teams', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 0);
  });

  it('POST /api/admin/student-teams creates mapping', async () => {
    const res = await client.post('/api/admin/student-teams', {
      body: { email: 'student1@test.com', team_num: 1, year: 2026 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.email, 'student1@test.com');
    assert.equal(data.team_num, 1);
    assert.equal(data.year, 2026);
  });

  it('POST /api/admin/student-teams validates required fields', async () => {
    const res = await client.post('/api/admin/student-teams', {
      body: { team_num: 1, year: 2026 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/student-teams validates team_num', async () => {
    const res = await client.post('/api/admin/student-teams', {
      body: { email: 'x@test.com', team_num: -5, year: 2026 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/student-teams validates year', async () => {
    const res = await client.post('/api/admin/student-teams', {
      body: { email: 'x@test.com', team_num: 1, year: 1999 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/student-teams rejects duplicate (UNIQUE)', async () => {
    await mapStudent(client);
    const res = await client.post('/api/admin/student-teams', {
      body: { email: 'student1@test.com', team_num: 1, year: 2026 },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('GET /api/admin/student-teams returns created mapping', async () => {
    await mapStudent(client);
    const res = await client.get('/api/admin/student-teams', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].email, 'student1@test.com');
    assert.equal(data[0].team_num, 1);
  });

  it('GET /api/admin/student-teams?year=2026 filters by year', async () => {
    await mapStudent(client);
    const res = await client.get('/api/admin/student-teams?year=2026', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].year, 2026);
  });

  it('GET /api/admin/student-teams?year=2025 returns empty for different year', async () => {
    await mapStudent(client);
    const res = await client.get('/api/admin/student-teams?year=2025', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.length, 0);
  });

  it('DELETE /api/admin/student-teams/:email/:year returns 404 for non-existent', async () => {
    const res = await client.delete('/api/admin/student-teams/nobody@test.com/2026', { cookie: chiefCookie });
    assert.equal(res.status, 404);
    const warning = db.prepare(`
      SELECT detail FROM logs
      WHERE action = 'student_team.delete' AND level = 'warn' AND target = 'nobody@test.com'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.deepEqual(JSON.parse(warning.detail), {
      error: 'mapping_not_found', reason: 'mapping_not_found', year: 2026,
    });
  });

  it('DELETE /api/admin/student-teams/:email/:year deletes mapping', async () => {
    // Create a disposable mapping
    await client.post('/api/admin/student-teams', {
      body: { email: 'disposable@test.com', team_num: 99, year: 2025 },
      cookie: chiefCookie,
    });
    const res = await client.delete('/api/admin/student-teams/disposable@test.com/2025', { cookie: chiefCookie });
    assert.equal(res.status, 200);

    // Verify it's gone
    const listRes = await client.get('/api/admin/student-teams?year=2025', { cookie: chiefCookie });
    const data = await listRes.json();
    assert.equal(data.length, 0);
  });
});

describe('GET /api/admin/students', () => {
  it('returns student users from mock auth server', async () => {
    const res = await client.get('/api/admin/students', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 2); // only students, not official
    assert.ok(data.find(u => u.email === 'student1@test.com'));
    assert.ok(data.find(u => u.email === 'student2@test.com'));
    // Should not include non-student roles
    assert.ok(!data.find(u => u.email === 'official@test.com'));
  });
});

describe('Session management (admin API)', () => {
  it('GET /api/admin/sessions returns empty initially', async () => {
    const res = await client.get('/api/admin/sessions', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 0);
  });

  it('POST /api/admin/sessions creates session', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'Test Session',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 10485760,
        year: 2026,
        teams: [1],
        allowed_extensions: 'pdf,docx',
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.ok(data.id);
  });

  it('creates scheduled notifications when session is created', async () => {
    const sessionId = await createSession(client);
    const rows = db.prepare('SELECT type, scheduled_at FROM scheduled_notification WHERE session_id = ? ORDER BY type').all(sessionId);
    // start_at is past (2020), so session_open should be scheduled at ~now
    // end_at is 2099, so deadline_3h and deadline_1h should be scheduled
    assert.ok(rows.length >= 2, `expected >= 2 scheduled notifications, got ${rows.length}`);
    const types = rows.map(r => r.type);
    assert.ok(types.includes('deadline_3h'));
    assert.ok(types.includes('deadline_1h'));
  });

  it('POST /api/admin/sessions validates required fields (name)', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: '',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        year: 2026,
        teams: [1],
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/sessions validates required fields (dates)', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'Missing Dates',
        year: 2026,
        teams: [1],
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/sessions validates required fields (teams)', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'No Teams',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        year: 2026,
        teams: [],
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/sessions validates date format', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'Bad Date',
        start_at: 'not-a-date',
        end_at: '2030-12-31T23:59',
        year: 2026,
        teams: [1],
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/sessions validates end > start', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'End Before Start',
        start_at: '2030-12-31T23:59',
        end_at: '2020-01-01T00:00',
        year: 2026,
        teams: [1],
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/sessions validates year range', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'Bad Year',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        year: 1999,
        teams: [1],
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/sessions validates teams array not empty', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'No Teams Array',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        year: 2026,
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/sessions validates team numbers', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'Bad Team Numbers',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        year: 2026,
        teams: [-1],
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/admin/sessions validates late_end_at >= end_at', async () => {
    const res = await client.post('/api/admin/sessions', {
      cookie: chiefCookie,
      body: {
        name: 'Invalid Late End',
        start_at: '2026-01-01T00:00',
        end_at: '2026-01-02T00:00',
        late_end_at: '2026-01-01T12:00', // before end_at
        max_file_size: 52428800,
        year: 2026,
        teams: [1],
      },
    });
    assert.equal(res.status, 400);
  });

  it('GET /api/admin/sessions returns created session', async () => {
    await createSession(client);
    const res = await client.get('/api/admin/sessions', { cookie: chiefCookie });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.length, 1);
    assert.equal(data[0].name, 'Test Session');
    assert.equal(data[0].year, 2026);
    assert.equal(data[0].allowed_extensions, 'pdf,docx');
  });

  it('PUT /api/admin/sessions/:id updates session', async () => {
    const sessionId = await createSession(client);
    const res = await client.put(`/api/admin/sessions/${sessionId}`, {
      body: {
        name: 'Updated Session',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        late_end_at: '',
        max_file_size: 10485760,
        allowed_extensions: 'pdf',
        teams: [1],
      },
      cookie: chiefCookie,
    });
    assert.equal(res.status, 200);

    // Verify the update
    const getRes = await client.get('/api/admin/sessions', { cookie: chiefCookie });
    const data = await getRes.json();
    const updated = data.find(s => s.id === sessionId);
    assert.equal(updated.name, 'Updated Session');
    assert.equal(updated.allowed_extensions, 'pdf');
  });

  it('audits update and delete attempts for a missing session', async () => {
    const missingId = 99991;
    const update = await client.put(`/api/admin/sessions/${missingId}`, {
      body: {
        name: 'Missing Session',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        teams: [1],
      },
      cookie: chiefCookie,
    });
    const deletion = await client.delete(`/api/admin/sessions/${missingId}`, { cookie: chiefCookie });
    assert.deepEqual([update.status, deletion.status], [404, 404]);
    const warnings = db.prepare(`
      SELECT action, detail FROM logs
      WHERE level = 'warn' AND target = ? AND action IN ('session.update', 'session.delete')
      ORDER BY id
    `).all(`session:${missingId}`);
    assert.deepEqual(warnings.map((row) => row.action), ['session.update', 'session.delete']);
    for (const row of warnings) {
      assert.deepEqual(JSON.parse(row.detail), {
        error: 'session_not_found',
        reason: 'session_not_found',
        phase: 'session_preflight',
        session_id: missingId,
      });
    }
  });

  it('DELETE /api/admin/sessions/:id deletes session', async () => {
    // Create a disposable session
    const createRes = await client.post('/api/admin/sessions', {
      body: {
        name: 'Disposable Session',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        year: 2026,
        teams: [1],
      },
      cookie: chiefCookie,
    });
    const { id } = await createRes.json();

    // Verify scheduled notifications exist before delete
    const beforeCount = db.prepare('SELECT count(*) as c FROM scheduled_notification WHERE session_id = ?').get(id).c;
    assert.ok(beforeCount > 0, 'scheduled notifications should exist before delete');

    const cleanupPath = path.join(uploadsDir, String(id));
    faults.removal = cleanupPath;
    let res;
    try {
      res = await client.delete(`/api/admin/sessions/${id}`, { cookie: chiefCookie });
      assert.equal(res.status, 200);
    } finally {
      faults.removal = null;
    }

    // Verify it's gone
    const listRes = await client.get('/api/admin/sessions', { cookie: chiefCookie });
    const data = await listRes.json();
    assert.ok(!data.find(s => s.id === id));

    // Verify scheduled notifications cascaded
    const afterCount = db.prepare('SELECT count(*) as c FROM scheduled_notification WHERE session_id = ?').get(id).c;
    assert.equal(afterCount, 0, 'scheduled notifications should cascade on session delete');
    const info = db.prepare(`
      SELECT detail FROM logs WHERE action = 'session.delete' AND level = 'info' AND target = 'Disposable Session'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.deepEqual(JSON.parse(info.detail).file_cleanup, [{
      directory: cleanupPath,
      removed: false,
      error: 'injected retained-file removal failure',
    }]);
    const warning = db.prepare(`
      SELECT detail FROM logs WHERE action = 'session.delete' AND level = 'warn' AND target = 'Disposable Session'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.equal(JSON.parse(warning.detail).error, 'partial_file_cleanup');
    assert.equal(JSON.parse(warning.detail).failed_cleanup[0].directory, cleanupPath);
    fs.rmSync(cleanupPath, { recursive: true, force: true });
  });
});

describe('Auth enforcement', () => {
  it('POST /api/admin/sessions without auth returns 401', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'Unauth Session',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        year: 2026,
        teams: [1],
      },
    });
    assert.equal(res.status, 401);
  });

  it('GET /api/sessions without auth returns 401', async () => {
    const res = await client.get('/api/sessions');
    assert.equal(res.status, 401);
  });

  it('POST /api/admin/sessions with student cookie returns 403 (documents.manage required)', async () => {
    const res = await client.post('/api/admin/sessions', {
      body: {
        name: 'Student Admin Session',
        start_at: '2020-01-01T00:00',
        end_at: '2030-12-31T23:59',
        year: 2026,
        teams: [1],
      },
      cookie: studentCookie,
    });
    assert.equal(res.status, 403);
  });

  it('GET /api/sessions rejects an operations-only official principal', async () => {
    const res = await client.get('/api/sessions', { cookie: chiefCookie });
    assert.equal(res.status, 403);
  });

  it('GET /api/admin/sessions with an unrelated official grant returns 403', async () => {
    const res = await client.get('/api/admin/sessions', { cookie: officialCookie });
    assert.equal(res.status, 403);
  });

  it('allows documents.operate reads but requires documents.manage for writes', async () => {
    const read = await client.get('/api/admin/sessions', { cookie: documentsOperatorCookie });
    assert.equal(read.status, 200);
    const write = await client.post('/api/admin/sessions', {
      cookie: documentsOperatorCookie,
      body: {},
    });
    assert.equal(write.status, 403);
  });

  it('GET /api/admin/student-teams without auth returns 401', async () => {
    const res = await client.get('/api/admin/student-teams');
    assert.equal(res.status, 401);
  });

  it('POST /api/admin/student-teams with student cookie returns 403', async () => {
    const res = await client.post('/api/admin/student-teams', {
      body: { email: 'x@test.com', team_num: 1, year: 2026 },
      cookie: studentCookie,
    });
    assert.equal(res.status, 403);
  });

  it('DELETE /api/admin/student-teams/:email/:year without auth returns 401', async () => {
    const res = await client.delete('/api/admin/student-teams/student1@test.com/2026');
    assert.equal(res.status, 401);
  });

  it('GET /api/admin/students without auth returns 401', async () => {
    const res = await client.get('/api/admin/students');
    assert.equal(res.status, 401);
  });

});
